import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { expect, it, onTestFinished, vi } from "vitest";
import { cloudManifest, type CloudContent } from "../src/cloud-sync/contract";
import { migrateDesktopWorkspace, readDesktopCopy } from "../src/cloud-sync/desktop/migration";
import { mockFromDesktopCopy, openMac } from "../src/cloud-sync/m1-vertical-slice/desktop";
import { mockFromWebCopy, openWeb } from "../src/cloud-sync/m1-vertical-slice/web";
import type { CommitRequest, SyncRequest } from "../src/cloud-sync/protocol/contract";
import { evaluateFormula } from "../src/database/formula-engine";
import { computeRollupValue, emptyRelationConfig } from "../src/database/relation-rollup";
import { attachBuffer } from "../src/persistence/assets";
import { crashRecoveryWorkspaceId } from "../src/persistence/crash-recovery-file";
import { Store } from "../src/persistence/store";
import { prepareAsset, sha256 } from "../src/platform/web/attachments";
import { openWebPageWorkspace } from "../src/platform/web/page-workspace";
import { projection } from "../src/platform/web/record-store";
import { prepareDatabaseCreation, type DatabaseOperationResult } from "../src/shared/database-operation";
import { emptyDatabase, type Page, type RecordProjection } from "../src/shared/types";

const scope = { workspaceId: "見積 #1", epoch: "first" };
const target = { ...scope, ownerId: "owner", deviceId: "mac" };
const mock = { scope, enabled: true, access: { ownerId: target.ownerId, activeDevices: new Set(["mac", "web"]) } };
type Replica = NonNullable<Awaited<ReturnType<typeof openMac>>>;

