import { z } from "zod";
import { canonical } from "../collaboration/runtime/canonical";
import { databaseId, metadata, rows, validateMetadata, workspaceIdSchema, MAX_ENTITY_BYTES, type Metadata } from "../shared/workspace-metadata";
import { emptyRelationConfig } from "../database/relation-rollup";
export { relationConfig, workspaceIdSchema, MAX_ENTITY_BYTES } from "../shared/workspace-metadata";
import { assetReferences, imageMimeTypes, recordAttachmentUrls, safeDownloadName, sha256 } from "../platform/web/attachments";
import { ATTACHMENT_MAX_BYTES } from "../shared/assets";
import { assertRecordHierarchy } from "../shared/record-hierarchy";
import { operationFingerprint } from "../shared/save-contract";
import { databaseDataSchema, isDocument, type Doc, type Page } from "../shared/types";

export const CLOUD_FORMAT = "folio-cloud-content/v1";

const id = z.string().min(1).max(500).refine(value => value !== "__proto__");
const counter = z.number().int().nonnegative();
const title = z.string().max(500);
const doc = z.custom<Doc>(isDocument);
const settings = databaseDataSchema.refine(data => !data.rows.length, "Unsupported inline rows").nullable();
const cells = z.record(id, z.union([z.string(), z.number(), z.boolean()]))
  .refine(values => Object.keys(values).length <= 1000);
