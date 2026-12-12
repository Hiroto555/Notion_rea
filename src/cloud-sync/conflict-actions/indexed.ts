import { idbRequest, transact } from "../../platform/web/indexeddb";
import { workspaceIdSchema } from "../contract";
import type { LocalReplica, LocalStore } from "../local-runner";
import { restoreCopy, type ConflictCopy, type ConflictStore } from "./copies";

// Same v1 meta store and replica key as indexedLocalStore. Array keys keep copies separate
// without upgrading the database or opening the migration / ordinary Web databases.
export async function indexedConflictStore(factory: IDBFactory, workspaceId: string): Promise<ConflictStore & { close(): void }> {
  const request = factory.open("folio-cloud-replica:" + workspaceIdSchema.parse(workspaceId), 1);
  request.onupgradeneeded = () => request.result.createObjectStore("meta");
  const db = await idbRequest(request);
  db.addEventListener("versionchange", () => db.close(), { once: true });
  const key = "cloudLocalReplica";
  const prefix = "conflictCopy";

  function write(change: Parameters<LocalStore["transaction"]>[0], copy?: ConflictCopy) {
    return transact(db, ["meta"], "readwrite", async tx => {
      const meta = tx.objectStore("meta");
      const current = await idbRequest<LocalReplica | undefined>(meta.get(key));
      const next = change(current);
      if (next.queue.workspaceId !== workspaceId) throw new Error("Wrong replica database");
      if (copy) await idbRequest(meta.add(copy, [prefix, copy.id]));
      if (current !== next) await idbRequest(meta.put(next, key));
      return next;
    });
  }

  return {
    close: () => db.close(),
    transaction: write,
    commitCopy: (copy, change) => write(change, copy),
    async copyIds() {
      const keys = await transact(db, ["meta"], "readonly", tx => idbRequest(tx.objectStore("meta").getAllKeys()));
      return keys.flatMap(k => Array.isArray(k) && k[0] === prefix ? [String(k[1])] : []);
    },
    async loadCopy(id) {
      const copy = await transact(db, ["meta"], "readonly", tx =>
        idbRequest<ConflictCopy | undefined>(tx.objectStore("meta").get([prefix, id])));
      if (!copy) throw new Error("Missing conflict copy");
      return restoreCopy(copy);
    },
  };
}
