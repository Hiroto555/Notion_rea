import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { IDBFactory } from "fake-indexeddb";
import { expect, it, onTestFinished, vi } from "vitest";
import { CloudSyncHost, type ConflictStore } from "../src/cloud-sync/conflict-actions";
import { indexedConflictStore } from "../src/cloud-sync/conflict-actions/indexed";
import { sqliteConflictStore } from "../src/cloud-sync/conflict-actions/sqlite";
import type { CloudContent } from "../src/cloud-sync/contract";
import { cloudContent, diffCloudContent } from "../src/cloud-sync/diff";
import { indexedLocalStore } from "../src/cloud-sync/local-runner/indexed";
import { MemoryCloudSync } from "../src/cloud-sync/memory";
import { failure, type SyncRequest } from "../src/cloud-sync/protocol/contract";
import { MemorySyncProtocol } from "../src/cloud-sync/protocol/memory";
import { sha256 } from "../src/platform/web/attachments";
import { fileId, fixture } from "./fixtures/cloud-content";

const scope = { workspaceId: "見積 #1", epoch: "first" };
const target = { ...scope, ownerId: "owner", deviceId: "mac" };
const root = (data: CloudContent) => data.pages.find(p => p.id === "root")!;
const title = (value: string) => (data: CloudContent) => { root(data).title = value; };

function sqlite(path = ":memory:") {
  const db = new DatabaseSync(path);
  onTestFinished(() => { if (db.isOpen) db.close(); });
  return { db, store: sqliteConflictStore(db) };
}

async function indexed(factory = new IDBFactory()) {
  const store = await indexedConflictStore(factory, scope.workspaceId);
  onTestFinished(() => store.close());
  return store;
}

function setup() {
  const { content, blobs } = fixture();
  const engine = new MemoryCloudSync(scope, content);
  const seed = engine.snapshot();
  const activeDevices = new Set(["mac", "web"]);
  const transport = new MemorySyncProtocol(engine, { ownerId: target.ownerId, activeDevices });
  const handle = transport.handle.bind(transport);
  const intercept = vi.spyOn(transport, "handle").mockImplementation(handle);
  const requests = () => intercept.mock.calls.map(([, req]) => req as SyncRequest);
  async function open(store: ConflictStore, deviceId = "mac", verified = true) {
    const host = new CloudSyncHost({ enabled: true, store, target: { ...target, deviceId }, transport });
    if (verified) await host.verify(content.assets[0], blobs.get(fileId)!);
    await host.open(seed);
    return host;
  }
  function remote(edit: (data: CloudContent) => void) {
    const base = engine.snapshot(), data = cloudContent(base);
    edit(data);
    const op = diffCloudContent(base, data, { deviceId: "web", operationId: crypto.randomUUID() })!;
    expect(engine.commit(op).status).toBe("applied");
  }
  return { open, remote, engine, seed, handle, intercept, transport, requests, activeDevices };
}

async function save(host: CloudSyncHost, edit: (data: CloudContent) => void) {
  const state = await host.read();
  const data = cloudContent(state.working ?? state.applied);
  edit(data);
  return host.save(state.generation, data);
}

async function preview(host: CloudSyncHost) {
  const view = await host.drain();
  if (!view.status || !view.conflicts[0]?.canResolve) throw new Error("Expected a ready conflict");
  expect(view.synced).toBe(false);
  return view.conflicts[0].preview;
}

async function conflict(store: ConflictStore) {
  const server = setup();
  const host = await server.open(store);
  await save(host, title("proposal"));
  await save(host, title("later"));
  server.remote(data => {
    root(data).title = "remote";
    data.members[0].values.amount = 4700;
  });
  const pair = await preview(host);
  return { ...server, host, pair };
}

