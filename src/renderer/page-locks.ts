const STORAGE_KEY = "folio.page-locks.v1";

export function loadLockedPageIds(): Set<string> {
  if (typeof localStorage === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((id): id is string => typeof id === "string" && id.length > 0));
  } catch {
    return new Set();
  }
}

export function saveLockedPageIds(ids: ReadonlySet<string>): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...ids]));
  } catch {
    // Ignore storage quota errors
  }
}

export function toggleLockedPageId(
  current: ReadonlySet<string>,
  pageId: string,
): Set<string> {
  const next = new Set(current);
  if (next.has(pageId)) next.delete(pageId);
  else next.add(pageId);
  return next;
}