function lockManager() {
  const held = new Set<string>();
  return { request: (async (key: string, options: LockOptions, run: LockGrantedCallback<unknown>) => {
    expect(options).toMatchObject({ ifAvailable: true, mode: "exclusive" });
    if (held.has(key)) return run(null);
    held.add(key);
    try { return await run({ name: key, mode: "exclusive" }); }
    finally { held.delete(key); }
  }) as LockManager["request"] };
}

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "folio-m1-"));
  const opened: Replica[] = [];
  onTestFinished(async () => {
    vi.restoreAllMocks();
    for (const replica of opened) await replica.close();
    rmSync(root, { recursive: true, force: true });
  });
  const sourcePath = join(root, "workspace.sqlite"), assets = join(root, "assets");
  const directory = join(root, "replica"), cloudDirectory = join(root, "migration");
  mkdirSync(assets);
  const source = new Store(sourcePath);
  const workspaceId = crashRecoveryWorkspaceId(source);
  const { rows: _, ...settings } = emptyDatabase();
  settings.properties = [
    { id: "price", name: "単価", type: "number" }, { id: "qty", name: "数量", type: "number" },
    { id: "file", name: "添付", type: "attachment" },
  ];
  const create = (title: string) => (source.handle({ type: "database:commit",
    operation: prepareDatabaseCreation(title, null, settings) }) as DatabaseOperationResult).page!.id;
  const projectDb = create("案件"), itemDb = create("明細");
  const attached = attachBuffer(source.db, assets, "見積.txt", "", Buffer.from("初版"));
  const project = source.handle({ type: "record:create", databasePageId: projectDb,
    title: "案件 A", values: {} }) as RecordProjection;
  const item = source.handle({ type: "record:create", databasePageId: itemDb,
    title: "明細 B", values: { price: 1200, qty: 3, file: attached.url } }) as RecordProjection;
  const formula = { id: "fx", name: "金額", expression: 'prop("単価") * prop("数量")' };
  expect(source.handle({ type: "workspace:metadata", workspaceId, revision: 0, data: {
    databases: [
      { pageId: itemDb, formulas: [formula], relations: emptyRelationConfig() },
      { pageId: projectDb, formulas: [], relations: {
        relations: [{ id: "rel", name: "明細" }], links: { rel: { [project.pageId]: [item.pageId] } },
        rollups: [{ id: "sum", name: "集計", relationColumnId: "rel", propertyDatabaseId: itemDb,
          propertyKey: "qty", aggregation: "sum" }],
      } },
    ],
    pageMetadata: [{ pageId: projectDb, tags: ["見積"], coverPreset: "aurora" }],
    syncedBlocks: [{ id: "block", name: "注意", content: "原文", updatedAt: 1 }],
  } })).toMatchObject({ ok: true });
  source.close();
  const original = readFileSync(sourcePath);
  const { binding } = await migrateDesktopWorkspace({ sourcePath, cloudDirectory, migrationId: "copy", metadata: null });
  const copy = join(cloudDirectory, "cloud.sqlite"), frozen = readFileSync(copy);
  const seed = { ...mock, directory: cloudDirectory, binding };
  const server = (await mockFromDesktopCopy(seed))!;
  const handle = server.protocol.handle.bind(server.protocol);
  const spy = vi.spyOn(server.protocol, "handle");
  const requests = () => spy.mock.calls.map(([, req]) => req as SyncRequest);
  const macOptions = { enabled: true, directory, server, target };
  const webOptions = { enabled: true, indexedDB: new IDBFactory(), locks: lockManager(),
    server, target: { ...target, deviceId: "web" } };
  async function open(device: "mac" | "web", initialize = false) {
    const replica = device === "mac"
      ? await openMac({ ...macOptions, initialize }) : await openWeb({ ...webOptions, initialize });
    if (!replica) throw new Error("Expected opt-in");
    opened.push(replica);
    return replica;
  }
  function check(data: CloudContent) {
    const member = data.members.find(row => row.pageId === item.pageId)!;
    const record = projection(data.pages.find(p => p.id === item.pageId)!, member);
    const { formulas } = data.databases.find(row => row.pageId === itemDb)!;
    const { relations } = data.databases.find(row => row.pageId === projectDb)!;
    expect(evaluateFormula(formulas[0].expression, settings.properties, record)).toEqual({ ok: true, value: 4700 });
    expect(relations.links.rel[project.pageId]).toEqual([item.pageId]);
    expect(computeRollupValue(relations.rollups[0], [{ ...record, id: item.pageId }])).toBe("4");
  }
  function originalIntact() {
    expect(readFileSync(sourcePath).equals(original)).toBe(true);
    expect(readFileSync(copy).equals(frozen)).toBe(true);
    expect(readFileSync(join(assets, attached.id), "utf8")).toBe("初版");
  }
  return { root, copy, seed, directory, attached, itemDb, item, projectDb, project, check, originalIntact,
    macOptions, webOptions, open, server, handle, spy, requests };
}

function patch(row: RecordProjection, qty: number, file?: string) {
  const { pageId, databasePageId, revision } = row;
  return { type: "save:commit" as const, operation: {
    operationId: crypto.randomUUID(), sessionId: "estimate", seq: revision + 1, pageId, databasePageId, revision,
    patch: { title: "明細 " + qty }, values: { qty, ...(file && { file: "folio-asset://" + file }) },
  } };
}

it("defaults off, rejects incomplete or mismatched imports and never initializes from an unverified snapshot", async () => {
  const f = await setup();
  expect(await openMac({ ...f.macOptions, enabled: undefined, initialize: true })).toBeUndefined();
  expect(await openWeb({ ...f.webOptions, enabled: undefined, initialize: true })).toBeUndefined();
  expect(existsSync(f.directory)).toBe(false);
  expect(await f.webOptions.indexedDB.databases()).toEqual([]);
  expect(f.requests()).toEqual([]);
  await expect(mockFromDesktopCopy({ ...f.seed, binding: { ...f.seed.binding, migrationId: "wrong" } })).rejects.toThrow();
  const db = new DatabaseSync(f.copy);
  db.exec("UPDATE cloud_migration SET manifest_sha256=NULL");
  db.close();
  await expect(mockFromDesktopCopy(f.seed)).rejects.toThrow("Incomplete");
  f.spy.mockImplementation(async (p, req) => {
    const result = await f.handle(p, req);
    return result.body instanceof Blob ? { status: 200, body: new Blob(["broken"]) } : result;
  });
  await expect(f.open("web", true)).rejects.toThrow("snapshot");
  await expect(f.open("web")).rejects.toThrow("Missing");
});

