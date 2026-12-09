import { rendererUiStorage } from "../shared/renderer-ui-storage";
const STORAGE_KEY = "folio.page-tags.v1";

const TAG_PALETTE = [
  "#3b82f6",
  "#10b981",
  "#f59e0b",
  "#8b5cf6",
  "#ec4899",
  "#06b6d4",
  "#ef4444",
  "#6366f1",
] as const;

export function normalizeTag(raw: string): string {
  return raw.trim().replace(/^#+/, "").replace(/\s+/g, "-").slice(0, 32);
}

export function tagColor(tag: string): string {
  let hash = 0;
  for (let i = 0; i < tag.length; i += 1) {
    hash = (hash * 31 + tag.charCodeAt(i)) | 0;
  }
  return TAG_PALETTE[Math.abs(hash) % TAG_PALETTE.length];
}

export function addTagToPage(
  allTags: Readonly<Record<string, string[]>>,
  pageId: string,
  rawTag: string,
): Record<string, string[]> {
  const tag = normalizeTag(rawTag);
  if (!tag) return { ...allTags };
  const existing = allTags[pageId] ?? [];
  if (existing.some((t) => t.toLowerCase() === tag.toLowerCase())) {
    return { ...allTags };
  }
  return {
    ...allTags,
    [pageId]: [...existing, tag],
  };
}

export function removeTagFromPage(
  allTags: Readonly<Record<string, string[]>>,
  pageId: string,
  tag: string,
): Record<string, string[]> {
  const existing = allTags[pageId] ?? [];
  const next = existing.filter((t) => t !== tag);
  const copy = { ...allTags };
  if (next.length) copy[pageId] = next;
  else delete copy[pageId];
  return copy;
}

export function countTagUsage(
  allTags: Readonly<Record<string, string[]>>,
  livePageIds: ReadonlySet<string>,
): Array<{ tag: string; count: number }> {
  const counts = new Map<string, number>();
  for (const [pageId, tags] of Object.entries(allTags)) {
    if (!livePageIds.has(pageId)) continue;
    for (const tag of tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export function loadPageTags(): Record<string, string[]> {
  if (!rendererUiStorage()) return {};
  try {
    const raw = rendererUiStorage()?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string[]> = {};
    for (const [pageId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(value)) {
        const clean = value
          .filter((v): v is string => typeof v === "string")
          .map(normalizeTag)
          .filter(Boolean);
        if (clean.length) out[pageId] = [...new Set(clean)];
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function savePageTags(allTags: Readonly<Record<string, string[]>>): void {
  if (!rendererUiStorage()) return;
  try {
    rendererUiStorage()?.setItem(STORAGE_KEY, JSON.stringify(allTags));
  } catch {
    // ignore storage quota errors
  }
}
