import { describe, expect, it } from "vitest";
import {
  decidePermission, type Grant, type PermissionCommand, type PermissionContext, type PermissionPolicy,
} from "../src/collaboration/permissions";

const owner: Grant = { role: "owner", commenter: false };
const editor: Grant = { role: "editor", commenter: true };
const context: PermissionContext = {
  orgId: "org", workspaceId: "ws", generation: 1, actorId: "admin", deviceId: "desktop", now: 5,
};
const writer = { ...context, actorId: "writer", deviceId: "mobile" };
const move: PermissionCommand = { action: "move", pageId: "branch", parentId: "new" };
const roleChange: PermissionCommand = { action: "changeRole", scope: "workspace", userId: "admin", grant: null };

function snapshot(): PermissionPolicy {
  return {
    orgId: "org", workspaceId: "ws", generation: 1,
    users: [
      { kind: "member", userId: "admin", deviceIds: ["desktop"], organization: owner, workspace: owner },
      { kind: "member", userId: "writer", deviceIds: ["mobile"], organization: editor, workspace: editor },
    ],
    pages: [
      { id: "old", parentId: null, limits: [] },
      { id: "new", parentId: null, limits: [] },
      { id: "branch", parentId: "old", limits: [] },
      { id: "child", parentId: "branch", limits: [] },
      { id: "leaf", parentId: "child", limits: [] },
    ],
  };
}

function decide(policy: PermissionPolicy, command: PermissionCommand, auth = context) {
  return decidePermission(policy, auth, command, { enabled: true });
}

describe("role changes and audit", () => {
  it.each(["organization", "workspace"] as const)("guards the last %s owner against removal and demotion", scope => {
    const policy = snapshot();
    for (const grant of [null, editor, { ...editor, role: "viewer" } as const]) {
      const command = { ...roleChange, scope, grant };
      expect(decide(policy, command)).toEqual({
        allowed: false, audit: { command, context, decision: "deny", reason: "last-owner" },
      });
    }
    expect(policy).toEqual(snapshot());
  });

  it("counts effective workspace owners, not raw grants or organization owners alone", () => {
    const policy = snapshot();
    Object.assign(policy.users[1], { workspace: owner });
    expect(decide(policy, roleChange).audit.reason).toBe("last-owner");
    Object.assign(policy.users[1], { organization: owner, workspace: null });
    expect(decide(policy, { ...roleChange, scope: "organization" }).audit.reason).toBe("last-owner");
  });

  it("records a handoff and rejects a racing update or any old-generation access", () => {
    const policy = snapshot();
    Object.assign(policy.users[1], { organization: owner });
    const promotion = { ...roleChange, userId: "writer", grant: { ...owner } };
    const result = decide(policy, promotion);
    expect(result.audit).toEqual({
      context, command: promotion, decision: "allow", reason: "allowed",
      before: { organization: owner, workspace: editor },
      after: { organization: owner, workspace: owner },
    });
    const next = result.next!;
    expect(next.generation).toBe(2);
    expect(decide(next, roleChange).audit.reason).toBe("stale");
    expect(decide(next, { action: "read", surface: "attachment", pageIds: ["leaf"] }, writer).audit.reason).toBe("stale");
    expect(decide(next, { action: "edit", pageId: "leaf" }, writer).audit.reason).toBe("stale");

    const removal = decide(next, { ...roleChange, scope: "organization" }, { ...context, generation: 2 });
    expect(removal.next?.users[0]).toMatchObject({ organization: null, workspace: null });
    expect(decide(removal.next!, roleChange, { ...context, generation: 3 }).allowed).toBe(false);
    expect(decide(removal.next!, { ...roleChange, userId: "writer" }, { ...writer, generation: 3 }).audit.reason)
      .toBe("last-owner");
    promotion.grant.role = "viewer";
    expect(result.audit.command).toMatchObject({ grant: owner });
    expect(policy.users[1]).toMatchObject({ workspace: editor });
  });

  it("records both grants when organization removal also revokes workspace commenting and editing", () => {
    const policy = snapshot();
    Object.assign(policy.users[1], { organization: owner });
    const command = { ...roleChange, scope: "organization", userId: "writer" } as const;
    const result = decide(policy, command);
    expect(result.audit).toEqual({
      context, command, decision: "allow", reason: "allowed",
      before: { organization: owner, workspace: editor },
      after: { organization: null, workspace: null },
    });
    expect(result.next?.users[1]).toMatchObject({ organization: null, workspace: null });
  });

  it("denies self-promotion, missing users, guests and generation overflow", () => {
    const policy = snapshot();
    const promote = { ...roleChange, userId: "writer", grant: owner };
    expect(decide(policy, promote, writer).allowed).toBe(false);
    expect(decide(policy, { ...promote, userId: "missing" }).allowed).toBe(false);
    policy.users.push({
      kind: "guest", userId: "guest", deviceIds: ["guest"], role: "editor", commenter: true,
      roots: ["old"], expiresAt: 10, acceptedAt: 0,
    });
    expect(decide(policy, { ...promote, userId: "guest" }).allowed).toBe(false);
    policy.generation = Number.MAX_SAFE_INTEGER;
    expect(decide(policy, promote, { ...context, generation: policy.generation }).audit.reason).toBe("invalid");
  });

  it.each(["restore", "publish"] as const)("audits owner-only %s attempts, including a page-level downgrade", action => {
    const policy = snapshot();
    const command = { action, pageId: "leaf", versionId: "v2" };
    expect(decide(policy, command)).toEqual({
      allowed: true, audit: { context, command, decision: "allow", reason: "allowed" },
    });
    expect(decide(policy, command, writer).audit).toEqual({ context: writer, command, decision: "deny", reason: "forbidden" });
    policy.pages[0].limits.push({ userId: null, ...editor });
    expect(decide(policy, command).audit.decision).toBe("deny");
    expect(decide(policy, { ...command, versionId: "" }).audit.reason).toBe("invalid");
  });
});

