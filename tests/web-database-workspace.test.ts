import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { expect, it, onTestFinished, vi } from "vitest";
import { buildChart } from "../src/database/chart-view";
import { commitLegacyMigration, previewLegacyMigration } from "../src/persistence/legacy-migration-operation";
import { commitPropertyOperation, previewPropertyOperation } from "../src/persistence/property-operations";
import { Store } from "../src/persistence/store";
import { databaseReceiptIndex, idbRequest, transact, WORKSPACE_DB_VERSION } from "../src/platform/web/indexeddb";
import { openWebPageWorkspace } from "../src/platform/web/page-workspace";
import { encodeWebBackup, decodeWebBackup } from "../src/platform/web/workspace-backup";
import { prepareDatabaseCreation, type DatabaseOperation, type DatabaseOperationResult, type DatabaseReadSnapshot } from "../src/shared/database-operation";
import { prepareLegacyMigration, type LegacyMigrationPreview, type LegacyMigrationResult } from "../src/shared/legacy-migration-operation";
import { preparePropertyOperation, type PropertyOperationResult, type PropertyPreviewResult } from "../src/shared/property-operation";
import { type SaveOperation, type SaveResult } from "../src/shared/save-contract";
import { blankDoc, emptyDatabase, type DatabaseProjection, type DatabaseSettings, type Page, type RecordProjection, type Request, type Snapshot, type Version } from "../src/shared/types";
import { chartSettings, chartSettingsFixture, migratedRows, pie, r5Settings, r5Values, subitemTitles } from "./fixtures/database-parity";

const name = "database-parity";
const locks = { request: (async (key: string, _: LockOptions, callback: LockGrantedCallback<unknown>) =>
  callback({ name: key, mode: "exclusive" })) as LockManager["request"] };
