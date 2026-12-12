import { idbRequest, transact } from "../../platform/web/indexeddb";
import { migrateBrowserWorkspace, type BrowserMigration } from "../browser/migration";
import { indexedConflictStore } from "../conflict-actions/indexed";
import { workspaceIdSchema } from "../contract";
import { seedMock, type MockOptions } from "./mock";
import { openReplica, type ReplicaOptions, type Storage } from "./replica";

export async function mockFromWebCopy(options: MockOptions & { migration: BrowserMigration }) {
  if (options.enabled !== true) return;
  if (options.migration.workspaceId !== options.scope.workspaceId) throw new Error("Wrong migration target");
  const { snapshot } = await migrateBrowserWorkspace(options.migration);
  return seedMock(options, snapshot);
}

type BrowserOptions = ReplicaOptions & Pick<BrowserMigration, "indexedDB" | "locks">;

// Hold the writer lock across receipt lookup AND send, not just each IDB transaction.
async function browserStorage({ target, indexedDB, locks }: BrowserOptions): Promise<Storage> {
  const name = "folio-cloud-replica:" + workspaceIdSchema.parse(target.workspaceId);
  const lifetime = new AbortController();
  const release = await new Promise<() => Promise<void>>((resolve, reject) => {
    const held = locks.request(name, { mode: "exclusive", ifAvailable: true }, lock => {
      if (!lock) throw new Error("Replica busy in another tab");
      return new Promise<void>(done => resolve(async () => { done(); await held; }));
    });
    void held.catch(error => { lifetime.abort(error); reject(error); });
  });
  let store: Awaited<ReturnType<typeof indexedConflictStore>> | undefined;
  let files: IDBDatabase | undefined;
  async function close() {
    files?.close();
    store?.close();
    await release();
  }
  try {
    store = await indexedConflictStore(indexedDB, target.workspaceId);
    const db = files = await idbRequest(indexedDB.open(name, 1));
    db.onversionchange = db.onclose = () => { lifetime.abort(); db.close(); };
    return {
      store, close, signal: lifetime.signal,
      get: hash => transact(db, ["meta"], "readonly", tx =>
        idbRequest(tx.objectStore("meta").get(["file", hash]))),
      put: (hash, bytes) => transact(db, ["meta"], "readwrite", async tx => {
        await idbRequest(tx.objectStore("meta").put(bytes, ["file", hash]));
      }),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function openWeb(options: BrowserOptions) {
  if (options.enabled !== true) return;
  return openReplica(options, await browserStorage(options));
}
