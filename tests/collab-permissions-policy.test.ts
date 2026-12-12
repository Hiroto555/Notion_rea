import { describe, expect, it } from "vitest";
import {
  decidePermission, type Grant, type PermissionCommand, type PermissionContext, type PermissionPolicy,
} from "../src/collaboration/permissions";

const enabled = { enabled: true };
const owner: Grant = { role: "owner", commenter: true };
const context: PermissionContext = {
  orgId: "org", workspaceId: "workspace", generation: 3, deviceId: "phone", actorId: "alice", now: 100,
};
const read: PermissionCommand = { action: "read", surface: "page", pageIds: ["leaf"] };
const comment: PermissionCommand = { action: "comment", pageId: "leaf" };
const edit: PermissionCommand = { action: "edit", pageId: "leaf" };
const manage: PermissionCommand = { action: "manage", pageId: "leaf" };

function snapshot(): PermissionPolicy {
  return {
    orgId: "org", workspaceId: "workspace", generation: 3,
    users: [
      { kind: "member", userId: "admin", deviceIds: ["desktop"], organization: owner, workspace: owner },
      { kind: "member", userId: "alice", deviceIds: ["phone"], organization: owner, workspace: owner },
      {
        kind: "guest", userId: "guest", deviceIds: ["tablet"], roots: ["shared"],
        role: "editor", commenter: true, acceptedAt: 100, expiresAt: 200,
      },
    ],
    pages: [
      { id: "leaf", parentId: "shared", limits: [] },
      { id: "root", parentId: null, limits: [] },
      { id: "shared", parentId: "root", limits: [] },
      { id: "sibling", parentId: "root", limits: [] },
    ],
  };
}

const guest = { ...context, actorId: "guest", deviceId: "tablet" };

