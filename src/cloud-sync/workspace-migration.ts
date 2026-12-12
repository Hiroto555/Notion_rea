import { emptyRelationConfig } from "../database/relation-rollup";
import { isDocument, type Doc } from "../shared/types";
import {
  readWorkspaceMetadata, relationConfig, workspaceIdSchema, workspaceOwnerIndex,
  type WorkspaceMetadata, type WorkspaceOwners,
} from "./contract";

/** A verified, complete source, never an automatically bound global localStorage. */
export type LegacyUi = {
  workspaceId: string | null;
  getItem(key: string): string | null;
  confirmedEmpty?: ReadonlySet<string>;
};

export type MetadataStore = {
  loadOrCreate(workspaceId: string, create: () => WorkspaceMetadata): Promise<unknown>;
  close(): void;
};

function read(source: LegacyUi, key: string, absent: unknown) {
  const value = source.getItem(key);
  if (value === null) {
    if (key.startsWith("folio.db-") && !source.confirmedEmpty?.has(key)) throw new Error("Missing " + key);
    return absent;
  }
  if (typeof value !== "string") throw new Error("Invalid legacy value");
  return JSON.parse(value);
}

function pageMap(source: LegacyUi, key: string) {
  const map = read(source, key, {});
  if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error("Invalid legacy page map");
  return new Map(Object.entries(map));
}

function legacyTags(value: unknown) {
  if (!Array.isArray(value)) return value;
  // The old editor slices at 32 UTF-16 units, occasionally splitting a pair.
  return value.map(tag => typeof tag === "string" && tag.length === 32
    ? tag.replace(/[\ud800-\udbff]$/, "\ufffd") : tag);
}

function referencedBlocks(pages: WorkspaceOwners["pages"]) {
  const ids = new Set<string>();
  function visit(node: Doc) {
    const header = node.content?.[0];
    if (node.type === "callout" && header?.type === "paragraph") {
      const text = header.content?.map(part => part.text ?? "").join("");
      const match = text?.match(/\[SYNC:([^\[\]]+)\]$/);
      if (match) ids.add(match[1]);
    }
    node.content?.forEach(visit);
  }
  for (const { doc } of pages) {
    if (!isDocument(doc)) throw new Error("Invalid document");
    visit(doc);
  }
  return ids;
}

function collect(owners: WorkspaceOwners, source: LegacyUi) {
  if (source.workspaceId !== owners.workspaceId) throw new Error("Unverified legacy workspace");
  const { registered } = workspaceOwnerIndex(owners);
  const databases = Array.from(registered, pageId => {
    const formulas = read(source, "folio.db-formulas.v1:" + pageId, []);
    const relations = relationConfig.parse(read(source, "folio.db-relations.v1:" + pageId, emptyRelationConfig()));
    // The editor removes a relation and its rollups but leaves its link map.
    const active = new Set(relations.relations.map(column => column.id));
    for (const key of Object.keys(relations.links)) if (!active.has(key)) delete relations.links[key];
    return { pageId, formulas, relations };
  });
  const covers = pageMap(source, "folio.page-covers.v1");
  const tags = pageMap(source, "folio.page-tags.v1");
  const comments = pageMap(source, "folio.page-comments.v1");
  const pageMetadata = owners.pages.flatMap(({ id }) =>
    covers.has(id) || tags.has(id) || comments.has(id) ? [{
      pageId: id,
      ...(covers.has(id) && { coverPreset: covers.get(id) }),
      ...(tags.has(id) && { tags: legacyTags(tags.get(id)) }),
      ...(comments.has(id) && { comments: comments.get(id) }),
    }] : []);
  const blocks = read(source, "folio.synced-blocks.v1", []);
  if (!Array.isArray(blocks)) throw new Error("Invalid legacy block list");
  const referenced = referencedBlocks(owners.pages);
  return readWorkspaceMetadata(owners, {
    format: "folio-workspace-metadata/v1", workspaceId: owners.workspaceId, databases, pageMetadata,
    syncedBlocks: blocks.filter(block => referenced.has(block?.id)),
  });
}

/** Opt-in only. The committed row is the marker, including when all lists are empty. */
export async function migrateWorkspaceMetadata(store: MetadataStore, owners: WorkspaceOwners, source: LegacyUi) {
  const workspaceId = workspaceIdSchema.parse(owners.workspaceId);
  const snapshot = { ...owners, workspaceId };
  const result = await store.loadOrCreate(workspaceId, () => collect(snapshot, source));
  return readWorkspaceMetadata(snapshot, result);
}
