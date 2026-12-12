import { idbRequest } from "../platform/web/indexeddb";
import type { MetadataStore } from "./workspace-migration";

const storeName = "workspaceMetadata";

/** Separate from the offline v5 database and its full-backup inventory. */
export async function openIndexedMetadata(factory: IDBFactory): Promise<MetadataStore> {
  const request = factory.open("folio-cloud-workspace-metadata", 1);
  request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: "workspaceId" });
  const db = await idbRequest(request);
  db.onversionchange = () => db.close();
  return {
    async loadOrCreate(workspaceId, create) {
      const tx = db.transaction(storeName, "readwrite", { durability: "strict" });
      const finished = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("Metadata transaction aborted"));
      });
      const load = async () => {
        const store = tx.objectStore(storeName);
        const existing = await idbRequest(store.get(workspaceId));
        if (existing !== undefined) return existing;
        const data = create();
        await idbRequest(store.add(data));
        return data;
      };
      const [data] = await Promise.all([load(), finished]);
      return data;
    },
    close: () => db.close(),
  };
}
