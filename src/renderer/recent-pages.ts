const MAX_RECENT_PAGES = 8;

export function pushRecentPageId(
  current: readonly string[],
  pageId: string,
  limit = MAX_RECENT_PAGES,
): string[] {
  if (!pageId) return [...current];
  const next = [pageId, ...current.filter((id) => id !== pageId)];
  return next.slice(0, Math.max(1, limit));
}

export function resolveRecentPages<T extends { id: string }>(
  recentIds: readonly string[],
  livePages: readonly T[],
  excludeId?: string | null,
): T[] {
  const byId = new Map(livePages.map((page) => [page.id, page]));
  const result: T[] = [];
  for (const id of recentIds) {
    if (excludeId && id === excludeId) continue;
    const page = byId.get(id);
    if (page) result.push(page);
  }
  return result;
}
