import type { CloudScope } from "../diff";
import type { MemoryCloudSync } from "../memory";
import type { SyncResponse } from "../protocol/contract";
import { MemorySyncProtocol, type SyncPrincipal } from "../protocol/memory";
import { CloudAuthError, type CodeExchange, type PasswordLogin, type StoredSession, type SupabaseAuthPort } from "./ports";

export type Device = Readonly<SyncPrincipal & CloudScope>;
export interface DeviceSession {
  identity(): Promise<Device>;
  listDevices(): Promise<string[]>;
  revoke(deviceId: string): Promise<void>;
  sync(request: unknown): Promise<SyncResponse>;
}

type Workspace = CloudScope & {
  ownerId: string;
  activeDevices: Set<string>;
  engine: MemoryCloudSync;
};
type Registration = {
  device: Device;
  workspace: Workspace;
  protocol: MemorySyncProtocol;
  accessToken: string;
  expiresAtMs: number;
};
type Options = {
  enabled?: boolean;
  supabase: SupabaseAuthPort;
  workspaces: { ownerId: string; engine: MemoryCloudSync }[];
};

async function authenticate<T>(request: () => Promise<T>) {
  try {
    return await request();
  } catch {
    throw new CloudAuthError("reauthenticate");
  }
}

/** Trusted host boundary. No listener, SDK initialization or registration unless explicitly enabled. */
export class MemoryCloudAuth {
  readonly #auth: SupabaseAuthPort;
  readonly #workspaces = new Map<string, Workspace>();
  readonly #registrations = new Map<string, Registration>();

  static create(options: Options) {
    return options.enabled === true ? new MemoryCloudAuth(options) : null;
  }

  private constructor({ supabase, workspaces }: Options) {
    this.#auth = supabase;
    for (const { ownerId, engine } of workspaces) {
      const { workspaceId, epoch } = engine.snapshot();
      if (!ownerId.trim() || this.#workspaces.has(workspaceId)) throw new CloudAuthError("invalid_request");
      const activeDevices = new Set<string>();
      this.#workspaces.set(workspaceId, { workspaceId, epoch, ownerId, activeDevices, engine });
    }
  }

  async register(workspaceId: string, login: PasswordLogin | CodeExchange): Promise<StoredSession> {
    const { accessToken, refreshToken, expiresAtMs } = await authenticate(() => "code" in login
      ? this.#auth.exchangeCodeForSession(login)
      : this.#auth.signInWithPassword(login));
    if (!accessToken || !refreshToken || !Number.isSafeInteger(expiresAtMs))
      throw new CloudAuthError("reauthenticate");
    const user = await authenticate(() => this.#auth.getUser(accessToken));
    if (!user || expiresAtMs <= Date.now()) throw new CloudAuthError("reauthenticate");
    const workspace = this.#workspaces.get(workspaceId);
    if (!workspace || user.id !== workspace.ownerId) throw new CloudAuthError("forbidden");

    this.#prune(workspace);
    const deviceId = crypto.randomUUID();
    const device = Object.freeze({ workspaceId, epoch: workspace.epoch, userId: user.id, deviceId });
    // Share the engine and live allowlist, but release snapshot pins with the registration.
    const protocol = new MemorySyncProtocol(workspace.engine, workspace);
    this.#registrations.set(deviceId, { device, workspace, protocol, accessToken, expiresAtMs });
    workspace.activeDevices.add(deviceId);
    return { deviceId, accessToken, refreshToken, expiresAtMs };
  }

  #remove(id: string, workspace: Workspace) {
    if (!workspace.activeDevices.delete(id)) throw new CloudAuthError("forbidden");
    this.#registrations.delete(id);
  }

  #prune(workspace: Workspace) {
    const now = Date.now();
    for (const id of workspace.activeDevices) {
      if (this.#registrations.get(id)!.expiresAtMs <= now) this.#remove(id, workspace);
    }
  }

  retire({ deviceId, accessToken }: StoredSession) {
    const registration = this.#registrations.get(deviceId);
    if (registration && registration.accessToken === accessToken) this.#remove(deviceId, registration.workspace);
  }

  session({ deviceId, accessToken }: StoredSession): DeviceSession {
    const current = () => {
      const entry = this.#registrations.get(deviceId);
      if (!entry) throw new CloudAuthError("device_revoked");
      if (entry.accessToken !== accessToken || entry.expiresAtMs <= Date.now())
        throw new CloudAuthError("reauthenticate");
      return entry;
    };

    // Recheck after every async boundary. Dispatch synchronously with the last check.
    const run = async <T>(action: (entry: Registration) => T) => {
      current();
      const user = await authenticate(() => this.#auth.getUser(accessToken));
      const entry = current();
      if (user?.id !== entry.device.userId) throw new CloudAuthError("reauthenticate");
      return action(entry);
    };

    return {
      identity: () => run(({ device }) => device),
      listDevices: () => run(({ workspace }) => {
        this.#prune(workspace);
        return [...workspace.activeDevices];
      }),
      revoke: id => run(({ workspace }) => this.#remove(id, workspace)),
      sync: async request => {
        const input = structuredClone(request);
        const result = await run(({ device, protocol }) => protocol.handle(device, input));
        current();
        return result;
      },
    };
  }
}
