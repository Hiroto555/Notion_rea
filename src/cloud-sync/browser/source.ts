import { idbRequest, transact, verifyDatabase } from "../../platform/web/indexeddb";
import type { IndexedRows } from "../indexed-rows";
import { migrateWorkspaceMetadata } from "../workspace-migration";
import { metadataKey, readMetadata } from "../../shared/workspace-metadata";
import { fromWorkspaceSettings } from "../contract";

export const rowStores = ["pages", "databases", "members", "versions", "assets"] as const;

export async function readRows(tx: IDBTransaction): Promise<Pick<IndexedRows, typeof rowStores[number]>> {
  return {
    pages: await idbRequest(tx.objectStore("pages").getAll()),
    databases: await idbRequest(tx.objectStore("databases").getAll()),
    members: await idbRequest(tx.objectStore("members").getAll()),
    versions: await idbRequest(tx.objectStore("versions").getAll()),
    assets: await idbRequest(tx.objectStore("assets").getAll()),
  };
}

export async function readSource(db: IDBDatabase, confirmedEmpty?: ReadonlySet<string>): Promise<IndexedRows> {
  await verifyDatabase(db);
  const { rows, ui, saved } = await transact(db, [...rowStores, "settings", "ui"], "readonly", async tx => {
    const entry = await idbRequest(tx.objectStore("settings").get(metadataKey));
    const saved = readMetadata(entry?.value);
    const ui = saved ? [] : await idbRequest<{ key: string; value: string }[]>(tx.objectStore("ui").getAll());
    return { rows: await readRows(tx), saved, ui };
  });
  const owners = { ...rows, workspaceId: db.name };
  if (saved) return { ...owners, metadata: fromWorkspaceSettings(owners, saved.data) };
  const values = new Map(ui.map(({ key, value }) => [key, value]));
  // UI belongs to this v5 snapshot, not global localStorage. Only the cloud
  // copy will persist the converted metadata, alongside the corresponding rows.
  const metadata = await migrateWorkspaceMetadata({
    loadOrCreate: async (_, create) => create(),
    close() {},
  }, owners, {
    workspaceId: db.name, confirmedEmpty,
    getItem(key) {
      if (!values.has(key)) return null;
      const value = values.get(key);
      if (typeof value !== "string") throw new Error("Invalid workspace UI value");
      return value;
    },
  });
  return { ...owners, metadata };
}
