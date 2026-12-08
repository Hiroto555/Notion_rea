import type { DatabaseSync } from "node:sqlite";

export function recordParentColumn(db: DatabaseSync): "parent_record_id" | "NULL" {
  return db.prepare("PRAGMA table_xinfo(record_memberships)").all()
    .some(column => column.name === "parent_record_id") ? "parent_record_id" : "NULL";
}

/** Upgrade inside the first hierarchy write or checkpoint apply, not on open. */
export function enableRecordHierarchy(db: DatabaseSync): void {
  if (!db.isTransaction) throw new Error("Record hierarchy requires a transaction");
  if (recordParentColumn(db) === "NULL") {
    markRecordStoreVersion(db);
    db.exec(`
      ALTER TABLE record_memberships ADD COLUMN parent_record_id TEXT REFERENCES pages(id);
      UPDATE folio_record_schema SET version=2;
    `);
  }
  validateRecordStoreVersion(db);
}

export function databaseHasRecordHierarchy(db: DatabaseSync, ownerId: string): boolean {
  return recordParentColumn(db) !== "NULL" && !!db.prepare(
    "SELECT 1 FROM record_memberships WHERE database_page_id=? AND parent_record_id IS NOT NULL LIMIT 1",
  ).get(ownerId);
}

/** Only called inside the atomic record creation/migration transaction. */
export function markRecordStoreVersion(db: DatabaseSync): void {
  if (!db.isTransaction)
    throw new Error("Record version update requires a transaction");
  for (const name of [
    "record_databases",
    "record_memberships",
    "record_value_versions",
  ]) {
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(name)
    )
      throw new Error("Incomplete record schema");
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS folio_record_schema(version INTEGER NOT NULL); INSERT INTO folio_record_schema(version) SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM folio_record_schema);",
  );
  validateRecordStoreVersion(db);
  // A legacy migration may run inside an already promoted v5 workspace. It
  // must create the same record marker without downgrading the user version.
  const row = db.prepare("PRAGMA user_version").get() as
    | { user_version?: unknown }
    | undefined;
  const current = row?.user_version;
  if (
    typeof current !== "number" ||
    !Number.isSafeInteger(current) ||
    current < 0 ||
    current > 5
  )
    throw new Error("Incomplete or unsupported record store");
  if (current < 5) db.exec("PRAGMA user_version=4");
}

/** Unknown or partially created version-4 stores must not be opened. */
export function validateRecordStoreVersion(db: DatabaseSync): void {
  for (const name of [
    "folio_record_schema",
    "record_databases",
    "record_memberships",
    "record_value_versions",
  ]) {
    if (
      !db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(name)
    )
      throw new Error("Incomplete or unsupported record store");
  }
  const columns = db.prepare("PRAGMA table_xinfo(folio_record_schema)").all() as {
    name: string;
    type: string;
    notnull: number;
    dflt_value: unknown;
    pk: number;
    hidden: number;
  }[];
  if (
    columns.length !== 1 ||
    columns[0].name !== "version" ||
    columns[0].type.toUpperCase() !== "INTEGER" ||
    columns[0].notnull !== 1 ||
    columns[0].dflt_value !== null ||
    columns[0].pk !== 0 ||
    columns[0].hidden !== 0
  )
    throw new Error("Incomplete or unsupported record store");
  const rows = db.prepare("SELECT version FROM folio_record_schema").all() as {
    version: number;
  }[];
  const parent = db.prepare("PRAGMA table_xinfo(record_memberships)").all()
    .find(column => column.name === "parent_record_id");
  if (rows.length !== 1 ||
      (rows[0].version === 1 ? !!parent :
        rows[0].version !== 2 || !parent || parent.type !== "TEXT" ||
        parent.notnull !== 0 || parent.dflt_value !== null ||
        parent.pk !== 0 || parent.hidden !== 0))
    throw new Error("Incomplete or unsupported record store");
}
