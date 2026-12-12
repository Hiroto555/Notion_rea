import { DatabaseSync } from "node:sqlite";
import { IDBFactory } from "fake-indexeddb";
import { expect, it, onTestFinished, vi } from "vitest";
import { copyToCloud, openCloudDatabase } from "../src/cloud-sync/browser/destination";
import type { CloudContent } from "../src/cloud-sync/contract";
import { cloudContent, diffCloudContent, initialCloudState, type CloudOperation } from "../src/cloud-sync/diff";
import { toIndexedRows } from "../src/cloud-sync/indexed-rows";
import { LocalSyncRunner, type LocalStore } from "../src/cloud-sync/local-runner";
import { indexedLocalStore } from "../src/cloud-sync/local-runner/indexed";
import { sqliteLocalStore } from "../src/cloud-sync/local-runner/sqlite";
import { MemoryCloudSync } from "../src/cloud-sync/memory";
import { failure, type SyncRequest } from "../src/cloud-sync/protocol/contract";
import { MemorySyncProtocol } from "../src/cloud-sync/protocol/memory";
import { fixture } from "./fixtures/cloud-content";

const scope = { workspaceId: "個人用 #1", epoch: "first" };
const target = { ...scope, ownerId: "owner", deviceId: "mac" };
const root = (data: CloudContent) => data.pages.find(p => p.id === "root")!;

function sqlite() {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  return { db, store: sqliteLocalStore(db) };
}

async function indexed(factory = new IDBFactory()) {
  const store = await indexedLocalStore(factory, scope.workspaceId);
  onTestFinished(() => store.close());
  return store;
}

function setup() {
  const { content } = fixture();
  content.pageMetadata.push({ pageId: "root", tags: ["初期"] });
  content.syncedBlocks.push({ id: "shared", name: "共通", content: "初期", updatedAt: 1 });
  const engine = new MemoryCloudSync(scope, content);
  const seed = engine.snapshot();
  const activeDevices = new Set(["mac", "web", "phone"]);
  const api = new MemorySyncProtocol(engine, { ownerId: target.ownerId, activeDevices });
  const handle = api.handle.bind(api);
  const requests: SyncRequest[] = [];
  const intercept = vi.spyOn(api, "handle").mockImplementation(async (p, req) => {
    requests.push(structuredClone(req as SyncRequest));
    return handle(p, req);
  });
  const options = { enabled: true, target, transport: api, verified: () => true };
  async function open(deviceId: string, store: LocalStore, verified = options.verified) {
    const runner = new LocalSyncRunner({ ...options, store, target: { ...target, deviceId }, verified });
    await runner.open(seed);
    return runner;
  }
  function remote(title: string) {
    const base = engine.snapshot(), data = cloudContent(base);
    root(data).title = title;
    const op = diffCloudContent(base, data, { deviceId: "phone", operationId: crypto.randomUUID() })!;
    expect(engine.commit(op).status).toBe("applied");
    return op;
  }
  return { engine, seed, api, handle, intercept, requests, options, activeDevices, open, remote };
}

async function edit(runner: LocalSyncRunner, change: (data: CloudContent) => void) {
  const state = await runner.read();
  const data = cloudContent(state.working ?? state.applied);
  change(data);
  return runner.save(state.generation, data);
}

function rename(runner: LocalSyncRunner, title: string) {
  return edit(runner, data => { root(data).title = title; });
}

it("keeps a completed browser migration retryable after saving an offline branch", async () => {
  const factory = new IDBFactory();
  const destination = await openCloudDatabase(factory, "folio-cloud-web:" + scope.workspaceId);
  onTestFinished(() => destination.close());
  const { rows } = await toIndexedRows(fixture(), scope.workspaceId);
  const binding = { workspaceId: scope.workspaceId, sourceName: "source", migrationId: "copy" };
  const migrate = () => copyToCloud(destination, rows, binding, () => {}, new AbortController().signal);
  const copy = await migrate();
  const runner = new LocalSyncRunner({ ...setup().options, target: { ...target, deviceId: "web" }, store: await indexed(factory) });
  await runner.open(initialCloudState(scope, copy.snapshot.content));
  const saved = await rename(runner, "offline");
  expect((await migrate()).sha256).toBe(copy.sha256);
  expect(await runner.read()).toEqual(saved);
});

