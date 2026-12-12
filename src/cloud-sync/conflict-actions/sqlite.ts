import type { DatabaseSync } from "node:sqlite";
import { sqliteLocalStore } from "../local-runner/sqlite";
import { restoreCopy, type ConflictStore } from "./copies";

/** Only for the opt-in cloud replica database, never the source workspace. */
export function sqliteConflictStore(db: DatabaseSync): ConflictStore {
  const store = sqliteLocalStore(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS cloud_conflict_copies (
      id TEXT PRIMARY KEY, content TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS cloud_conflict_files (
      copy_id TEXT NOT NULL REFERENCES cloud_conflict_copies(id),
      id TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(copy_id, id)
    ) STRICT;
  `);
  return {
    ...store,
    commitCopy(copy, change) {
      return store.transaction(current => {
        const next = change(current);
        db.prepare("INSERT INTO cloud_conflict_copies VALUES(?,?)").run(copy.id, JSON.stringify(copy.content));
        const insert = db.prepare("INSERT INTO cloud_conflict_files VALUES(?,?,?)");
        for (const file of copy.files) insert.run(copy.id, file.id, file.bytes);
        return next;
      });
    },
    async copyIds() {
      return db.prepare("SELECT id FROM cloud_conflict_copies").all().map(row => String(row.id));
    },
    async loadCopy(id) {
      const row = db.prepare("SELECT content FROM cloud_conflict_copies WHERE id=?").get(id);
      if (!row) throw new Error("Missing conflict copy");
      const files = db.prepare("SELECT id, bytes FROM cloud_conflict_files WHERE copy_id=?").all(id)
        .map(file => ({ id: String(file.id), bytes: new Uint8Array(file.bytes as Uint8Array) }));
      return restoreCopy({ id, content: JSON.parse(String(row.content)), files });
    },
  };
}