type Transport = Awaited<ReturnType<typeof openWebPageWorkspace>>["request"];

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "folio-web-records-")), path = join(dir, "workspace.sqlite");
  const indexedDB = new IDBFactory();
  const connections = new Set<Awaited<ReturnType<typeof openWebPageWorkspace>>>();
  const open = async () => {
    const connection = await openWebPageWorkspace({ name, indexedDB, locks });
    connections.add(connection);
    return connection;
  };
  let sqlite = new Store(path, { versionMinIntervalMs: 120_000 });
  const web = await open();
  onTestFinished(async () => {
    await Promise.all([...connections].map((connection) => connection.close()));
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const assetsPath = join(dir, "assets");
  mkdirSync(assetsPath, { recursive: true });
  const desktop: Transport = async <T>(r: Request) => {
    if (r.type === "migration:preview") return previewLegacyMigration(sqlite, r.databasePageId) as T;
    if (r.type === "migration:commit")
      return commitLegacyMigration(sqlite, r.operation, { assetsPath, snapshotRoot: join(dir, "backups") }) as T;
    if (r.type === "property:preview") return previewPropertyOperation(sqlite, r) as T;
    if (r.type === "property:commit") return commitPropertyOperation(sqlite, r.operation) as T;
    return sqlite.handle(r) as T;
  };
  return { indexedDB, web, open, desktop, reopenDesktop() {
    sqlite.close();
    sqlite = new Store(path, { versionMinIntervalMs: 120_000 });
  } };
}

const operation = (command: DatabaseOperation["command"]): DatabaseOperation => ({
  operationId: crypto.randomUUID(), sessionId: "database-tests", seq: 1, command,
});
const commit = (request: Transport, operation: DatabaseOperation) =>
  request<DatabaseOperationResult>({ type: "database:commit", operation });
const createOwner = async (request: Transport, title: string, settings?: DatabaseSettings) => {
  const result = await commit(request, prepareDatabaseCreation(title, null, settings));
  expect(result.status, result.message).toBe("applied");
  return result.page!;
};
const read = (request: Transport, databasePageId: string) =>
  request<DatabaseReadSnapshot>({ type: "database:read", databasePageId });
const recordRead = (request: Transport, pageId: string) =>
  request<{ page: Page; record: RecordProjection }>({ type: "record:read", pageId });
const versionList = (request: Transport, id: string) => request<Version[]>({ type: "versions", id });

function normalized(database: DatabaseProjection) {
  const titles = new Map(database.records.map((record) => [record.pageId, record.title]));
  return {
    settings: database.settings, revision: database.revision,
    records: database.records.map(({ pageId: _, databasePageId: _owner, parentRecordId, deletedAt, ...record }) =>
      ({ ...record, parent: parentRecordId ? titles.get(parentRecordId) : undefined, deleted: deletedAt !== null })),
  };
}

it("matches database-operations-r5 owner/settings, typed values, fingerprints and stale revisions", async () => {
  const f = await fixture();
  async function exercise(request: Transport) {
    const owner = await createOwner(request, "Tasks", r5Settings);
    const draft = operation({ kind: "createRecord", databasePageId: owner.id, revision: owner.revision,
      title: "New row", values: r5Values });
    const unknown = await request<DatabaseOperationResult>({ type: "database:resolve", operation: draft });
    expect(unknown.status).toBe("unknown");
    const saved = await commit(request, draft);
    expect(saved.status, saved.message).toBe("applied");
    expect(saved.fingerprint).toBe(unknown.fingerprint);
    expect(await commit(request, draft)).toEqual(saved);
    const changed = { ...draft, command: { ...draft.command, title: "Not a replay" } } as DatabaseOperation;
    expect((await commit(request, changed)).status).toBe("rejected");
    const invalid = operation({ ...draft.command, kind: "createRecord", databasePageId: owner.id, title: "Bad",
      revision: owner.revision, values: { estimate: "3" } });
    expect((await commit(request, invalid)).status).toBe("rejected");
    const update = operation({ kind: "updateDatabase", databasePageId: owner.id, revision: owner.revision,
      patch: { width: "wide", title: "Updated" }, settings: r5Settings });
    expect((await commit(request, update)).status).toBe("applied");
    expect((await commit(request, { ...draft, operationId: "stale-owner" })).status).toBe("rejected");
    const { page, database } = await read(request, owner.id);
    expect(page).toMatchObject({ title: "Updated", width: "wide", revision: 1 });
    expect(page.database?.rows).toEqual([]);
    expect(await request({ type: "database:load", databasePageId: owner.id })).toEqual(database);
    return normalized(database);
  }
  expect(await exercise(f.web.request)).toEqual(await exercise(f.desktop));
});

it("bounds full DB receipts while retaining the identity of an evicted creation", async () => {
  const f = await fixture();
  const request = f.web.request;
  const owner = await createOwner(request, "Receipt storage", r5Settings);
  const first = operation({ kind: "createRecord", databasePageId: owner.id, revision: 0, title: "First", values: r5Values });
  const applied = await commit(request, first);
  expect(applied.status).toBe("applied");
  const raw = await idbRequest(f.indexedDB.open(name, WORKSPACE_DB_VERSION));
  onTestFinished(() => raw.close());
  // Saturate the history without creating hundreds of unrelated pages.
  await transact(raw, ["receipts"], "readwrite", async (tx) => {
    const store = tx.objectStore("receipts");
    for (let n = 0; n < 200; n++) {
      await idbRequest(store.add({ lane: "operation", id: "newer-" + n, fingerprint: "other",
        result: { ...applied, page: { ...applied.page!, updatedAt: applied.page!.updatedAt + n + 1 } } }));
    }
  });
  const latest = { ...first, operationId: "latest", command: { ...first.command, kind: "createRecord", databasePageId: owner.id,
    revision: 0, title: "Second", values: r5Values } } satisfies DatabaseOperation;
  const latestAck = await commit(request, latest);
  expect(latestAck.status).toBe("applied");
  await f.web.close();
  const { request: reopened } = await f.open();
  expect(await reopened({ type: "database:resolve", operation: latest })).toEqual(latestAck);
  expect(await reopened({ type: "database:resolve", operation: first })).toMatchObject({ status: "unknown" });
  expect((await commit(reopened, first)).status).toBe("unknown");
  expect((await commit(reopened, { ...latest, operationId: first.operationId })).status).toBe("rejected");
  expect((await read(reopened, owner.id)).database.records).toHaveLength(2);
  expect(await transact(raw, ["receipts"], "readonly", (tx) =>
    idbRequest(tx.objectStore("receipts").index(databaseReceiptIndex).count()))).toBe(200);
});

it("matches database-chart and record-subitems across reopen, rejecting cross-owner, stale and cyclic changes", async () => {
  const f = await fixture();
  const settings = chartSettings(chartSettingsFixture);
  async function exercise(request: Transport) {
    const owner = await createOwner(request, subitemTitles.owner, chartSettingsFixture);
    const created = await commit(request, operation({ kind: "createRecord", databasePageId: owner.id,
      revision: 0, title: subitemTitles.parent, values: { tag: "keep", amount: 5, flag: false } }));
    const parent = created.record!;
    const addChild = operation({ kind: "createRecord", databasePageId: owner.id, revision: 0,
      title: subitemTitles.child, values: { tag: "skip", amount: 2 }, parent: { pageId: parent.pageId, revision: 0 } });
    const child = (await commit(request, addChild)).record!;
    expect(child.parentRecordId).toBe(parent.pageId);
    expect((await recordRead(request, child.pageId)).page.parentId).toBeNull();
    const foreignOwner = await createOwner(request, "Foreign");
    const foreign = await request<RecordProjection>({ type: "record:create", title: "Foreign",
      databasePageId: foreignOwner.id, values: {} });
    const reparent = (pageId: string, parentRecordId: string | null, revision = 0) =>
      request({ type: "record:reparent", databasePageId: owner.id, pageId, parentRecordId, revision });
    const before = await read(request, owner.id);
    await expect(reparent(parent.pageId, child.pageId)).rejects.toThrow("循環");
    await expect(reparent(child.pageId, foreign.pageId)).rejects.toThrow("同じデータベース");
    await expect(reparent(child.pageId, null, 2)).rejects.toThrow();
    expect(await read(request, owner.id)).toEqual(before);
    const chart = await commit(request, operation({ kind: "updateDatabase", databasePageId: owner.id,
      revision: 0, settings, patch: {} }));
    expect(chart.status, chart.message).toBe("applied");
    await expect(reparent(child.pageId, null)).resolves.toMatchObject({ revision: 1 });
    await expect(reparent(child.pageId, parent.pageId, 1)).resolves.toMatchObject({ parentRecordId: parent.pageId, revision: 2 });
    const duplicate = await request<Page>({ type: "duplicate", id: owner.id, revision: 1 });
    return { owner, duplicate, addChild };
  }
  const web = await exercise(f.web.request), desktop = await exercise(f.desktop);
  await f.web.close();
  const reopened = await f.open();
  f.reopenDesktop();
  expect((await commit(reopened.request, web.addChild)).status).toBe("applied");
  for (const key of ["owner", "duplicate"] as const) {
    const left = (await read(reopened.request, web[key].id)).database;
    const right = (await read(f.desktop, desktop[key].id)).database;
    expect(normalized(left)).toEqual(normalized(right));
    expect(left.settings).toEqual(settings);
    expect(buildChart(pie, left.settings.properties, left.records)).toEqual(buildChart(pie, right.settings.properties, right.records));
  }
});

it("matches SQLite for record history and transactional property changes, including stale previews", async () => {
  const f = await fixture();
  async function exercise(request: Transport) {
    const owner = await createOwner(request, "Versions", r5Settings);
    const record = await request<RecordProjection>({ type: "record:create", databasePageId: owner.id, title: "Before", values: r5Values });
    const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "new body" }] }] };
    const save: SaveOperation = { operationId: crypto.randomUUID(), sessionId: "edit", seq: 1,
      pageId: record.pageId, databasePageId: owner.id, revision: 0, patch: { title: "After", doc: body },
      values: { estimate: 8, note: null } };
    const edited = await request<SaveResult>({ type: "save:commit", operation: save });
    expect(edited.status, edited.message).toBe("applied");
    expect(await request({ type: "save:resolve", operation: save })).toEqual(edited);
    const [version] = await versionList(request, record.pageId);
    expect(version).toMatchObject({ title: "Before", doc: blankDoc(), database: null });
    await expect(request({ type: "restoreVersion", id: record.pageId, versionId: version.id, databasePageId: owner.id, revision: 0 })).rejects.toThrow();
    await request({ type: "restoreVersion", id: record.pageId, versionId: version.id, databasePageId: owner.id, revision: 1 });
    expect((await recordRead(request, record.pageId)).record.values).toEqual(r5Values);

    const previewInput = { type: "property:preview", revision: 0, databasePageId: owner.id,
      change: { kind: "changeType", propertyId: "estimate", type: "text" } } as const;
    const preview = await request<PropertyPreviewResult>(previewInput);
    expect(preview).toMatchObject({ ok: true, changedCount: 1, requiresBackup: true, changes: [{ before: 3, after: "3" }] });
    await request({ type: "record:patch", pageId: record.pageId, databasePageId: owner.id, revision: 2, patch: { values: { estimate: 4 } } });
    const stale = await request<PropertyOperationResult>({ type: "property:commit", operation: preparePropertyOperation(preview.command!) });
    expect(stale.status, stale.message).toBe("rejected");
    const fresh = await request<PropertyPreviewResult>(previewInput);
    const changed = await request<PropertyOperationResult>({ type: "property:commit", operation: preparePropertyOperation(fresh.command!) });
    expect(changed.status, changed.message).toBe("applied");
    expect(changed.records?.[0].record).toMatchObject({ revision: 4, values: { estimate: "4" } });
    expect(changed.page?.revision).toBe(1);
    const [beforeConversion] = await versionList(request, record.pageId);
    await request({ type: "restoreVersion", id: record.pageId, versionId: beforeConversion.id,
      databasePageId: owner.id, revision: 4 });
    expect((await recordRead(request, record.pageId)).record.values.estimate).toBe(4);
    return { database: normalized((await read(request, owner.id)).database),
      versions: (await versionList(request, record.pageId)).map(({ id: _, createdAt: _created, pageId: _page, ...v }) => v) };
  }
  expect(await exercise(f.web.request)).toEqual(await exercise(f.desktop));
});