it("is inert by default and isolates the durable queue after account, device or epoch changes", async () => {
  const { options, requests, seed, open, activeDevices } = setup();
  const { store } = sqlite();
  const disabled = new LocalSyncRunner({ ...options, enabled: undefined, store });
  await disabled.open(seed);
  expect(await disabled.sync()).toMatchObject({ status: null, canSend: false });
  const runner = await open("mac", store);
  const saved = await rename(runner, "private");
  for (const change of [{ ownerId: "other" }, { deviceId: "web" }, { epoch: "second" }, { workspaceId: "another" }]) {
    const wrong = new LocalSyncRunner({ ...options, store, target: { ...target, ...change } });
    await expect(wrong.open()).rejects.toThrow("Wrong local replica");
    expect((await wrong.sync()).status).toBeNull();
  }
  expect(requests).toEqual([]);
  activeDevices.delete("mac");
  expect((await runner.sync()).status).toBeNull();
  activeDevices.add("mac");
  await runner.sync();
  expect(requests.map(r => r.method)).toEqual(["GET"]);
  expect(await (await open("mac", store)).read()).toEqual(saved);
});

it("converges offline Mac, Web and mobile branches including queued successors and all seven collections", async () => {
  const { open, engine, intercept, handle } = setup();
  const factory = new IDBFactory();
  const mac = await open("mac", sqlite().store);
  let web = await open("web", await indexed(factory));
  const phone = await open("phone", await indexed());
  await rename(mac, "Mac");
  await edit(web, data => { data.members[0].values.amount = 42; });
  await edit(web, data => { data.members[0].values.amount = 43; });
  await edit(phone, data => { data.pageMetadata[0].tags!.push("モバイル"); });
  await edit(phone, data => { data.syncedBlocks[0].content = "スマホ"; });
  intercept.mockRejectedValue(new Error("offline"));
  for (const device of [mac, web, phone]) expect((await device.sync()).status).toBe("pending");
  expect(engine.snapshot().head).toBe(0);
  web.stop();
  web = await open("web", await indexed(factory));
  expect((await web.read()).queue.pending).toHaveLength(2);
  intercept.mockImplementation(handle);
  for (let round = 0; round < 3; round++) for (const device of [mac, web, phone]) await device.sync();
  const final = engine.snapshot();
  expect(final.head).toBe(5);
  const data = cloudContent(final);
  expect(root(data).title).toBe("Mac");
  expect(data.members[0].values.amount).toBe(43);
  expect(data.pageMetadata[0].tags).toEqual(["初期", "モバイル"]);
  expect(data.syncedBlocks[0].content).toBe("スマホ");
  for (const device of [mac, web, phone]) {
    expect((await device.sync()).synced).toBe(true);
    expect(await device.read()).toMatchObject({
      working: null, conflict: null, acknowledged: [], queue: { pending: [], unapplied: [], receivedHead: 5, appliedHead: 5 },
    });
    expect((await device.read()).applied).toEqual(final);
  }
});

it.each(["before", "after"] as const)("recovers a disconnect %s publication by checking the frozen operation first", async when => {
  const { open, intercept, handle, engine } = setup();
  const { store } = sqlite();
  let runner = await open("mac", store);
  const original = (await rename(runner, "first")).queue.pending[0];
  const posts: CloudOperation[] = [];
  const order: string[] = [];
  intercept.mockImplementation(async (p, input) => {
    const req = input as SyncRequest;
    if (req.method === "POST") {
      posts.push(structuredClone(req.body));
      order.push("post");
      if (posts.length === 1) {
        await rename(runner, "during send");
        if (when === "after") await handle(p, req);
        throw new Error("lost");
      }
    } else if (req.path.includes("/receipts/")) order.push("receipt");
    return handle(p, input);
  });
  await runner.sync();
  expect(await runner.read()).toMatchObject({ uncertain: true, queue: { receivedHead: 0, appliedHead: 0 } });
  runner.stop();
  runner = await open("mac", store);
  expect((await runner.read()).queue.pending[0]).toEqual(original);
  await runner.sync();
  expect(order).toEqual(when === "before" ? ["post", "receipt", "post"] : ["post", "receipt"]);
  expect(posts.every(op => op.operationId === original.operationId)).toBe(true);
  expect((await runner.read()).queue.appliedHead).toBe(0);
  await runner.sync();
  expect(engine.snapshot().head).toBe(2);
  expect(root(cloudContent(engine.snapshot())).title).toBe("during send");
  expect((await runner.read()).applied).toEqual(engine.snapshot());
});

