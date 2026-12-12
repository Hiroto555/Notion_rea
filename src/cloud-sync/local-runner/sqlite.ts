import type { DatabaseSync } from "node:sqlite";
import { transaction } from "../desktop/copy-store";
import type { LocalStore } from "./store";

/** Opt-in cloud copy only. Keep the migration checkpoint intact as the original import. */
export function sqliteLocalStore(db: DatabaseSync): LocalStore {
  db.exec(`CREATE TABLE IF NOT EXISTS cloud_local_replica (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), data TEXT NOT NULL
  ) STRICT`);
  const read = db.prepare("SELECT data FROM cloud_local_replica WHERE singleton=1");
  const write = db.prepare("INSERT OR REPLACE INTO cloud_local_replica VALUES(1,?)");
  return {
    async transaction(change) {
      return transaction(db, false, () => {
        const row = read.get();
        const current = row && JSON.parse(String(row.data));
        const next = change(current);
        if (current !== next) write.run(JSON.stringify(next));
        return next;
      });
    },
  };
}
