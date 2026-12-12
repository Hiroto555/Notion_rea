import { CLOUD_FORMAT, cloudManifest, normalizeCloudContent, workspaceIdSchema, type CloudContent, type WorkspaceMetadata } from "../contract";
import type { CloudSnapshot } from "../indexed-rows";
import { sqliteOwners } from "../sqlite-rows";
import { convertAssets, desktopBlobs, verifyInventory } from "./attachments";
import { checkpoint, initialize, openCopy, transaction, type DesktopMigration } from "./copy-store";
import { generation, readSource, type Frame } from "./source";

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

// Join the durable local history to the converted inventory before checking
// references. Passing every payload to fromSqliteRows here would pin all Blobs.
function desktopSnapshot(directory: string, frame: Frame, ids: ReadonlyMap<number, string>,
  assets: CloudContent["assets"]): CloudSnapshot {
  const { pages, members } = sqliteOwners(frame);
  const { databases, pageMetadata, syncedBlocks } = frame.metadata;
  const owners = new Map(members.map(row => [row.pageId, row.databasePageId]));
  const values = new Map(frame.record_value_versions.map(row => [row.version_id, row.values_json]));
  const versions = frame.versions.map(({ id, doc, database, ...row }) => {
    const raw = values.get(id);
    values.delete(id);
    return {
      ...row, id: ids.get(id), doc: JSON.parse(doc), database: database === null ? null : JSON.parse(database),
      ...(raw !== undefined && { record: { databasePageId: owners.get(row.pageId), values: JSON.parse(raw) } }),
    };
  });
  if (values.size) throw new Error("Orphan history values");
  const content = normalizeCloudContent({
    format: CLOUD_FORMAT, pages, members, versions, databases, pageMetadata, syncedBlocks, assets,
  });
  return { content, blobs: desktopBlobs(directory, assets) };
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
    const assets = await convertAssets(db, frame, manifest === null ? { path: sourcePath, onAssetCopied } : undefined);
    const snapshot = desktopSnapshot(cloudDirectory, frame, historyIds, assets);
    const hash = (await cloudManifest(snapshot.content)).sha256;
    // No SQLite write lock spans a promise or progress callback. Recheck both
    // sides before making the entire copy visible, including on a lost reply.
    transaction(db, false, () => {
      const current = checkpoint(db, binding);
      if (current.manifest !== null && current.manifest !== hash) throw new Error("Cloud manifest mismatch");
      verifyInventory(db, assets, sourcePath);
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
    const { frame, historyIds, manifest } = transaction(db, true, () => checkpoint(db, binding));
    if (!manifest) throw new Error("Incomplete cloud migration");
    const snapshot = desktopSnapshot(directory, frame, historyIds, await convertAssets(db, frame));
    if ((await cloudManifest(snapshot.content)).sha256 !== manifest) throw new Error("Cloud manifest mismatch");
    return { snapshot, historyIds, metadata: frame.metadata };
  } finally {
    db.close();
  }
}
