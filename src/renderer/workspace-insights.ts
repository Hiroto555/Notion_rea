import { textOf, type Page } from "../shared/types";
import { computeDocumentStats } from "./document-stats";
import { countTagUsage } from "./page-tags";

export interface WorkspaceInsights {
  totalLive: number;
  pageCount: number;
  databaseCount: number;
  favoriteCount: number;
  lockedCount: number;
  trashedCount: number;
  totalCharacters: number;
  totalBlocks: number;
  topTags: Array<{ tag: string; count: number }>;
  recentlyUpdated: Array<{ id: string; title: string; icon: string; updatedAt: number }>;
}

export interface UnlinkedMention {
  pageId: string;
  title: string;
  icon: string;
  snippet: string;
}

export function computeWorkspaceInsights(
  pages: readonly Page[],
  lockedPageIds: ReadonlySet<string>,
  pageTags: Readonly<Record<string, string[]>>,
): WorkspaceInsights {
  const live = pages.filter((p) => !p.deletedAt);
  const trashedCount = pages.length - live.length;
  const liveIds = new Set(live.map((p) => p.id));

  let pageCount = 0;
  let databaseCount = 0;
  let favoriteCount = 0;
  let lockedCount = 0;
  let totalCharacters = 0;
  let totalBlocks = 0;

  for (const p of live) {
    if (p.kind === "database") databaseCount += 1;
    else pageCount += 1;
    if (p.favorite) favoriteCount += 1;
    if (lockedPageIds.has(p.id)) lockedCount += 1;
    if (p.kind === "page") {
      const stats = computeDocumentStats(p.doc);
      totalCharacters += stats.characters;
      totalBlocks += stats.blocks;
    }
  }

  const recentlyUpdated = [...live]
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, 6)
    .map((p) => ({
      id: p.id,
      title: p.title || "無題",
      icon: p.icon || "📄",
      updatedAt: p.updatedAt ?? 0,
    }));

  return {
    totalLive: live.length,
    pageCount,
    databaseCount,
    favoriteCount,
    lockedCount,
    trashedCount,
    totalCharacters,
    totalBlocks,
    topTags: countTagUsage(pageTags, liveIds).slice(0, 10),
    recentlyUpdated,
  };
}

/**
 * Find other live pages that mention `targetPage.title` in their body text
 * without already having an explicit link to `targetPage.id`.
 */
export function findUnlinkedMentions(
  targetPage: Page | undefined,
  pages: readonly Page[],
  alreadyLinkedIds: ReadonlySet<string> = new Set(),
): UnlinkedMention[] {
  if (!targetPage) return [];
  const title = targetPage.title.trim();
  if (title.length < 2) return [];
  const needle = title.toLowerCase();
  const out: UnlinkedMention[] = [];

  for (const candidate of pages) {
    if (candidate.deletedAt || candidate.id === targetPage.id) continue;
    if (alreadyLinkedIds.has(candidate.id)) continue;
    if (candidate.kind !== "page") continue;
    const body = textOf(candidate.doc);
    const idx = body.toLowerCase().indexOf(needle);
    if (idx < 0) continue;
    const start = Math.max(0, idx - 24);
    const end = Math.min(body.length, idx + title.length + 36);
    const snippet =
      (start > 0 ? "…" : "") +
      body.slice(start, end).replace(/\s+/g, " ").trim() +
      (end < body.length ? "…" : "");
    out.push({
      pageId: candidate.id,
      title: candidate.title || "無題",
      icon: candidate.icon || "📄",
      snippet,
    });
  }
  return out;
}