it.each(["local", "cloud", "merge"] as const)("persists %s across restart against the reviewed head", async kind => {
  const { store } = sqlite();
  const { host, pair, open, engine } = await conflict(store);
  const content = cloudContent(engine.snapshot());
  root(content).title = "merged";
  const resolving = host.resolve(pair, kind === "merge" ? { kind, content } : { kind });
  root(content).title = "changed after click";
  const saved = await resolving;
  expect(saved.conflict).toBeNull();
  expect(root(cloudContent(saved.backup!)).title).toBe("later");
  expect(await store.copyIds()).toEqual([]);
  await expect(host.resolve(pair, { kind: "cloud" })).rejects.toThrow("Stale");
  host.stop();
  const reopened = await open(store);
  expect(await reopened.read()).toEqual(saved);
  if (kind === "cloud") expect(saved.queue.pending).toEqual([]);
  else {
    expect(saved.queue.pending).toHaveLength(1);
    expect(saved.queue.pending[0]).toMatchObject({ baseHead: 1, operationId: expect.not.stringMatching(/^$/) });
    expect(saved.queue.pending[0].operationId).not.toBe(pair.operationId);
  }
  expect((await reopened.drain()).synced).toBe(true);
  const final = cloudContent(engine.snapshot());
  expect(root(final).title).toBe({ local: "later", cloud: "remote", merge: "merged" }[kind]);
  expect(final.members[0].values.amount).toBe(4700);
  expect(engine.snapshot().head).toBe(kind === "cloud" ? 1 : 2);
});

it("keeps a hard delete against concurrent edits without deleting unrelated additions", async () => {
  const { open, remote, engine } = setup();
  const host = await open(await indexed());
  const block = { id: "shared", name: "共通", content: "first", updatedAt: 1 };
  remote(data => data.syncedBlocks.push(block));
  await host.drain();
  await save(host, data => { data.syncedBlocks = []; });
  remote(data => {
    data.syncedBlocks[0].content = "updated";
    data.syncedBlocks.push({ ...block, id: "other" });
  });
  await host.resolve(await preview(host), { kind: "local" });
  expect((await host.drain()).synced).toBe(true);
  expect(cloudContent(engine.snapshot()).syncedBlocks.map(row => row.id)).toEqual(["other"]);
});

