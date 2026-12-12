import { expect, it } from "vitest";
import {
  createSyncUi, planResolution, reduceSyncUi, syncUiView,
  type SyncCheckpoint, type SyncUiState,
} from "../src/cloud-sync/ui-model";

const target = { ownerId: "alice", workspaceId: "notes", deviceId: "mac", epoch: "first" };
const saved: SyncCheckpoint = {
  target, revision: 0, pendingCount: 0, knownHead: 0, receivedHead: 0, appliedHead: 0,
  attachmentsVerified: true, conflicts: [],
};
const received = { ...saved, knownHead: 2, receivedHead: 2 };
const conflict = { operationId: "original", proposalRef: "local-v1", concurrentRef: "cloud-v2", head: 2 };
const disputed = { ...received, conflicts: [conflict] };

function check(state: SyncUiState, head: number, at = 123) {
  return reduceSyncUi(state, { type: "checked", startedFrom: state, head, at });
}

function online(checkpoint: SyncCheckpoint) {
  return check(createSyncUi(checkpoint), checkpoint.knownHead);
}

function update(state: SyncUiState, checkpoint: SyncCheckpoint) {
  return reduceSyncUi(state, { type: "checkpoint", checkpoint });
}

function preview(state: SyncUiState) {
  const view = syncUiView(state);
  if (view.status !== "conflict") throw new Error("Expected a conflict");
  return view.conflicts[0].preview;
}

it("is off without an explicit binding and never infers cloud completion from a local save", () => {
  const off = createSyncUi();
  expect(update(off, disputed)).toBe(off);
  expect(reduceSyncUi(off, { type: "reconnect" })).toBe(off);
  expect(syncUiView(off)).toEqual({
    status: null, connectionLabel: "同期オフ", canSend: false, canApply: false, synced: false,
  });
  expect(syncUiView(createSyncUi(saved))).toMatchObject({
    status: "local", label: "端末に保存", synced: false, lastCheck: null,
  });
  expect(syncUiView(online(saved))).toMatchObject({ target, synced: true, lastCheck: { at: 123, head: 0 } });
});

it("does not advance either cursor on ACK or discard later edits, even with an empty queue", () => {
  const start = online(saved);
  const queued = update(start, { ...saved, revision: 1, pendingCount: 2 });
  expect(syncUiView(queued)).toMatchObject({
    status: "pending", label: "送信待ち", pendingCount: 2, canSend: true, synced: false,
  });
  const first = update(queued, { ...saved, revision: 2, pendingCount: 1, knownHead: 1 });
  expect(syncUiView(first)).toMatchObject({ pendingCount: 1, unappliedCount: 0, synced: false });
  const ack = check(update(first, { ...saved, revision: 3, knownHead: 2 }), 2);
  expect(syncUiView(ack)).toMatchObject({ status: "local", pendingCount: 0, unappliedCount: 0, synced: false });
  const partial = update(ack, { ...received, revision: 4, receivedHead: 1 });
  expect(syncUiView(partial)).toMatchObject({ status: "received", blockedBy: "catching-up", canApply: false });
  const staged = update(partial, { ...received, revision: 5 });
  expect(syncUiView(staged)).toMatchObject({
    status: "received", label: "受信済・未適用", unappliedCount: 2, canApply: true, synced: false,
  });
  const applied = update(staged, { ...received, revision: 6, appliedHead: 2 });
  expect(syncUiView(applied)).toMatchObject({ status: "local", canApply: false, synced: false });
  expect(syncUiView(check(applied, 2)).synced).toBe(true);
  expect(syncUiView(check(applied, 3)).synced).toBe(false);
  expect(syncUiView(start).synced).toBe(true);
});