it("round-trips M0 settings, ordinary record saves, history and two generations of attachments", async () => {
  const f = await setup();
  let mac = await f.open("mac", true), web = await f.open("web", true);
  expect(mac.view).toMatchObject({ status: "local", synced: false });
  expect(await (await web.attachment(f.attached.id)).text()).toBe("初版");
  const before = await mac.read();
  before.metadata.data.databases.reverse();
  before.metadata.data.databases.find(db => db.pageId === f.itemDb)!.formulas[0].expression += " - 100";
  const request = { type: "workspace:metadata" as const, ...before.metadata };
  const saved = await mac.save(before.generation, request);
  expect(saved).toMatchObject({ ok: true, revision: 2 });
  expect(await mac.save(before.generation, request)).toEqual(saved);
  expect(mac.view).toMatchObject({ status: "pending", pendingCount: 1 });
  await mac.close();
  mac = await f.open("mac");
  expect((await mac.sync()).synced).toBe(true);
  expect((await web.sync()).synced).toBe(true);
  const next = await web.read();
  expect(next.metadata.revision).toBe(2);
  const revised = await prepareAsset(new File(["改訂版"], "改訂.txt"));
  const edit = patch(f.item, 4, revised.id);
  const receipt = await web.save(next.generation, edit, [revised]);
  expect(receipt.record?.values.qty).toBe(4);
  await web.close();
  web = await f.open("web");
  expect(await web.save(next.generation, { ...edit, type: "save:resolve" })).toEqual(receipt);
  expect(await web.save(next.generation, edit)).toEqual(receipt);
  expect(web.view).toMatchObject({ status: "pending", pendingCount: 1 });
  expect((await web.sync()).synced).toBe(true);
  expect((await mac.sync()).synced).toBe(true);
  await mac.close();
  mac = await f.open("mac");
  const { content } = await mac.read();
  f.check(content);
  expect(await cloudManifest(content)).toEqual(await cloudManifest((await web.read()).content));
  expect(content.versions.filter(v => v.pageId === f.item.pageId)).toMatchObject([
    { record: { values: { qty: 3, file: f.attached.url } } },
  ]);
  expect(await sha256(await mac.attachment(revised.id))).toBe(revised.sha256);
  expect(await (await mac.attachment(f.attached.id)).text()).toBe("初版");
  expect(f.requests().filter(r => r.method === "POST")).toHaveLength(2);
  const latest = await web.read();
  latest.metadata.data.databases.find(row => row.pageId === f.itemDb)!.formulas = [];
  await web.save(latest.generation, { type: "workspace:metadata", ...latest.metadata });
  await web.sync();
  await mac.sync();
  await mac.close();
  mac = await f.open("mac");
  expect((await mac.read()).content.databases.find(row => row.pageId === f.itemDb)!.formulas).toEqual([]);
  const initial = await readDesktopCopy(f.seed.directory, f.seed.binding);
  expect(initial.snapshot.content.members.find(r => r.pageId === f.item.pageId)!.values.qty).toBe(3);
  f.originalIntact();
});

