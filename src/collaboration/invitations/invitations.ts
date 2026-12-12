import { createHash } from "node:crypto";
import { z } from "zod";
import { nonce } from "../../cloud-sync/auth/ports";
import {
  decidePermission, type PermissionAuditEvent, type PermissionCommand, type PermissionContext, type PermissionPolicy,
} from "../permissions";
import { contextSchema, policySchema, type Principal } from "../permissions/contract";
import { indexPolicy, pageRights, workspaceRights, type PolicyIndex } from "../permissions/policy";

const id = contextSchema.shape.actorId;
const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const requestSchema = z.strictObject({
  destination: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("link") }),
    z.strictObject({ kind: z.literal("email"), email }),
  ]),
  access: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("member"), role: z.enum(["viewer", "editor", "owner"]), commenter: z.boolean(),
    }),
    z.strictObject({
      kind: z.literal("guest"), role: z.enum(["viewer", "editor"]), commenter: z.boolean(),
      roots: z.array(id).min(1),
    }),
  ]),
  expiresAt: contextSchema.shape.now,
});

export type InvitationRequest = z.infer<typeof requestSchema>;
export type Session = Omit<PermissionContext, "now">;
type Ticket = InvitationRequest & { issuerId: string; digest: string; serial: number };
type AccessCommand = Exclude<PermissionCommand, { action: "changeRole" | "move" }>;

export type InvitationEvent = {
  action: "issue" | "accept" | "cancel" | "expire" | "remove" | "expire-guest" | "access";
  context: PermissionContext | null;
  now: number;
  generation: number;
  reason: PermissionAuditEvent["reason"] | "unavailable" | "existing" | "revoked";
  invitationId?: string;
  userId?: string;
  access?: InvitationRequest["access"];
  expiresAt?: number;
  permission?: PermissionAuditEvent;
};

function digest(secret: string) {
  return createHash("sha256").update(secret).digest("hex");
}

/** One server-side authority per workspace. Session and verified email come from Auth, never request JSON. */
export class MemoryInvitations {
  #index: PolicyIndex;
  readonly #pending = new Map<string, Ticket>();
  readonly #events: InvitationEvent[] = [];
  readonly #revokedThrough = new Map<string, number>();
  #serial = 0;

  static create(policy: PermissionPolicy, options: { enabled?: boolean; now?: () => number } = {}) {
    if (options.enabled !== true) return null;
    const index = indexPolicy(policySchema.parse(policy));
    if (!index) throw new Error("Invalid invitation policy");
    return new MemoryInvitations(index, options.now ?? Date.now);
  }

  private constructor(index: PolicyIndex, private readonly clock: () => number) {
    this.#index = index;
  }

  snapshot() {
    return structuredClone(this.#index.policy);
  }

  audit() {
    return structuredClone(this.#events);
  }

  #record(now: number, context: PermissionContext | null, event: Omit<InvitationEvent, "context" | "now" | "generation">) {
    this.#events.push({ ...event, now, context, generation: this.#index.policy.generation });
  }

  #advance(users: Principal[]) {
    const generation = this.#index.policy.generation + 1;
    if (!Number.isSafeInteger(generation)) throw new Error("Permission generation exhausted");
    const next = indexPolicy({ ...this.#index.policy, generation, users });
    if (!next) throw new Error("Invalid invitation policy");
    this.#index = next;
  }

  /** Run at deadlines even without traffic. Every operation also sweeps before checking the session. */
  expire() {
    const now = contextSchema.shape.now.parse(this.clock());
    for (const [invitationId, ticket] of this.#pending) {
      if (ticket.expiresAt > now) continue;
      this.#pending.delete(invitationId);
      this.#record(now, null, { action: "expire", invitationId, reason: "expired" });
    }
    const { users } = this.#index.policy;
    const expired = users.filter(user => user.kind === "guest" && user.expiresAt <= now);
    if (expired.length) {
      this.#advance(users.filter(user => user.kind !== "guest" || user.expiresAt > now));
      for (const { userId } of expired) {
        this.#revokedThrough.set(userId, this.#serial);
        this.#record(now, null, { action: "expire-guest", userId, reason: "expired" });
      }
    }
    return now;
  }

  #start(session: Session, ownerOnly = true) {
    const now = this.expire();
    const context = contextSchema.safeParse({ ...session, now }).data ?? null;
    const { policy, users } = this.#index;
    function check(): InvitationEvent["reason"] {
      if (!context) return "invalid";
      if (context.orgId !== policy.orgId || context.workspaceId !== policy.workspaceId) return "wrong-scope";
      if (context.generation !== policy.generation) return "stale";
      const actor = users.get(context.actorId);
      if (ownerOnly && (!actor?.deviceIds.includes(context.deviceId) || workspaceRights(actor)?.role !== "owner"))
        return "forbidden";
      return "allowed";
    }
    return { now, context, reason: check() };
  }

  issue(session: Session, request: InvitationRequest) {
    const { now, context, reason } = this.#start(session);
    const input = requestSchema.safeParse(request).data;
    if (!context || reason !== "allowed" || !input) {
      this.#record(now, context, { action: "issue", reason: reason === "allowed" ? "invalid" : reason });
      return null;
    }
    const { destination, access, expiresAt } = input;
    if (expiresAt <= now || (access.role === "owner" && destination.kind === "link")) {
      this.#record(now, context, { action: "issue", reason: "invalid" });
      return null;
    }
    if (access.kind === "guest") {
      const rights = pageRights(this.#index, this.#index.users.get(context.actorId)!);
      if (new Set(access.roots).size !== access.roots.length ||
          !access.roots.every(root => rights(root)?.role === "owner")) {
        this.#record(now, context, { action: "issue", reason: "forbidden" });
        return null;
      }
    }
    const invitationId = crypto.randomUUID();
    const token = nonce();
    this.#pending.set(invitationId, {
      ...input, issuerId: context.actorId, serial: ++this.#serial, digest: digest(token),
    });
    this.#record(now, context, { action: "issue", invitationId, access, expiresAt, reason: "allowed" });
    return { invitationId, destination: { ...destination }, fragment: "#invite=" + invitationId + "." + token };
  }