it.each(["sqlite", "indexed"] as const)("keeps the whole private branch and bytes past backup rotation on %s", async kind => {
  const factory = new IDBFactory();
  const dir = mkdtempSync(join(tmpdir(), "folio-conflict-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const reopen = async () => {
    if (kind === "indexed") return indexed(factory);
    const { db, store } = sqlite(join(dir, "replica.db"));
    return { ...store, close: () => db.close() };
  };
  const store = await reopen();
  const { host, pair, open, remote, engine } = await conflict(store);
  const local = cloudContent((await host.read()).working!);
  const saved = await host.resolve(pair, { kind: "copy" });
  expect(saved.applied).toEqual(engine.snapshot());
  expect(saved.queue.pending).toEqual([]);
  expect(host.view).toMatchObject({ status: "local", synced: false });
  host.stop();
  store.close();
  const next = await reopen();
  const restarted = await open(next);
  remote(title("next cloud save"));
  await restarted.drain();
  expect(root(cloudContent((await restarted.read()).backup!)).title).toBe("remote");
  const ids = await next.copyIds();
  expect(ids).toHaveLength(1);
  const copy = await next.loadCopy(ids[0]);
  expect(copy.content).toEqual(local);
  expect(await copy.blobs.get(fileId)!.text()).toBe("クラウド同期");
  root(copy.content).title = "detached";
  expect((await next.loadCopy(ids[0])).content).toEqual(local);
  if (kind === "indexed") {
    const original = await indexedLocalStore(factory, scope.workspaceId);
    onTestFinished(() => original.close());
    expect(await original.transaction(current => current!)).toEqual(await restarted.read());
  }
});

it("rolls back even a fully inserted copy on failed adoption and retries once", async () => {
  const { db, store } = sqlite();
  const { host, pair } = await conflict(store);
  const before = await host.read();
  db.exec("CREATE TRIGGER full BEFORE INSERT ON cloud_local_replica BEGIN SELECT RAISE(ABORT,'full'); END");
  await expect(host.resolve(pair, { kind: "copy" })).rejects.toThrow("full");
  expect(host.view.status).toBe("conflict");
  expect(await store.copyIds()).toEqual([]);
  expect(await host.read()).toEqual(before);
  db.exec("DROP TRIGGER full");
  await host.resolve(pair, { kind: "copy" });
  const ids = await store.copyIds();
  expect(ids).toHaveLength(1);
  db.exec("UPDATE cloud_conflict_files SET bytes=zeroblob(length(bytes))");
  await expect(store.loadCopy(ids[0])).rejects.toThrow();
});

it("does not clear a pending copy or overwrite another tab's edit while awaiting persistence", async () => {
  const factory = new IDBFactory();
  const store = await indexed(factory);
  const { host, pair, open } = await conflict(store);
  const other = await open(await indexed(factory));
  const commit = store.commitCopy.bind(store);
  let notify!: () => void, resume!: () => void;
  const waiting = new Promise<void>(resolve => { notify = resolve; });
  const paused = new Promise<void>(resolve => { resume = resolve; });
  vi.spyOn(store, "commitCopy").mockImplementationOnce(async (copy, change) => {
    notify();
    await paused;
    return commit(copy, change);
  });
  const resolving = host.resolve(pair, { kind: "copy" });
  await waiting;
  expect(host.view.status).toBe("conflict");
  expect(await store.copyIds()).toEqual([]);
  const newer = await save(other, title("other tab"));
  resume();
  await expect(resolving).rejects.toThrow("Stale");
  expect(await host.read()).toEqual(newer);
  expect(await store.copyIds()).toEqual([]);
  const fresh = await preview(host);
  await expect(host.resolve({ ...fresh }, { kind: "cloud" })).rejects.toThrow("Stale");
  await host.resolve(fresh, { kind: "copy" });
  const copy = await store.loadCopy((await store.copyIds())[0]);
  expect(root(copy.content).title).toBe("other tab");
});

it.each(["composing", "unsaved"] as const)("stages during %s, without applying, resolving or claiming sync", async guard => {
  const { open, remote, engine, seed, intercept, handle } = setup();
  const host = await open(sqlite().store);
  remote(title("incoming"));
  intercept.mockImplementationOnce(async (p, req) => {
    const result = await handle(p, req);
    host.guard(guard, true);
    return result;
  });
  expect(await host.drain()).toMatchObject({ blockedBy: guard, status: "received", synced: false });
  expect(await host.read()).toMatchObject({ applied: seed, queue: { receivedHead: 1, appliedHead: 0 } });
  host.guard(guard, false);
  expect((await host.drain()).synced).toBe(true);
  expect((await host.read()).applied).toEqual(engine.snapshot());

  await save(host, title("mine"));
  remote(title("theirs"));
  const pair = await preview(host);
  const before = await host.read();
  host.guard(guard, true);
  for (const kind of ["copy", "local", "cloud"] as const)
    await expect(host.resolve(pair, { kind })).rejects.toThrow("Stale");
  await expect(host.resolve(pair, { kind: "merge", content: cloudContent(before.working!) })).rejects.toThrow("Stale");
  expect(await host.read()).toEqual(before);
  host.guard(guard, false);
  remote(title("new head"));
  await host.drain();
  await expect(host.resolve(pair, { kind: "cloud" })).rejects.toThrow("Stale");
});

it("requires the right attachment bytes again after restart, not just a known ID or length", async () => {
  const { open, remote, engine, seed } = setup();
  const store = await indexed();
  const host = await open(store);
  const blob = new Blob(["replacement"], { type: "application/octet-stream" });
  const digest = await sha256(blob);
  remote(data => {
    data.assets[0].size = blob.size;
    data.assets[0].sha256 = digest;
  });
  expect(await host.drain()).toMatchObject({ blockedBy: "attachments", status: "received", synced: false });
  expect((await host.read()).applied).toEqual(seed);
  host.stop();
  const reopened = await open(store);
  const asset = cloudContent(engine.snapshot()).assets[0];
  await expect(reopened.verify(asset, new Blob(["x".repeat(blob.size)], { type: blob.type }))).rejects.toThrow();
  expect(await reopened.drain()).toMatchObject({ blockedBy: "attachments", synced: false });
  await reopened.verify(asset, blob);
  expect((await reopened.drain()).synced).toBe(true);
  expect((await reopened.read()).applied).toEqual(engine.snapshot());
});

it("never substitutes remote bytes for missing local copy or merge attachments", async () => {
  const { open, remote, engine } = setup();
  const store = await indexed();
  const host = await open(store);
  const local = new Blob(["private"], { type: "application/octet-stream" });
  const hash = await sha256(local);
  await save(host, data => {
    root(data).title = "local";
    data.assets[0] = { ...data.assets[0], size: local.size, sha256: hash };
  });
  remote(title("remote"));
  const pair = await preview(host);
  const before = await host.read();
  const content = cloudContent(before.working!);
  await expect(host.resolve(pair, { kind: "copy" })).rejects.toThrow("Unverified");
  await expect(host.resolve(pair, { kind: "local" })).rejects.toThrow("Unverified");
  await expect(host.resolve(pair, { kind: "merge", content })).rejects.toThrow("Unverified");
  await expect(host.resolve(pair, { kind: "merge", content: { ...content, pages: [] } })).rejects.toThrow();
  expect(await host.read()).toEqual(before);
  expect(await store.copyIds()).toEqual([]);
  await host.verify(content.assets[0], local);
  await host.resolve(pair, { kind: "copy" });
  const copy = await store.loadCopy((await store.copyIds())[0]);
  expect(await copy.blobs.get(fileId)!.text()).toBe("private");
  expect((await host.read()).applied).toEqual(engine.snapshot());
});

it("drains queued writes, paged pulls and a final head check on Mac and Web in one call each", async () => {
  const { open, engine, intercept, handle, requests } = setup();
  const mac = await open(sqlite().store);
  const web = await open(await indexed(), "web");
  for (const text of ["one", "two", "three", "four"]) await save(mac, title(text));
  for (const amount of [1200, 4700]) await save(web, data => { data.members[0].values.amount = amount; });
  intercept.mockImplementation(async (p, req) => {
    const response = await handle(p, req);
    if (response.status === 200 && "changes" in response.body)
      response.body.changes = response.body.changes.slice(0, 1);
    return response;
  });
  const first = mac.drain();
  expect(mac.drain()).toBe(first);
  expect((await first).synced).toBe(true);
  expect((await web.drain()).synced).toBe(true);
  expect((await mac.drain()).synced).toBe(true);
  expect(requests().filter(req => req.method === "POST")).toHaveLength(6);
  expect(engine.snapshot().head).toBe(6);
  expect((await web.read()).applied).toEqual(engine.snapshot());
  expect((await mac.read()).applied).toEqual(engine.snapshot());
  const final = cloudContent(engine.snapshot());
  expect(root(final).title).toBe("four");
  expect(final.members[0].values.amount).toBe(4700);
});

it("reopens SQLite after a crash between publication and local ACK, with no second POST", async () => {
  const dir = mkdtempSync(join(tmpdir(), "folio-crash-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "replica.db");
  const { db, store } = sqlite(path);
  const { open, intercept, handle, requests, engine } = setup();
  const host = await open(store);
  const op = (await save(host, title("published"))).queue.pending[0];
  intercept.mockImplementation(async (p, input) => {
    const response = await handle(p, input);
    if ((input as SyncRequest).method === "POST") db.close();
    return response;
  });
  await expect(host.drain()).rejects.toThrow();
  expect(engine.snapshot().head).toBe(1);
  const restarted = await open(sqlite(path).store);
  expect(await restarted.read()).toMatchObject({ uncertain: true, queue: { pending: [op], appliedHead: 0 } });
  intercept.mockImplementation(handle);
  expect((await restarted.drain()).synced).toBe(true);
  expect(requests().filter(req => req.method === "POST")).toHaveLength(1);
  expect(requests().some(req => req.path.endsWith("/receipts/" + op.operationId))).toBe(true);
  expect((await restarted.read()).applied).toEqual(engine.snapshot());
});

function timers() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onTestFinished(() => { vi.useRealTimers(); });
}

it.each(["before", "after", "conflict"] as const)("recovers a lost response (%s) by receipt before any replay", async when => {
  const { open, remote, intercept, handle, requests, engine } = setup();
  const host = await open(sqlite().store);
  const op = (await save(host, title("offline"))).queue.pending[0];
  if (when === "conflict") remote(title("remote"));
  timers();
  intercept.mockImplementationOnce(handle).mockImplementationOnce(async (p, input) => {
    if (when !== "before") await handle(p, input);
    throw new Error("response lost");
  });
  const draining = host.drain();
  await vi.advanceTimersByTimeAsync(249);
  expect(host.view).toMatchObject({ blockedBy: "offline", synced: false });
  expect((await host.read()).uncertain).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  const result = await draining;
  const sends = requests().filter(req => req.method === "POST" || req.path.includes("/receipts/"));
  const post = expect.objectContaining({ method: "POST", body: op });
  const lookup = expect.objectContaining({ method: "GET", path: expect.stringContaining("/receipts/" + op.operationId) });
  expect(sends).toEqual(when === "before" ? [post, lookup, post] : [post, lookup]);
  expect(engine.snapshot().head).toBe(1);
  expect(result.synced).toBe(when !== "conflict");
  if (when === "conflict") expect((await host.read()).conflict?.proposal).toEqual(op);
});

it("bounds exponential backoff for outages and retryable responses, then resumes without losing work", async () => {
  const { open, intercept, handle, engine } = setup();
  const host = await open(sqlite().store);
  const saved = await save(host, title("unsent"));
  timers();
  const start = Date.now();
  intercept.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(failure("retryable"));
  const draining = host.drain();
  for (const [i, delay] of [250, 500, 1000, 2000, 4000, 4000].entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(intercept).toHaveBeenCalledTimes(i + 1);
    await vi.advanceTimersByTimeAsync(1);
  }
  expect(await draining).toMatchObject({ blockedBy: "offline", synced: false });
  expect(Date.now() - start).toBe(250 + 500 + 1000 + 2000 + 4000 + 4000);
  expect(intercept).toHaveBeenCalledTimes(7);
  expect(await host.read()).toEqual(saved);
  intercept.mockImplementation(handle);
  expect((await host.drain()).synced).toBe(true);
  expect(engine.snapshot().head).toBe(1);
});

it("stops a pending retry immediately and does not restart a disabled, read-only or revoked session", async () => {
  const { open, seed, intercept, handle, transport, activeDevices } = setup();
  const { store } = sqlite();
  const disabled = new CloudSyncHost({ store, target, transport });
  await disabled.open(seed);
  expect((await disabled.drain()).status).toBeNull();
  const host = await open(store);
  for (const guard of ["otherTabWriting", "recovering"] as const) {
    host.guard(guard, true);
    expect((await host.drain()).synced).toBe(false);
    host.guard(guard, false);
  }
  expect(intercept).not.toHaveBeenCalled();
  timers();
  intercept.mockRejectedValueOnce(new Error("offline"));
  const running = host.drain();
  await vi.advanceTimersByTimeAsync(1);
  host.stop("account-changed");
  expect((await running).status).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  expect(intercept).toHaveBeenCalledTimes(1);
  const next = await open(store);
  await save(next, title("over quota"));
  intercept.mockImplementationOnce(handle).mockResolvedValueOnce(failure("quota_exceeded"));
  expect(await next.drain()).toMatchObject({ blockedBy: "quota", status: "pending" });
  activeDevices.delete("mac");
  expect((await next.drain()).status).toBeNull();
  expect(intercept).toHaveBeenCalledTimes(4);
});
