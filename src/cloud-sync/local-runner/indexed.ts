import { idbRequest, transact } from "../../platform/web/indexeddb";
import { workspaceIdSchema } from "../contract";
import type { LocalReplica, LocalStore } from "./store";

/** The migration journal checks its exact store inventory. Leave that copy immutable. */
export async function indexedLocalStore(factory: IDBFactory, workspaceId: string): Promise<LocalStore & { close(): void }> {
  const request = factory.open("folio-cloud-replica:" + workspaceIdSchema.parse(workspaceId), 1);
  request.onupgradeneeded = () => request.result.createObjectStore("meta");
  const db = await idbRequest(request);
  const key = "cloudLocalReplica";
  db.addEventListener("versionchange", () => db.close(), { once: true });
  return {
    close: () => db.close(),
    transaction(change) {
      return transact(db, ["meta"], "readwrite", async tx => {
        const meta = tx.objectStore("meta");
        const current = await idbRequest<LocalReplica | undefined>(meta.get(key));
        const next = change(current);
        if (next.queue.workspaceId !== workspaceId) throw new Error("Wrong replica database");
        if (current !== next) await idbRequest(meta.put(next, key));
        return next;
      });
    },
  };
}