it.each(["mac", "web"] as const)("aborts %s document, history, local ACK and outbox as one unit", async device => {
  const f = await setup();
  const first = await f.open(device, true);
  const before = await first.read();
  await first.close();
  const path = join(f.directory, "m1-replica.sqlite");
  function sql(command: string) {
    const db = new DatabaseSync(path);
    try { db.exec(command); } finally { db.close(); }
  }
  if (device === "mac") sql(`CREATE TRIGGER interrupt AFTER INSERT ON cloud_local_replica
    WHEN json_array_length(NEW.data,'$.queue.pending') > 0 BEGIN SELECT RAISE(ABORT,'full'); END`);
  const replica = await f.open(device);
  const put = IDBObjectStore.prototype.put;
  const interrupt = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function(this: IDBObjectStore, ...args) {
    const request = put.apply(this, args);
    if (args[1] === "cloudLocalReplica") request.addEventListener("success", () => this.transaction.abort());
    return request;
  });
  const edit = patch(f.item, 4);
  await expect(replica.save(before.generation, edit)).rejects.toThrow(device === "mac" ? /full/ : /abort/i);
  const metadata = structuredClone(before.metadata);
  metadata.data.syncedBlocks = [];
  await expect(replica.save(before.generation, { ...metadata, type: "workspace:metadata" })).rejects.toThrow();
  interrupt.mockRestore();
  await replica.close();
  if (device === "mac") sql("DROP TRIGGER interrupt");
  const reopened = await f.open(device);
  expect(await reopened.read()).toEqual(before);
  expect(await reopened.save(before.generation, { ...edit, type: "save:resolve" })).toMatchObject({ status: "unknown" });
  expect(reopened.view).toMatchObject({ pendingCount: 0 });
  expect(await reopened.save(before.generation, edit)).toMatchObject({ status: "applied" });
  expect(reopened.view).toMatchObject({ pendingCount: 1 });
  f.originalIntact();
});

it.each(["mac", "web"] as const)("persists a stale page rejection without enqueueing a second edit on %s", async device => {
  const f = await setup();
  const replica = await f.open(device, true);
  await replica.save(0, patch(f.item, 4));
  const before = await replica.read();
  const stale = patch(f.item, 5);
  const receipt = await replica.save(before.generation, stale);
  expect(receipt).toMatchObject({ status: "rejected", operationId: stale.operation.operationId });
  await replica.close();
  const reopened = await f.open(device);
  expect(await reopened.save(before.generation, { ...stale, type: "save:resolve" })).toEqual(receipt);
  expect(await reopened.save(before.generation, stale)).toEqual(receipt);
  expect(await reopened.read()).toEqual(before);
  expect(reopened.view).toMatchObject({ pendingCount: 1 });
  expect((await reopened.sync()).synced).toBe(true);
  expect(f.requests().filter(r => r.method === "POST")).toHaveLength(1);
});