describe("move preflight", () => {
  it("plans a safe subtree move without mutating the source, including to the workspace root", () => {
    const policy = snapshot();
    for (const parentId of ["new", null]) {
      const command = { ...move, parentId };
      const result = decide(policy, command, writer);
      expect(result.audit).toEqual({
        context: writer, command, decision: "allow", reason: "allowed", changes: { gained: 0, lost: 0, modified: 0 },
      });
      expect(result.next?.pages.map(page => page.parentId)).toEqual([null, null, parentId, "branch", "child"]);
      expect(result.next?.generation).toBe(2);
      expect(policy).toEqual(snapshot());
    }
  });

  it.each(["old", "new", "branch", "child", "leaf"])("requires edit access to %s", id => {
    const policy = snapshot();
    policy.pages.find(page => page.id === id)!.limits.push({ userId: "writer", role: "viewer", commenter: true });
    expect(decide(policy, move, writer).audit.reason).toBe("forbidden");
  });

  it("rejects missing pages and self/descendant destinations", () => {
    const policy = snapshot();
    expect(decide(policy, { ...move, pageId: "missing" }).allowed).toBe(false);
    expect(decide(policy, { ...move, parentId: "missing" }).allowed).toBe(false);
    for (const parentId of ["branch", "leaf"])
      expect(decide(policy, { ...move, parentId }).audit.reason).toBe("invalid-move");
  });

  it("blocks silent gains and losses for unconnected members and pending guests", () => {
    const policy = snapshot();
    policy.users[1].deviceIds = [];
    policy.pages[0].limits.push({ userId: "writer", role: null, commenter: false });
    policy.users.push({
      kind: "guest", userId: "guest", deviceIds: [], role: "viewer", commenter: false,
      roots: ["old"], expiresAt: 10, acceptedAt: null,
    });
    policy.pages[4].limits.push({ userId: null, role: null, commenter: false });
    // An absolute denial also blocks the actor, so don't expose audience changes.
    expect(decide(policy, move).audit.changes).toBeUndefined();
    policy.pages[4].limits[0].userId = "writer";
    expect(decide(policy, move)).toEqual({
      allowed: false,
      audit: { context, command: move, decision: "deny", reason: "access-change", changes: { gained: 2, lost: 3, modified: 0 } },
    });
  });

  it("checks descendants even when the moving page stays invisible to a guest", () => {
    const policy = snapshot();
    policy.users.push({
      kind: "guest", userId: "guest", deviceIds: ["guest"], role: "editor", commenter: true,
      roots: ["child"], expiresAt: 10, acceptedAt: 0,
    });
    policy.pages[0].limits.push({ userId: "guest", role: null, commenter: false });
    expect(decide(policy, move).audit.changes).toEqual({ gained: 2, lost: 0, modified: 0 });
    expect(decide(policy, move, { ...context, now: 10 }).allowed).toBe(true);
  });

  it("cannot smuggle an edit or commenter change through a move with identical readership", () => {
    for (const limit of [{ ...editor, role: "viewer" } as const, { ...editor, commenter: false }]) {
      const policy = snapshot();
      policy.pages[1].limits.push({ userId: "writer", ...limit });
      const result = decide(policy, move);
      expect(result.allowed).toBe(false);
      expect(result.next).toBeUndefined();
      expect(result.audit.changes).toEqual({ gained: 0, lost: 0, modified: 3 });
    }
  });
});
