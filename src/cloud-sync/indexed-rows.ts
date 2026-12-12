import { verifyAsset, type WebAsset } from "../platform/web/attachments";
import type { Member, Registration, WebVersion } from "../platform/web/record-store";
import type { Page } from "../shared/types";
import { CLOUD_FORMAT, normalizeCloudContent, readWorkspaceMetadata, workspaceIdSchema, type CloudContent, type WorkspaceMetadata } from "./contract";

export type CloudSnapshot = {
  content: CloudContent;
  blobs: ReadonlyMap<string, Blob>;
};

export type IndexedRows = {
  workspaceId: string;
  pages: Page[];
  databases: Registration[];
  members: Member[];
  versions: WebVersion[];
  assets: WebAsset[];
  metadata: WorkspaceMetadata;
};

async function verifiedAssets(content: CloudContent, blobs: ReadonlyMap<string, Blob>) {
  if (content.assets.length !== blobs.size) throw new Error("Attachment inventory mismatch");
  const files: WebAsset[] = [];
  for (const item of content.assets) {
    const blob = blobs.get(item.id);
    if (!blob) throw new Error("Missing attachment bytes");
    files.push(await verifyAsset({ ...item, blob }, item.id));
  }
  return files;
}

// IndexedDB's structured clone preserves -0, unlike SQLite's JSON cells.
function normalizeCells<T extends Pick<Member, "values">>(row: T): T {
  const values = row.values;
  if (!values || Array.isArray(values) || !Object.values(values).some(value => Object.is(value, -0))) return row;
  const copy = { ...values };
  for (const key of Object.keys(copy)) if (Object.is(copy[key], -0)) copy[key] = 0;
  return { ...row, values: copy };
}

/** Read rows from a finished transaction. Never mint replacement IDs on export. */
export async function fromIndexedRows(rows: IndexedRows, historyIds: ReadonlyMap<number, string>): Promise<CloudSnapshot> {
  const versions = rows.versions.map(({ id, database, ...rest }) => {
    const stableId = historyIds.get(id);
    if (!Number.isSafeInteger(id) || id < 1 || !stableId) throw new Error("Missing history identity");
    return { ...rest, ...(rest.record && { record: normalizeCells(rest.record) }), database: database ?? null, id: stableId };
  });
  const blobs = new Map(rows.assets.map(({ id, blob }) => [id, blob]));
  const { databases, pageMetadata, syncedBlocks } = readWorkspaceMetadata(rows, rows.metadata);
  const content = normalizeCloudContent({
    format: CLOUD_FORMAT, pages: rows.pages, members: rows.members.map(normalizeCells), versions,
    databases, pageMetadata, syncedBlocks, assets: rows.assets.map(({ blob, ...metadata }) => metadata),
  });
  await verifiedAssets(content, blobs);
  return { content, blobs };
}

/** For an empty destination. Keep the returned identity mapping with the local rows. */
export async function toIndexedRows({ content: source, blobs }: CloudSnapshot, workspaceId: string) {
  workspaceIdSchema.parse(workspaceId);
  const content = normalizeCloudContent(source);
  const historyIds = new Map<number, string>();
  const versions = content.versions.sort((a, b) => a.createdAt - b.createdAt)
    .map(({ id, ...row }, i) => {
      historyIds.set(i + 1, id);
      return { ...row, id: i + 1 };
    });
  const rows: IndexedRows = {
    workspaceId,
    pages: content.pages, members: content.members, versions,
    databases: content.databases.map(({ pageId }) => ({ pageId })),
    metadata: {
      format: "folio-workspace-metadata/v1", workspaceId, databases: content.databases,
      pageMetadata: content.pageMetadata, syncedBlocks: content.syncedBlocks,
    },
    assets: await verifiedAssets(content, blobs),
  };
  return { rows, historyIds };
}