it("SIGKILLs the SQLite sender after /commits and recovers via receipt without another POST", async () => {
  const f = await setup();
  const mac = await f.open("mac", true);
  const edit = patch(f.item, 4);
  await mac.save((await mac.read()).generation, edit);
  await mac.close();
  const outfile = join(f.root, "sender.cjs");
  await build({
    bundle: true, platform: "node", outfile,
    stdin: { resolveDir: process.cwd(), contents: `
      import { openMac } from "./src/cloud-sync/m1-vertical-slice/desktop";
      process.once("message", async ({ directory, target, id }) => {
        const protocol = { handle: (p, request) => new Promise(resolve => {
          process.once("message", resolve);
          process.send({ p, request });
        }) };
        const replica = await openMac({ enabled: true, directory, target, server: { id, protocol } });
        await replica.sync();
      });
    ` },
  });
  const child = fork(outfile, [], { execArgv: [] });
  const exited = once(child, "exit");
  const failed = exited.then(() => { throw new Error("Sender exited before POST"); });
  child.send({ directory: f.directory, target, id: f.server.id });
  let sent: CommitRequest;
  try {
    for (;;) {
      const [{ p, request }] = await Promise.race([once(child, "message", { signal: AbortSignal.timeout(8000) }), failed]);
      const response = await f.server.protocol.handle(p, request);
      expect(response.status).toBe(200);
      if (request.method === "POST") {
        sent = request;
        break;
      }
      child.send(response);
    }
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  expect(child.signalCode).toBe("SIGKILL");
  const reopened = await f.open("mac");
  expect(reopened.view).toMatchObject({ synced: false, pendingCount: 1 });
  expect((await reopened.sync()).synced).toBe(true);
  expect(f.requests().filter(r => r.method === "POST")).toEqual([sent]);
  expect(f.requests().map(r => r.path)).toContain(
    "/v2/workspaces/" + encodeURIComponent(scope.workspaceId) + "/receipts/" + sent.body.operationId);
  const web = await f.open("web", true);
  const { content } = await web.read();
  expect(content.versions.filter(v => v.pageId === f.item.pageId)).toHaveLength(1);
  expect(content).toEqual((await reopened.read()).content);
  f.originalIntact();
});

it("looks up a lost Web response before draining a successor; concurrent wakeups do not resend", async () => {
  const f = await setup();
  const web = await f.open("web", true);
  const first = await web.save(0, patch(f.item, 4));
  await web.save(1, patch(first.record!, 5));
  let dropped = false;
  f.spy.mockImplementation(async (p, req) => {
    const response = await f.handle(p, req);
    if ((req as SyncRequest).method === "POST" && !dropped) {
      dropped = true;
      throw new Error("lost response");
    }
    return response;
  });
  const views = await Promise.all([web.sync(), web.sync()]);
  expect(views.every(view => view.synced)).toBe(true);
  const writes = f.requests().filter(r => r.method === "POST" || r.path.includes("/receipts/"));
  expect(writes.map(r => r.method)).toEqual(["POST", "GET", "POST"]);
  const [firstPost, lookup, secondPost] = writes as [CommitRequest, SyncRequest, CommitRequest];
  expect(lookup.path.endsWith(firstPost.body.operationId)).toBe(true);
  expect(secondPost.body.operationId).not.toBe(firstPost.body.operationId);
  expect((await web.read()).content.versions.filter(v => v.pageId === f.item.pageId)).toHaveLength(2);
});

it("persists received changes without applying during IME, unsaved input or missing/corrupt downloads", async () => {
  const f = await setup();
  const web = await f.open("web", true), mac = await f.open("mac", true);
  const before = await web.read();
  const file = await prepareAsset(new File(["添付"], "添付.txt"));
  await mac.save(0, patch(f.item, 4, file.id), [file]);
  expect((await mac.sync()).synced).toBe(true);
  web.guard("composing", true);
  expect(await web.sync()).toMatchObject({ status: "received", blockedBy: "composing", synced: false });
  web.guard("unsaved", true);
  web.guard("composing", false);
  expect(await web.sync()).toMatchObject({ status: "received", blockedBy: "unsaved", synced: false });
  expect((await web.read()).content).toEqual(before.content);
  await web.close();
  const reopened = await f.open("web");
  const download = vi.spyOn(f.server.files, "reference");
  download.mockRejectedValueOnce(new Error("missing"));
  await expect(reopened.sync()).rejects.toThrow("missing");
  expect(reopened.view).toMatchObject({ status: "received", blockedBy: "attachments", synced: false });
  download.mockResolvedValueOnce(new Blob(["破損"], { type: file.mime }));
  await expect(reopened.sync()).rejects.toThrow();
  expect(reopened.view.synced).toBe(false);
  expect((await reopened.read()).content).toEqual(before.content);
  expect((await reopened.sync()).synced).toBe(true);
  expect(await sha256(await reopened.attachment(file.id))).toBe(file.sha256);
  expect((await reopened.read()).content).toEqual((await mac.read()).content);
  await expect(reopened.save(before.generation, patch(f.item, 9))).rejects.toThrow("Stale");
});

it.each(["local", "cloud", "copy", "merge"] as const)("resolves delete versus edit with %s against the reviewed head", async kind => {
  const f = await setup();
  let web = await f.open("web", true);
  const mac = await f.open("mac", true);
  const local = await web.read(), remote = await mac.read();
  local.metadata.data.syncedBlocks[0].content = "編集";
  remote.metadata.data.syncedBlocks = [];
  await web.save(0, { type: "workspace:metadata", ...local.metadata });
  await mac.save(0, { type: "workspace:metadata", ...remote.metadata });
  expect((await mac.sync()).synced).toBe(true);
  const view = await web.sync();
  expect(view).toMatchObject({ status: "conflict", synced: false });
  if (!view.status || !view.conflicts[0]?.canResolve) throw new Error("Missing preview");
  const { preview } = view.conflicts[0];
  const { content, incoming } = await web.read();
  expect(incoming?.syncedBlocks).toEqual([]);
  expect(content.syncedBlocks[0].content).toBe("編集");
  content.syncedBlocks[0].content = "手動統合";
  await web.resolve(preview, kind === "merge" ? { kind, content } : { kind });
  await expect(web.resolve(preview, { kind: "local" })).rejects.toThrow("Stale");
  await web.close();
  web = await f.open("web");
  expect((await web.sync()).synced).toBe(true);
  expect((await mac.sync()).synced).toBe(true);
  const current = (await web.read()).content;
  expect(current).toEqual((await mac.read()).content);
  expect(current.syncedBlocks[0]?.content).toBe(kind === "merge" ? "手動統合" : kind === "local" ? "編集" : undefined);
  const ids = await web.copyIds();
  expect(ids).toHaveLength(kind === "copy" ? 1 : 0);
  if (kind === "copy") {
    const copy = await web.loadCopy(ids[0]);
    expect(copy.content.syncedBlocks[0].content).toBe("編集");
    expect(await copy.blobs.get(f.attached.id)!.text()).toBe("初版");
  }
  f.originalIntact();
});

it("blocks another writer, stale editor and wrong target; OFF stops transfer but preserves offline edits", async () => {
  const f = await setup();
  const web = await f.open("web", true);
  await expect(f.open("web")).rejects.toThrow("another tab");
  const first = await web.save(0, patch(f.item, 4));
  await expect(web.save(0, patch(f.item, 5))).rejects.toThrow("Stale");
  expect((await web.sync()).synced).toBe(true);
  const requests = f.requests().length;
  web.stop();
  const state = await web.read();
  await web.save(state.generation, patch(first.record!, 6));
  expect(await web.sync()).toMatchObject({ status: null, synced: false });
  expect(f.requests()).toHaveLength(requests);
  await web.close();
  await expect(openWeb({ ...f.webOptions, target: { ...target, ownerId: "other" } })).rejects.toThrow("binding");
  const reopened = await f.open("web");
  expect(f.requests()).toHaveLength(requests);
  expect(reopened.view).toMatchObject({ pendingCount: 1 });
  expect((await reopened.read()).content.members.find(r => r.pageId === f.item.pageId)!.values.qty).toBe(6);
  expect((await reopened.sync()).synced).toBe(true);
  const mac = await f.open("mac", true);
  expect((await mac.read()).content).toEqual((await reopened.read()).content);
  f.originalIntact();
});

it("can also originate from an isolated browser migration without switching the ordinary workspace", async () => {
  const indexedDB = new IDBFactory(), locks = lockManager();
  const sourceName = "folio-web", storage = { getItem: () => null };
  const source = await openWebPageWorkspace({ name: sourceName, indexedDB, locks });
  const page = await source.request<Page>({ type: "create", kind: "page", parentId: null, title: "見積書" });
  const data = { databases: [], pageMetadata: [], syncedBlocks: [{ id: "web", name: "Web", content: "初版", updatedAt: 1 }] };
  expect(await source.request({ type: "workspace:metadata", workspaceId: sourceName, revision: 0, data }))
    .toMatchObject({ ok: true });
  await source.close();
  const migration = { indexedDB, locks, storage, sourceName, workspaceId: scope.workspaceId, migrationId: "copy" };
  const server = (await mockFromWebCopy({ ...mock, migration }))!;
  const options = { indexedDB, locks, server, target: { ...target, deviceId: "web" }, enabled: true };
  const replica = (await openWeb({ ...options, initialize: true }))!;
  const { metadata } = await replica.read();
  expect(metadata.data.syncedBlocks).toEqual(data.syncedBlocks);
  metadata.data.syncedBlocks = [];
  await replica.save(0, { type: "workspace:metadata", ...metadata });
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "税込価格" }] }] };
  const operation = { operationId: crypto.randomUUID(), sessionId: "web", seq: 1, pageId: page.id,
    revision: page.revision, databasePageId: null, patch: { doc } };
  const receipt = await replica.save(1, { type: "save:commit", operation });
  await replica.close();
  const reopened = (await openWeb(options))!;
  expect(reopened.view).toMatchObject({ pendingCount: 2 });
  expect(await reopened.save(1, { type: "save:resolve", operation })).toEqual(receipt);
  expect((await reopened.sync()).synced).toBe(true);
  const { content } = await reopened.read();
  expect(content.pages.find(p => p.id === page.id)?.doc).toEqual(doc);
  expect(content.versions.find(v => v.pageId === page.id)?.doc).toEqual(page.doc);
  await reopened.close();
  // A second migration compares the source generation and the frozen copy.
  await expect(mockFromWebCopy({ ...mock, migration })).resolves.toBeDefined();
});