it("keeps incoming and outgoing counts visible under higher priority work", () => {
  const pending = online({ ...received, pendingCount: 1 });
  expect(syncUiView(pending)).toMatchObject({
    status: "pending", unappliedCount: 2, blockedBy: "pending", canApply: false,
  });
  const both = update(pending, { ...disputed, revision: 1, pendingCount: 1 });
  expect(syncUiView(both)).toMatchObject({
    status: "conflict", label: "競合", pendingCount: 1, unappliedCount: 2, canApply: false, synced: false,
  });
  expect(syncUiView(online({ ...disputed, appliedHead: 2 })).synced).toBe(false);
});

it.each(["composing", "unsaved", "recovering", "otherTabWriting"] as const)(
  "defers application and conflict resolution while %s", guard => {
    const hold = { type: "guard", guard, active: true } as const;
    const editing = reduceSyncUi(online(saved), hold);
    expect(syncUiView(editing).synced).toBe(false);
    const staged = update(editing, { ...received, revision: 1 });
    expect(syncUiView(staged)).toMatchObject({ status: "received", blockedBy: guard, canApply: false });
    const released = reduceSyncUi(staged, { ...hold, active: false });
    expect(syncUiView(released)).toMatchObject({ canApply: true, unappliedCount: 2, synced: false });
    const blocked = reduceSyncUi(online(disputed), hold);
    expect(planResolution(blocked, preview(blocked), { kind: "cloud", operationId: "new" })).toBeNull();
  },
);

it("does not treat compositionend as a save or a verified attachment", () => {
  const composing = reduceSyncUi(online(received), { type: "guard", guard: "composing", active: true });
  const dirty = reduceSyncUi(composing, { type: "guard", guard: "unsaved", active: true });
  const ended = reduceSyncUi(dirty, { type: "guard", guard: "composing", active: false });
  expect(syncUiView(ended)).toMatchObject({ blockedBy: "unsaved", canApply: false });
  const draft = reduceSyncUi(online(saved), { type: "guard", guard: "unsaved", active: true });
  expect(syncUiView(draft)).toMatchObject({ label: "未保存の編集あり", synced: false });
  const unverified = online({ ...received, attachmentsVerified: false });
  expect(syncUiView(unverified)).toMatchObject({ blockedBy: "attachments", canApply: false });
  expect(syncUiView(online({ ...saved, attachmentsVerified: false })).synced).toBe(false);
});

it.each([["offline", "オフライン"], ["reauthenticate", "再認証が必要"], ["quota", "容量不足"]] as const)(
  "requires a fresh check after %s, retaining offline edits", (type, connectionLabel) => {
    const start = online(saved);
    const paused = reduceSyncUi(start, { type });
    expect(syncUiView(paused)).toMatchObject({ connectionLabel, synced: false, lastCheck: { at: 123 } });
    expect(check(paused, 0)).toBe(paused);
    const queued = update(paused, { ...saved, revision: 1, pendingCount: 1 });
    expect(syncUiView(queued)).toMatchObject({ canSend: false, status: "pending" });
    const back = reduceSyncUi(queued, { type: "reconnect" });
    expect(syncUiView(back)).toMatchObject({ connectionLabel: "接続確認中", canSend: false, synced: false });
    expect(reduceSyncUi(back, { type: "checked", startedFrom: start, head: 0, at: 124 })).toBe(back);
    expect(syncUiView(check(back, 0, 125))).toMatchObject({
      connectionLabel: "オンライン", canSend: true, pendingCount: 1, synced: false, lastCheck: { at: 125 },
    });
  },
);

it.each([["revoked", "端末失効"], ["account-changed", "アカウント変更"]] as const)(
  "quarantines the session on %s without exposing old targets or previews", (type, connectionLabel) => {
    const start = online(disputed);
    const stopped = reduceSyncUi(start, { type });
    expect(syncUiView(stopped)).toEqual({ connectionLabel, status: null, canSend: false, canApply: false, synced: false });
    expect(planResolution(stopped, preview(start), { kind: "local", operationId: "new" })).toBeNull();
    expect(reduceSyncUi(stopped, { type: "reconnect" })).toBe(stopped);
    expect(check(stopped, 2)).toBe(stopped);
    expect(update(stopped, { ...saved, revision: 1, pendingCount: 1 })).toBe(stopped);
  },
);

