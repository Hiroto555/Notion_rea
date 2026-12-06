export type SearchKindFilter = "all" | "page" | "database" | "favorite";
export type SearchSortMode = "relevance" | "updated";

export interface SearchFilterablePage {
  id: string;
  kind?: "page" | "database";
  favorite?: boolean;
  updatedAt?: number;
}

export function applySearchFilters<T extends SearchFilterablePage>(
  items: readonly T[],
  kindFilter: SearchKindFilter,
  sortMode: SearchSortMode,
): T[] {
  const filtered = items.filter((item) => {
    if (kindFilter === "favorite") return item.favorite === true;
    if (kindFilter === "database") return item.kind === "database";
    if (kindFilter === "page") return item.kind !== "database";
    return true;
  });
  if (sortMode === "updated") {
    return [...filtered].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }
  return filtered;
}
