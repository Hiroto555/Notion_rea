import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { cloudManifest, workspaceIdSchema, type WorkspaceMetadata } from "../contract";
import { fromSqliteRows, type SqliteRows } from "../sqlite-rows";
import { checkpoint, initialize, openCopy, transaction, type DesktopMigration } from "./copy-store";
import { generation, readSource, sourceBytes, type Frame } from "./source";

export type { DesktopMigration };
export type DesktopCopyOptions = {
  sourcePath: string;
  cloudDirectory: string;
  migrationId: string;
  /** A frozen, owner-confirmed snapshot, never inferred from shared UI keys. */
  metadata: WorkspaceMetadata | null;
  sourceGeneration?: string;
  onAssetCopied?: (id: string) => void;
};

function verifyInventory(db: DatabaseSync, frame: Frame, sourcePath?: string) {
  if (db.prepare("SELECT count(*) AS n FROM verified_assets").get()?.n !== frame.assets.length)
    throw new Error("Incomplete attachment inventory");
  const find = db.prepare("SELECT size, sha256, bytes FROM verified_assets WHERE id=?");
  const assets: SqliteRows["assets"] = [];
  for (const row of frame.assets) {
    const { sha256, size } = JSON.parse(row.metadata);
    const item = find.get(row.id);
    if (!item || item.size !== size || item.sha256 !== sha256 || !(item.bytes instanceof Uint8Array) ||
        item.bytes.byteLength !== size || createHash("sha256").update(item.bytes).digest("hex") !== sha256)
      throw new Error("Corrupt cloud attachment");
    if (sourcePath !== undefined) {
      if (createHash("sha256").update(sourceBytes(sourcePath, row.id)).digest("hex") !== sha256)
        throw new Error("Source attachment changed");
    } else {
      assets.push({ ...row, bytes: new Uint8Array(item.bytes) });
    }
  }
  return assets;
}

/** Explicit initial import only. The host keeps the original workspace selected. */
export async function migrateDesktopWorkspace(options: DesktopCopyOptions) {
  const { sourcePath, cloudDirectory, migrationId, metadata, onAssetCopied } = options;
  workspaceIdSchema.parse(migrationId);
  const source = readSource(sourcePath, metadata);
  const binding = { sourceId: source.workspaceId, sourceGeneration: generation(source), migrationId };
  if (options.sourceGeneration !== undefined && options.sourceGeneration !== binding.sourceGeneration)
    throw new Error("Source generation changed");
  const db = openCopy(cloudDirectory, false);
  try {
    const { frame, historyIds, manifest } = transaction(db, false, () => {
      initialize(db, binding, source);
      return checkpoint(db, binding);
    });
    const snapshot = await fromSqliteRows({
      ...frame, assets: frame.assets.map(row => ({ ...row, bytes: sourceBytes(sourcePath, row.id) })),
    }, historyIds);
    const hash = (await cloudManifest(snapshot.content)).sha256;
    if (manifest === null) {
      const copied = db.prepare("SELECT 1 FROM verified_assets WHERE id=?");
      const insert = db.prepare(`INSERT INTO verified_assets
        SELECT ?,?,?,? WHERE (SELECT manifest_sha256 FROM cloud_migration) IS NULL
        ON CONFLICT(id) DO NOTHING`);
      for (const { id, size, sha256 } of snapshot.content.assets) {
        if (copied.get(id)) continue;
        const bytes = new Uint8Array(await snapshot.blobs.get(id)!.arrayBuffer());
        if (insert.run(id, sha256, size, bytes).changes) onAssetCopied?.(id);
      }
    }
    // No SQLite write lock spans a promise or progress callback. Recheck both
    // sides before making the entire copy visible, including on a lost reply.
    transaction(db, false, () => {
      const current = checkpoint(db, binding);
      if (current.manifest !== null && current.manifest !== hash) throw new Error("Cloud manifest mismatch");
      verifyInventory(db, current.frame, sourcePath);
      if (generation(readSource(sourcePath, metadata)) !== binding.sourceGeneration)
        throw new Error("Source generation changed");
      if (current.manifest === null)
        db.prepare("UPDATE cloud_migration SET manifest_sha256=? WHERE singleton=1").run(hash);
    });
    return { binding, snapshot, historyIds, metadata: frame.metadata };
  } finally {
    db.close();
  }
}

/** Reopen a completed copy without consulting the original DB or files. */
export async function readDesktopCopy(directory: string, binding: DesktopMigration) {
  const db = openCopy(directory, true);
  try {
    const { rows, historyIds, manifest } = transaction(db, true, () => {
      const { frame, historyIds, manifest } = checkpoint(db, binding);
      if (!manifest) throw new Error("Incomplete cloud migration");
      return { rows: { ...frame, assets: verifyInventory(db, frame) }, historyIds, manifest };
    });
    const snapshot = await fromSqliteRows(rows, historyIds);
    if ((await cloudManifest(snapshot.content)).sha256 !== manifest) throw new Error("Cloud manifest mismatch");
    return { snapshot, historyIds, metadata: rows.metadata };
  } finally {
    db.close();
  }
}