const page = z.strictObject({
  id, schemaVersion: z.literal(1).default(1), parentId: id.nullable(), position: z.number(),
  title, icon: z.string(), cover: z.string(), favorite: z.boolean(), width: z.enum(["standard", "wide"]).optional(),
  kind: z.enum(["page", "database"]), doc, database: settings,
  createdAt: counter, updatedAt: counter, revision: counter, deletedAt: counter.nullable(),
  recoveredFrom: z.strictObject({ pageId: id, recoveredAt: counter }).optional(),
});
const member = z.strictObject({
  pageId: id, databasePageId: id, parentRecordId: id.nullable(), position: z.number().int(), values: cells,
});
const version = z.strictObject({
  id: z.uuid(), pageId: id, createdAt: counter, title, doc, database: settings,
  record: z.strictObject({ databasePageId: id, values: cells }).optional(),
});
const asset = z.strictObject({
  id: z.uuid(), name: z.string().refine(value => safeDownloadName(value) === value),
  size: counter.max(ATTACHMENT_MAX_BYTES), mime: z.enum([...imageMimeTypes, "application/octet-stream"]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});

const workspaceMetadata = metadata.extend({
  format: z.literal("folio-workspace-metadata/v1"), workspaceId: workspaceIdSchema,
});
export type WorkspaceMetadata = z.infer<typeof workspaceMetadata>;

const content = z.strictObject({
  format: z.literal(CLOUD_FORMAT), pages: rows(page), databases: metadata.shape.databases,
  pageMetadata: metadata.shape.pageMetadata.default([]), syncedBlocks: metadata.shape.syncedBlocks.default([]),
  members: rows(member), versions: rows(version), assets: rows(asset),
});
export type CloudContent = z.infer<typeof content>;

function requireContent(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

function distinct(ids: string[]) {
  const set = new Set(ids);
  requireContent(set.size === ids.length, "Duplicate cloud ID");
  return set;
}

function key(row: { id: string } | { pageId: string }) {
  return "id" in row ? row.id : row.pageId;
}

function validateReferences(data: CloudContent) {
  const pages = new Map(data.pages.map(row => [row.id, row]));
  const members = new Map(data.members.map(row => [row.pageId, row]));
  const owners = new Set(data.databases.map(row => row.pageId));
  const assets = new Map(data.assets.map(row => [row.id, row]));
  const attachments: string[] = [];
  const visited = new Set<string>();
  for (const row of data.pages) {
    requireContent(row.kind === "database"
      ? owners.has(row.id) && row.database !== null
      : !owners.has(row.id) && row.database === null, "Missing database metadata or mismatched registration");
    const path = new Set<string>();
    let current = row;
    while (!visited.has(current.id)) {
      requireContent(!path.has(current.id), "Page cycle");
      path.add(current.id);
      if (current.parentId === null) break;
      const parent = pages.get(current.parentId);
      requireContent(parent?.kind === "page" && !members.has(parent.id), "Missing or invalid parent page");
      current = parent;
    }
    for (const step of path) visited.add(step);
  }
  for (const row of data.members) {
    const source = pages.get(row.pageId), settings = pages.get(row.databasePageId)?.database;
    requireContent(source?.kind === "page" && source.parentId === null && settings, "Invalid record membership");
    attachments.push(...recordAttachmentUrls(settings, row.values));
  }
  assertRecordHierarchy(data.members);
  for (const row of data.versions) {
    const source = pages.get(row.pageId);
    requireContent(source && (source.kind === "database") === (row.database !== null), "Missing or mismatched history page");
    const owner = members.get(row.pageId)?.databasePageId;
    requireContent(row.record?.databasePageId === owner, "Missing or mismatched record history");
    if (row.record) {
      const settings = pages.get(row.record.databasePageId)!.database!;
      attachments.push(...recordAttachmentUrls(settings, row.record.values));
    }
  }
  for (const { id, image } of assetReferences([data.pages, data.versions], attachments)) {
    const file = assets.get(id);
    requireContent(file && (!image || file.mime.startsWith("image/")), "Missing or invalid attachment");
  }
  validateMetadata(data, pages, members);
}


const metadataKinds = ["databases", "pageMetadata", "syncedBlocks"] as const;
const kinds = ["pages", "databases", "members", "versions", "assets", "pageMetadata", "syncedBlocks"] as const;
export { kinds as cloudKinds, key as cloudId };

export type WorkspaceOwners = {
  workspaceId: string;
  pages: Page[];
  databases: { pageId: string }[];
  members: { pageId: string; databasePageId: string }[];
};

export function workspaceOwnerIndex(owners: WorkspaceOwners) {
  const registered = distinct(owners.databases.map(({ pageId, ...other }) => {
    requireContent(!Object.keys(other).length, "Unsupported database registration");
    return databaseId.parse(pageId);
  }));
  const pages = new Map(owners.pages.map(row => [id.parse(row.id), row]));
  const members = new Map(owners.members.map(row => [row.pageId, row]));
  requireContent(pages.size === owners.pages.length && members.size === owners.members.length, "Duplicate owner");
  for (const row of pages.values()) {
    requireContent(row.kind === "database" ? registered.has(row.id) && row.database :
      row.kind === "page" && row.database === null && !registered.has(row.id),
      "Missing database metadata or mismatched registration");
  }
  for (const pageId of registered) requireContent(pages.has(pageId), "Unknown database owner");
  for (const row of members.values()) {
    const source = pages.get(row.pageId);
    requireContent(source?.kind === "page" && source.parentId === null && registered.has(row.databasePageId),
      "Invalid record membership");
  }
  return { registered, pages, members };
}

// New databases can have no local overrides. Cloud snapshots require an
// explicit row per registration, even when every column list is empty.
export function fromWorkspaceSettings(owners: WorkspaceOwners, data: Metadata): WorkspaceMetadata {
  const known = new Set(data.databases.map(row => row.pageId));
  const missing = owners.databases.filter(row => !known.has(row.pageId));
  return readWorkspaceMetadata(owners, {
    ...data, workspaceId: owners.workspaceId, format: "folio-workspace-metadata/v1",
    databases: [...data.databases, ...missing.map(({ pageId }) => ({ pageId, formulas: [], relations: emptyRelationConfig() }))],
  });
}

/** Bind local metadata to a single, consistent page/registration snapshot. */
export function readWorkspaceMetadata(owners: WorkspaceOwners, input: unknown): WorkspaceMetadata {
  const data = workspaceMetadata.parse(input);
  requireContent(data.workspaceId === owners.workspaceId, "Wrong metadata workspace");
  for (const kind of metadataKinds) normalizeRows(data[kind]);
  const { registered, pages, members } = workspaceOwnerIndex(owners);
  requireContent(registered.size === data.databases.length && data.databases.every(row => registered.has(row.pageId)),
    "Missing or unregistered database metadata");
  validateMetadata(data, pages, members);
  return data;
}

function normalizeRows(rows: ({ id: string } | { pageId: string })[]) {
  distinct(rows.map(key));
  rows.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
  for (const row of rows) canonical(row, MAX_ENTITY_BYTES);
}

/** Order sets by identity, never reorder document children, views, columns or link targets. */
export function normalizeCloudContent(input: unknown): CloudContent {
  const data = content.parse(input);
  for (const kind of kinds) normalizeRows(data[kind]);
  validateReferences(data);
  return data;
}

/** Hash entities separately: a workspace is not a single legacy checkpoint. */
export async function cloudManifest(input: unknown) {
  const data = normalizeCloudContent(input);
  const entities = [];
  for (const kind of kinds) {
    for (const row of data[kind]) {
      const bytes = new Blob([canonical(row, MAX_ENTITY_BYTES)]);
      entities.push({ kind, id: key(row), bytes: bytes.size, sha256: await sha256(bytes) });
    }
  }
  const manifest = { format: data.format, entities };
  return { ...manifest, sha256: await operationFingerprint(manifest) };
}
