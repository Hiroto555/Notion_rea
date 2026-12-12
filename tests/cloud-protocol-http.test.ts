import { expect, it } from "vitest";
import { MAX_ENTITY_BYTES, type CloudContent } from "../src/cloud-sync/contract";
import { applyCloudChange, cloudContent, diffCloudContent, type CloudOperation, type CloudState } from "../src/cloud-sync/diff";
import { MemoryCloudSync } from "../src/cloud-sync/memory";
import {
  MAX_PAGE_CHANGES, type ChangesRequest, type CommitRequest, type ReceiptRequest, type SnapshotRequest,
} from "../src/cloud-sync/protocol/contract";
import { MemorySyncProtocol, type SyncPrincipal } from "../src/cloud-sync/protocol/memory";
import { receiveChanges, type SyncQueue } from "../src/cloud-sync/protocol/queue";
import { CLOUD_PART_BYTES, readCloudSnapshot, type SnapshotManifest } from "../src/cloud-sync/snapshot";
import { fixture } from "./fixtures/cloud-content";

const scope = { workspaceId: "personal", epoch: "first" };
const root = "/v2/workspaces/personal";
const get = { method: "GET", epoch: scope.epoch } as const;
const snapshot: SnapshotRequest = { ...get, path: `${root}/snapshot` };
const part = (head: number, index: number): SnapshotRequest =>
  ({ ...get, path: `${root}/snapshot?head=${head}&part=${index}` });
const changes = (after: number): ChangesRequest => ({ ...get, path: `${root}/changes?after=${after}` });
const receipt = (id: string): ReceiptRequest => ({ ...get, path: `${root}/receipts/${encodeURIComponent(id)}` });
const commit = (body: CloudOperation): CommitRequest => ({ method: "POST", path: `${root}/commits`, epoch: body.epoch, body });
const [mac, web, phone] = ["mac", "web", "phone"].map(deviceId => ({ userId: "owner", deviceId }));

function setup(quotaExceeded?: () => boolean) {
  const { content } = fixture();
  content.pageMetadata.push({ pageId: "root", tags: ["Folio"] });
  content.syncedBlocks.push({ id: "shared", name: "共通", content: "初期", updatedAt: 1 });
  const engine = new MemoryCloudSync(scope, content);
  const activeDevices = new Set([mac.deviceId, web.deviceId, phone.deviceId]);
  const api = new MemorySyncProtocol(engine, { ownerId: mac.userId, activeDevices, quotaExceeded });
  return { api, engine, activeDevices, base: engine.snapshot() };
}

function edit(base: CloudState, { deviceId }: SyncPrincipal, update: (content: CloudContent) => void, operationId = "操作:1") {
  const content = cloudContent(base);
  update(content);
  return diffCloudContent(base, content, { deviceId, operationId })!;
}

function rename(base: CloudState, device: SyncPrincipal, title: string, id?: string) {
  return edit(base, device, content => { content.pages.find(p => p.id === "root")!.title = title; }, id);
}

function queue(principal: SyncPrincipal): SyncQueue {
  return { ...scope, ...principal, pending: [], receivedHead: 0, appliedHead: 0, unapplied: [] };
}

async function manifest(api: MemorySyncProtocol, device: SyncPrincipal) {
  const response = await api.handle(device, snapshot);
  if (response.status !== 200 || response.body instanceof Blob) throw new Error("Manifest expected");
  return response.body;
}

async function download(api: MemorySyncProtocol, device: SyncPrincipal, pinned: SnapshotManifest) {
  const parts: Blob[] = [];
  for (let i = 0; i < pinned.parts; i++) {
    const response = await api.handle(device, part(pinned.head, i));
    if (response.status !== 200 || !(response.body instanceof Blob)) throw new Error("Part expected");
    expect(response.body.size).toBeLessThanOrEqual(CLOUD_PART_BYTES);
    parts.push(response.body);
  }
  return readCloudSnapshot(scope, pinned, parts);
}

