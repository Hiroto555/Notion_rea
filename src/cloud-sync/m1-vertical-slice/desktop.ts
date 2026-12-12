import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteHeader } from "../../persistence/sqlite-header";
import { sqliteConflictStore } from "../conflict-actions/sqlite";
import { readDesktopCopy, type DesktopMigration } from "../desktop/migration";
import { seedMock, type MockOptions } from "./mock";
import { openReplica, type ReplicaOptions, type Storage } from "./replica";

export async function mockFromDesktopCopy(options: MockOptions & { directory: string; binding: DesktopMigration }) {
  if (options.enabled !== true) return;
  const { snapshot } = await readDesktopCopy(options.directory, options.binding);
  return seedMock(options, snapshot);
}

const applicationId = 0x464d3101;

function sqliteStorage(directory: string): Storage {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error("Invalid replica directory");
  const path = join(directory, "m1-replica.sqlite");
  for (const suffix of ["", "-journal", "-shm", "-wal"]) {
    const stat = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 ||
        (!suffix && stat.size && sqliteHeader(path)?.applicationId !== applicationId)))
      throw new Error("Not a private replica");
  }
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
    const app = db.prepare("PRAGMA application_id").get()?.application_id;
    if (app === 0 && !db.prepare("SELECT 1 FROM sqlite_schema").get())
      db.exec(`PRAGMA application_id=${applicationId}`);
    else if (app !== applicationId) throw new Error("Wrong replica format");
    db.exec("CREATE TABLE IF NOT EXISTS files (digest TEXT PRIMARY KEY, bytes BLOB NOT NULL) STRICT; COMMIT");
    return {
      store: sqliteConflictStore(db),
      async get(hash) {
        const row = db.prepare("SELECT bytes FROM files WHERE digest=?").get(hash);
        if (row) return new Uint8Array(row.bytes as Uint8Array);
      },
      async put(hash, bytes) {
        db.prepare("INSERT OR REPLACE INTO files VALUES (?,?)").run(hash, bytes);
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function openMac(options: ReplicaOptions & { directory: string }) {
  if (options.enabled !== true) return;
  return openReplica(options, sqliteStorage(options.directory));
}