  cancel(session: Session, invitationId: string) {
    const { now, context, reason } = this.#start(session);
    if (reason !== "allowed" || !this.#pending.delete(invitationId)) {
      this.#record(now, context, { action: "cancel", reason: reason === "allowed" ? "unavailable" : reason });
      return false;
    }
    this.#record(now, context, { action: "cancel", invitationId, reason });
    return true;
  }

  accept(session: Session, fragment: string, verifiedEmail?: string) {
    const { now, context, reason } = this.#start(session, false);
    const match = typeof fragment === "string" && /^#invite=([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/.exec(fragment);
    const ticket = match && this.#pending.get(match[1]);
    if (!context || reason !== "allowed" || !ticket || digest(match[2]) !== ticket.digest) {
      this.#record(now, context, { action: "accept", reason: reason === "allowed" ? "unavailable" : reason });
      return false;
    }
    const invitationId = match[1];
    const { actorId: userId, deviceId } = context;
    const { access, destination, expiresAt } = ticket;
    const deny = (reason: InvitationEvent["reason"]) => {
      this.#record(now, context, { action: "accept", invitationId, reason });
      return false;
    };
    if (destination.kind === "email" && email.safeParse(verifiedEmail).data !== destination.email)
      return deny("forbidden");
    if (ticket.serial <= (this.#revokedThrough.get(userId) ?? 0)) return deny("revoked");
    if (!Number.isSafeInteger(this.#index.policy.generation + 1)) return deny("invalid");
    const prior = this.#index.users.get(userId);
    if (prior && (prior.kind !== "member" || prior.workspace || !prior.organization || access.kind !== "member"))
      return deny("existing");

    const identity = { userId, deviceIds: [deviceId] };
    const grant = { role: access.role, commenter: access.commenter };
    const user: Principal = access.kind === "guest"
      ? { ...identity, ...access, acceptedAt: now, expiresAt }
      : { ...identity, kind: "member", organization: prior?.organization ?? grant, workspace: grant };
    this.#advance([...this.#index.policy.users.filter(row => row !== prior), user]);
    this.#pending.delete(invitationId);
    this.#record(now, context, { action: "accept", invitationId, access, userId, reason });
    return true;
  }

  remove(session: Session, userId: string) {
    const { now, context, reason } = this.#start(session);
    const target = this.#index.users.get(userId);
    if (!context || reason !== "allowed" || !target || (target.kind === "member" && !target.workspace)) {
      this.#record(now, context, { action: "remove", reason: reason === "allowed" ? "unavailable" : reason });
      return false;
    }
    let permission: PermissionAuditEvent | undefined;
    if (target.kind === "member") {
      const result = decidePermission(this.#index.policy, context,
        { action: "changeRole", scope: "workspace", userId, grant: null }, { enabled: true });
      permission = result.audit;
      if (!result.next) {
        this.#record(now, context, { action: "remove", userId, permission, reason: permission.reason });
        return false;
      }
      if (!result.next.users.some(user => user.deviceIds.length && workspaceRights(user)?.role === "owner")) {
        this.#record(now, context, { action: "remove", userId, reason: "last-owner" });
        return false;
      }
      this.#advance(result.next.users.map(user => user.userId === userId ? { ...user, deviceIds: [] } : user));
    } else {
      this.#advance(this.#index.policy.users.filter(user => user !== target));
    }
    // Old bearer links cannot readmit the removed user, even within the same millisecond.
    this.#revokedThrough.set(userId, this.#serial);
    for (const [invitationId, ticket] of this.#pending) {
      if (ticket.issuerId !== userId) continue;
      this.#pending.delete(invitationId);
      this.#record(now, context, { action: "cancel", invitationId, reason: "revoked" });
    }
    this.#record(now, context, { action: "remove", userId, permission, reason });
    return true;
  }

  authorize(session: Session, command: AccessCommand) {
    const now = this.expire();
    const { allowed, audit } = decidePermission(this.#index.policy, { ...session, now }, command, { enabled: true });
    if (audit.command?.action === "changeRole" || audit.command?.action === "move") {
      this.#record(now, audit.context, { action: "access", reason: "invalid" });
      return false;
    }
    this.#record(now, audit.context, { action: "access", permission: audit, reason: audit.reason });
    return allowed;
  }
}