it("rejects invalid cursors and ignores stale, regressing or foreign snapshots", () => {
  expect(() => createSyncUi({ ...received, appliedHead: 3 })).toThrow();
  expect(() => createSyncUi({ ...received, knownHead: 1 })).toThrow();
  expect(() => createSyncUi({ ...saved, pendingCount: -1 })).toThrow();
  expect(() => createSyncUi({ ...disputed, conflicts: [conflict, conflict] })).toThrow();
  const state = online({ ...received, appliedHead: 1 });
  const next = { ...received, revision: 1, appliedHead: 2 };
  expect(update(state, disputed)).toBe(state);
  expect(update(state, { ...received, revision: 1 })).toBe(state);
  expect(update(state, { ...next, receivedHead: 1, appliedHead: 1 })).toBe(state);
  for (const key of Object.keys(target))
    expect(update(state, { ...next, target: { ...target, [key]: "elsewhere" } })).toBe(state);
  expect(check(state, 1)).toBe(state);
});

it("plans four distinct operations against the frozen pair without optimistically clearing the conflict", () => {
  const input = structuredClone(disputed);
  const state = online(input);
  const current = preview(state);
  input.conflicts[0].proposalRef = "tampered";
  const operationId = "resolution";
  const common = {
    ownerId: "alice", key: { workspaceId: "notes", deviceId: "mac", epoch: "first", operationId },
    expectedRevision: 0, baseHead: 2, resolves: "original",
  };
  expect(planResolution(state, current, { kind: "local", operationId })).toEqual({
    ...common, kind: "enqueue", sourceRef: "local-v1",
  });
  expect(planResolution(state, current, { kind: "cloud", operationId })).toEqual({
    ...common, kind: "adopt", sourceRef: "cloud-v2",
  });
  expect(planResolution(state, current, { kind: "copy", operationId })).toEqual({
    ...common, kind: "copy-then-adopt", copyRef: "local-v1", sourceRef: "cloud-v2",
  });
  expect(planResolution(state, current, { kind: "merge", operationId, mergedRef: "draft" })).toEqual({
    ...common, kind: "enqueue", sourceRef: "draft",
  });
  expect(planResolution(state, current, { kind: "merge", operationId, mergedRef: " " })).toBeNull();
  expect(planResolution(state, current, { kind: "cloud", operationId: "original" })).toBeNull();
  expect(syncUiView(state)).toMatchObject({ status: "conflict", blockedBy: "conflict", canApply: false });
  const committed = update(state, { ...received, revision: 1, pendingCount: 1 });
  expect(syncUiView(committed)).toMatchObject({ status: "pending", canApply: false });
});

it("requires a refreshed preview after server or local changes while choosing", () => {
  const start = online(disputed);
  const old = preview(start);
  const choice = { kind: "cloud", operationId: "new" } as const;
  const changed = check(start, 3);
  expect(planResolution(changed, old, choice)).toBeNull();
  const stale = online({ ...disputed, knownHead: 3 });
  expect(planResolution(stale, preview(stale), choice)).toBeNull();
  const refreshed = update(changed, { ...disputed, revision: 1, knownHead: 3, receivedHead: 3,
    conflicts: [{ ...conflict, head: 3, concurrentRef: "cloud-v3" }] });
  expect(planResolution(refreshed, preview(refreshed), choice)).toBeNull();
  const ready = check(refreshed, 3);
  expect(planResolution(ready, old, choice)).toBeNull();
  expect(planResolution(ready, preview(ready), choice)).toMatchObject({ baseHead: 3, sourceRef: "cloud-v3" });
  const localEdit = check(update(start, { ...disputed, revision: 1 }), 2);
  expect(planResolution(localEdit, old, choice)).toBeNull();
});
