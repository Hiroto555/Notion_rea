import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { mapCsvToRecords } from "../src/database/csv-import";
import { buildDatabaseCsv } from "../src/database/table-summary";
import { attachFile, resolveRegisteredAsset } from "../src/persistence/assets";
import { commitDatabaseOperation } from "../src/persistence/database-operations";
import { createFullBackup } from "../src/persistence/full-backup-create";
import { restoreFullBackup } from "../src/persistence/full-backup-restore";
import { commitPropertyOperation, previewPropertyOperation } from "../src/persistence/property-operations";
import { RecordRepository } from "../src/persistence/record-repository";
import { Store } from "../src/persistence/store";
import { ATTACHMENT_MAX_BYTES } from "../src/shared/assets";
import { prepareDatabaseCreation } from "../src/shared/database-operation";
import { preparePropertyOperation, type PropertyChange } from "../src/shared/property-operation";
import { emptyDatabase, requestSchema, type FilterValue, type Property } from "../src/shared/types";
import { buildWorkspaceCheckpoint, validateWorkspaceCheckpoint } from "../src/sync/workspace-checkpoint";

const property = {id: "file", name: "ファイル", type: "attachment"} satisfies Property;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "folio-record-attachments-"));
  const workspace = join(root, "workspace"), assets = join(workspace, "assets");
  mkdirSync(assets, {recursive: true});
  const dbPath = join(workspace, "workspace.sqlite"), store = new Store(dbPath);
  const records = new RecordRepository(store);
  const owner = commitDatabaseOperation(store, prepareDatabaseCreation("添付 DB")).page!;
  const preview = (change: PropertyChange) => previewPropertyOperation(store, {
    type: "property:preview", change, revision: store.get(owner.id).revision, databasePageId: owner.id,
  });
  expect(commitPropertyOperation(store, preparePropertyOperation(preview({kind: "add", property}).command!)))
    .toMatchObject({status: "applied"});
  const record = records.create(owner.id, "テスト行", {});
  function importFile(name: string, content: string) {
    const path = join(root, name);
    writeFileSync(path, content);
    const attached = attachFile(store.db, assets, path);
    unlinkSync(path);
    return attached;
  }
  function commit(value: FilterValue | null, revision: number) {
    return store.commitSave({operationId: randomUUID(), sessionId: randomUUID(), seq: 1,
      pageId: record.pageId, databasePageId: owner.id, revision, patch: {}, values: {file: value}});
  }
  return {root, workspace, assets, dbPath, store, records, owner, record, preview, importFile, commit,
    dispose() {try {store.close();} finally {rmSync(root, {recursive: true, force: true});}}};
}

it("stores only a registered reference and leaves the old cell intact on a failed save or import", () => {
  const f = fixture();
  try {
    const saved = f.importFile("控え.txt", "Folio copy");
    const {name, path} = resolveRegisteredAsset(f.store.db, f.assets, saved.url);
    expect(name).toBe("控え.txt");
    expect(readFileSync(path, "utf8")).toBe("Folio copy");
    expect(f.commit(saved.url, 0)).toMatchObject({status: "applied", record: {values: {file: saved.url}}});

    const unregisteredId = randomUUID();
    writeFileSync(join(f.assets, unregisteredId), "loose file");
    const missing = f.importFile("missing.txt", "missing");
    unlinkSync(resolveRegisteredAsset(f.store.db, f.assets, missing.url).path);
    for (const invalid of [join(f.root, "outside.txt"), true, "", saved.url + "/", `folio-asset://${unregisteredId}`, missing.url]) {
      expect(f.commit(invalid, 1).status).toBe("rejected");
      expect(requestSchema.safeParse({type: "attachmentInfo", url: invalid}).success)
        .toBe(invalid === missing.url || invalid === `folio-asset://${unregisteredId}`);
      expect(() => resolveRegisteredAsset(f.store.db, f.assets, invalid)).toThrow();
    }
    expect(() => f.records.patch(f.record.pageId, f.owner.id, 1, {values: {file: "bad"}})).toThrow();
    expect(() => f.records.create(f.owner.id, "bad", {file: "bad"})).toThrow();
    expect(f.commit(null, 0)).toMatchObject({status: "rejected", message: expect.stringContaining("競合")});
    expect(f.preview({kind: "changeType", propertyId: "file", type: "text"}).ok).toBe(false);

    const large = join(f.root, "large.bin");
    writeFileSync(large, "");
    truncateSync(large, ATTACHMENT_MAX_BYTES + 1);
    const files = readdirSync(f.assets);
    expect(() => attachFile(f.store.db, f.assets, large)).toThrow("20MB");
    const source = join(f.root, "rejected.txt");
    writeFileSync(source, "capacity");
    expect(() => attachFile(f.store.db, f.assets, source, () => { throw new Error("容量不足"); })).toThrow("容量不足");
    expect(readdirSync(f.assets)).toEqual(files);
    expect(f.records.projection(f.record.pageId)).toMatchObject({revision: 1, values: {file: saved.url}});
  } finally {f.dispose();}
});

