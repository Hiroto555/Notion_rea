import { isAttachmentReference } from "../../shared/assets";
import type { DatabaseReadSnapshot } from "../../shared/database-operation";
import { rewriteCopiedPageLinks } from "../../shared/copied-page-links";
import { fileFits } from "../../shared/limits";
import { canonicalOperation } from "../../shared/save-contract";
import { assertRecordHierarchy } from "../../shared/record-hierarchy";
import { isLosslessDatabaseData } from "../../database/strict-database";
import type {
  DatabaseSettings, FilterValue, Page, PagePatch, RecordProjection, Version,
} from "../../shared/types";
import { idbRequest, memberOwnerIndex, type StoreName } from "./indexeddb";
import { AssetInputError, recordAttachmentUrls, requireAssetReferences } from "./attachments";
import {
  assertOrdinary, assertPage, assertRevision, editedMetadata, newPage, nextRevision, PageInputError, PageTree,
} from "./ordinary-pages";

export const databaseStores: StoreName[] = ["pages", "databases", "members"];
export const databaseWriteStores: StoreName[] = [...databaseStores, "versions"];
export type WebVersion = Version & { record?: { databasePageId: string; values: Values }; legacy?: true };
type Values = Record<string, FilterValue>;

export type Member = {
  pageId: string;
  databasePageId: string;
  position: number;
  parentRecordId: string | null;
  values: Values;
};
export type Registration = {
  pageId: string;
  legacyIds?: [rowId: string, pageId: string][];
  trash?: { revision: number; deletedAt: number; members: [pageId: string, revision: number][] };
};
type Row = { page: Page; member: Member; record: RecordProjection };
export type DatabaseState = { page: Page; registration: Registration; rows: Row[]; snapshot: DatabaseReadSnapshot };

export function refuse(message: string): never { throw new PageInputError(message); }

export async function putPage(tx: IDBTransaction, page: Page, insert = false) {
  await requireAssetReferences(tx, page);
  const store = tx.objectStore("pages");
  return idbRequest(insert ? store.add(page) : store.put(page));
}

const versionMinIntervalMs = 120_000;

export async function writeVersion(tx: IDBTransaction, page: Page, options: { member?: Member; force?: boolean } = {}) {
  const store = tx.objectStore("versions");
  const keys = await idbRequest(store.index("pageId").getAllKeys(page.id));
  const latest = options.force || !keys.length ? undefined : await idbRequest<WebVersion>(store.get(keys.at(-1)!));
  const now = Date.now();
  if (latest && now >= latest.createdAt && now - latest.createdAt < versionMinIntervalMs) return;
  const member = options.member;
  const snapshot: Omit<WebVersion, "id"> = {
    pageId: page.id, title: page.title, doc: page.doc, database: page.database, createdAt: now,
    ...(member ? { record: { databasePageId: member.databasePageId, values: member.values } } : {}),
  };
  await idbRequest(store.add(snapshot));
  await Promise.all(keys.slice(0, Math.max(0, keys.length - 99)).map((key) => idbRequest(store.delete(key))));
}

function validValues(values: unknown): asserts values is Values {
  if (!values || typeof values !== "object" || Array.isArray(values) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(values)))
    refuse("レコード値の形式が不正です。");
  const entries = Object.entries(values);
  if (entries.length > 1000 || entries.some(([key, value]) =>
      !key || key.length > 500 || (typeof value !== "string" && typeof value !== "boolean" &&
        (typeof value !== "number" || !Number.isFinite(value)))) || !fileFits(JSON.stringify(values)))
    refuse("レコード値の形式またはサイズが不正です。");
}

// Old snapshots can outlive a column or its type. Keep their original cells,
// including unclassified ones, without applying current edit-time coercions.
export function preservedValues(settings: DatabaseSettings, values: unknown): Values {
  validValues(values);
  for (const property of settings.properties)
    if (property.type === "attachment" && Object.hasOwn(values, property.id) &&
        !isAttachmentReference(values[property.id]))
      refuse("履歴の添付参照が不正です。原本を保持しています。");
  return values;
}

export function mergeValues(settings: DatabaseSettings, base: Values, patch: Record<string, FilterValue | null>): Values {
  const values = new Map(Object.entries(base));
  const properties = new Map(settings.properties.map((property) => [property.id, property]));
  for (const [key, value] of Object.entries(patch)) {
    const prop = properties.get(key);
    if (!prop) refuse("プロパティの構成が変わりました。入力を保持しています。");
    if (value === null) {
      values.delete(key);
      continue;
    }
    if (
      (prop.type === "attachment" && !isAttachmentReference(value)) ||
      (prop.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) ||
      (prop.type === "checkbox" && typeof value !== "boolean") ||
      (["text", "date", "select"].includes(prop.type) && typeof value !== "string") ||
      (prop.type === "select" && value !== "" && !prop.options?.includes(String(value)))
    ) refuse("プロパティの型・選択肢または添付参照が不正です。入力を保持しています。");
    values.set(key, value);
  }
  const result = Object.fromEntries(values);
  validValues(result);
  return result;
}

