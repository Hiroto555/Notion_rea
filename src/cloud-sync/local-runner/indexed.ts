import { idbRequest, transact } from "../../platform/web/indexeddb";
import type { LocalReplica, LocalStore } from "./store";

/** Use the dedicated cloud copy's out-of-line meta store, never the ordinary Web database. */
export function indexedLocalStore(db: IDBDatabase): LocalStore {
  const key = "cloudLocalReplica";
  db.addEventListener("versionchange", () => db.close(), { once: true });
  return {
    transaction(change) {
      return transact(db, ["meta"], "readwrite", async tx => {
        const meta = tx.objectStore("meta");
        const current = await idbRequest<LocalReplica | undefined>(meta.get(key));
        const next = change(current);
        if (current !== next) await idbRequest(meta.put(next, key));
        return next;
      });
    },
  };
}
