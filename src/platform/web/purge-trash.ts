import type { Page } from "../../shared/types";
import { idbRequest } from "./indexeddb";
import { assertPage, nextRevision } from "./ordinary-pages";
import { putPage, refuse, WebRecords } from "./record-store";

export async function purgeWebTrash(tx: IDBTransaction, pages: Page[], id?: string, expected?: { id: string; revision: number }[]) {
  const trash = pages.filter((page) => page.deletedAt !== null);
  if (expected) {
    const revisions = new Map(expected.map((entry) => [entry.id, entry.revision]));
    if (expected.length !== revisions.size || revisions.size !== trash.length ||
        trash.some((page) => revisions.get(page.id) !== page.revision))
      refuse("確認後にゴミ箱の内容が変わりました。");
  }
  const repo = new WebRecords(tx), members = await repo.members();
  const byId = new Map(pages.map((page) => [page.id, page]));
  const children = new Map<string, string[]>();
  const addChild = (parent: string, child: string) => {
    const group = children.get(parent);
    if (group) group.push(child);
    else children.set(parent, [child]);
  };
  for (const page of pages) if (page.parentId !== null) addChild(page.parentId, page.id);
  for (const member of members) addChild(member.databasePageId, member.pageId);
  const targets = new Set<string>();
  const pending = id === undefined ? trash.map((page) => page.id) : [id];
  while (pending.length) {
    const target = pending.pop()!;
    if (targets.has(target)) continue;
    const page = byId.get(target);
    assertPage(page);
    if (page.deletedAt === null) refuse("使用中のページは完全削除できません。");
    targets.add(target);
    for (const child of children.get(target) ?? []) pending.push(child);
  }
  if (!targets.size) return [];
  const memberById = new Map(members.map((member) => [member.pageId, member]));
  const affectedOwners = new Set<string>();
  for (const target of targets) {
    const member = memberById.get(target);
    if (member) affectedOwners.add(member.databasePageId);
    if (await repo.registration(target)) affectedOwners.add(target);
  }
  for (const owner of affectedOwners) {
    const { registration, rows, snapshot } = await repo.state(owner, false);
    if (targets.has(owner)) {
      if (registration.legacyIds?.length) refuse("旧 DB の ID 対応を保持するため完全削除できません。");
      await idbRequest(tx.objectStore("databases").delete(owner));
      continue;
    }
    const revisions = new Map(registration.trash?.members);
    let trashChanged = false;
    for (const row of rows) {
      if (targets.has(row.page.id)) {
        if (revisions.delete(row.page.id)) trashChanged = true;
      } else if (row.member.parentRecordId !== null && targets.has(row.member.parentRecordId)) {
        const page = { ...row.page, revision: nextRevision(row.page), updatedAt: Date.now() };
        if (revisions.get(page.id) === row.page.revision) {
          revisions.set(page.id, page.revision);
          trashChanged = true;
        }
        await Promise.all([putPage(tx, page), repo.putMember({ ...row.member, parentRecordId: null }, snapshot.database.settings)]);
      }
    }
    if (trashChanged && registration.trash)
      await repo.putRegistration({ ...registration, trash: { ...registration.trash, members: [...revisions] } });
  }
  const versions = tx.objectStore("versions");
  for (const target of targets) {
    const keys = await idbRequest(versions.index("pageId").getAllKeys(target));
    await Promise.all([
      idbRequest(tx.objectStore("pages").delete(target)),
      ...(memberById.has(target) ? [idbRequest(tx.objectStore("members").delete(target))] : []),
      ...keys.map((key) => idbRequest(versions.delete(key))),
    ]);
  }
  // Retain receipts and structural archives; a retry must not recreate purged data.
  return [...targets];
}