it("keeps ACK, stage and application separate through a second outage and live editor holds", async () => {
  const { open, intercept, handle, engine } = setup();
  const runner = await open("mac", sqlite().store);
  await rename(runner, "confirmed");
  intercept.mockImplementationOnce(handle).mockImplementationOnce(handle).mockRejectedValueOnce(new Error("lost feed"));
  await runner.sync();
  expect(await runner.read()).toMatchObject({
    knownHead: 1, queue: { pending: [], unapplied: [], receivedHead: 0, appliedHead: 0 },
  });
  runner.guard("composing", true);
  await runner.sync();
  expect(await runner.read()).toMatchObject({ queue: { receivedHead: 1, appliedHead: 0 }, applied: { head: 0 } });
  expect(runner.view).toMatchObject({ blockedBy: "composing", status: "received" });
  for (const guard of ["unsaved", "recovering", "otherTabWriting"] as const) {
    runner.guard(guard, true);
    runner.guard("composing", false);
    await runner.sync();
    expect((await runner.read()).queue.appliedHead).toBe(0);
    runner.guard(guard, false);
  }
  await runner.sync();
  expect((await runner.read()).applied).toEqual(engine.snapshot());
  await expect(runner.save(1, cloudContent(engine.snapshot()))).rejects.toThrow("Stale");
});

it("preserves a rejected proposal, later offline edits and a pinned concurrent range across restarts", async () => {
  const { open, remote, engine } = setup();
  const { store } = sqlite();
  const runner = await open("mac", store);
  const proposal = (await rename(runner, "local")).queue.pending[0];
  await rename(runner, "later");
  const other = remote("remote");
  await runner.sync();
  const restarted = await open("mac", store);
  await restarted.sync();
  const saved = await restarted.read();
  expect(saved.conflict).toMatchObject({ proposal, concurrent: { after: 0, through: 1 } });
  expect(saved.conflict?.followers).toHaveLength(1);
  expect(saved.queue.unapplied[0].operation).toEqual(other);
  expect(root(cloudContent(saved.working!)).title).toBe("later");
  expect(saved.applied.head).toBe(0);
  const view = restarted.view;
  if (!view.status) throw new Error("Missing preview");
  const old = view.conflicts[0].preview;
  remote("newer");
  await restarted.sync();
  await expect(restarted.resolve(old)).rejects.toThrow("Stale");
  expect((await restarted.read()).conflict).toEqual(saved.conflict);
  await restarted.sync();
  const fresh = restarted.view;
  if (!fresh.status) throw new Error("Missing preview");
  const merged = cloudContent(engine.snapshot());
  root(merged).title = "later + newer";
  const result = await restarted.resolve(fresh.conflicts[0].preview, merged);
  expect(result.queue.pending[0].baseHead).toBe(2);
  expect(result.queue.pending[0].operationId).not.toBe(proposal.operationId);
  expect(root(cloudContent(result.backup!)).title).toBe("later");
  await restarted.sync();
  expect(cloudContent(engine.snapshot())).toEqual(merged);
});

it("does not rebase a queued successor over a conflicting edit preceding its predecessor's ACK", async () => {
  const { open, remote, engine } = setup();
  const runner = await open("mac", sqlite().store);
  await edit(runner, data => { data.syncedBlocks[0].content = "independent"; });
  await rename(runner, "local");
  remote("concurrent");
  await runner.sync();
  await runner.sync();
  const saved = await runner.read();
  expect(saved.conflict?.proposal.edits[0].id).toBe("root");
  expect(root(cloudContent(saved.working!)).title).toBe("local");
  expect(root(cloudContent(engine.snapshot())).title).toBe("concurrent");
  expect(engine.snapshot().head).toBe(2);
});

it("rejects malformed feeds atomically and waits for verified attachments", async () => {
  const { open, remote, intercept, handle, engine } = setup();
  let verified = false;
  const runner = await open("web", await indexed(), () => verified);
  const before = await runner.read();
  remote("first");
  remote("second");
  for (const fault of ["gap", "version", "scope"]) {
    intercept.mockImplementationOnce(async (p, input) => {
      const result = await handle(p, input);
      if (result.status !== 200 || !("changes" in result.body)) throw new Error();
      const last = result.body.changes[1];
      if (fault === "gap") last.sequence++;
      if (fault === "version") last.operation.edits[0].baseVersion++;
      if (fault === "scope") last.operation.epoch = "wrong";
      return result;
    });
    await expect(runner.sync()).rejects.toThrow();
    expect(await runner.read()).toEqual(before);
  }
  expect(await runner.sync()).toMatchObject({ status: "received", blockedBy: "attachments" });
  verified = true;
  await runner.sync();
  expect((await runner.read()).applied).toEqual(engine.snapshot());
});

