import {
  commandSchema, contextSchema, policySchema,
  type PermissionCommand, type PermissionContext, type PermissionPolicy,
} from "./contract";
import { canEdit, indexPolicy, pageRights, type PolicyIndex } from "./policy";
import { changeRole, preflightMove, type Outcome } from "./changes";

export type { Grant, PermissionCommand, PermissionContext, PermissionPolicy } from "./contract";

export type PermissionAuditEvent = Omit<Outcome, "next"> & {
  context: PermissionContext | null;
  command: PermissionCommand | null;
  decision: "allow" | "deny";
};

export type PermissionDecision = {
  allowed: boolean;
  audit: PermissionAuditEvent;
  next?: PermissionPolicy;
};

function evaluate(index: PolicyIndex, context: PermissionContext, command: PermissionCommand): Outcome {
  const { policy, users } = index;
  if (context.orgId !== policy.orgId || context.workspaceId !== policy.workspaceId)
    return { reason: "wrong-scope" };
  if (context.generation !== policy.generation) return { reason: "stale" };
  const actor = users.get(context.actorId);
  if (!actor?.deviceIds.includes(context.deviceId)) return { reason: "forbidden" };
  if (actor.kind === "guest") {
    if (context.now >= actor.expiresAt) return { reason: "expired" };
    if (actor.acceptedAt === null || context.now < actor.acceptedAt) return { reason: "not-accepted" };
  }

  if (command.action === "move" || command.action === "changeRole") {
    if (!Number.isSafeInteger(policy.generation + 1)) return { reason: "invalid" };
    return command.action === "move"
      ? preflightMove(index, actor, command, context.now)
      : changeRole(index, actor, command);
  }

  const rights = pageRights(index, actor);
  let allowed: boolean;
  if (command.action === "read") {
    allowed = command.pageIds.every(id => rights(id) !== null);
  } else {
    const grant = rights(command.pageId);
    switch (command.action) {
      case "comment": allowed = grant?.commenter === true; break;
      case "edit": allowed = canEdit(grant); break;
      case "manage":
      case "restore":
      case "publish": allowed = grant?.role === "owner"; break;
    }
  }
  return { reason: allowed ? "allowed" : "forbidden" };
}

/** Server-side, single-snapshot decision. Never send the audit or next policy to the caller. */
export function decidePermission(
  policy: PermissionPolicy,
  context: PermissionContext,
  command: PermissionCommand,
  options: { enabled?: boolean } = {},
): PermissionDecision {
  const auth = contextSchema.safeParse(context).data;
  const operation = commandSchema.safeParse(command).data;
  let outcome: Outcome = { reason: "disabled" };
  if (options.enabled === true) {
    const snapshot = policySchema.safeParse(policy).data;
    const index = snapshot && indexPolicy(snapshot);
    outcome = index && auth && operation ? evaluate(index, auth, operation) : { reason: "invalid" };
  }

  const { next, ...details } = outcome;
  const allowed = details.reason === "allowed";
  return {
    allowed,
    audit: {
      context: auth ?? null, command: operation ?? null,
      decision: allowed ? "allow" : "deny", ...details,
    },
    ...(next && { next }),
  };
}
