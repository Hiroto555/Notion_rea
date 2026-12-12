import { z } from "zod";
import { canonical } from "../collaboration/runtime/canonical";
import { wellFormed } from "../collaboration/runtime/contract";
import { resolveCoverPreset } from "../renderer/page-covers";
import { normalizeTag } from "../renderer/page-tags";
import { canonicalOperation } from "./save-contract";
import type { Page } from "./types";

export const metadataKey = "folio.workspace-metadata.v1";
export const MAX_ENTITY_BYTES = 4 * 1024 * 1024;
const id = z.string().min(1).max(500).refine(value => value !== "__proto__");
const counter = z.number().int().nonnegative();
const column = z.strictObject({ id, name: z.string().min(1) });
export const relationConfig = z.strictObject({
  relations: z.array(column),
  links: z.record(id, z.record(id, z.array(id))),
  rollups: z.array(column.extend({
    relationColumnId: id, propertyKey: id, propertyDatabaseId: id.optional(),
    aggregation: z.enum(["count", "count_unique", "sum", "avg", "min", "max", "percent_checked", "show_original"]),
  })),
});
export const databaseId = id.refine(value => value !== "unknown-database");
const database = z.strictObject({
  pageId: databaseId,
  formulas: z.array(column.extend({ expression: z.string().refine(text => !!text.trim()) })),
  relations: relationConfig,
});
const reply = z.strictObject({ id, body: z.string().refine(text => !!text.trim()), createdAt: counter });
const comment = reply.extend({
  pageId: id, quote: z.string().optional(), resolved: z.boolean(), replies: z.array(reply),
});
const pageMetadata = z.strictObject({
  pageId: id,
  coverPreset: z.string().refine(value => !!resolveCoverPreset(value)).optional(),
  tags: z.array(z.string().min(1).refine(tag => normalizeTag(tag) === tag)).optional(),
  comments: z.array(comment).optional(),
});
const syncedBlock = z.strictObject({
  id, name: z.string().min(1), content: z.string(), updatedAt: counter,
});

export function rows<T extends z.ZodType>(schema: T) {
  return z.array(z.preprocess(row => JSON.parse(canonical(row, MAX_ENTITY_BYTES)), schema));
}

export const metadata = z.strictObject({
  databases: rows(database), pageMetadata: rows(pageMetadata), syncedBlocks: rows(syncedBlock),
});
export type Metadata = z.infer<typeof metadata>;
export type DatabaseMetadata = Metadata["databases"][number];
export const workspaceIdSchema = id.refine(value => !!value.trim() && wellFormed(value));
export const metadataRequest = z.strictObject({
  type: z.literal("workspace:metadata"), workspaceId: workspaceIdSchema, revision: counter, data: metadata,
});
export type MetadataRequest = z.infer<typeof metadataRequest>;
export type MetadataResult = { ok: true; workspaceId: string; revision: number } | { ok: false; message: string };

// The host supplies the workspace binding. A restored IndexedDB has a new name.
const stored = z.strictObject({ revision: counter.positive(), data: metadata });
export function readMetadata(raw: string | undefined) {
  return raw === undefined ? undefined : stored.parse(JSON.parse(raw));
}

class MetadataReferenceError extends Error {}

function requireContent(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new MetadataReferenceError(reason);
}

function distinct(ids: string[]) {
  const set = new Set(ids);
  requireContent(set.size === ids.length, "Duplicate metadata ID");
  return set;
}

export function validateMetadata(
  data: Metadata,
  pages: ReadonlyMap<string, Pick<Page, "database">>,
  members: ReadonlyMap<string, { databasePageId: string }>,
) {
  distinct(data.databases.map(row => row.pageId));
  distinct(data.pageMetadata.map(row => row.pageId));
  distinct(data.syncedBlocks.map(row => row.id));
  for (const { pageId, tags, comments } of data.pageMetadata) {
    requireContent(pages.has(pageId), "Unknown page metadata owner");
    distinct((tags ?? []).map(tag => tag.toLowerCase()));
    distinct((comments ?? []).map(comment => comment.id));
    for (const comment of comments ?? []) {
      requireContent(comment.pageId === pageId, "Wrong comment owner");
      distinct(comment.replies.map(reply => reply.id));
    }
  }
  for (const { pageId, formulas, relations } of data.databases) {
    const settings = pages.get(pageId)?.database;
    requireContent(settings, "Unknown database owner");
    distinct([...settings.properties, ...formulas, ...relations.relations, ...relations.rollups].map(col => col.id));
    const columns = new Set(relations.relations.map(col => col.id));
    for (const [columnId, sources] of Object.entries(relations.links)) {
      requireContent(columns.has(columnId), "Missing relation column");
      for (const [source, targets] of Object.entries(sources)) {
        requireContent(members.get(source)?.databasePageId === pageId, "Invalid relation source");
        for (const target of distinct(targets)) requireContent(pages.has(target), "Missing relation target");
      }
    }
    for (const rollup of relations.rollups) {
      const target = pages.get(rollup.propertyDatabaseId ?? pageId)?.database;
      requireContent(
        columns.has(rollup.relationColumnId) && target &&
          (rollup.propertyKey === "title" || target.properties.some(p => p.id === rollup.propertyKey)),
        "Missing rollup dependency",
      );
    }
  }
}

export function removesRollupSource(raw: string | undefined, databaseId: string, removed: (key: string) => boolean) {
  return readMetadata(raw)?.data.databases.some(row => row.relations.rollups.some(rollup =>
    (rollup.propertyDatabaseId ?? row.pageId) === databaseId && rollup.propertyKey !== "title" && removed(rollup.propertyKey)));
}

export function purgeMetadata(raw: string | undefined, removed: Set<string>) {
  const current = readMetadata(raw);
  if (!current || !removed.size) return;
  const { data } = current;
  data.pageMetadata = data.pageMetadata.filter(row => !removed.has(row.pageId));
  data.databases = data.databases.filter(row => !removed.has(row.pageId));
  for (const { relations } of data.databases) {
    for (const sources of Object.values(relations.links)) {
      for (const [source, targets] of Object.entries(sources)) {
        if (removed.has(source)) delete sources[source];
        else sources[source] = targets.filter(id => !removed.has(id));
      }
    }
    relations.rollups = relations.rollups.filter(row => !row.propertyDatabaseId || !removed.has(row.propertyDatabaseId));
  }
  return JSON.stringify(stored.parse({ revision: current.revision + 1, data }));
}

// Called inside the host write transaction. An exact replay after a lost ACK
// succeeds without incrementing the revision or issuing a second write.
export function prepareMetadataSave(
  workspaceId: unknown, raw: string | undefined, request: MetadataRequest,
  validate: (data: Metadata) => void,
): { result: MetadataResult; value?: string } {
  if (workspaceId !== request.workspaceId)
    return { result: { ok: false, message: "ワークスペースが変わりました。" } };
  const prior = readMetadata(raw);
  const revision = request.revision + 1;
  const result = { ok: true, workspaceId, revision } as const;
  if ((prior?.revision ?? 0) !== request.revision) {
    if (prior?.revision === revision && canonicalOperation(prior.data) === canonicalOperation(request.data))
      return { result };
    return { result: { ok: false, message: "別の編集で設定の版が変わりました。" } };
  }
  try { validate(request.data); }
  catch (error) {
    if (!(error instanceof MetadataReferenceError)) throw error;
    return { result: { ok: false, message: "設定の参照先または重複を確認してください。" } };
  }
  return { result, value: JSON.stringify(stored.parse({ revision, data: request.data })) };
}
