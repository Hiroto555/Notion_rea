import { readWebSelection } from "../../platform/web/active-workspace";
import { openDatabase } from "../../platform/web/indexeddb";
import { workspaceIdSchema } from "../contract";
import { copyToCloud, openCloudDatabase } from "./destination";
import { readSource } from "./source";

export type BrowserMigration = {
  indexedDB: IDBFactory;
  locks: Pick<LockManager, "request">;
  storage: Pick<Storage, "getItem">;
  sourceName: string;
  workspaceId: string;
  migrationId: string;
  confirmedEmpty?: ReadonlySet<string>;
};

/** Explicit initial copy only. Close the normal writer before requesting its lock. */
export async function migrateBrowserWorkspace(options: BrowserMigration) {
  const { indexedDB, locks, storage, sourceName } = options;
  const workspaceId = workspaceIdSchema.parse(options.workspaceId);
  const migrationId = workspaceIdSchema.parse(options.migrationId);
  const confirmedEmpty = new Set(options.confirmedEmpty);
  const destination = "folio-cloud-web:" + workspaceId;
  const lifetime = new AbortController();
  function check() {
    lifetime.signal.throwIfAborted();
    if (readWebSelection(storage).current !== sourceName) throw new Error("Selected workspace changed");
  }
  function watch(db: IDBDatabase) {
    db.onversionchange = db.onclose = () => {
      lifetime.abort();
      db.close();
    };
  }
  async function exclusive<T>(name: string, run: () => Promise<T>) {
    try {
      return await locks.request(name, { mode: "exclusive", ifAvailable: true }, lock => {
        if (!lock) throw new Error("Workspace busy in another tab");
        check();
        return run();
      });
    } catch (error) {
      // A stolen Web Lock can reject the request while its callback is still running.
      lifetime.abort();
      throw error;
    }
  }

  check();
  return exclusive("folio-web-workspace:" + sourceName, () => exclusive(destination, async () => {
    const source = await openDatabase(indexedDB, sourceName, false, false);
    watch(source);
    try {
      const rows = await readSource(source, confirmedEmpty);
      check();
      const target = await openCloudDatabase(indexedDB, destination);
      watch(target);
      try {
        return await copyToCloud(target, rows, { workspaceId, migrationId, sourceName }, check, lifetime.signal);
      } finally {
        target.close();
      }
    } finally {
      source.close();
    }
  }));
}
