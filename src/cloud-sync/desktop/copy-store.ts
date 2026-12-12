import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteHeader } from "../../persistence/sqlite-header";
import { generation, readFrame, type Frame } from "./source";

export type DesktopMigration = { sourceId: string; sourceGeneration: string; migrationId: string };
const applicationId = 0x46434c31; // FCL1, not a regular Folio workspace

export function openCopy(directory: string, readOnly: boolean) {
  if (!readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error("Invalid cloud directory");
  const path = join(directory, "cloud.sqlite");
  const main = lstatSync(path, { throwIfNoEntry: false });
  if (main && (!main.isFile() || main.nlink !== 1)) throw new Error("Unsafe cloud database");
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    const info = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (info && (!main || !info.isFile() || info.nlink !== 1)) throw new Error("Unsafe cloud sidecar");
  }
  if (main?.size && sqliteHeader(path)?.applicationId !== applicationId)
    throw new Error("Not a cloud database");
  const db = new DatabaseSync(path, { readOnly });
  try {
    db.exec("PRAGMA trusted_schema=OFF");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction<T>(db: DatabaseSync, readOnly: boolean, work: () => T): T {
  db.exec(readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function historyHash(ids: ReadonlyMap<number, string>) {
  return createHash("sha256").update(JSON.stringify([...ids])).digest("hex");
}

// Preserve the source integers locally, including gaps. Only UUIDs leave this
// database. Committing both columns together makes allocation a durable checkpoint.
export function initialize(db: DatabaseSync, binding: DesktopMigration, frame: Frame) {
  const app = db.prepare("PRAGMA application_id").get()?.application_id;
  if (app === applicationId) return;
  if (app !== 0 || db.prepare("SELECT 1 FROM sqlite_schema").get())
    throw new Error("Expected an empty cloud database");
  db.exec(`
    PRAGMA application_id=${applicationId};
    CREATE TABLE cloud_migration (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), source_id TEXT NOT NULL,
      source_generation TEXT NOT NULL, migration_id TEXT NOT NULL, history_hash TEXT NOT NULL,
      manifest_sha256 TEXT
    ) STRICT;
    CREATE TABLE workspace_metadata (workspace_id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
    CREATE TABLE pages (id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT;
    CREATE TABLE record_databases (database_page_id TEXT PRIMARY KEY REFERENCES pages) STRICT;
    CREATE TABLE record_memberships (
      page_id TEXT PRIMARY KEY REFERENCES pages, database_page_id TEXT NOT NULL REFERENCES record_databases,
      position INTEGER NOT NULL, values_json TEXT NOT NULL, parent_record_id TEXT REFERENCES pages
    ) STRICT;
    CREATE TABLE versions (
      id INTEGER PRIMARY KEY CHECK(id>0), uuid TEXT UNIQUE NOT NULL, pageId TEXT NOT NULL REFERENCES pages,
      createdAt INTEGER NOT NULL, title TEXT NOT NULL, doc TEXT NOT NULL, database TEXT
    ) STRICT;
    CREATE TABLE record_value_versions (version_id INTEGER PRIMARY KEY REFERENCES versions, values_json TEXT NOT NULL) STRICT;
    CREATE TABLE assets (id TEXT PRIMARY KEY, metadata TEXT NOT NULL) STRICT;
    CREATE TABLE verified_assets (
      id TEXT PRIMARY KEY REFERENCES assets, sha256 TEXT NOT NULL, size INTEGER NOT NULL,
      bytes BLOB NOT NULL CHECK(length(bytes)=size)
    ) STRICT;
  `);
  db.prepare("INSERT INTO workspace_metadata VALUES(?,?)").run(frame.workspaceId, JSON.stringify(frame.metadata));
  const page = db.prepare("INSERT INTO pages VALUES(?,?)");
  for (const row of frame.pages) page.run(row.id, row.data);
  const database = db.prepare("INSERT INTO record_databases VALUES(?)");
  for (const row of frame.record_databases) database.run(row.database_page_id);
  const member = db.prepare("INSERT INTO record_memberships VALUES(?,?,?,?,?)");
  for (const row of frame.record_memberships)
    member.run(row.page_id, row.database_page_id, row.position, row.values_json, row.parent_record_id);
  const ids = new Map<number, string>();
  const version = db.prepare("INSERT INTO versions VALUES(?,?,?,?,?,?,?)");
  for (const row of frame.versions) {
    const uuid = randomUUID();
    version.run(row.id, uuid, row.pageId, row.createdAt, row.title, row.doc, row.database);
    ids.set(row.id, uuid);
  }
  const values = db.prepare("INSERT INTO record_value_versions VALUES(?,?)");
  for (const row of frame.record_value_versions) values.run(row.version_id, row.values_json);
  const asset = db.prepare("INSERT INTO assets VALUES(?,?)");
  for (const row of frame.assets) asset.run(row.id, row.metadata);
  db.prepare("INSERT INTO cloud_migration VALUES(1,?,?,?,?,NULL)")
    .run(binding.sourceId, binding.sourceGeneration, binding.migrationId, historyHash(ids));
}

export function checkpoint(db: DatabaseSync, binding: DesktopMigration) {
  if (db.prepare("PRAGMA application_id").get()?.application_id !== applicationId)
    throw new Error("Not a cloud database");
  const state = db.prepare("SELECT * FROM cloud_migration WHERE singleton=1").get();
  if (!state || state.source_id !== binding.sourceId || state.source_generation !== binding.sourceGeneration ||
      state.migration_id !== binding.migrationId) throw new Error("Migration source, generation or ID changed");
  const data = db.prepare("SELECT data FROM workspace_metadata WHERE workspace_id=?").get(binding.sourceId)?.data;
  const frame = readFrame(db, binding.sourceId, JSON.parse(String(data)));
  const historyIds = new Map(db.prepare("SELECT id, uuid FROM versions ORDER BY id").all()
    .map(row => [Number(row.id), String(row.uuid)]));
  if (generation(frame) !== binding.sourceGeneration || historyHash(historyIds) !== state.history_hash)
    throw new Error("Cloud checkpoint mismatch");
  return { frame, historyIds, manifest: state.manifest_sha256 };
}
