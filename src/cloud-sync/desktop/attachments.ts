import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ATTACHMENT_MAX_BYTES } from "../../shared/assets";
import type { CloudContent } from "../contract";
import { fromSqliteRows } from "../sqlite-rows";
import { openCopy } from "./copy-store";
import { sourceBytes, type Frame } from "./source";

type Asset = CloudContent["assets"][number];
type Source = { path: string; onAssetCopied?: (id: string) => void };

function verifiedBytes(db: DatabaseSync, { id, size, sha256 }: Pick<Asset, "id" | "size" | "sha256">) {
  const item = db.prepare("SELECT size, sha256, bytes FROM verified_assets WHERE id=? AND length(bytes)<=?")
    .get(id, ATTACHMENT_MAX_BYTES);
  if (!item || item.size !== size || item.sha256 !== sha256 || !(item.bytes instanceof Uint8Array) ||
      item.bytes.byteLength !== size || createHash("sha256").update(item.bytes).digest("hex") !== sha256)
    throw new Error("Corrupt cloud attachment");
  return new Uint8Array(item.bytes);
}

export function verifyInventory(db: DatabaseSync, assets: Asset[], sourcePath: string) {
  if (db.prepare("SELECT count(*) AS n FROM verified_assets").get()?.n !== assets.length)
    throw new Error("Incomplete attachment inventory");
  for (const asset of assets) {
    verifiedBytes(db, asset);
    if (createHash("sha256").update(sourceBytes(sourcePath, asset.id)).digest("hex") !== asset.sha256)
      throw new Error("Source attachment changed");
  }
}

// Run the shared converter on one file at a time. A later missing or corrupt
// file must not prevent a verified prefix from becoming durable.
export async function convertAssets(db: DatabaseSync, frame: Frame, source?: Source) {
  const { workspaceId } = frame;
  const copied = db.prepare("SELECT 1 FROM verified_assets WHERE id=?");
  const assets: Asset[] = [];
  for (const row of frame.assets) {
    const pending = source && !copied.get(row.id);
    const bytes = pending ? sourceBytes(source.path, row.id) :
      verifiedBytes(db, JSON.parse(row.metadata));
    const { content } = await fromSqliteRows({
      workspaceId, pages: [], record_databases: [], record_memberships: [], versions: [], record_value_versions: [],
      metadata: { format: "folio-workspace-metadata/v1", workspaceId, databases: [], pageMetadata: [], syncedBlocks: [] },
      assets: [{ ...row, bytes }],
    }, new Map());
    const asset = content.assets[0];
    assets.push(asset);
    if (pending) {
      const inserted = db.prepare(`INSERT INTO verified_assets
        SELECT ?,?,?,? WHERE (SELECT manifest_sha256 FROM cloud_migration) IS NULL
        ON CONFLICT(id) DO NOTHING`).run(asset.id, asset.sha256, asset.size, bytes);
      if (inserted.changes) source.onAssetCopied?.(row.id);
    }
  }
  if (db.prepare("SELECT count(*) AS n FROM verified_assets").get()?.n !== assets.length)
    throw new Error("Incomplete attachment inventory");
  return assets;
}

/** Pin expected hashes, not payloads. No database handle escapes a read. */
export function desktopBlobs(directory: string, assets: Asset[]): ReadonlyMap<string, Blob> {
  const inventory = new Map(assets.map(asset => [asset.id, { ...asset }]));
  return {
    size: inventory.size,
    has: id => inventory.has(id),
    keys: () => inventory.keys(),
    get(id) {
      const asset = inventory.get(id);
      if (!asset) return undefined;
      const db = openCopy(directory, true);
      try {
        return new Blob([verifiedBytes(db, asset)], { type: asset.mime });
      } finally {
        db.close();
      }
    },
    *entries(): MapIterator<[string, Blob]> {
      for (const id of inventory.keys()) yield [id, this.get(id)!];
    },
    *values(): MapIterator<Blob> {
      for (const id of inventory.keys()) yield this.get(id)!;
    },
    [Symbol.iterator]() { return this.entries(); },
    forEach(callback, thisArg) {
      for (const [id, blob] of this) callback.call(thisArg, blob, id, this);
    },
  };
}
