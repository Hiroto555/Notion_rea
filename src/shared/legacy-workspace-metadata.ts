import { emptyRelationConfig } from "../database/relation-rollup";
import { isDocument, type Doc, type Page } from "./types";
import { metadata, relationConfig } from "./workspace-metadata";

/** A verified, complete source, never an automatically bound global localStorage. */
export type LegacyUi = {
  workspaceId: string | null;
  getItem(key: string): string | null;
  confirmedEmpty?: ReadonlySet<string>;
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

function legacyTags(source: LegacyUi, pages: Page[]) {
  const tags = pageMap(source, "folio.page-tags.v1");
  const used = new Set<string>();
  const clipped = new Set<string>();
  // The old editor slices at 32 UTF-16 units, occasionally splitting a pair.
  for (const { id } of pages) {
    const list = tags.get(id);
    if (!Array.isArray(list)) continue;
    for (const tag of list) {
      if (typeof tag !== "string") continue;
      if (tag.length === 32 && /[\ud800-\udbff]$/.test(tag)) clipped.add(tag.toLowerCase());
      else used.add(tag.toLowerCase());
    }
  }
  // Reserve valid names first. Assign a stable, single-unit suffix per clipped
  // tag across all pages, using private-use units only for collisions.
  const suffixes = new Map<string, string>();
  for (const tag of [...clipped].sort()) {
    const prefix = tag.slice(0, -1);
    let suffix = "\ufffd";
    for (let i = 0xe000; used.has(prefix + suffix); i++) {
      if (i > 0xf8ff) throw new Error("Ambiguous clipped tag");
      suffix = String.fromCharCode(i);
    }
    used.add(prefix + suffix);
    suffixes.set(tag, suffix);
  }
  for (const { id } of pages) {
    const list = tags.get(id);
    if (Array.isArray(list)) tags.set(id, list.map(tag => {
      const suffix = typeof tag === "string" && suffixes.get(tag.toLowerCase());
      return suffix ? tag.slice(0, -1) + suffix : tag;
    }));
  }
  return tags;
}

function referencedBlocks(pages: Page[]) {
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


export function collectLegacyMetadata(
  pages: Page[], registered: Iterable<string>, source: LegacyUi, host?: "desktop" | "web",
) {
  // The old UI never cleaned links on permanent deletion. Only normal
  // workspace loads have a complete page inventory; cloud imports stay strict.
  const existing = host && new Set(pages.map(page => page.id));
  const databases = Array.from(registered, pageId => {
    const formulas = read(source, "folio.db-formulas.v1:" + pageId, []);
    const relations = relationConfig.parse(read(source, "folio.db-relations.v1:" + pageId, emptyRelationConfig()));
    // The editor removes a relation and its rollups but leaves its link map.
    const active = new Set(relations.relations.map(column => column.id));
    for (const key of Object.keys(relations.links)) if (!active.has(key)) delete relations.links[key];
    if (existing) {
      for (const links of Object.values(relations.links)) {
        for (const [sourceId, targets] of Object.entries(links)) {
          if (!existing.has(sourceId)) delete links[sourceId];
          else links[sourceId] = targets.filter(id => existing.has(id));
        }
      }
      relations.rollups = relations.rollups.filter(row => !row.propertyDatabaseId || existing.has(row.propertyDatabaseId));
    }
    return { pageId, formulas, relations };
  });
  const covers = pageMap(source, "folio.page-covers.v1");
  const tags = legacyTags(source, pages);
  const comments = pageMap(source, "folio.page-comments.v1");
  const pageMetadata = pages.flatMap(({ id }) =>
    covers.has(id) || tags.has(id) || comments.has(id) ? [{
      pageId: id,
      ...(covers.has(id) && { coverPreset: covers.get(id) }),
      ...(tags.has(id) && { tags: tags.get(id) }),
      ...(comments.has(id) && { comments: comments.get(id) }),
    }] : []);
  const blocks = read(source, "folio.synced-blocks.v1", []);
  if (!Array.isArray(blocks)) throw new Error("Invalid legacy block list");
  const referenced = host === "web" || !blocks.length ? undefined : referencedBlocks(pages);
  return metadata.parse({
    databases, pageMetadata,
    syncedBlocks: referenced ? blocks.filter(block => referenced.has(block?.id)) : blocks,
  });
}
