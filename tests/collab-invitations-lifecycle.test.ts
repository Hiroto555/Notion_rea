import { describe, expect, it } from "vitest";
import { MemoryInvitations, type InvitationRequest, type Session } from "../src/collaboration/invitations";
import type { PermissionPolicy } from "../src/collaboration/permissions";

const owner = { role: "owner", commenter: true } as const;
const link: InvitationRequest = {
  destination: { kind: "link" }, access: { kind: "member", role: "editor", commenter: false }, expiresAt: 100,
};
const guest: InvitationRequest = {
  ...link, access: { kind: "guest", role: "viewer", commenter: true, roots: ["branch"] },
};
const mail: InvitationRequest = { ...link, destination: { kind: "email", email: " Alice@example.org " } };
const read = { action: "read", surface: "attachment", pageIds: ["leaf"] } as const;
const edit = { action: "edit", pageId: "leaf" } as const;
const comment = { action: "comment", pageId: "leaf" } as const;

function policy(): PermissionPolicy {
  return {
    orgId: "org", workspaceId: "ws", generation: 1,
    users: [{ kind: "member", userId: "admin", deviceIds: ["desktop"], organization: owner, workspace: owner }],
    pages: [
      { id: "root", parentId: null, limits: [] },
      { id: "branch", parentId: "root", limits: [] },
      { id: "leaf", parentId: "branch", limits: [] },
      { id: "hidden", parentId: "branch", limits: [{ userId: null, role: null, commenter: false }] },
    ],
  };
}

function setup(input = policy()) {
  const clock = { now: 1 };
  const engine = MemoryInvitations.create(input, { enabled: true, now: () => clock.now })!;
  const session = (actorId = "admin", deviceId = "desktop"): Session => ({
    orgId: "org", workspaceId: "ws", generation: engine.snapshot().generation, actorId, deviceId,
  });
  const issue = (request = link) => engine.issue(session(), request)!;
  const canRead = (who: Session, ...pageIds: string[]) => engine.authorize(who, { ...read, pageIds });
  return { engine, session, issue, canRead, clock };
}

