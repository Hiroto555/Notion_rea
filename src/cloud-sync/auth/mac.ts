import type { MemoryCloudAuth } from "./devices";
import { challenge, CloudAuthError, nonce, type MacTokenStore, type PasswordLogin, type StoredSession } from "./ports";

const redirectUri = "folio://auth/callback";
type Pending = { state: string; workspaceId: string; verifier: string; expiresAtMs: number };

async function storage<T>(access: () => Promise<T>) {
  try {
    return await access();
  } catch {
    throw new CloudAuthError("storage_unavailable");
  }
}

/** One main-process owner per OS store. Never return provider tokens to the renderer. */
export class MacSessions {
  readonly #auth: MemoryCloudAuth;
  readonly #store: MacTokenStore;
  #pending?: Pending;
  #busy = false;

  constructor(auth: MemoryCloudAuth, store: MacTokenStore) {
    this.#auth = auth;
    this.#store = store;
  }

  async #exclusive<T>(action: () => Promise<T>) {
    if (this.#busy) throw new CloudAuthError("busy");
    this.#busy = true;
    try {
      return await action();
    } finally {
      this.#busy = false;
    }
  }

  async #replace(register: () => Promise<StoredSession>) {
    this.#pending = undefined;
    const previous = await storage(() => this.#store.read());
    const next = await register();
    try {
      await storage(() => this.#store.replace(next));
    } catch (error) {
      this.#auth.retire(next);
      throw error;
    }
    if (previous) this.#auth.retire(previous);
    return this.#auth.session(next);
  }

  signIn(workspaceId: string, { email, password }: PasswordLogin) {
    return this.#exclusive(() => this.#replace(() => this.#auth.register(workspaceId, { email, password })));
  }

  beginPkce(workspaceId: string) {
    return this.#exclusive(async () => {
      const state = nonce(), verifier = nonce();
      const codeChallenge = await challenge(verifier);
      this.#pending = { state, workspaceId, verifier, expiresAtMs: Date.now() + 300_000 };
      return { state, redirectUri, codeChallenge, codeChallengeMethod: "S256" as const };
    });
  }

  completePkce(callback: string) {
    return this.#exclusive(async () => {
      const pending = this.#pending;
      this.#pending = undefined;
      if (!pending || pending.expiresAtMs <= Date.now() || !callback.startsWith(redirectUri + "?") ||
          callback.includes("#")) throw new CloudAuthError("invalid_callback");
      const query = new URLSearchParams(callback.slice(redirectUri.length + 1));
      const code = query.get("code");
      if (!code?.trim() || query.get("state") !== pending.state || query.size !== 2)
        throw new CloudAuthError("invalid_callback");
      return this.#replace(() => this.#auth.register(pending.workspaceId, {
        code, verifier: pending.verifier, redirectUri,
      }));
    });
  }

  restore() {
    return this.#exclusive(async () => {
      const saved = await storage(() => this.#store.read());
      if (!saved) return null;
      const session = this.#auth.session(saved);
      await session.identity();
      return session;
    });
  }

  signOut() {
    return this.#exclusive(async () => {
      this.#pending = undefined;
      const saved = await storage(() => this.#store.read());
      if (saved) this.#auth.retire(saved);
      await storage(() => this.#store.replace(null));
    });
  }
}
