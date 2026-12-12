import type { Grant, PermissionCommand, PermissionPolicy, Principal } from "./contract";
import { canEdit, hasOwners, indexPolicy, pageRights, workspaceRights, type PolicyIndex } from "./policy";

type Grants = { organization: Grant | null; workspace: Grant | null };

function auditGrants({ organization, workspace }: Grants): Grants {
  return { organization: organization && { ...organization }, workspace: workspace && { ...workspace } };
}

export type Outcome = {
  reason: "allowed" | "disabled" | "invalid" | "wrong-scope" | "stale" | "forbidden"
    | "not-accepted" | "expired" | "last-owner" | "invalid-move" | "access-change";
  before?: Grants;
  after?: Grants;
  changes?: { gained: number; lost: number; modified: number };
  next?: PermissionPolicy;
};

export function changeRole(
  { policy, users }: PolicyIndex,
  actor: Principal,
  command: Extract<PermissionCommand, { action: "changeRole" }>,
): Outcome {
  if (workspaceRights(actor)?.role !== "owner") return { reason: "forbidden" };
  const target = users.get(command.userId);
  if (target?.kind !== "member" || (command.scope === "workspace" && !target.organization))
    return { reason: "forbidden" };

  const updated = { ...target, [command.scope]: command.grant && { ...command.grant } };
  if (!updated.organization) updated.workspace = null;
  const nextUsers = policy.users.map(user => user === target ? updated : user);
  if (!hasOwners(nextUsers)) return { reason: "last-owner" };
  return {
    reason: "allowed", before: auditGrants(target), after: auditGrants(updated),
    next: { ...policy, users: nextUsers, generation: policy.generation + 1 },
  };
}

export function preflightMove(
  index: PolicyIndex,
  actor: Principal,
  command: Extract<PermissionCommand, { action: "move" }>,
  now: number,
): Outcome {
  const { policy, pages, children } = index;
  const source = pages.get(command.pageId);
  const rights = pageRights(index, actor);
  if (!source || !canEdit(rights(source.parentId)) || !canEdit(rights(command.parentId)))
    return { reason: "forbidden" };

  const subtree = [source];
  for (const page of subtree) {
    if (!canEdit(rights(page.id))) return { reason: "forbidden" };
    if (page.id === command.parentId) return { reason: "invalid-move" };
    for (const child of children.get(page.id) ?? []) subtree.push(child);
  }

  const next = {
    ...policy, generation: policy.generation + 1,
    pages: policy.pages.map(page => page === source ? { ...page, parentId: command.parentId } : page),
  };
  const moved = indexPolicy(next);
  if (!moved) return { reason: "invalid-move" };

  // Include pending invites and users without connected devices. Changes apply
  // to the whole subtree, not just the actor or the top-level page.
  const changes = { gained: 0, lost: 0, modified: 0 };
  for (const user of policy.users) {
    if (user.kind === "guest" && now >= user.expiresAt) continue;
    const before = pageRights(index, user);
    const after = pageRights(moved, user);
    for (const page of subtree) {
      const from = before(page.id);
      const to = after(page.id);
      if (!from && to) changes.gained++;
      else if (from && !to) changes.lost++;
      else if (from?.role !== to?.role || from?.commenter !== to?.commenter) changes.modified++;
    }
  }
  if (changes.gained || changes.lost || changes.modified) return { reason: "access-change", changes };
  return { reason: "allowed", changes, next };
}