export function projection(page: Page, member: Member): RecordProjection {
  assertOrdinary(page);
  if (page.id !== member.pageId || page.parentId !== null || !Number.isSafeInteger(member.position) ||
      (member.parentRecordId !== null && (typeof member.parentRecordId !== "string" || !member.parentRecordId)))
    refuse("所属レコードの原本を安全に読み込めません。");
  validValues(member.values);
  return {
    pageId: page.id, databasePageId: member.databasePageId, revision: page.revision,
    title: page.title, icon: page.icon, values: member.values, deletedAt: page.deletedAt,
    ...(member.parentRecordId === null ? {} : { parentRecordId: member.parentRecordId }),
  };
}

function copyTitle(title: string) {
  const copy = title + " のコピー";
  if (copy.length > 500) refuse("コピー後のタイトルが長すぎます。");
  return copy;
}

export class WebRecords {
  constructor(private readonly tx: IDBTransaction) {}

  page(id: string): Promise<Page | undefined> {
    return idbRequest(this.tx.objectStore("pages").get(id));
  }

  member(id: string): Promise<Member | undefined> {
    return idbRequest(this.tx.objectStore("members").get(id));
  }

  registration(id: string): Promise<Registration | undefined> {
    return idbRequest(this.tx.objectStore("databases").get(id));
  }

  async ownerIds(): Promise<string[]> {
    return await idbRequest(this.tx.objectStore("databases").getAllKeys()) as string[];
  }

  members(id?: string): Promise<Member[]> {
    const store = this.tx.objectStore("members");
    return id === undefined ? idbRequest(store.getAll()) : idbRequest(store.index(memberOwnerIndex).getAll(id));
  }

  async pageTree(): Promise<PageTree> {
    const [pages, keys] = await Promise.all([
      idbRequest<Page[]>(this.tx.objectStore("pages").getAll()),
      idbRequest(this.tx.objectStore("members").getAllKeys()),
    ]);
    const records = new Set(keys);
    return new PageTree(pages.filter((page) => !records.has(page.id)).sort((a, b) => a.position - b.position));
  }

  async putMember(member: Member, settings: DatabaseSettings, insert = false) {
    await this.checkMemberAssets(settings, member.values);
    return this.writeMember(member, insert);
  }

  private async checkMemberAssets(settings: DatabaseSettings, values: Values) {
    await requireAssetReferences(this.tx, null, recordAttachmentUrls(settings, values));
  }

  private writeMember(member: Member, insert: boolean) {
    const store = this.tx.objectStore("members");
    return idbRequest(insert ? store.add(member) : store.put(member));
  }

  putRegistration(registration: Registration, insert = false) {
    const store = this.tx.objectStore("databases");
    return idbRequest(insert ? store.add(registration) : store.put(registration));
  }

  async owner(id: string, live = true) {
    const [page, registration] = await Promise.all([this.page(id), this.registration(id)]);
    assertPage(page);
    if (!registration || page.kind !== "database" || page.database?.schemaVersion !== 2 || page.database.rows?.length !== 0 ||
        !isLosslessDatabaseData(page.database) || (live && page.deletedAt !== null))
      refuse("登録済みデータベースを安全に読み込めません。");
    return { page, registration, data: page.database };
  }

  async state(id: string, live = true): Promise<DatabaseState> {
    const { page, registration, data: { rows: _, ...settings } } = await this.owner(id, live);
    const members = await this.members(id);
    members.sort((a, b) => a.position - b.position || (a.pageId < b.pageId ? -1 : 1));
    const rows = await Promise.all(members.map(async (member) => {
      const page = await this.page(member.pageId);
      assertOrdinary(page);
      return { page, member, record: projection(page, member) };
    }));
    const records = rows.map(({ record }) => record);
    try { assertRecordHierarchy(records); } catch (error) { refuse((error as Error).message); }
    return { page, registration, rows, snapshot: { page, database: { settings, records, revision: page.revision } } };
  }

  async row(id: string, expectedOwner?: string, live = true) {
    const member = await this.member(id);
    if (!member || (expectedOwner !== undefined && expectedOwner !== member.databasePageId))
      refuse("レコードの所属が変わりました。");
    const [{ page: owner, data }, page] = await Promise.all([this.owner(member.databasePageId, live), this.page(id)]);
    assertOrdinary(page);
    if (live && page.deletedAt !== null) refuse("削除済みのレコードです。");
    return { page, member, record: projection(page, member), owner, data };
  }

