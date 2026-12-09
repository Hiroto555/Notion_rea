import type { RecordProjection } from "../shared/types";

export type RecordBranch = {
  depth: number;
  context: boolean;
  hasChildren: boolean;
  expanded: boolean;
};

export function tableRecordTree(
  ordered: readonly RecordProjection[],
  matches: readonly RecordProjection[],
  collapsed: ReadonlySet<string>,
  filtered: boolean,
) {
  const active = new Map(ordered.map(record => [record.pageId, record]));
  const matched = new Set(matches.map(record => record.pageId));
  const included = new Set(matched);
  const parentOf = (record: RecordProjection) => {
    const parent = record.parentRecordId && active.get(record.parentRecordId);
    return parent && parent.databasePageId === record.databasePageId ? parent : undefined;
  };
  for (const match of matches) {
    for (let parent = parentOf(match); parent && !included.has(parent.pageId); parent = parentOf(parent))
      included.add(parent.pageId);
  }
  const children = new Map<string | null, RecordProjection[]>();
  for (const record of ordered) {
    if (!included.has(record.pageId)) continue;
    const key = parentOf(record)?.pageId ?? null;
    const siblings = children.get(key) ?? [];
    siblings.push(record);
    children.set(key, siblings);
  }
  const rows: RecordProjection[] = [];
  const branches = new Map<string, RecordBranch>();
  const pending = (children.get(null) ?? []).map(record => ({ record, depth: 0 })).reverse();
  while (pending.length) {
    const { record, depth } = pending.pop()!;
    const descendants = children.get(record.pageId) ?? [];
    const expanded = filtered || !collapsed.has(record.pageId);
    rows.push(record);
    branches.set(record.pageId, {depth, context: !matched.has(record.pageId), hasChildren: descendants.length > 0, expanded});
    if (expanded) for (let i = descendants.length - 1; i >= 0; i--)
      pending.push({record: descendants[i], depth: depth + 1});
  }
  return { rows, branches, selectable: rows.filter(record => matched.has(record.pageId)) };
}

export function possibleRecordParents(record: RecordProjection, records: readonly RecordProjection[]) {
  const children = new Map<string, string[]>();
  for (const candidate of records) {
    if (candidate.databasePageId !== record.databasePageId || candidate.parentRecordId == null) continue;
    const siblings = children.get(candidate.parentRecordId) ?? [];
    siblings.push(candidate.pageId);
    children.set(candidate.parentRecordId, siblings);
  }
  const excluded = new Set([record.pageId]);
  const pending = [record.pageId];
  while (pending.length) for (const child of children.get(pending.pop()!) ?? []) {
    if (!excluded.has(child)) {
      excluded.add(child);
      pending.push(child);
    }
  }
  return records.filter(candidate => candidate.databasePageId === record.databasePageId &&
    candidate.deletedAt === null && !excluded.has(candidate.pageId) && candidate.pageId !== record.parentRecordId);
}