it("matches SQLite trash batches and detaches children of a permanently deleted record", async () => {
  const f = await fixture();
  async function exercise(request: Transport) {
    const owner = await createOwner(request, "Trash");
    const databasePageId = owner.id;
    const parent = await request<RecordProjection>({ type: "record:create", databasePageId, title: "Parent", values: {} });
    const child = (await commit(request, operation({ kind: "createRecord", databasePageId,
      revision: 0, title: "Child", values: {}, parent: { pageId: parent.pageId, revision: 0 } }))).record!;
    const copied = await request<RecordProjection>({ type: "record:duplicate", databasePageId, pageId: child.pageId, revision: 0 });
    expect(copied.parentRecordId).toBe(parent.pageId);
    await request({ type: "record:trash", databasePageId, pageId: copied.pageId, revision: 0 });
    await request({ type: "trash", id: owner.id, revision: 0 });
    await expect(request({ type: "record:restore", databasePageId, pageId: copied.pageId, revision: 1 })).rejects.toThrow();
    await request({ type: "restore", id: owner.id, revision: 1 });
    await expect(recordRead(request, child.pageId)).resolves.toMatchObject({ record: { revision: 2, parentRecordId: parent.pageId } });
    await expect(recordRead(request, copied.pageId)).rejects.toThrow();
    await request({ type: "record:trash", databasePageId, pageId: parent.pageId, revision: 2 });
    await request({ type: "purgeTrash", id: parent.pageId });
    const { record } = await recordRead(request, child.pageId);
    expect(record.revision).toBe(3);
    expect(record.parentRecordId).toBeUndefined();
    return normalized((await read(request, owner.id)).database);
  }
  expect(await exercise(f.web.request)).toEqual(await exercise(f.desktop));
});