describe("single-use invitation delivery", () => {
  it("defaults off, rejects ambiguous policies and detaches the authority from its input and outputs", () => {
    expect(MemoryInvitations.create(policy())).toBeNull();
    expect(() => setup({ ...policy(), users: [] })).toThrow();
    const input = policy();
    const { engine, session, issue } = setup(input);
    input.users.length = 0;
    engine.snapshot().users.length = 0;
    const request = structuredClone(mail);
    const delivery = issue(request);
    Object.assign(delivery.destination, { email: "bob@example.org" });
    request.access.role = "owner";
    expect(engine.accept(session("bob"), delivery.fragment, "bob@example.org")).toBe(false);
    expect(engine.accept(session("alice"), delivery.fragment, "alice@example.org")).toBe(true);
    expect(engine.snapshot().users[1]).toMatchObject({ workspace: { role: "editor" } });
  });

  it("only owners on current, verified devices may issue or cancel", () => {
    const { engine, session, issue } = setup();
    const { invitationId, fragment } = issue();
    for (const override of [
      { orgId: "other" }, { workspaceId: "elsewhere" }, { generation: 0 }, { deviceId: "other" }, { actorId: "a" },
    ]) {
      const unauthorized = { ...session(), ...override };
      expect(engine.issue(unauthorized, link)).toBeNull();
      expect(engine.cancel(unauthorized, invitationId)).toBe(false);
    }
    expect(engine.accept(session("a"), fragment)).toBe(true);
    expect(engine.issue(session("a"), link)).toBeNull();
    expect(engine.remove(session("a"), "admin")).toBe(false);
  });

  it.each([link, mail])("requires an intact, current, unspent fragment ($destination.kind)", request => {
    const { engine, issue, session, clock } = setup();
    const { invitationId, fragment } = issue(request);
    const alice = session("alice", "mac");
    const accept = (who = alice, token = fragment) => engine.accept(who, token, "ALICE@example.org");
    expect(accept(alice, fragment + "x")).toBe(false);
    expect(accept(alice, fragment.slice(0, -43) + "A".repeat(43))).toBe(false);
    expect(accept({ ...alice, generation: 0 })).toBe(false);
    expect(accept({ ...alice, workspaceId: "other" })).toBe(false);
    expect(accept({ ...alice, orgId: "other" })).toBe(false);
    expect(accept(session())).toBe(false);
    if (request.destination.kind === "email") {
      expect(engine.accept(alice, fragment)).toBe(false);
      expect(engine.accept(alice, fragment, "not-alice@example.org")).toBe(false);
    }
    clock.now = 99;
    expect(accept()).toBe(true);
    expect(accept(session("someone-else"))).toBe(false);
    expect(engine.cancel(session(), invitationId)).toBe(false);
    expect(engine.authorize(alice, edit)).toBe(false);
    expect(engine.authorize(session("alice", "other"), edit)).toBe(false);
    clock.now = 100;
    expect(engine.authorize(session("alice", "mac"), edit)).toBe(true);
    expect(engine.authorize(session("alice", "mac"), comment)).toBe(false);
    const audit = engine.audit();
    expect(audit.filter(e => e.action === "accept" && e.reason === "allowed")).toEqual([
      expect.objectContaining({ invitationId, userId: "alice", generation: 2, access: request.access }),
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/@|#invite|digest/);
    expect(JSON.stringify(audit)).not.toContain(fragment.slice(-43));
    audit[0].reason = "stale";
    expect(engine.audit()[0].reason).toBe("allowed");
  });

  it.each([link, mail])("cancellation and expiry are terminal at the deadline ($destination.kind)", request => {
    const { engine, session, issue, clock } = setup();
    const cancelled = issue(request), expired = issue(request);
    expect(engine.cancel(session(), cancelled.invitationId)).toBe(true);
    expect(engine.cancel(session(), cancelled.invitationId)).toBe(false);
    expect(engine.accept(session("alice"), cancelled.fragment, "alice@example.org")).toBe(false);
    clock.now = 100;
    expect(engine.accept(session("alice"), expired.fragment, "alice@example.org")).toBe(false);
    expect(engine.issue(session(), request)).toBeNull();
    engine.expire();
    expect(engine.audit().filter(e => e.action === "expire")).toHaveLength(1);
    expect(engine.snapshot()).toEqual(policy());
  });

  it("rejects invalid grants, roots, destinations and deadlines", () => {
    const { engine, session } = setup();
    for (const override of [
      { access: { kind: "member", ...owner } },
      ...[[], ["unknown"], ["hidden"], ["leaf", "leaf"]].map(roots => ({ access: { ...guest.access, roots } })),
      { access: { ...guest.access, role: "owner" } }, { access: { ...link.access, extra: true } },
      { destination: { kind: "email", email: "invalid" } }, { expiresAt: NaN }, { expiresAt: 1 },
    ]) expect(engine.issue(session(), { ...link, ...override } as InvitationRequest)).toBeNull();
    expect(engine.snapshot()).toEqual(policy());
  });
});

describe("live access and revocation", () => {
  it("applies roots, inherited limits, commenter and guest expiry to every delivery", () => {
    const { engine, session, issue, canRead, clock } = setup();
    const ticket = issue(guest);
    expect(canRead(session("a"), "leaf")).toBe(false);
    expect(engine.accept(session("a"), ticket.fragment)).toBe(true);
    const active = session("a");
    expect(canRead(active, "branch", "leaf")).toBe(true);
    expect(canRead(active, "root", "leaf")).toBe(false);
    expect(canRead(active, "hidden")).toBe(false);
    expect(engine.authorize(active, edit)).toBe(false);
    expect(engine.authorize(active, comment)).toBe(true);
    const older = issue({ ...link, expiresAt: 200 });
    clock.now = 100;
    expect(canRead(active, "leaf")).toBe(false);
    expect(engine.snapshot().generation).toBe(3);
    expect(canRead(session("a"), "leaf")).toBe(false);
    expect(engine.accept(session("a"), older.fragment)).toBe(false);
    expect(engine.audit()).toContainEqual(expect.objectContaining({ action: "expire-guest", userId: "a" }));
  });

  it.each([link, guest])("revokes $access.kind immediately without letting older invites restore access", request => {
    const { engine, session, issue, canRead } = setup();
    const first = issue(request);
    expect(engine.accept(session("a"), first.fragment)).toBe(true);
    const second = issue(request);
    const old = session("a");
    expect(canRead(old, "leaf")).toBe(true);
    expect(engine.remove(session(), "a")).toBe(true);
    expect(engine.remove(session(), "a")).toBe(false);
    expect(canRead(old, "leaf")).toBe(false);
    for (const surface of ["page", "attachment", "version", "cursor", "event", "search"] as const)
      expect(engine.authorize(session("a"), { action: "read", surface, pageIds: ["leaf"] })).toBe(false);
    expect(engine.authorize(session("a"), edit)).toBe(false);
    expect(engine.accept(session("a"), second.fragment)).toBe(false);
    expect(engine.accept(session("b"), second.fragment)).toBe(true);
    expect(engine.accept(session("a", "phone"), issue(request).fragment)).toBe(true);
    expect(canRead(session("a"), "leaf")).toBe(false);
    expect(canRead(session("a", "phone"), "leaf")).toBe(true);
  });

  it("keeps the organization ceiling on an existing member and never overwrites a live grant", () => {
    const input = policy();
    input.users.push({
      kind: "member", userId: "a", deviceIds: ["old"], organization: { role: "viewer", commenter: false }, workspace: null,
    });
    const { engine, session, issue, canRead } = setup(input);
    expect(engine.accept(session("a"), issue().fragment)).toBe(true);
    expect(canRead(session("a"), "leaf")).toBe(true);
    expect(engine.authorize(session("a"), edit)).toBe(false);
    expect(engine.accept(session("a"), issue(guest).fragment)).toBe(false);
    expect(engine.snapshot().generation).toBe(2);
  });

  it("does not let the sole owner with a registered device leave a device-less owner in charge", () => {
    const input = policy();
    input.users.push({ kind: "member", userId: "backup", organization: owner, workspace: owner, deviceIds: [] });
    const { engine, session, issue } = setup(input);
    expect(engine.remove(session(), "admin")).toBe(false);
    expect(engine.audit().at(-1)).toMatchObject({ action: "remove", reason: "last-owner" });
    expect(engine.snapshot()).toEqual(input);
    expect(issue()).not.toBeNull();
  });

  it("requires a verified owner handoff, invalidates the former issuer and protects the last owner", () => {
    const { engine, session, issue, canRead } = setup();
    expect(engine.remove(session(), "admin")).toBe(false);
    expect(engine.audit().at(-1)).toMatchObject({ reason: "last-owner", permission: { decision: "deny" } });
    const outstanding = issue();
    const transfer = issue({ ...mail, access: { kind: "member", ...owner } });
    expect(engine.accept(session("alice"), transfer.fragment, "alice@example.org")).toBe(true);
    const old = session("alice");
    expect(engine.remove(old, "admin")).toBe(true);
    expect(engine.remove(old, "alice")).toBe(false);
    expect(engine.remove(session("alice"), "alice")).toBe(false);
    expect(engine.audit().at(-1)?.reason).toBe("last-owner");
    expect(engine.accept(session("b"), outstanding.fragment)).toBe(false);
    expect(canRead(session(), "leaf")).toBe(false);
    expect(canRead(session("alice"), "leaf")).toBe(true);
  });
});
