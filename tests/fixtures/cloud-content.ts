import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { CLOUD_FORMAT, type CloudContent } from "../../src/cloud-sync/contract";
import { openIndexedMetadata } from "../../src/cloud-sync/indexed-metadata";
import type { CloudSnapshot, IndexedRows } from "../../src/cloud-sync/indexed-rows";
import type { SqliteRows } from "../../src/cloud-sync/sqlite-rows";
import { RecordRepository } from "../../src/persistence/record-repository";
import { enableRecordHierarchy } from "../../src/persistence/record-version";
import { Store } from "../../src/persistence/store";
import { idbRequest, openDatabase, transact } from "../../src/platform/web/indexeddb";
import { blankDoc } from "../../src/shared/types";
import { chartSettings, chartSettingsFixture } from "./database-parity";

export const fileId = "a0000000-0000-4000-8000-000000000000";
export const versionId = "b0000000-0000-4000-8000-000000000000";
export const otherVersionId = "c0000000-0000-4000-8000-000000000000";
const mime = "application/octet-stream";

export function fixture(): CloudSnapshot {
  const page = (id: string, position: number): CloudContent["pages"][number] => ({
    id, schemaVersion: 1, parentId: null, position, title: id, kind: "page", database: null,
    icon: "", cover: "", favorite: false, revision: 2, createdAt: 10, updatedAt: 30, deletedAt: null, doc: blankDoc(),
  });
  const database = { ...chartSettings(chartSettingsFixture), rows: [] };
  database.properties.push({ id: "file", name: "資料", type: "attachment" });
  const text = "クラウド同期";
  const blob = new Blob([text], { type: mime });
  const sha256 = createHash("sha256").update(text).digest("hex");
  const url = "folio-asset://" + fileId;
  const content: CloudContent = {
    format: CLOUD_FORMAT,
    pageMetadata: [], syncedBlocks: [],
    pages: [
      { ...page("root", 1), doc: { type: "doc", content: [
        { type: "paragraph", content: [{ type: "text", text: "本文" }] },
      ] } },
      { ...page("db", 0.5), kind: "database", database, parentId: "root" },
      page("parent", 2), page("child", 3),
    ],
    databases: [{
      pageId: "db", formulas: [{ id: "fx", name: "倍", expression: 'prop("金額") * 2' }],
      relations: {
        relations: [{ id: "rel", name: "関連" }], links: { rel: { parent: ["child", "root"] } },
        rollups: [{ id: "sum", name: "合計", relationColumnId: "rel", propertyKey: "amount", aggregation: "sum" }],
      },
    }],
    members: [
      { pageId: "parent", databasePageId: "db", position: 5, parentRecordId: null, values: { tag: "keep" } },
      { pageId: "child", databasePageId: "db", position: 7, parentRecordId: "parent",
        values: { file: url, amount: 9, flag: false } },
    ],
    versions: [{ id: versionId, pageId: "child", createdAt: 20, title: "前", doc: blankDoc(), database: null,
      record: { databasePageId: "db", values: { amount: 3, file: url } } }],
    assets: [{ id: fileId, name: "資料.txt", mime, size: blob.size, sha256 }],
  };
  return { content, blobs: new Map([[fileId, blob]]) };
}

export async function persistIndexed(rows: IndexedRows): Promise<IndexedRows> {
  const factory = new IDBFactory();
  const db = await openDatabase(factory, "cloud-test", true);
  const metadata = await openIndexedMetadata(factory);
  const stores = ["pages", "databases", "members", "versions", "assets"] as const;
  try {
    await transact(db, [...stores], "readwrite", async tx => {
      for (const name of stores) {
        const store = tx.objectStore(name);
        await idbRequest(store.clear());
        for (const row of rows[name])
          await idbRequest(store.add(row));
      }
    });
    await metadata.loadOrCreate(rows.workspaceId, () => rows.metadata);
    const saved = await metadata.loadOrCreate(rows.workspaceId, () => { throw new Error("Not saved"); });
    return await transact(db, [...stores], "readonly", async tx => ({
      pages: await idbRequest(tx.objectStore("pages").getAll()),
      databases: await idbRequest(tx.objectStore("databases").getAll()),
      members: await idbRequest(tx.objectStore("members").getAll()),
      versions: await idbRequest(tx.objectStore("versions").getAll()),
      assets: await idbRequest(tx.objectStore("assets").getAll()),
      workspaceId: rows.workspaceId, metadata: saved as IndexedRows["metadata"],
    }));
  } finally {
    metadata.close();
    db.close();
  }
}

export function persistSqlite(rows: SqliteRows): SqliteRows {
  const dir = mkdtempSync(join(tmpdir(), "folio-cloud-"));
  const store = new Store(join(dir, "workspace.sqlite"));
  const db = store.db;
  try {
    store.transaction(() => {
      new RecordRepository(store).createSchema();
      enableRecordHierarchy(db);
      for (const row of rows.pages) store.write(JSON.parse(row.data), true);
      for (const row of rows.record_databases)
        db.prepare("INSERT INTO record_databases VALUES(?)").run(row.database_page_id);
      for (const row of rows.record_memberships)
        db.prepare("INSERT INTO record_memberships VALUES(?,?,?,?,?)")
          .run(row.page_id, row.database_page_id, row.position, row.values_json, row.parent_record_id);
      for (const row of rows.versions)
        db.prepare("INSERT INTO versions(id,pageId,createdAt,title,doc,database) VALUES(?,?,?,?,?,?)")
          .run(row.id, row.pageId, row.createdAt, row.title, row.doc, row.database);
      for (const row of rows.record_value_versions)
        db.prepare("INSERT INTO record_value_versions VALUES(?,?)").run(row.version_id, row.values_json);
      for (const row of rows.assets) {
        db.prepare("INSERT INTO assets VALUES(?,?)").run(row.id, row.metadata);
        writeFileSync(join(dir, row.id), row.bytes);
      }
    });
    return {
      pages: db.prepare("SELECT id,data FROM pages").all(),
      record_databases: db.prepare("SELECT * FROM record_databases").all(),
      record_memberships: db.prepare("SELECT * FROM record_memberships").all(),
      versions: db.prepare("SELECT * FROM versions").all(),
      record_value_versions: db.prepare("SELECT * FROM record_value_versions").all(),
      assets: db.prepare("SELECT * FROM assets").all().map(row => ({
        ...row, bytes: new Uint8Array(readFileSync(join(dir, String(row.id)))),
      })),
      workspaceId: rows.workspaceId, metadata: rows.metadata,
    } as SqliteRows;
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