it("converges Mac, Web and phone from snapshots without using their send receipts as cursors", async () => {
  const { api, engine } = setup();
  const devices = [mac, web, phone];
  const replicas = await Promise.all(devices.map(async d => download(api, d, await manifest(api, d))));
  const ops = [
    rename(replicas[0], mac, "Mac"),
    edit(replicas[1], web, c => { c.pageMetadata[0].tags!.push("Web"); }),
    edit(replicas[2], phone, c => { c.syncedBlocks[0].content = "スマホ"; }),
  ];
  for (const [i, device] of devices.entries()) {
    const op = ops[i];
    expect(await api.handle(device, receipt(op.operationId))).toMatchObject({ status: 404 });
    const ack = { status: 200, body: { status: "applied", sequence: i + 1 } };
    expect(await api.handle(device, commit(op))).toEqual(ack);
    expect(await api.handle(device, receipt(op.operationId))).toEqual(ack);
    expect(await api.handle(device, JSON.parse(JSON.stringify(commit(op))))).toEqual(ack);
  }
  for (const [i, device] of devices.entries()) {
    const page = await api.handle(device, changes(0));
    expect(page.status).toBe(200);
    const received = receiveChanges(queue(device), page.body);
    expect(received).toMatchObject({ receivedHead: 3, appliedHead: 0 });
    const local = received.unapplied.reduce(applyCloudChange, replicas[i]);
    expect(local).toEqual(engine.snapshot());
    expect(await api.handle(device, changes(local.head))).toEqual({
      status: 200, body: { ...scope, after: 3, head: 3, changes: [] },
    });
    expect(diffCloudContent(local, cloudContent(engine.snapshot()), ops[i])).toBeNull();
  }
});

it("pins both sides of a conflict and rejects changed retries without consuming a sequence", async () => {
  const { api, base, engine } = setup();
  const winner = rename(base, mac, "Mac"), loser = rename(base, web, "Web");
  await api.handle(mac, commit(winner));
  const conflict = await api.handle(web, commit(loser));
  expect(conflict).toEqual({ status: 409, body: {
    code: "conflict", retryable: false, proposal: loser, concurrent: { after: 0, through: 1 },
  } });
  expect(await api.handle(web, commit(rename(base, web, "変更")))).toMatchObject({
    status: 409, body: { code: "operation_id_reused" },
  });
  expect(await api.handle(phone, commit(rename(engine.snapshot(), phone, "解決")))).toMatchObject({
    status: 200, body: { sequence: 2 },
  });
  expect(await api.handle(web, receipt(loser.operationId))).toEqual(conflict);
  expect(await api.handle(web, commit(loser))).toEqual(conflict);
  expect(engine.receipt(loser)).toEqual({ status: "conflict", proposal: loser, concurrent: [{ sequence: 1, operation: winner }] });
});

it("resumes pinned UTF-8 parts across writes and invalidates the previous pin on refresh", async () => {
  const { api, base, engine } = setup();
  const large = edit(base, mac, c => { c.syncedBlocks[0].content = "あ".repeat(400_000); });
  expect((await api.handle(mac, commit(large))).status).toBe(200);
  const first = engine.snapshot();
  const pending = manifest(api, phone);
  await api.handle(web, commit(rename(first, web, "after")));
  const pinned = await pending;
  expect(pinned).toMatchObject({ head: 1, parts: 2 });
  expect((await api.handle(mac, part(1, 0))).status).toBe(410);
  expect((await api.handle(phone, part(1, 2))).status).toBe(400);
  const restored = await download(api, phone, pinned);
  expect(restored).toEqual(first);
  const page = await api.handle(phone, changes(restored.head));
  if (page.status !== 200) throw new Error("Changes expected");
  expect(page.body.changes.reduce(applyCloudChange, restored)).toEqual(engine.snapshot());
  expect((await manifest(api, phone)).head).toBe(2);
  expect((await api.handle(phone, part(1, 0))).status).toBe(410);
});

it("pages without gaps and refuses duplicate, missing, future or cross-epoch changes before staging", async () => {
  const { api, engine } = setup();
  for (let i = 0; i <= MAX_PAGE_CHANGES; i++) {
    const op = rename(engine.snapshot(), mac, "page-" + i, String(i));
    expect((await api.handle(mac, commit(op))).status).toBe(200);
  }
  const page = await api.handle(web, changes(0));
  if (page.status !== 200) throw new Error("Changes expected");
  const first = receiveChanges(queue(web), page.body);
  expect(first.receivedHead).toBe(MAX_PAGE_CHANGES);
  expect(page.body.head).toBe(MAX_PAGE_CHANGES + 1);
  const next = await api.handle(web, changes(first.receivedHead));
  expect(receiveChanges(first, next.body).unapplied).toEqual(engine.changesAfter(0));
  expect(() => receiveChanges(first, page.body)).toThrow();
  const change = page.body.changes[0];
  for (const bad of [[], [change, change], [page.body.changes[1]],
    [{ ...change, operation: { ...change.operation, epoch: "wrong" } }],
    [{ ...change, operation: { ...change.operation, baseHead: 1 } }]]) {
    expect(() => receiveChanges(queue(web), { ...page.body, changes: bad })).toThrow();
  }
});

