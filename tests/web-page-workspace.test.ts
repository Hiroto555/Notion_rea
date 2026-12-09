import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "../src/persistence/store";
import { idbRequest, saveReceiptIndex, transact, WORKSPACE_DB_VERSION } from "../src/platform/web/indexeddb";
import { openWebPageWorkspace } from "../src/platform/web/page-workspace";
import { emptyCrashRecoverySnapshot, type CrashRecoveryRead } from "../src/shared/crash-recovery";
import { preparePageCreation, preparePageDuplication, type PageOperationResult } from "../src/shared/page-operation";
import { operationFingerprint, type SaveOperation, type SaveResult } from "../src/shared/save-contract";
import { emptyDatabase } from "../src/shared/types";
import { prepareLegacyMigration, type LegacyMigrationPreview } from "../src/shared/legacy-migration-operation";
import type { Doc, Page, Request, Snapshot, Version } from "../src/shared/types";
import type { SearchResultPage } from "../src/shared/search-snippet";
import { legacyVersionRow } from "./fixtures/database-parity";

const name = "test";
const doc = (text: string): Doc => ({
  type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

function lockManager() {
  const held = new Set<string>();
  return { request: (async (key: string, options: LockOptions, callback: LockGrantedCallback<unknown>) => {
    expect(options).toEqual({ mode: "exclusive", ifAvailable: true });
    if (held.has(key)) return callback(null);
    held.add(key);
    try { return await callback({ name: key, mode: "exclusive" }); }
    finally { held.delete(key); }
  }) as LockManager["request"] };
}

function fixture() {
  const indexedDB = new IDBFactory();
  const locks = lockManager();
  return {
    indexedDB, open: (override = locks, onVersionChange?: (next: number | null) => void) =>
      openWebPageWorkspace({ name, indexedDB, locks: override, onVersionChange }),
  };
}

type Transport = Awaited<ReturnType<typeof openWebPageWorkspace>>["request"];
const load = (request: Transport) => request<Snapshot>({ type: "load" });
const create = (request: Transport, title: string, parentId: string | null = null) =>
  request<Page>({ type: "create", kind: "page", title, parentId });
const saveOperation = (page: Page, text: string): SaveOperation => ({
  operationId: crypto.randomUUID(), sessionId: "edit", seq: 1,
  databasePageId: null, pageId: page.id, revision: page.revision,
  patch: { title: text, doc: doc(text) },
});

function oldDatabase(factory: IDBFactory, page?: Page) {
  const req = factory.open(name, 1);
  req.onupgradeneeded = () => {
    const pages = req.result.createObjectStore("pages", { keyPath: "id" });
    const settings = req.result.createObjectStore("settings", { keyPath: "key" });
    const versions = req.result.createObjectStore("versions", { keyPath: "id", autoIncrement: true });
    versions.createIndex("pageId", "pageId");
    if (page) {
      pages.add(page);
      settings.add({ key: "activePage", value: page.id });
      versions.add({ pageId: page.id, title: "old title", doc: doc("old body"), createdAt: 0 });
    }
  };
  return idbRequest(req);
}

async function oldRecoveryLayout(factory: IDBFactory, version: number, priorResult?: SaveResult) {
  const open = factory.open(name, version);
  open.onupgradeneeded = () => {
    const receipts = open.result.createObjectStore("receipts", { keyPath: ["lane", "id"] });
    if (version === 3) receipts.createIndex(saveReceiptIndex, ["result.page.id", "result.pageId", "result.sessionId"]);
    const drafts = open.result.createObjectStore("drafts", { keyPath: "key" });
    if (priorResult) {
      receipts.add({ lane: "operation", id: priorResult.operationId, fingerprint: priorResult.fingerprint, result: priorResult });
      drafts.add({ key: "current", generation: 1, snapshot: emptyCrashRecoverySnapshot() });
    }
    open.result.createObjectStore("meta", { keyPath: "key" }).add({ key: "format", value: "folio-web-workspace" });
  };
  (await idbRequest(open)).close();
}

afterEach(() => vi.restoreAllMocks());

describe("IndexedDB workspace lifecycle", () => {
  it("initializes once, persists settings and never reseeds an intentionally empty workspace", async () => {
    const f = fixture();
    const first = await f.open();
    const { pages: [seed], settings } = await load(first.request);
    expect(seed.title).toBe("ようこそ、Folioへ");
    expect(settings.activePage).toBe(seed.id);
    await first.request({ type: "setting", key: "theme", value: "dark" });
    await first.close();
    const reopened = await f.open();
    expect(await load(reopened.request)).toEqual({ pages: [seed], settings: { ...settings, theme: "dark" } });
    expect(await reopened.request({ type: "startup:status" })).toEqual({ mode: "writable" });
    await reopened.request({ type: "trash", id: seed.id });
    expect(await reopened.request({ type: "purgeTrash" })).toEqual([seed.id]);
    await reopened.close();
    const empty = await f.open();
    expect((await load(empty.request)).pages).toEqual([]);
    await empty.close();
  });

  it.each([1, 2, 3])("upgrades a v%s workspace without reseeding or losing data", async (oldVersion) => {
    const f = fixture();
    const legacy: Page = {
      id: "legacy", doc: doc("body"), title: "title", kind: "page", database: null,
      parentId: null, position: 1, revision: 1, deletedAt: null, favorite: false,
      cover: "", icon: "📄", createdAt: 0, updatedAt: 1,
    };
    (await oldDatabase(f.indexedDB, legacy)).close();
    const operation = saveOperation(legacy, "new");
    const previousSave = { ...operation, operationId: "older", revision: 0 };
    const snapshot = emptyCrashRecoverySnapshot();
    const priorResult: SaveResult = {
      status: "applied", operationId: previousSave.operationId, pageId: legacy.id,
      seq: previousSave.seq, sessionId: previousSave.sessionId,
      fingerprint: await operationFingerprint(previousSave), page: legacy,
    };
    if (oldVersion >= 2) await oldRecoveryLayout(f.indexedDB, oldVersion, priorResult);
    const upgraded = await f.open();
    expect(await load(upgraded.request)).toEqual({ pages: [legacy], settings: { activePage: legacy.id } });
    expect(await upgraded.request({ type: "versions", id: legacy.id })).toMatchObject([{ title: "old title", id: 1 }]);
    expect(await upgraded.request({ type: "recovery:read" })).toEqual(oldVersion >= 2 ?
      { status: "ready", generation: 1, snapshot } : { status: "empty", generation: 0 });
    if (oldVersion >= 2)
      expect(await upgraded.request({ type: "save:resolve", operation: previousSave })).toEqual(priorResult);
    await expect(upgraded.request({ type: "save:commit", operation: { ...operation, seq: 2 } }))
      .resolves.toMatchObject({ status: "applied" });
    if (oldVersion >= 2) {
      const { page: _page, ...compacted } = priorResult;
      expect(await upgraded.request({ type: "save:resolve", operation: previousSave })).toEqual(compacted);
    }
    await upgraded.close();
  });

  it("refuses incompatible versions, leaves malformed v1 untouched, and never falls back to a new database", async () => {
    const f = fixture();
    (await idbRequest(f.indexedDB.open(name, WORKSPACE_DB_VERSION + 1))).close();
    await expect(f.open()).rejects.toMatchObject({ name: "VersionError" });
    expect(await f.indexedDB.databases()).toEqual([{ name, version: WORKSPACE_DB_VERSION + 1 }]);

    const malformed = fixture();
    const request = malformed.indexedDB.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("foreign");
    (await idbRequest(request)).close();
    await expect(malformed.open()).rejects.toThrow("旧版");
    expect(await malformed.indexedDB.databases()).toEqual([{ name, version: 1 }]);
  });

  it("leaves the record-version fixture's inline rows unchanged across a v3 layout upgrade", async () => {
    const f = fixture();
    const legacy: Page = {
      id: "legacy-db", title: "legacy", doc: doc("body"), kind: "database",
      database: { ...emptyDatabase(), rows: [legacyVersionRow] }, position: 1, parentId: null,
      revision: 2, deletedAt: null, favorite: false, cover: "", icon: "▦", createdAt: 1, updatedAt: 2,
    };
    (await oldDatabase(f.indexedDB, legacy)).close();
    await oldRecoveryLayout(f.indexedDB, 3);
    const upgraded = await f.open();
    try {
      expect(await load(upgraded.request)).toEqual({ pages: [legacy], settings: { activePage: legacy.id } });
      await expect(upgraded.request({ type: "migration:preview", databasePageId: legacy.id }))
        .resolves.toMatchObject({ canApply: true, currentRecords: 1 });
      const copy = await upgraded.request<Page>({ type: "duplicate", id: legacy.id, revision: 2 });
      expect(copy.database?.rows).toEqual([legacyVersionRow]);
      await upgraded.request({ type: "trash", id: legacy.id, revision: 2 });
      await upgraded.request({ type: "restore", id: legacy.id, revision: 3 });
      expect((await load(upgraded.request)).pages[0]).toEqual({ ...legacy, revision: 4 });
      const [bodyOnly] = await upgraded.request<Version[]>({ type: "versions", id: legacy.id });
      expect(bodyOnly.database).toBeUndefined();
      await expect(upgraded.request({ type: "restoreVersion", id: legacy.id, versionId: bodyOnly.id, revision: 4 }))
        .resolves.toMatchObject({ title: "old title", doc: doc("old body"), database: legacy.database, revision: 5 });
    } finally { await upgraded.close(); }
  });

  it("clears trash after migrating an inline DB that had no row identities", async () => {
    const f = fixture();
    const legacy: Page = {
      id: "empty-db", title: "Empty", doc: doc("body"), kind: "database", database: emptyDatabase(),
      parentId: null, position: 1, revision: 0, deletedAt: null, favorite: false,
      cover: "", icon: "▦", createdAt: 0, updatedAt: 0,
    };
    (await oldDatabase(f.indexedDB, legacy)).close();
    const web = await f.open();
    try {
      const preview = await web.request<LegacyMigrationPreview>({ type: "migration:preview", databasePageId: legacy.id });
      const operation = prepareLegacyMigration(preview);
      await expect(web.request({ type: "migration:commit", operation })).resolves.toMatchObject({ status: "applied" });
      await web.request({ type: "trash", id: legacy.id, revision: 1 });
      expect(await web.request({ type: "purgeTrash" })).toEqual([legacy.id]);
      expect((await load(web.request)).pages).toEqual([]);
    } finally { await web.close(); }
  });

  it("copies a nested legacy DB through an idempotent page duplication", async () => {
    const f = fixture();
    const root: Page = {
      id: "parent", title: "Source", doc: doc("parent"), kind: "page", database: null,
      parentId: null, position: 1, revision: 0, deletedAt: null, favorite: false,
      cover: "", icon: "📄", createdAt: 0, updatedAt: 0,
    };
    const old = await oldDatabase(f.indexedDB, root);
    const database = { ...emptyDatabase(), rows: [legacyVersionRow] };
    await transact(old, ["pages"], "readwrite", async (tx) => {
      await idbRequest(tx.objectStore("pages").add({ ...root, id: "child-db", kind: "database",
        parentId: root.id, title: "Inline DB", database }));
    });
    old.close();
    const upgraded = await f.open();
    try {
      const operation = preparePageDuplication(root.id, 0);
      const result = await upgraded.request<PageOperationResult>({ type: "page:commit", operation });
      expect(result.status).toBe("applied");
      expect(await upgraded.request({ type: "page:resolve", operation })).toEqual(result);
      expect((await load(upgraded.request)).pages.filter((p) => p.parentId === result.page?.id))
        .toMatchObject([{ title: "Inline DB", database }]);
    } finally { await upgraded.close(); }
  });

  it("reports a blocked upgrade, cancels it when unblocked, and closes on versionchange", async () => {
    const f = fixture();
    const old = await oldDatabase(f.indexedDB);
    await expect(f.open()).rejects.toThrow("別のタブ");
    const inspection = f.indexedDB.open(name, 1);
    old.close();
    (await idbRequest(inspection)).close();
    const onVersionChange = vi.fn();
    const web = await f.open(undefined, onVersionChange);
    expect((await load(web.request)).pages).toEqual([]);
    const newer = await idbRequest(f.indexedDB.open(name, WORKSPACE_DB_VERSION + 1));
    expect(onVersionChange).toHaveBeenCalledWith(WORKSPACE_DB_VERSION + 1);
    await expect(load(web.request)).rejects.toThrow("接続が閉じられました");
    newer.close();
  });

  it("keeps another tab read-only and requires an open with the writer lock for mutations", async () => {
    const f = fixture();
    const first = await f.open();
    const second = await f.open();
    expect(await second.request({ type: "startup:status" })).toMatchObject({ mode: "readOnly" });
    expect(await load(second.request)).toEqual(await load(first.request));
    await expect(create(second.request, "not allowed")).rejects.toThrow("書き込み権限");
    await first.close();
    await expect(create(second.request, "still not allowed")).rejects.toThrow("書き込み権限");
    const next = await f.open();
    expect(await create(next.request, "after acquiring lock")).toMatchObject({ title: "after acquiring lock" });
    await second.close();
    await next.close();
  });

  it("does not initialize or migrate without Web Locks, but can read an existing workspace", async () => {
    const f = fixture();
    vi.stubGlobal("navigator", undefined);
    try {
      const noLocks = () => openWebPageWorkspace({ name, indexedDB: f.indexedDB });
      await expect(noLocks()).rejects.toThrow("初期化・更新");
      expect(await f.indexedDB.databases()).toEqual([]);
      const first = await f.open();
      await first.close();
      const readOnly = await noLocks();
      expect(await readOnly.request({ type: "startup:status" })).toMatchObject({ mode: "readOnly" });
      expect((await load(readOnly.request)).pages).toHaveLength(1);
      await expect(create(readOnly.request, "not allowed")).rejects.toThrow("書き込み権限");
      await readOnly.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ordinary pages", () => {
  it("matches SQLite on the same ordinary-page lifecycle fixture", async () => {
    const directory = mkdtempSync(join(tmpdir(), "folio-page-parity-"));
    const sqlite = new Store(join(directory, "workspace.sqlite"), { versionMinIntervalMs: 120_000 });
    const web = await fixture().open();
    const [{ id: seed }] = (await load(web.request)).pages;
    await web.request({ type: "trash", id: seed });
    await web.request({ type: "purgeTrash" });
    const scenario = async (request: Transport) => {
      const parent = await create(request, "Root");
      const child = await create(request, "Child", parent.id);
      const before = await create(request, "Before");
      const save = saveOperation(parent, "Search title");
      const apply = await request<SaveResult>({ type: "save:commit", operation: save });
      const replay = await request<SaveResult>({ type: "save:resolve", operation: save });
      expect(replay).toEqual(apply);
      const stale = await request<SaveResult>({
        type: "save:commit", operation: { ...save, operationId: "stale" },
      });
      const moved = await request<Page>({ type: "move", id: parent.id, parentId: null, beforeId: before.id, expectedRevision: 1 });
      const duplicateOperation = preparePageDuplication(parent.id, moved.revision);
      const copy = await request<PageOperationResult>({ type: "page:commit", operation: duplicateOperation });
      await request({ type: "setting", key: "theme", value: "dark" });
      const versions = await request<Version[]>({ type: "versions", id: parent.id });
      const restored = await request<Page>({ type: "restoreVersion", id: parent.id, revision: moved.revision, versionId: versions[0].id });
      const source = await request<string>({ type: "pageSource", id: parent.id });
      expect(JSON.parse(source)).toEqual(restored);
      await request({ type: "trash", id: parent.id });
      const search = await request<SearchResultPage[]>({ type: "search", query: "search" });
      expect((await load(request)).pages.find(({ id }) => id === child.id)?.deletedAt).not.toBeNull();
      await request({ type: "restore", id: parent.id });
      const snapshot = await load(request);
      const byId = new Map(snapshot.pages.map((page) => [page.id, page.title]));
      expect(snapshot.pages.find(({ id }) => id === child.id)?.deletedAt).toBeNull();
      return {
        statuses: [apply.status, stale.status, copy.status],
        matches: search.map(({ title }) => title),
        copies: snapshot.pages.filter(({ parentId }) => parentId === copy.page?.id).map(({ title }) => title),
        pages: snapshot.pages.map(({ parentId, title, revision, position }) =>
          [parentId === null ? "" : byId.get(parentId)!, title, revision, position] as const)
          .sort(([left], [right]) => left.localeCompare(right)),
        versions: (await request<Version[]>({ type: "versions", id: parent.id })).map(({ title, doc }) => [title, doc]),
        settings: { theme: snapshot.settings.theme },
      };
    };
    try {
      const result = await scenario(web.request);
      expect(result).toEqual(await scenario(async <T>(request: Request) => sqlite.handle(request) as T));
      expect(result.statuses).toEqual(["applied", "rejected", "applied"]);
      expect(result.matches).toEqual(["Search title のコピー"]);
      expect(result.copies).toEqual(["Child"]);
    } finally {
      await web.close();
      sqlite.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses unsafe moves, stale undo, wrong-page history and stale purge confirmation", async () => {
    const web = await fixture().open();
    const parent = await create(web.request, "Parent");
    const child = await create(web.request, "Child", parent.id);
    await expect(web.request({ type: "move", id: parent.id, parentId: child.id, beforeId: null }))
      .rejects.toThrow("子孫");
    const updated = await web.request<Page>({
      type: "update", id: child.id, revision: child.revision, patch: { title: "Edited" },
    });
    const [version] = await web.request<Version[]>({ type: "versions", id: child.id });
    await expect(web.request({ type: "restoreVersion", id: parent.id, versionId: version.id }))
      .rejects.toThrow("履歴");
    vi.spyOn(Date, "now").mockReturnValue(1000);
    await web.request({ type: "trash", id: child.id, revision: updated.revision });
    await web.request({ type: "trash", id: parent.id });
    await expect(web.request({ type: "restore", id: parent.id, revision: parent.revision })).rejects.toThrow("版");
    await expect(web.request({ type: "purgeTrash", id: child.id, expected: [] })).rejects.toThrow("ゴミ箱");
    await web.request({ type: "restore", id: parent.id });
    expect((await load(web.request)).pages.find(({ id }) => id === child.id)?.deletedAt).not.toBeNull();
    expect(await web.request({ type: "purgeTrash", id: child.id })).toEqual([child.id]);
    expect(await web.request({ type: "versions", id: child.id })).toEqual([]);
    await web.close();
  });

  it("reparents and reorders pages without changing either sibling's position", async () => {
    const f = fixture();
    const web = await f.open();
    const destination = await create(web.request, "Destination");
    const a = await create(web.request, "A", destination.id);
    const c = await create(web.request, "C", destination.id);
    const b = await create(web.request, "B");
    const move = { type: "move", id: b.id, parentId: destination.id, beforeId: c.id, expectedRevision: 0 } as const;
    expect(await web.request(move)).toMatchObject({ parentId: destination.id, position: 1.5, revision: 1 });
    await expect(web.request(move)).rejects.toThrow("版");
    expect(await web.request({ ...move, expectedRevision: 1 })).toMatchObject({ revision: 1 });
    await web.close();
    const reopened = await f.open();
    const siblings = (await load(reopened.request)).pages.filter((page) => page.parentId === destination.id);
    expect(siblings.map(({ id }) => id)).toEqual([a.id, b.id, c.id]);
    expect([siblings[0], siblings[2]]).toEqual([a, c]);
    await reopened.close();
  });

  it("rejects unsupported capabilities, variants, and malformed requests instead of fabricating success", async () => {
    const web = await fixture().open();
    const [page] = (await load(web.request)).pages;
    await expect(web.request({ type: "record:get", pageId: page.id })).rejects.toThrow("所属");
    await expect(web.request({ type: "attach" })).rejects.toMatchObject({ code: "UNSUPPORTED_WEB_REQUEST" });
    await expect(web.request({ type: "update", id: page.id, revision: 0, patch: { cover: "blob:temporary" } })).rejects.toThrow("添付");
    await expect(web.request({ type: "move" } as Request)).rejects.toThrow(TypeError);
    await web.close();
  });

  it("coalesces frequent autosaves without losing restore points or the pre-restore version", async () => {
    const web = await fixture().open();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    let page = await create(web.request, "Original");
    const autosave = async (title: string) => {
      const result = await web.request<SaveResult>({ type: "save:commit", operation: saveOperation(page, title) });
      page = result.page!;
    };
    await autosave("First edit");
    clock.mockReturnValue(2_000);
    await autosave("Second edit");
    clock.mockReturnValue(121_000);
    await autosave("Third edit");
    const versions = () => web.request<Version[]>({ type: "versions", id: page.id });
    const history = await versions();
    expect(history.map(({ title }) => title)).toEqual(["Second edit", "Original"]);
    await web.request({ type: "restoreVersion", id: page.id, versionId: history[1].id, revision: page.revision });
    expect((await versions()).map(({ title }) => title)).toEqual(["Third edit", "Second edit", "Original"]);
    await web.close();
  });
});

describe("durable writes and recovery", () => {
  it("compacts only superseded save acknowledgements and preserves their identity on reopen", async () => {
    const f = fixture();
    const web = await f.open();
    const base = await create(web.request, "Before");
    const a = saveOperation(base, "First");
    const first = await web.request<SaveResult>({ type: "save:commit", operation: a });
    const other = { ...saveOperation(first.page!, "Other lane"), sessionId: "other" };
    const otherResult = await web.request<SaveResult>({ type: "save:commit", operation: other });
    const stale = { ...saveOperation(base, "Stale"), seq: 2 };
    expect(await web.request({ type: "save:commit", operation: stale })).toMatchObject({ status: "rejected" });
    expect(await web.request({ type: "save:resolve", operation: a })).toEqual(first);
    const b = { ...saveOperation(otherResult.page!, "Second"), seq: 3 };
    const second = await web.request<SaveResult>({ type: "save:commit", operation: b });
    await web.close();

    const reopened = await f.open();
    const { page: _page, ...compacted } = first;
    expect(await reopened.request({ type: "save:resolve", operation: a })).toEqual(compacted);
    expect(await reopened.request({ type: "save:commit", operation: a })).toEqual(compacted);
    expect(await reopened.request({ type: "save:resolve", operation: b })).toEqual(second);
    expect(await reopened.request({ type: "save:resolve", operation: other })).toEqual(otherResult);
    expect((await load(reopened.request)).pages.find(({ id }) => id === base.id)).toEqual(second.page);
    await reopened.close();
  });

  it("replays creation after reload, but refuses changed input with the same ID", async () => {
    const f = fixture();
    const first = await f.open();
    const operation = preparePageCreation("New", null, doc("Initial body"));
    expect(await first.request({ type: "page:resolve", operation })).toMatchObject({ status: "unknown" });
    const committed = await first.request<PageOperationResult>({ type: "page:commit", operation });
    expect(committed).toMatchObject({ status: "applied", page: { doc: doc("Initial body"), revision: 0 } });
    await first.close();
    const next = await f.open();
    expect(await next.request({ type: "page:resolve", operation })).toEqual(committed);
    expect(await next.request({ type: "page:commit", operation })).toEqual(committed);
    expect(await next.request({ type: "page:commit", operation: {
      ...operation, command: { kind: "createPage", title: "Different", parentId: null },
    } })).toMatchObject({ status: "rejected" });
    expect((await load(next.request)).pages.filter(({ title }) => title === "New")).toHaveLength(1);
    await next.close();
  });

  it.each(["late abort", "quota"])("rolls back page, history and receipt on %s", async (failure) => {
    const web = await fixture().open();
    const page = await create(web.request, "Before");
    const operation = saveOperation(page, "After");
    const add = IDBObjectStore.prototype.add;
    let receiptRequestSucceeded = false;
    const spy = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
      this: IDBObjectStore, value, key,
    ) {
      if (this.name === "receipts" && failure === "quota")
        throw new DOMException("Simulated quota limit", "QuotaExceededError");
      const request = add.call(this, value, key);
      if (this.name === "receipts") request.addEventListener("success", () => {
        receiptRequestSucceeded = true;
        this.transaction.abort();
      });
      return request;
    });
    await expect(web.request({ type: "save:commit", operation })).rejects.toMatchObject({
      name: failure === "late abort" ? "AbortError" : "QuotaExceededError",
    });
    expect(receiptRequestSucceeded).toBe(failure === "late abort");
    spy.mockRestore();
    expect(await web.request({ type: "save:resolve", operation })).toMatchObject({ status: "unknown" });
    expect(await web.request({ type: "versions", id: page.id })).toEqual([]);
    expect((await load(web.request)).pages.find(({ id }) => id === page.id)).toEqual(page);
    expect(await web.request({ type: "save:commit", operation })).toMatchObject({ status: "applied" });
    await web.close();
  });

  it("fences competing revisions and draft generations inside transactions across two connections", async () => {
    const f = fixture();
    const first = await f.open();
    // Distinct lock managers deliberately bypass the host's single-writer
    // policy to exercise the underlying IndexedDB concurrency fences.
    const second = await f.open(lockManager());
    const page = await create(first.request, "Value");
    const a = saveOperation(page, "A"), b = saveOperation(page, "B");
    const saves = await Promise.all([
      first.request<SaveResult>({ type: "save:commit", operation: a }),
      second.request<SaveResult>({ type: "save:commit", operation: b }),
    ]);
    expect(saves.map(({ status }) => status).sort()).toEqual(["applied", "rejected"]);
    expect(await first.request({ type: "versions", id: page.id })).toHaveLength(1);
    const aDraft = { ...emptyCrashRecoverySnapshot(), unverifiedInputs: [{ reason: "A", input: { body: "A" } }] };
    const bDraft = { ...emptyCrashRecoverySnapshot(), unverifiedInputs: [{ reason: "B", input: { body: "B" } }] };
    const writes = await Promise.allSettled([
      first.request<CrashRecoveryRead>({ type: "recovery:write", expectedGeneration: 0, snapshot: aDraft }),
      second.request<CrashRecoveryRead>({ type: "recovery:write", expectedGeneration: 0, snapshot: bDraft }),
    ]);
    const winner = writes.find((write) => write.status === "fulfilled");
    expect(writes.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(winner?.value).toMatchObject({ status: "ready", generation: 1 });
    await first.close();
    await second.close();
    const reopened = await f.open();
    expect(await reopened.request({ type: "save:resolve", operation: a })).toEqual(saves[0]);
    expect(await reopened.request({ type: "save:resolve", operation: b })).toEqual(saves[1]);
    expect(await reopened.request({ type: "save:resolve", operation: { ...a, patch: { title: "Different" } } }))
      .toMatchObject({ status: "rejected", message: expect.stringContaining("同じ操作ID") });
    expect(await reopened.request({ type: "recovery:read" })).toEqual(winner?.value);
    const snapshot = winner!.value.snapshot!;
    expect(await reopened.request({ type: "recovery:write", expectedGeneration: 0, snapshot })).toEqual(winner?.value);
    expect(await reopened.request({ type: "recovery:write", expectedGeneration: 1, snapshot: emptyCrashRecoverySnapshot() }))
      .toMatchObject({ status: "ready", generation: 2 });
    await reopened.close();
  });

  it("does not treat a malformed draft as empty or overwrite it", async () => {
    const f = fixture();
    const web = await f.open();
    const db = await idbRequest(f.indexedDB.open(name, WORKSPACE_DB_VERSION));
    const malformed = { key: "current", generation: 1, snapshot: { schemaVersion: 9000 } };
    await transact(db, ["drafts"], "readwrite", (tx) => idbRequest(tx.objectStore("drafts").put(malformed)));
    expect(await web.request({ type: "recovery:read" })).toMatchObject({ status: "blocked" });
    await expect(web.request({ type: "recovery:write", expectedGeneration: 1, snapshot: emptyCrashRecoverySnapshot() })).rejects.toThrow();
    expect(await transact(db, ["drafts"], "readonly", (tx) => idbRequest(tx.objectStore("drafts").get("current"))))
      .toEqual(malformed);
    db.close();
    await web.close();
  });

  it("copies recovery input once without changing its source or retrying retained operations", async () => {
    const f = fixture();
    const web = await f.open();
    const before = await create(web.request, "Source");
    const input = { title: "Recovery", doc: doc("Recovered body"), sourcePageId: before.id, payload: saveOperation(before, "Retained") };
    const request = { type: "recovery:copy", recoveryId: "copy-1", input } as const;
    const copy = await web.request<Page>(request);
    expect(copy.recoveredFrom?.pageId).toBe(before.id);
    expect(copy.doc.content?.at(-1)?.content?.[0].text).toContain(input.payload.operationId);
    await web.close();
    const next = await f.open();
    expect(await next.request(request)).toEqual(copy);
    await expect(next.request({ ...request, input: { ...input, title: "Other" } })).rejects.toThrow("different input");
    expect((await load(next.request)).pages.find(({ id }) => id === before.id)).toEqual(before);
    expect(await next.request({ type: "save:resolve", operation: input.payload })).toMatchObject({ status: "unknown" });
    await next.close();
  });
});
