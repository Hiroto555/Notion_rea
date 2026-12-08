export interface SidebarFilterablePage {
  id: string;
  parentId: string | null;
  title: string;
  kind?: "page" | "database";
}

export interface SidebarFilterResult {
  active: boolean;
  visibleIds: Set<string>;
  matchedIds: Set<string>;
  autoExpandIds: Set<string>;
}

/**
 * Filter sidebar pages by title while preserving ancestor chains so nested
 * matches remain reachable inside the tree hierarchy.
 */
export function filterSidebarTree(
  pages: readonly SidebarFilterablePage[],
  rawQuery: string,
  tags: Readonly<Record<string, readonly string[]>> = {},
): SidebarFilterResult {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return {
      active: false,
      visibleIds: new Set(pages.map((p) => p.id)),
      matchedIds: new Set(),
      autoExpandIds: new Set(),
    };
  }

  const byId = new Map<string, SidebarFilterablePage>();
  for (const page of pages) byId.set(page.id, page);

  const visibleIds = new Set<string>();
  const matchedIds = new Set<string>();
  const autoExpandIds = new Set<string>();

  for (const page of pages) {
    const title = (page.title || "無題").toLowerCase();
    const matches = query.startsWith("#") && query.length > 1
      ? (tags[page.id] ?? []).some(tag => tag.toLowerCase() === query.slice(1)) || title.includes(query)
      : title.includes(query);
    if (!matches) continue;
    matchedIds.add(page.id);
    visibleIds.add(page.id);

    // Walk up ancestors so the full path to the matched page is visible and expanded.
    let currentParentId = page.parentId;
    const seen = new Set<string>([page.id]);
    while (currentParentId && !seen.has(currentParentId)) {
      seen.add(currentParentId);
      visibleIds.add(currentParentId);
      autoExpandIds.add(currentParentId);
      currentParentId = byId.get(currentParentId)?.parentId ?? null;
    }
  }

  return {
    active: true,
    visibleIds,
    matchedIds,
    autoExpandIds,
  };
}

/**
 * Collect IDs of all pages that have at least one child so "Expand All"
 * only stores meaningful branch nodes.
 */
export function collectExpandableParentIds(
  pages: readonly SidebarFilterablePage[],
): Set<string> {
  const parents = new Set<string>();
  const validIds = new Set(pages.map((p) => p.id));
  for (const page of pages) {
    if (page.parentId && validIds.has(page.parentId)) {
      parents.add(page.parentId);
    }
  }
  return parents;
}
