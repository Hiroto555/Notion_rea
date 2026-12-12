import { DatabaseSync } from "node:sqlite";
import type { MetadataStore } from "./workspace-migration";

/** A separate, cloud-only database. Never add tables to a v5 workspace. */
export function openSqliteMetadata(path: string): MetadataStore {
  const db = new DatabaseSync(path);
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name <> 'workspace_metadata'").get())
      throw new Error("Expected a dedicated metadata database");
    db.exec("CREATE TABLE IF NOT EXISTS workspace_metadata(workspace_id TEXT PRIMARY KEY, data TEXT NOT NULL)");
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    async loadOrCreate(workspaceId, create) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const row = db.prepare("SELECT data FROM workspace_metadata WHERE workspace_id=?").get(workspaceId);
        const result = row ? JSON.parse(String(row.data)) : create();
        if (!row) db.prepare("INSERT INTO workspace_metadata VALUES(?,?)").run(workspaceId, JSON.stringify(result));
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    close: () => db.close(),
  };
}
