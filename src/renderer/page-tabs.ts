import { rendererUiStorage } from "../shared/renderer-ui-storage";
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

export function reorderPageTabs(
  tabs: readonly string[],
  sourceId: string,
  targetId: string,
): string[] {
  if (sourceId === targetId) return [...tabs];
  const from = tabs.indexOf(sourceId);
  const to = tabs.indexOf(targetId);
  if (from < 0 || to < 0) return [...tabs];
  const next = [...tabs];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

export function adjacentPageTab(
  tabs: readonly string[],
  activeId: string,
  delta: -1 | 1,
): string | null {
  if (tabs.length <= 1) return null;
  const idx = tabs.indexOf(activeId);
  if (idx < 0) return tabs[0] ?? null;
  const nextIdx = (idx + delta + tabs.length) % tabs.length;
  return tabs[nextIdx] ?? null;
}

export function tabAtIndex(
  tabs: readonly string[],
  oneBasedIndex: number,
): string | null {
  if (oneBasedIndex < 1 || oneBasedIndex > tabs.length) return null;
  return tabs[oneBasedIndex - 1] ?? null;
}

export function loadOpenTabs(): string[] {
  if (!rendererUiStorage()) return [];
  try {
    const raw = rendererUiStorage()?.getItem(STORAGE_KEY);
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
  if (!rendererUiStorage()) return;
  try {
    rendererUiStorage()?.setItem(STORAGE_KEY, JSON.stringify(tabs));
  } catch {
    // ignore storage quota errors
  }
}