describe("shared permission boundary", () => {
  it("requires server opt-in even for an owner, with a denial event", () => {
    expect(decidePermission(snapshot(), context, read)).toEqual({
      allowed: false, audit: { context, command: read, reason: "disabled", decision: "deny" },
    });
  });

  it.each([
    [{ actorId: "missing" }, "forbidden"], [{ deviceId: "desktop" }, "forbidden"],
    [{ orgId: "elsewhere" }, "wrong-scope"], [{ workspaceId: "elsewhere" }, "wrong-scope"],
    [{ generation: 2 }, "stale"], [{ generation: 4 }, "stale"],
    [{ now: NaN }, "invalid"], [{ now: -1 }, "invalid"], [{ deviceId: "" }, "invalid"],
  ] as const)("rejects mismatched or invalid context %j", (patch, reason) => {
    const result = decidePermission(snapshot(), { ...context, ...patch }, read, enabled);
    expect(result).toMatchObject({ allowed: false, audit: { decision: "deny", reason } });
  });

  it("denies unknown, empty and mixed read sets and users without both memberships", () => {
    const policy = snapshot();
    for (const pageIds of [[], ["unknown"], ["leaf", "missing"]])
      expect(decidePermission(policy, context, { ...read, pageIds }, enabled).allowed).toBe(false);
    const member = policy.users[1];
    if (member.kind !== "member") throw new Error();
    member.workspace = null;
    expect(decidePermission(policy, context, read, enabled).allowed).toBe(false);
    member.organization = null;
    expect(decidePermission(policy, context, read, enabled).allowed).toBe(false);
    member.workspace = owner;
    expect(decidePermission(policy, context, read, enabled).audit.reason).toBe("invalid");
  });

  it("rejects ambiguous trees, duplicate principals/ACLs, invalid roles and dangling shares", () => {
    const mutations: ((policy: PermissionPolicy) => void)[] = [
      p => p.users.push(p.users[0]),
      p => p.pages.push(p.pages[0]),
      p => { p.pages[1].parentId = "leaf"; },
      p => { p.pages[3].parentId = "missing"; },
      p => p.pages[0].limits.push(...[1, 2].map(() => ({ ...owner, userId: null }))),
      p => Object.assign(p.users[1], { workspace: { role: "commenter", commenter: false } }),
      p => Object.assign(p.users[2], { roots: ["unknown"] }),
      p => Object.assign(p.users[2], { role: "owner" }),
    ];
    for (const mutate of mutations) {
      const policy = snapshot();
      mutate(policy);
      expect(decidePermission(policy, context, read, enabled).audit.reason).toBe("invalid");
    }
  });

  it("intersects every combination of roles and denial at organization, workspace, ancestor and leaf", () => {
    const roles = ["viewer", "editor", "owner"] as const;
    const limits = [null, ...roles] as const;
    for (const org of roles) for (const workspace of roles)
      for (const ancestor of limits) for (const leaf of limits) {
        const policy = snapshot();
        Object.assign(policy.users[1], {
          organization: { role: org, commenter: true }, workspace: { role: workspace, commenter: true },
        });
        policy.pages[1].limits.push({ userId: null, role: ancestor, commenter: true });
        policy.pages[0].limits.push({ userId: "alice", role: leaf, commenter: true });
        const rank = Math.min(...[org, workspace, ancestor, leaf].map(role => limits.indexOf(role)));
        const allowed = [read, comment, edit, manage].map(c => decidePermission(policy, context, c, enabled).allowed);
        expect(allowed, JSON.stringify({ org, workspace, ancestor, leaf }))
          .toEqual([rank >= 1, rank >= 1, rank >= 2, rank >= 3]);
      }
  });

  it("never infers commenter from role or promotes a commenter to editor", () => {
    for (const level of ["organization", "workspace", "ancestor", "leaf"]) {
      const policy = snapshot();
      policy.pages[0].limits.push({ userId: "alice", role: "owner", commenter: level !== "leaf" });
      if (level === "ancestor") policy.pages[1].limits.push({ ...owner, userId: null, commenter: false });
      if (level === "organization" || level === "workspace")
        Object.assign(policy.users[1], { [level]: { ...owner, commenter: false } });
      expect(decidePermission(policy, context, comment, enabled).allowed).toBe(false);
      expect(decidePermission(policy, context, edit, enabled).allowed).toBe(true);
    }
    const policy = snapshot();
    policy.pages[2].limits.push({ userId: "alice", role: "viewer", commenter: true });
    expect(decidePermission(policy, context, comment, enabled).allowed).toBe(true);
    expect(decidePermission(policy, context, edit, enabled).allowed).toBe(false);
    for (const invalid of [{ ...comment, bodyEdit: "private" }, { action: "unknown" }, { action: "constructor" }]) {
      const result = decidePermission(policy, context, invalid as PermissionCommand, enabled);
      expect(result.audit).toEqual({ context, decision: "deny", reason: "invalid", command: null });
    }
  });

  it("intersects personal and global limits, including above a guest root", () => {
    const policy = snapshot();
    policy.pages[1].limits.push(
      { userId: "guest", role: "viewer", commenter: true },
      { userId: null, role: "editor", commenter: false },
    );
    policy.pages[2].limits.push({ ...owner, userId: "guest" });
    expect(decidePermission(policy, guest, read, enabled).allowed).toBe(true);
    expect(decidePermission(policy, guest, edit, enabled).allowed).toBe(false);
    expect(decidePermission(policy, context, edit, enabled).allowed).toBe(true);
    expect(decidePermission(policy, guest, comment, enabled).allowed).toBe(false);
    policy.pages[1].limits[0].role = null;
    expect(decidePermission(policy, guest, read, enabled).allowed).toBe(false);
    expect(decidePermission(policy, context, read, enabled).allowed).toBe(true);
  });

  it.each(["page", "search", "title", "count", "backlink", "rollup", "attachment", "version", "cursor", "event"] as const)(
    "checks every contributing page for %s, including after revocation", surface => {
      const policy = snapshot();
      const check = (...pageIds: string[]) => decidePermission(policy, guest, { action: "read", surface, pageIds }, enabled);
      expect(check("shared", "leaf").allowed).toBe(true);
      for (const id of ["root", "sibling", "missing"]) {
        expect(check(id).allowed).toBe(false);
        expect(check("leaf", id).allowed).toBe(false);
      }
      policy.pages[0].limits.push({ userId: null, role: null, commenter: true });
      expect(check("shared").allowed).toBe(true);
      expect(check("shared", "leaf").allowed).toBe(false);
      policy.users[2].deviceIds = [];
      expect(check("shared").allowed).toBe(false);
    },
  );

  it("limits guests to explicit roots and rejects unaccepted or expired access at the exact boundaries", () => {
    const policy = snapshot();
    const check = (now: number) => decidePermission(policy, { ...guest, now }, edit, enabled).audit.reason;
    expect([99, 100, 199, 200, 201].map(check)).toEqual(["not-accepted", "allowed", "allowed", "expired", "expired"]);
    expect(decidePermission(policy, guest, manage, enabled).allowed).toBe(false);
    Object.assign(policy.users[2], { roots: ["shared", "sibling"] });
    expect(decidePermission(policy, guest, { ...read, pageIds: ["leaf", "sibling"] }, enabled).allowed).toBe(true);
    Object.assign(policy.users[2], { acceptedAt: null });
    expect(check(100)).toBe("not-accepted");
  });

  it("walks deep untrusted hierarchies iteratively", () => {
    const policy = snapshot();
    for (let i = 0; i < 12000; i++) policy.pages.push({ id: String(i), parentId: i ? String(i - 1) : "leaf", limits: [] });
    const deep = { ...read, pageIds: ["11999"] };
    expect(decidePermission(policy, guest, deep, enabled).allowed).toBe(true);
    policy.pages[1].parentId = "11999";
    expect(decidePermission(policy, guest, deep, enabled).allowed).toBe(false);
  });
});