it("matches record-migration's history-only identities and preserves newer record pages", async () => {
  const f = await fixture();
  async function source(request: Transport, raw?: IDBDatabase) {
    const collision = await request<Page>({ type: "create", kind: "page", parentId: null, title: "existing" });
    const data = emptyDatabase();
    data.properties[0].options!.push("a", "new");
    const rows = migratedRows(collision.id);
    if (!raw) {
      const db = await request<Page>({ type: "create", kind: "database", parentId: null, title: "A" });
      const before = await request<Page>({ type: "update", id: db.id, revision: 0, patch: { database: { ...data, rows } } });
      // Change title once to force a distinct prior version outside the autosave window.
      const updated = await request<Page>({ type: "update", id: db.id, revision: before.revision, patch: { database: { ...data, rows: rows.slice(0, 1) } } });
      return { id: updated.id, collision, rows };
    }
    const db: Page = { ...collision, id: crypto.randomUUID(), title: "A", icon: "▦", kind: "database",
      database: { ...data, rows: rows.slice(0, 1) }, position: collision.position + 1, revision: 2 };
    await transact(raw, ["pages", "versions"], "readwrite", async (tx) => {
      await idbRequest(tx.objectStore("pages").add(db));
      await idbRequest(tx.objectStore("versions").add({ pageId: db.id, createdAt: Date.now(), doc: db.doc,
        title: db.title, database: { ...data, rows } }));
    });
    return { id: db.id, collision, rows };
  }
  const raw = await idbRequest(f.indexedDB.open(name, WORKSPACE_DB_VERSION));
  onTestFinished(() => raw.close());
  const webSource = await source(f.web.request, raw);
  const clock = vi.spyOn(Date, "now");
  onTestFinished(() => clock.mockRestore());
  const when = Date.now();
  let tick = 0;
  clock.mockImplementation(() => when + 120_001 * tick++);
  const desktopSource = await source(f.desktop);
  clock.mockRestore();
  async function exercise(request: Transport, { id, collision, rows }: Awaited<ReturnType<typeof source>>) {
    const [history] = await versionList(request, id);
    expect(history.database?.rows).toEqual(rows);
    const preview = await request<LegacyMigrationPreview>({ type: "migration:preview", databasePageId: id });
    expect(preview, JSON.stringify(preview.issues)).toMatchObject({ canApply: true, currentRecords: 1, historicalRecords: 1 });
    const migration = prepareLegacyMigration(preview);
    const migrated = await request<LegacyMigrationResult>({ type: "migration:commit", operation: migration });
    expect(migrated.status, migrated.message).toBe("applied");
    expect(await request({ type: "migration:commit", operation: migration })).toEqual(migrated);
    const record = migrated.database!.records[0];
    expect(record.pageId).not.toBe(collision.id);
    expect(migrated.page?.database?.rows).toEqual([]);
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "body after migration" }] }] };
    await request({ type: "record:pageUpdate", pageId: record.pageId, databasePageId: id, revision: 0, patch: { doc } });
    await request({ type: "record:create", databasePageId: id, title: "newer record", values: { status: "new" } });
    await request({ type: "restoreVersion", id, versionId: history.id, revision: migrated.page!.revision });
    expect((await recordRead(request, record.pageId)).page.doc).toEqual(doc);
    const { database } = await read(request, id);
    expect(database.records.map((record) => record.title).sort()).toEqual(["A row", "newer record", "old"]);
    return normalized({ ...database, records: [...database.records].sort((a, b) => a.title.localeCompare(b.title)) });
  }
  expect(await exercise(f.web.request, webSource)).toEqual(await exercise(f.desktop, desktopSource));
  const snapshot = await f.web.captureBackup();
  const restored = await decodeWebBackup(await encodeWebBackup(snapshot));
  expect(restored.rows.structureArchives).toEqual(JSON.parse(JSON.stringify(snapshot.rows.structureArchives)));
  expect(restored.rows.structureArchives).toHaveLength(1);
});

