import { extname } from "node:path";
import type { Asset } from "../persistence/assets";
import { safeDownloadName, type WebAsset } from "../platform/web/attachments";
import { ATTACHMENT_MAX_BYTES } from "../shared/assets";
import type { WorkspaceMetadata } from "./contract";
import { fromIndexedRows, toIndexedRows, type CloudSnapshot } from "./indexed-rows";

export type SqliteRows = {
  workspaceId: string;
  pages: { id: string; data: string }[];
  record_databases: { database_page_id: string }[];
  record_memberships: {
    page_id: string; database_page_id: string; position: number; values_json: string; parent_record_id: string | null;
  }[];
  versions: {
    id: number; pageId: string; createdAt: number; title: string; doc: string; database: string | null;
  }[];
  record_value_versions: { version_id: number; values_json: string }[];
  assets: { id: string; metadata: string; bytes: Uint8Array<ArrayBuffer> }[];
  metadata: WorkspaceMetadata;
};

function readFile({ id, metadata, bytes }: SqliteRows["assets"][number]): WebAsset {
  const { storageName, extension, ...file }: Asset = JSON.parse(metadata);
  if (!file.name || file.name === "." || file.name === ".." || /[/\\\x00-\x1f]/.test(file.name) ||
      id !== file.id || storageName !== id || extension !== extname(file.name) ||
      bytes.byteLength !== file.size || file.size > ATTACHMENT_MAX_BYTES)
    throw new Error("Invalid SQLite attachment identity");
  const mime = file.mime === "application/pdf" || file.mime === "text/plain" ? "application/octet-stream" : file.mime;
  // The Web filename limit counts UTF-16 units; don't split a surrogate pair.
  const name = safeDownloadName(file.name).replace(/[\uD800-\uDBFF]$/, "_");
  return { ...file, name, mime, blob: new Blob([bytes], { type: mime }) };
}

async function writeFile({ blob, ...file }: WebAsset) {
  const extension = extname(file.name);
  let mime = file.mime;
  if (mime === "application/octet-stream") {
    if (extension.toLowerCase() === ".pdf") mime = "application/pdf";
    if (extension.toLowerCase() === ".txt") mime = "text/plain";
  }
  const metadata: Asset = { ...file, storageName: file.id, extension, mime };
  return { id: file.id, metadata: JSON.stringify(metadata), bytes: new Uint8Array(await blob.arrayBuffer()) };
}

export function sqliteOwners(rows: Pick<SqliteRows, "workspaceId" | "pages" | "record_databases" | "record_memberships">) {
  const members = rows.record_memberships.map(row => ({
    pageId: row.page_id, databasePageId: row.database_page_id, position: row.position,
    parentRecordId: row.parent_record_id, values: JSON.parse(row.values_json),
  }));
  return {
    workspaceId: rows.workspaceId,
    pages: rows.pages.map(({ id, data }) => {
      const page = JSON.parse(data);
      if (id !== page.id) throw new Error("SQLite page identity mismatch");
      return page;
    }),
    databases: rows.record_databases.map(row => ({ pageId: row.database_page_id })),
    members,
  };
}

export async function fromSqliteRows(rows: SqliteRows, historyIds: ReadonlyMap<number, string>) {
  const workspace = sqliteOwners(rows);
  const { members } = workspace;
  const owners = new Map(members.map(row => [row.pageId, row.databasePageId]));
  const values = new Map(rows.record_value_versions.map(row => [row.version_id, row.values_json]));
  if (values.size !== rows.record_value_versions.length) throw new Error("Duplicate history values");
  const versions = rows.versions.map(({ doc, database, ...row }) => {
    const databasePageId = owners.get(row.pageId);
    const raw = values.get(row.id);
    if (values.delete(row.id) && (!databasePageId || typeof raw !== "string"))
      throw new Error("Invalid record history");
    return {
      ...row, doc: JSON.parse(doc), database: database === null ? null : JSON.parse(database),
      ...(databasePageId && raw !== undefined && { record: { databasePageId, values: JSON.parse(raw) } }),
    };
  });
  if (values.size) throw new Error("Orphan history values");
  return fromIndexedRows({
    ...workspace, versions, assets: rows.assets.map(readFile), metadata: rows.metadata,
  }, historyIds);
}

export async function toSqliteRows(snapshot: CloudSnapshot, workspaceId: string) {
  const { rows: data, historyIds } = await toIndexedRows(snapshot, workspaceId);
  const rows: SqliteRows = {
    pages: data.pages.map(page => ({ id: page.id, data: JSON.stringify(page) })),
    record_databases: data.databases.map(({ pageId }) => ({ database_page_id: pageId })),
    record_memberships: data.members.map(row => ({
      page_id: row.pageId, database_page_id: row.databasePageId, position: row.position,
      parent_record_id: row.parentRecordId, values_json: JSON.stringify(row.values),
    })),
    versions: data.versions.map(({ record, doc, database, ...row }) => ({
      ...row, doc: JSON.stringify(doc), database: JSON.stringify(database ?? null),
    })),
    record_value_versions: data.versions.flatMap(({ id, record }) =>
      record ? [{ version_id: id, values_json: JSON.stringify(record.values) }] : []),
    assets: await Promise.all(data.assets.map(writeFile)),
    workspaceId, metadata: data.metadata,
  };
  return { rows, historyIds };
}
