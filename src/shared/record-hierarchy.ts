export type RecordParent = {
  pageId: string;
  databasePageId: string;
  parentRecordId?: string | null;
};

/** A trashed parent may still be referenced; an absent or foreign parent may not. */
export function assertRecordHierarchy(records: readonly RecordParent[]): void {
  const byId = new Map(records.map(record => [record.pageId, record]));
  const done = new Set<string>();
  for (const record of records) {
    const path = new Set<string>();
    let current = record;
    while (!done.has(current.pageId)) {
      if (path.has(current.pageId)) throw new Error("サブアイテムの親子関係が循環しています。");
      path.add(current.pageId);
      if (current.parentRecordId == null) break;
      const parent = byId.get(current.parentRecordId);
      if (!parent || parent.databasePageId !== current.databasePageId)
        throw new Error("サブアイテムの親が同じデータベース内にありません。");
      current = parent;
    }
    for (const id of path) done.add(id);
  }
}