  async createDatabase(parentId: string | null, title: string | undefined, settings: DatabaseSettings) {
    const base = (await this.pageTree()).create(parentId, title);
    const page: Page = { ...base, kind: "database", icon: "▦", database: { ...settings, rows: [] } };
    await Promise.all([putPage(this.tx, page, true), this.putRegistration({ pageId: page.id }, true)]);
    return page;
  }

  async createRecord(databasePageId: string, title: string, input: Record<string, FilterValue | null>,
      parent?: { pageId: string; revision: number }, ownerRevision?: number) {
    const state = await this.state(databasePageId);
    assertRevision(state.page, ownerRevision);
    if (parent) {
      const row = state.rows.find(({ page }) => page.id === parent.pageId);
      if (!row || row.page.deletedAt !== null) refuse("同じデータベース内の削除されていない親を選んでください。");
      assertRevision(row.page, parent.revision);
    }
    const settings = state.snapshot.database.settings;
    const values = mergeValues(settings, {}, input);
    await this.checkEditedMemberAssets(settings, values);
    const position = this.nextPosition(state.rows);
    const page = newPage(null, position, title);
    const member = { pageId: page.id, databasePageId, parentRecordId: parent?.pageId ?? null, position, values };
    const record = projection(page, member);
    await Promise.all([putPage(this.tx, page, true), this.writeMember(member, true)]);
    const database = { ...state.snapshot.database, records: [...state.snapshot.database.records, record] };
    return { page, record, database };
  }

  private nextPosition(rows: Row[]) {
    const position = rows.reduce((max, { member }) => Math.max(max, member.position), -1) + 1;
    if (!Number.isSafeInteger(position)) refuse("レコードの並び順を更新できません。");
    return position;
  }

  private async checkEditedMemberAssets(settings: DatabaseSettings, values: Values) {
    try { await this.checkMemberAssets(settings, values); }
    catch (error) {
      if (error instanceof AssetInputError) refuse(error.message);
      throw error;
    }
  }

  async updateDatabase(id: string, revision: number, patch: PagePatch, settings?: DatabaseSettings) {
    const state = await this.state(id);
    const page = editedMetadata(state.page, revision, patch);
    const before = state.snapshot.database.settings;
    if (settings) {
      const after = new Map(settings.properties.map((property) => [property.id, property]));
      for (const property of before.properties)
        if (canonicalOperation(after.get(property.id)) !== canonicalOperation(property))
          refuse("既存プロパティは列の編集から変更してください。");
      if (settings.properties.some((property) => property.type === "attachment" &&
          !before.properties.some((old) => old.id === property.id)))
        refuse("添付列はプロパティの編集から追加してください。");
      page.database = { ...settings, rows: [] };
    }
    if (settings || patch.title !== undefined || patch.doc !== undefined) await writeVersion(this.tx, state.page);
    await putPage(this.tx, page);
    return { page, database: { ...state.snapshot.database, settings: settings ?? before, revision: page.revision } };
  }

  async updateRecord(id: string, owner: string, revision: number, patch: PagePatch,
      changes?: Record<string, FilterValue | null>, version = false) {
    const { page, member, data } = await this.row(id, owner);
    const next = editedMetadata(page, revision, patch);
    const updated = changes === undefined ? member : { ...member, values: mergeValues(data, member.values, changes) };
    if (changes !== undefined) await this.checkEditedMemberAssets(data, updated.values);
    const record = projection(next, updated);
    if (version || changes !== undefined || patch.title !== undefined || patch.doc !== undefined)
      await writeVersion(this.tx, page, { member });
    await putPage(this.tx, next);
    if (changes !== undefined) await this.writeMember(updated, false);
    return { page: next, record };
  }

  async reparent(id: string, owner: string, revision: number, parentRecordId: string | null) {
    const state = await this.state(owner);
    const row = state.rows.find(({ page }) => page.id === id && page.deletedAt === null);
    if (!row) refuse("レコードを編集できません。");
    assertRevision(row.page, revision);
    if (parentRecordId !== null && !state.rows.some(({ page }) => page.id === parentRecordId && page.deletedAt === null))
      refuse("同じデータベース内の削除されていない親を選んでください。");
    if (row.member.parentRecordId === parentRecordId) return row.record;
    try {
      assertRecordHierarchy(state.rows.map(({ record }) => record.pageId === id ? { ...record, parentRecordId } : record));
    } catch (error) { refuse((error as Error).message); }
    const page = editedMetadata(row.page, revision, {});
    const member = { ...row.member, parentRecordId };
    await Promise.all([putPage(this.tx, page), this.putMember(member, state.snapshot.database.settings)]);
    return projection(page, member);
  }