it("retains replaced and detached files for other records, history, checkpoints and full backup restore", () => {
  const f = fixture();
  try {
    const first = f.importFile("first.txt", "first"), second = f.importFile("second.txt", "second");
    const shared = f.records.create(f.owner.id, "同じ添付", {file: first.url});
    expect(f.commit(first.url, 0).status).toBe("applied");
    expect(f.commit(second.url, 1).status).toBe("applied");
    expect(f.commit(null, 2)).toMatchObject({status: "applied", record: {values: {}}});
    expect(f.records.projection(f.record.pageId).values).toEqual({});
    expect(f.records.projection(shared.pageId).values).toEqual({file: first.url});

    const checkpoint = buildWorkspaceCheckpoint(f.store.db);
    expect(validateWorkspaceCheckpoint(checkpoint)).toBe(true);
    expect(checkpoint.assets.map(({id}) => id)).toEqual([first.id, second.id].sort());
    const missingHistoryAsset = structuredClone(checkpoint);
    missingHistoryAsset.assets = missingHistoryAsset.assets.filter(({id}) => id !== second.id);
    const payload = missingHistoryAsset.payload as {tables: {assets: unknown[][]}};
    payload.tables.assets = payload.tables.assets.filter(([id]) => id !== second.id);
    expect(validateWorkspaceCheckpoint(missingHistoryAsset)).toBe(false);

    const history = f.store.db.prepare("SELECT v.id FROM versions v JOIN record_value_versions r ON r.version_id=v.id WHERE pageId=? AND json_extract(values_json, '$.file')=?")
      .get(f.record.pageId, second.url) as {id: number};
    f.store.close();
    const restarted = new Store(f.dbPath);
    let backup: ReturnType<typeof createFullBackup>;
    try {
      const records = new RecordRepository(restarted);
      expect(records.databaseProjection(f.owner.id).settings.properties).toContainEqual(property);
      expect(records.projection(f.record.pageId).values).toEqual({});
      records.restoreVersion(f.record.pageId, history.id, 3, f.owner.id);
      expect(records.projection(f.record.pageId).values).toEqual({file: second.url});
      backup = createFullBackup(restarted.db, f.workspace, join(f.root, "backup"));
    } finally {restarted.close();}

    const restore = restoreFullBackup(backup.directory, join(f.root, "restored"), backup.fingerprint);
    const restored = new Store(join(restore.directory, "workspace.sqlite"));
    try {
      const values = new RecordRepository(restored).projection(f.record.pageId).values;
      expect(values).toEqual({file: second.url});
      const restoredAssets = join(restore.directory, "assets");
      expect(readFileSync(resolveRegisteredAsset(restored.db, restoredAssets, values.file).path, "utf8")).toBe("second");
      expect(readFileSync(resolveRegisteredAsset(restored.db, restoredAssets, first.url).path, "utf8")).toBe("first");
    } finally {restored.close();}
  } finally {f.dispose();}
});

it("uses strict IPC for metadata and leaves local references out of CSV, including formulas", () => {
  const url = `folio-asset://${randomUUID()}`;
  expect(requestSchema.safeParse({type: "attachmentInfo", url}).success).toBe(true);
  expect(requestSchema.safeParse({type: "attachmentInfo", url, path: "/tmp/file"}).success).toBe(false);
  expect(requestSchema.safeParse({type: "record:patch", pageId: "row", databasePageId: "db", revision: 0,
    patch: {values: {file: [url]}}}).success).toBe(false);
  const inline = {...emptyDatabase(), properties: [property], rows: [{id: "row", title: "legacy", values: {file: url}}]};
  expect(requestSchema.safeParse({type: "update", id: "db", revision: 0, patch: {database: inline}}).success).toBe(false);
  const row = {pageId: "row", databasePageId: "db", revision: 0, title: "添付あり", icon: "", values: {file: url}, deletedAt: null};
  const csv = buildDatabaseCsv([property], [row], [{id: "formula", name: "計算", expression: 'prop("file")'}]);
  expect(csv).not.toContain(url);
  expect(csv).toContain("添付あり,,");
  for (const value of [url, "/tmp/private.txt"]) {
    expect(mapCsvToRecords(`名前,ファイル\n添付あり,${value}`, [property]))
      .toEqual([{title: "添付あり", values: {}}]);
  }
});