it("retains stable attachment values and aborts both halves of a reparent or saving transaction", async () => {
  const f = await fixture();
  const request = f.web.request;
  const owner = await createOwner(request, "Attachments");
  const preview = await request<PropertyPreviewResult>({ type: "property:preview", databasePageId: owner.id, revision: 0,
    change: { kind: "add", property: { id: "asset", name: "File", type: "attachment" } } });
  const property = preparePropertyOperation(preview.command!);
  const added = await request<PropertyOperationResult>({ type: "property:commit", operation: property });
  expect(added.status, added.message).toBe("applied");
  const { url } = await f.web.addAsset(new File(["attachment"], "fixture.txt", { type: "text/plain" }));
  const parent = await request<RecordProjection>({ type: "record:create", databasePageId: owner.id, title: "Parent", values: {} });
  const child = await request<RecordProjection>({ type: "record:create", databasePageId: owner.id, title: "Attached", values: { asset: url } });
  const before = await read(request, owner.id);
  const reparent = { type: "record:reparent", databasePageId: owner.id, pageId: child.pageId, revision: 0,
    parentRecordId: parent.pageId } as const;
  const put = IDBObjectStore.prototype.put;
  const stopPut = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function(this: IDBObjectStore, ...args) {
    const pending = put.apply(this, args);
    if (this.name === "members") pending.addEventListener("success", () => this.transaction.abort(), { once: true });
    return pending;
  });
  await expect(request(reparent)).rejects.toMatchObject({ name: "AbortError" });
  stopPut.mockRestore();
  expect(await read(request, owner.id)).toEqual(before);

  const save: SaveOperation = { operationId: "abort-report", sessionId: "attachment", seq: 1, pageId: child.pageId,
    revision: 0, databasePageId: owner.id, patch: { title: "Lost Ack" }, values: { asset: null } };
  const add = IDBObjectStore.prototype.add;
  const stopAdd = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function(this: IDBObjectStore, ...args) {
    const pending = add.apply(this, args);
    if (this.name === "receipts") pending.addEventListener("success", () => this.transaction.abort(), { once: true });
    return pending;
  });
  await expect(request({ type: "save:commit", operation: save })).rejects.toMatchObject({ name: "AbortError" });
  stopAdd.mockRestore();
  expect(await request({ type: "save:resolve", operation: save })).toMatchObject({ status: "unknown" });
  expect(await versionList(request, child.pageId)).toEqual([]);
  expect(await read(request, owner.id)).toEqual(before);
  await expect(request({ type: "record:patch", pageId: child.pageId, databasePageId: owner.id,
    revision: 0, patch: { values: { asset: "blob:temporary" } } })).rejects.toThrow();
  expect(await request(reparent)).toMatchObject({ parentRecordId: parent.pageId, revision: 1 });
  const saved = await request<SaveResult>({ type: "save:commit", operation: { ...save, revision: 1 } });
  expect(saved.status).toBe("applied");
  await f.web.close();
  const reopened = await f.open();
  expect(await reopened.request({ type: "property:resolve", operation: property })).toEqual(added);
  const [previous] = await versionList(reopened.request, child.pageId);
  await reopened.request({ type: "restoreVersion", id: child.pageId, databasePageId: owner.id,
    revision: 2, versionId: previous.id });
  expect((await recordRead(reopened.request, child.pageId)).record)
    .toMatchObject({ revision: 3, parentRecordId: parent.pageId, values: { asset: url } });
  const loaded = await reopened.request<Snapshot>({ type: "load" });
  expect(loaded.recordDatabaseIds).toEqual([owner.id]);
  expect(loaded.records?.find((record) => record.pageId === child.pageId)?.values).toEqual({ asset: url });
  await expect(reopened.resolveAsset(url).then(({ blob }) => blob.text())).resolves.toBe("attachment");
  await expect(reopened.request({ type: "attachmentInfo", url })).rejects.toMatchObject({ code: "UNSUPPORTED_WEB_REQUEST" });
});