it("rolls back SQLite failures at save, receive and apply boundaries without losing a cursor or document", async () => {
  const { open, remote, seed, engine } = setup();
  const { db, store } = sqlite();
  const runner = await open("mac", store);
  db.exec(`CREATE TRIGGER full BEFORE INSERT ON cloud_local_replica BEGIN SELECT RAISE(ABORT, 'full'); END`);
  await expect(rename(runner, "not saved")).rejects.toThrow("full");
  remote("cloud");
  await expect(runner.sync()).rejects.toThrow("full");
  expect(await runner.read()).toMatchObject({ applied: seed, queue: { pending: [], receivedHead: 0, appliedHead: 0 } });
  db.exec("DROP TRIGGER full");
  runner.guard("unsaved", true);
  await runner.sync();
  const staged = await runner.read();
  runner.guard("unsaved", false);
  db.exec(`CREATE TRIGGER full BEFORE INSERT ON cloud_local_replica BEGIN SELECT RAISE(ABORT, 'full'); END`);
  await expect(runner.sync()).rejects.toThrow("full");
  expect(await runner.read()).toEqual(staged);
  db.exec("DROP TRIGGER full");
  await runner.sync();
  expect((await runner.read()).applied).toEqual(engine.snapshot());
});

it("keeps the operation through quota errors, and ignores a late result after sign-out", async () => {
  const { open, intercept, handle, engine } = setup();
  const { store } = sqlite();
  const runner = await open("mac", store);
  await rename(runner, "private");
  intercept.mockImplementationOnce(handle).mockResolvedValueOnce(failure("quota_exceeded"));
  expect(await runner.sync()).toMatchObject({ status: "pending", blockedBy: "quota" });
  intercept.mockImplementation(async (p, input) => {
    const result = await handle(p, input);
    if ((input as SyncRequest).method === "POST") runner.stop("account-changed");
    return result;
  });
  await expect(runner.sync()).rejects.toThrow("stopped");
  expect(runner.view.status).toBeNull();
  const reopened = await open("mac", store);
  expect((await reopened.read()).uncertain).toBe(true);
  await reopened.sync();
  expect((await reopened.read()).applied).toEqual(engine.snapshot());
  expect(engine.snapshot().head).toBe(1);
});

it("handles a duplicate delivery and checks its exact echo before installing anything", async () => {
  const { open, intercept, handle, engine } = setup();
  const runner = await open("web", await indexed());
  await rename(runner, "sent once");
  intercept.mockImplementation(async (p, input) => {
    const result = await handle(p, input);
    if ((input as SyncRequest).method === "POST") {
      expect(await handle(p, structuredClone(input))).toEqual(result);
    } else if (result.status === 200 && "changes" in result.body && result.body.changes.length) {
      result.body.changes[0].operation.operationId = "unrelated";
    }
    return result;
  });
  await expect(runner.sync()).rejects.toThrow("Receipt does not match feed");
  expect(await runner.read()).toMatchObject({ knownHead: 1, queue: { receivedHead: 0, appliedHead: 0 } });
  intercept.mockImplementation(handle);
  await runner.sync();
  expect((await runner.read()).applied).toEqual(engine.snapshot());
  expect(engine.snapshot().head).toBe(1);
});

it("rechecks guards after IO and rejects stale writers sharing an IndexedDB copy", async () => {
  const { open, remote, intercept, handle, engine } = setup();
  const factory = new IDBFactory();
  const first = await open("web", await indexed(factory));
  const second = await open("web", await indexed(factory));
  const old = await second.read();
  remote("incoming");
  intercept.mockImplementationOnce(async (p, input) => {
    const response = await handle(p, input);
    first.guard("composing", true);
    return response;
  });
  await first.sync();
  expect((await first.read()).queue).toMatchObject({ receivedHead: 1, appliedHead: 0 });
  first.guard("composing", false);
  await first.sync();
  await expect(second.save(old.generation, cloudContent(old.applied))).rejects.toThrow("Stale");
  second.guard("otherTabWriting", true);
  await expect(rename(second, "overwrite")).rejects.toThrow("read-only");
  expect((await second.read()).applied).toEqual(engine.snapshot());
});
