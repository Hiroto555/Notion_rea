const STORAGE_KEY = "folio.open-tabs.v1";

export function openPageTab(
  tabs: readonly string[],
  pageId: string,
  maxTabs = 12,
): string[] {
  if (!pageId) return [...tabs];
  if (tabs.includes(pageId)) return [...tabs];
  const next = [...tabs, pageId];
  return next.length > maxTabs ? next.slice(next.length - maxTabs) : next;
}

export function closePageTab(
  tabs: readonly string[],
  closingId: string,
  activeId: string,
): { tabs: string[]; nextActiveId: string | null } {
  const idx = tabs.indexOf(closingId);
  if (idx < 0) return { tabs: [...tabs], nextActiveId: activeId || null };
  const next = tabs.filter((id) => id !== closingId);
  if (closingId !== activeId) {
    return { tabs: next, nextActiveId: activeId || null };
  }
  const fallback = next[Math.min(idx, next.length - 1)] ?? null;
  return { tabs: next, nextActiveId: fallback };
}

export function prunePageTabs(
  tabs: readonly string[],
  liveIds: ReadonlySet<string>,
): string[] {
  return tabs.filter((id) => liveIds.has(id));
}

export function loadOpenTabs(): string[] {
  if (typeof window === "undefined" || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
  } catch {
    return [];
  }
}

export function saveOpenTabs(tabs: readonly string[]): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(tabs));
  } catch {
    // ignore storage quota errors
  }
}
