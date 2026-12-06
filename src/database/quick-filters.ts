import type { Property, RecordProjection } from "../shared/types";

/**
 * Filter database rows instantaneously by multi-term keyword matching across
 * record title and all property values.
 */
export function filterRecordsByKeyword(
  rows: readonly RecordProjection[],
  properties: readonly Property[],
  rawQuery: string,
): RecordProjection[] {
  const terms = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!terms.length) return [...rows];

  return rows.filter((record) => {
    const parts: string[] = [record.title || ""];
    for (const prop of properties) {
      const val = record.values[prop.id];
      if (val === null || val === undefined) continue;
      if (typeof val === "boolean") {
        parts.push(val ? "完了 true yes 済" : "未済 false no");
      } else {
        parts.push(String(val));
      }
    }
    const haystack = parts.join(" ").toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export function toggleSelectedRow(
  current: ReadonlySet<string>,
  pageId: string,
): Set<string> {
  const next = new Set(current);
  if (next.has(pageId)) next.delete(pageId);
  else next.add(pageId);
  return next;
}

export function toggleSelectAllRows(
  current: ReadonlySet<string>,
  visibleIds: readonly string[],
): Set<string> {
  if (!visibleIds.length) return new Set();
  const allSelected = visibleIds.every((id) => current.has(id));
  if (allSelected) return new Set();
  return new Set(visibleIds);
}
