import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { recordParentColumn } from "../../persistence/record-version";
import { Store } from "../../persistence/store";
import { ATTACHMENT_MAX_BYTES } from "../../shared/assets";
import { canonicalOperation } from "../../shared/save-contract";
import { fromWorkspaceSettings, readWorkspaceMetadata, type WorkspaceMetadata } from "../contract";
import { metadataKey, readMetadata, type Metadata } from "../../shared/workspace-metadata";
import { sqliteOwners, type SqliteRows } from "../sqlite-rows";

export type Frame = Omit<SqliteRows, "assets"> & {
  assets: Pick<SqliteRows["assets"][number], "id" | "metadata">[];
};

// Both databases use the same projection. Include local IDs and the registry
// (including expected byte digests), but never search text or device settings.
export function readFrame(db: DatabaseSync, workspaceId: string, metadata: unknown, saved?: Metadata): Frame {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  const records = ["record_databases", "record_memberships", "record_value_versions"].some(name => tables.has(name));
  const rows = {
    workspaceId,
    pages: db.prepare("SELECT id, data FROM pages ORDER BY id").all(),
    record_databases: records ? db.prepare("SELECT database_page_id FROM record_databases ORDER BY database_page_id").all() : [],
    record_memberships: records ? db.prepare(`SELECT page_id, database_page_id, position, values_json,
      ${recordParentColumn(db)} AS parent_record_id FROM record_memberships ORDER BY page_id`).all() : [],
    versions: db.prepare("SELECT id, pageId, createdAt, title, doc, database FROM versions ORDER BY id").all(),
    record_value_versions: records ? db.prepare("SELECT version_id, values_json FROM record_value_versions ORDER BY version_id").all() : [],
    assets: db.prepare("SELECT id, metadata FROM assets ORDER BY id").all(),
  } as Omit<Frame, "metadata">;
  const owners = sqliteOwners(rows);
  return { ...rows, metadata: saved ? fromWorkspaceSettings(owners, saved) : readWorkspaceMetadata(owners, metadata) };
}

export function generation(frame: Frame) {
  const hash = createHash("sha256");
  for (const [key, value] of Object.entries(frame)) {
    hash.update(key).update("\n");
    for (const row of Array.isArray(value) ? value : [value]) hash.update(canonicalOperation(row)).update("\n");
  }
  return hash.digest("hex");
}

export function readSource(path: string, metadata: WorkspaceMetadata | null) {
  const store = new Store(path, { readOnly: true });
  try {
    store.db.exec("PRAGMA trusted_schema=OFF");
    return store.readSnapshot(() => {
      const db = store.db;
      const id = db.prepare("SELECT value FROM settings WHERE key='folio.recovery.workspaceId'").get()?.value;
      const saved = readMetadata(db.prepare("SELECT value FROM settings WHERE key=?").get(metadataKey)?.value as string | undefined);
      if (typeof id !== "string" || ((!saved || metadata) && id !== metadata?.workspaceId))
        throw new Error("Unverified source workspace");
      for (const table of ["legacy_database_versions", "legacy_database_archive", "legacy_record_map",
        "record_database_trash_batches", "record_database_trash_members"]) {
        if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(table) &&
            db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())
          throw new Error("Unsupported legacy or trash registration");
      }
      return readFrame(db, id, metadata, saved?.data);
    });
  } finally {
    store.close();
  }
}

export function sourceBytes(path: string, id: string) {
  const directory = join(dirname(path), "assets");
  if (!lstatSync(directory).isDirectory()) throw new Error("Invalid attachment directory");
  const fd = openSync(join(directory, z.uuid().parse(id)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > ATTACHMENT_MAX_BYTES) throw new Error("Invalid attachment file");
    const bytes = new Uint8Array(info.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) break;
      offset += n;
    }
    if (offset !== info.size) throw new Error("Attachment changed during copy");
    return bytes.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}