  async recordLifecycle(kind: "trash" | "restore" | "duplicate", id: string, revision: number, owner?: string) {
    const { page, member, data } = await this.row(id, owner, false);
    const state = await this.state(member.databasePageId);
    assertRevision(page, revision);
    if ((kind === "restore") !== (page.deletedAt !== null)) refuse("レコードの削除状態が変わりました。");
    const tree = await this.pageTree();
    if (tree.pages.some((entry) => entry.parentId === id)) refuse("子ページのあるレコードは操作できません。");
    const now = Date.now();
    if (kind !== "duplicate") {
      const next = { ...page, deletedAt: kind === "trash" ? now : null, updatedAt: now, revision: nextRevision(page) };
      await putPage(this.tx, next);
      return { page: next, record: projection(next, member) };
    }
    const position = this.nextPosition(state.rows);
    const base = newPage(null, position, copyTitle(page.title));
    const next = { ...page, id: base.id, title: base.title, doc: rewriteCopiedPageLinks(page.doc, new Map([[id, base.id]])),
      position, revision: 0, createdAt: now, updatedAt: now };
    const parentRecordId = state.rows.some((row) => row.page.id === member.parentRecordId && row.page.deletedAt === null)
      ? member.parentRecordId : null;
    const copy = { ...member, pageId: next.id, parentRecordId, position };
    await Promise.all([putPage(this.tx, next, true), this.putMember(copy, data, true)]);
    return { page: next, record: projection(next, copy) };
  }

  async ownerLifecycle(kind: "trash" | "restore" | "duplicate", id: string, revision: number) {
    const { page, registration, rows, snapshot } = await this.state(id, false);
    assertRevision(page, revision);
    if ((kind === "restore") !== (page.deletedAt !== null)) refuse("データベースの削除状態が変わりました。");
    const tree = await this.pageTree();
    const owners = new Set([id, ...rows.map((row) => row.page.id)]);
    if (tree.pages.some((entry) => entry.parentId !== null && owners.has(entry.parentId)))
      refuse("子ページのあるデータベースは操作できません。");
    const now = Date.now();
    if (kind === "duplicate") {
      const base = tree.create(page.parentId, copyTitle(page.title));
      const active = rows.filter((row) => row.page.deletedAt === null);
      const ids = new Map<string, string>(active.map((row) => [row.page.id, crypto.randomUUID()]));
      ids.set(id, base.id);
      const next = { ...page, id: base.id, title: base.title, doc: rewriteCopiedPageLinks(page.doc, ids),
        position: base.position, revision: 0, createdAt: now, updatedAt: now };
      await Promise.all([
        putPage(this.tx, next, true), this.putRegistration({ pageId: next.id }, true),
        ...active.flatMap(({ page: original, member }) => {
          const pageId = ids.get(original.id)!;
          return [putPage(this.tx, { ...original, id: pageId, doc: rewriteCopiedPageLinks(original.doc, ids),
            revision: 0, createdAt: now, updatedAt: now }, true),
            this.putMember({ ...member, pageId, databasePageId: next.id,
              parentRecordId: ids.get(member.parentRecordId ?? "") ?? null }, snapshot.database.settings, true)];
        }),
      ]);
      return next;
    }
    const { trash, ...withoutTrash } = registration;
    const next = { ...page, revision: nextRevision(page), deletedAt: kind === "trash" ? now : null, updatedAt: now };
    let changed: Page[], update: Registration;
    if (kind === "trash") {
      if (trash) refuse("データベースの削除記録が不正です。");
      changed = rows.filter((row) => row.page.deletedAt === null)
        .map(({ page }) => ({ ...page, deletedAt: now, updatedAt: now, revision: nextRevision(page) }));
      update = { ...registration, trash: { revision: next.revision, deletedAt: now,
        members: changed.map((page) => [page.id, page.revision]) } };
    } else {
      if (!trash || trash.revision !== revision || trash.deletedAt !== page.deletedAt)
        refuse("データベースの削除記録を確認できません。");
      const byId = new Map(rows.map((row) => [row.page.id, row.page]));
      if (rows.some((row) => row.page.deletedAt === null)) refuse("削除済みデータベースに有効なレコードがあります。");
      changed = trash.members.map(([id, revision]) => {
        const record = byId.get(id);
        if (!record || record.revision !== revision || record.deletedAt !== trash.deletedAt)
          refuse("レコードの削除記録を確認できません。");
        return { ...record, deletedAt: null, updatedAt: now, revision: nextRevision(record) };
      });
      update = withoutTrash;
      if (page.parentId !== null && tree.byId.get(page.parentId)?.deletedAt !== null) {
        const target = tree.create(null);
        next.parentId = null;
        next.position = target.position;
      }
    }
    await Promise.all([putPage(this.tx, next), ...changed.map((page) => putPage(this.tx, page)), this.putRegistration(update)]);
    return next;
  }
}