it("binds all routes to owner, workspace, active device and epoch, including during snapshot hashing", async () => {
  const { api, activeDevices, base, engine } = setup();
  const op = rename(base, mac, "private");
  const routes = [commit(op), receipt(op.operationId), changes(0), snapshot, part(0, 0)];
  expect((await api.handle(web, commit(op))).body).toMatchObject({ code: "forbidden" });
  expect((await api.handle(mac, { ...snapshot, path: "/v2/workspaces/other/snapshot" })).status).toBe(403);
  for (const req of routes) {
    expect(await api.handle({ ...mac, userId: "other" }, req)).toEqual({
      status: 403, body: { code: "forbidden", retryable: false },
    });
    const stale = req.method === "POST" ? commit({ ...op, epoch: "old" }) : { ...req, epoch: "old" };
    expect((await api.handle(mac, stale)).body).toMatchObject({ code: "epoch_mismatch" });
  }
  const pending = api.handle(mac, snapshot);
  activeDevices.delete(mac.deviceId);
  expect((await pending).body).toMatchObject({ code: "device_revoked" });
  for (const req of routes) {
    expect(await api.handle(mac, req)).toEqual({ status: 403, body: { code: "device_revoked", retryable: false } });
  }
  expect(engine.snapshot()).toEqual(base);
});

it("distinguishes transient failures from quota and allows receipt recovery while full", async () => {
  let state = "offline";
  const { api, base, engine } = setup(() => {
    if (state === "offline") throw new Error("private backend details");
    return state === "full";
  });
  const op = rename(base, mac, "new");
  expect(await api.handle(mac, commit(op))).toEqual({ status: 503, body: { code: "retryable", retryable: true } });
  state = "full";
  expect(await api.handle(mac, commit(op))).toEqual({ status: 507, body: { code: "quota_exceeded", retryable: false } });
  expect(engine.receipt(op)).toBeUndefined();
  state = "ready";
  const ack = await api.handle(mac, commit(op));
  expect(ack.status).toBe(200);
  state = "full";
  expect(await api.handle(mac, commit(op))).toEqual(ack);
  expect(await api.handle(mac, receipt(op.operationId))).toEqual(ack);
  expect(engine.snapshot().head).toBe(1);
});

it("rejects ambiguous routes, unsafe cursors, malformed operations and invalid rows without side effects", async () => {
  const { api, engine, base } = setup();
  const op = rename(base, mac, "first"), row = op.edits[0];
  const paths = ["commits", "receipts/", "receipts/%", "receipts/%2F", "receipts/..", "receipts/__proto__",
    "changes", "changes?after=", "changes?after=0&after=1", "changes?after=01", "changes?after=-1",
    "changes?after=1.5", "changes?after=1e2", "changes?after=9007199254740992", "changes?after=1",
    "snapshot?part=1", "snapshot?head=0&part=-1", "snapshot#anything"];
  const malformed = [
    { ...op, workspaceId: "other" }, { ...op, epoch: "bad" }, { ...op, operationId: " " },
    { ...op, operationId: "a/b" }, { ...op, deviceId: "" }, { ...op, baseHead: 1 }, { ...op, baseHead: -1 },
    { ...op, reads: [] }, { ...op, edits: [] }, { ...op, edits: [row, row] },
    ...[{ kind: "unknown" }, { id: "wrong" }, { baseVersion: 0 }, { baseVersion: 1.5 },
      { value: { ...row.value, title: "\ud800" } }, { value: { ...row.value, parentId: "absent" } },
      { value: { ...row.value, unexpected: true } }].map(fields => ({ ...op, edits: [{ ...row, ...fields }] })),
  ];
  for (const input of [
    null, { ...get, path: "/v1/workspaces/personal/snapshot" }, { ...snapshot, deviceId: "phone" },
    { ...snapshot, body: op }, { ...snapshot, method: "DELETE" }, { ...commit(op), path: snapshot.path },
    ...paths.map(path => ({ ...get, path: root + "/" + path })),
    ...malformed.map(body => ({ ...commit(op), body })),
  ]) {
    expect(await api.handle(mac, input)).toEqual({ status: 400, body: { code: "invalid_request", retryable: false } });
  }
  const huge = { ...row, value: { ...row.value, cover: "x".repeat(MAX_ENTITY_BYTES) } };
  expect(await api.handle(mac, { ...commit(op), body: { ...op, edits: [huge] } })).toMatchObject({
    status: 413, body: { code: "payload_too_large" },
  });
  expect(engine.receipt(op)).toBeUndefined();
  expect(engine.snapshot()).toEqual(base);
  expect((await api.handle(mac, commit(op))).body).toEqual({ status: "applied", sequence: 1 });
});