it("resends the frozen request only after a definitive receipt miss, never after an inconclusive lookup", async () => {
  const f = await setup();
  const mac = await f.open("mac", true);
  await mac.save(0, patch(f.item, 4));
  let lost = false, unavailable = false;
  f.spy.mockImplementation(async (p, raw) => {
    const req = raw as SyncRequest;
    if (req.method === "POST" && !lost) {
      lost = true;
      throw new Error("never delivered");
    }
    if (req.path.includes("/receipts/") && !unavailable) {
      unavailable = true;
      throw new Error("receipt service unavailable");
    }
    return f.handle(p, req);
  });
  expect((await mac.sync()).synced).toBe(true);
  const calls = f.requests().filter(r => r.method === "POST" || r.path.includes("/receipts/"));
  expect(calls.map(r => r.method)).toEqual(["POST", "GET", "GET", "POST"]);
  expect(calls[0]).toEqual(calls[3]);
  expect(calls[1]).toEqual(calls[2]);
});

it("rejects invalid owners, broken references, corrupt or unrelated bytes and reused save keys", async () => {
  const f = await setup();
  const mac = await f.open("mac", true);
  const { metadata } = await mac.read();
  const request = { type: "workspace:metadata" as const, ...metadata };
  expect(await mac.save(0, { ...request, workspaceId: "other" })).toMatchObject({ ok: false });
  metadata.data.databases.find(d => d.pageId === f.projectDb)!.relations.links.rel[f.project.pageId] = ["missing"];
  expect(await mac.save(0, request)).toMatchObject({ ok: false });
  const file = await prepareAsset(new File(["secret"], "unrelated.txt"));
  await expect(mac.save(0, patch(f.item, 4, file.id), [{ ...file, sha256: "0".repeat(64) }])).rejects.toThrow();
  await expect(mac.save(0, patch(f.item, 4), [file])).rejects.toThrow("Unreferenced");
  await expect(mac.save(0, patch(f.item, 4, file.id))).rejects.toThrow("attachment");
  expect((await mac.read()).generation).toBe(0);
  expect(mac.view).toMatchObject({ pendingCount: 0 });
  const save = patch(f.item, 4);
  await mac.save(0, save);
  save.operation.values.qty = 9;
  expect(await mac.save(0, save)).toMatchObject({ status: "rejected" });
  expect(mac.view).toMatchObject({ pendingCount: 1 });
  await mac.close();
  await expect(f.open("mac", true)).rejects.toThrow("already initialized");
  const recovered = await f.open("mac");
  expect(recovered.view).toMatchObject({ pendingCount: 1 });
  expect((await recovered.sync()).synced).toBe(true);
  expect(f.requests().filter(r => r.method === "POST")).toHaveLength(1);
  f.originalIntact();
});
