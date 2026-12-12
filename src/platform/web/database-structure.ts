import { fileFits } from "../../shared/limits";
import type { LegacyMigrationOperation, LegacyMigrationPreview, LegacyMigrationResult } from "../../shared/legacy-migration-operation";
import {
  propertyChangeRequiresBackup, type PropertyOperation, type PropertyOperationResult,
  type PropertyPreviewRequest, type PropertyPreviewResult,
} from "../../shared/property-operation";
import { planPropertyChange } from "../../shared/property-plan";
import { metadataKey, removesRollupSource } from "../../shared/workspace-metadata";
import { canonicalOperation, operationFingerprint } from "../../shared/save-contract";
import { databaseDataSchema, databaseSettingsSchema, isDocument, type Page } from "../../shared/types";
import { idbRequest, type StoreName } from "./indexeddb";
import { assertPage, assertRevision, newPage, nextRevision, PageInputError } from "./ordinary-pages";
import {
  databaseStores, databaseWriteStores, preservedValues, projection, putPage, refuse, WebRecords, writeVersion, type Member, type WebVersion,
} from "./record-store";

type Run = <T>(names: StoreName[], mode: "readonly" | "readwrite", body: (tx: IDBTransaction) => Promise<T>) => Promise<T>;
type WithReceipt = <O extends { operationId: string }, T>(
  operation: O, names: StoreName[],
  result: (operation: O, fingerprint: string, status: "unknown" | "rejected", message: string) => T,
  apply?: (tx: IDBTransaction, operation: O, fingerprint: string) => Promise<T>,
) => Promise<T>;
const archiveStores: StoreName[] = [...databaseWriteStores, "structureArchives"];
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

async function propertySource(tx: IDBTransaction, id: string) {
  const { page, registration, rows, snapshot } = await new WebRecords(tx).state(id);
  const records = rows.map(({ page, record }) => ({ page, record })).sort((a, b) => a.page.id.localeCompare(b.page.id));
  return { source: { page, registration, rows }, state: { page, database: snapshot.database, records } };
}

async function legacySource(tx: IDBTransaction, id: string) {
  const store = new WebRecords(tx);
  const [page, registration, members, versions] = await Promise.all([
    store.page(id), store.registration(id), store.members(id),
    idbRequest<WebVersion[]>(tx.objectStore("versions").index("pageId").getAll(id)),
  ]);
  return { page, registration, members, versions };
}
type LegacySource = Awaited<ReturnType<typeof legacySource>>;

function legacyPlan(source: LegacySource, id: string) {
  const issues: LegacyMigrationPreview["issues"] = [], historicalIds = new Set<string>();
  const check = (value: unknown, versionId?: number) => {
    const parsed = databaseDataSchema.safeParse(value);
    if (parsed.success) {
      try {
        for (const row of parsed.data.rows) preservedValues(parsed.data, row.values);
        return parsed.data;
      } catch (error) {
        issues.push({ pageId: id, versionId, reason: message(error) });
        return;
      }
    }
    issues.push({ pageId: id, versionId, reason: "未対応または損失のあるデータベース形式です。" });
  };
  const { page, registration, members, versions } = source;
  try {
    assertPage(page);
    if (page.kind !== "database" || page.deletedAt !== null) refuse("未削除の旧形式 DB ではありません。");
    nextRevision(page);
  } catch (error) { issues.push({ pageId: id, reason: message(error) }); }
  if (registration || members.length) issues.push({ pageId: id, reason: "既に行ページ形式です。" });
  const data = check(page?.database);
  for (const version of versions) {
    if (version.database == null) continue;
    if (!isDocument(version.doc) || typeof version.title !== "string" || version.title.length > 500)
      issues.push({ pageId: id, versionId: version.id, reason: "履歴の文書が不正です。" });
    for (const row of check(version.database, version.id)?.rows ?? []) historicalIds.add(row.id);
  }
  for (const row of data?.rows ?? []) historicalIds.delete(row.id);
  return { data, issues, historicalIds };
}

export function structuralHandlers(run: Run, withReceipt: WithReceipt) {
  const propertyPreview = async (input: Omit<PropertyPreviewRequest, "type">) => {
    const { source, state } = await run(databaseStores, "readonly", (tx) => propertySource(tx, input.databasePageId));
    const previewHash = await operationFingerprint({ source, change: input.change });
    try { return { source, preview: planPropertyChange(state, input, previewHash) }; }
    catch (error) { refuse(message(error)); }
  };
  const propertyResult = (op: PropertyOperation, fingerprint: string, status: PropertyOperationResult["status"], message?: string):
    PropertyOperationResult => ({ status, fingerprint, operationId: op.operationId, sessionId: op.sessionId,
      seq: op.seq, commandKind: op.command.change.kind, databasePageId: op.command.databasePageId, ...(message ? { message } : {}) });

  const migrationPreview = async (id: string) => {
    const source = await run(databaseWriteStores, "readonly", (tx) => legacySource(tx, id));
    return { source, sourceFingerprint: await operationFingerprint(source), ...legacyPlan(source, id) };
  };
  const migrationResult = (op: LegacyMigrationOperation, fingerprint: string, status: LegacyMigrationResult["status"], message?: string):
    LegacyMigrationResult => ({ status, fingerprint, operationId: op.operationId, sessionId: op.sessionId,
      seq: op.seq, databasePageId: op.databasePageId, ...(message ? { message } : {}) });

  return {
    async previewProperty({ type: _, ...input }: PropertyPreviewRequest): Promise<PropertyPreviewResult> {
      try { return (await propertyPreview(input)).preview; }
      catch (error) {
        return { ok: false, changes: [], warnings: [], issues: [{ message: message(error) }], recordCount: 0,
          changedCount: 0, requiresBackup: propertyChangeRequiresBackup(input.change.kind) };
      }
    },
    async property(operation: PropertyOperation, commit: boolean) {
      if (!commit) return withReceipt(operation, [], propertyResult);
      const captured = structuredClone(operation);
      const { databasePageId, revision, change } = captured.command;
      // Web Crypto runs outside IDB. Compare the exact prepared source again
      // under the write lock before using the preview or saving its archive.
      let prepared: Awaited<ReturnType<typeof propertyPreview>> | undefined;
      let errorText: string | undefined;
      try { prepared = await propertyPreview({ databasePageId, revision, change }); }
      catch (error) {
        if (!(error instanceof PageInputError)) throw error;
        errorText = message(error);
      }
      return withReceipt(captured, [...archiveStores, "settings"], propertyResult, async (tx, op, hash) => {
        if (change.kind === "remove") {
          const entry = await idbRequest(tx.objectStore("settings").get(metadataKey));
          if (removesRollupSource(entry?.value, databasePageId, key => key === change.propertyId))
            refuse("この列を参照するロールアップを先に削除してください。");
        }
        if (!prepared) refuse(errorText ?? "列変更のプレビューを確認できません。");
        const { source, preview } = prepared;
        if (!preview.ok || !preview.command) refuse(preview.issues.map((issue) => issue.message).join("\n"));
        if (canonicalOperation(preview.command) !== canonicalOperation(op.command))
          refuse("プレビュー後に列・レコード・所属が変わりました。");
        const latest = await propertySource(tx, databasePageId);
        if (canonicalOperation(latest.source) !== canonicalOperation(source))
          refuse("プレビュー後に列・レコード・所属が変わりました。");
        const repository = new WebRecords(tx);
        const before = latest.state.database.settings;
        const byId = new Map(before.properties.map((p) => [p.id, p]));
        const properties = change.kind === "add" ? [...before.properties, preview.property!]
          : change.kind === "reorder" ? change.propertyIds.map((id) => byId.get(id)!)
          : change.kind === "remove" ? before.properties.filter((p) => p.id !== change.propertyId)
          : before.properties.map((p) => p.id === preview.property!.id ? preview.property! : p);
        const parsed = databaseSettingsSchema.safeParse({ ...before, properties });
        if (!parsed.success) refuse("列変更後のビュー設定を保持できません。");
        const settings = parsed.data;
        const now = Date.now(), page = { ...source.page, database: { ...settings, rows: [] },
          revision: nextRevision(source.page), updatedAt: now };
        const edits = new Map(preview.changes.map((entry) => [entry.pageId, entry]));
        const rows = source.rows.map((row) => {
          if (change.kind !== "remove" && change.kind !== "changeType") return row;
          const values = { ...row.member.values }, edit = edits.get(row.page.id);
          if (change.kind === "remove") delete values[change.propertyId];
          else if (edit && Object.hasOwn(edit, "after"))
            Object.defineProperty(values, change.propertyId, { value: edit.after!, enumerable: true, writable: true, configurable: true });
          if (!fileFits(JSON.stringify(values))) refuse("変換後の値が保存上限を超えます。");
          const updated = { ...row.page, revision: nextRevision(row.page), updatedAt: now };
          const member = { ...row.member, values };
          return { page: updated, member, record: projection(updated, member) };
        });

        if (preview.requiresBackup) {
          await idbRequest(tx.objectStore("structureArchives").add({
            operationId: op.operationId, kind: "property", source, previewHash: preview.command.previewHash,
          }));
          for (const [index, row] of rows.entries()) {
            const old = source.rows[index];
            await writeVersion(tx, old.page, { member: old.member, force: true });
            await Promise.all([putPage(tx, row.page), repository.putMember(row.member, settings)]);
          }
        }
        await writeVersion(tx, source.page, { force: true });
        await putPage(tx, page);
        const records = rows.map(({ page, record }) => ({ page, record }));
        return { ...propertyResult(op, hash, "applied"), page, records,
          database: { revision: page.revision, settings, records: records.map(({ record }) => record) } };
      });
    },
    async previewMigration(id: string): Promise<LegacyMigrationPreview> {
      const { source, sourceFingerprint, data, issues, historicalIds } = await migrationPreview(id);
      return { databasePageId: id, title: source.page?.title ?? id, revision: source.page?.revision ?? 0,
        sourceFingerprint, issues, canApply: !issues.length, currentRecords: data?.rows.length ?? 0,
        historicalRecords: historicalIds.size };
    },
    async migration(operation: LegacyMigrationOperation, commit: boolean) {
      if (!commit) return withReceipt(operation, [], migrationResult);
      const captured = structuredClone(operation);
      const { databasePageId } = captured;
      const prepared = await migrationPreview(databasePageId);
      return withReceipt(captured, archiveStores, migrationResult, async (tx, op, hash) => {
        const { source, data, issues, historicalIds, sourceFingerprint } = prepared;
        if (issues.length || !data || !source.page) refuse(issues.map((issue) => issue.reason).join("\n"));
        assertRevision(source.page, op.revision);
        const latest = await legacySource(tx, databasePageId);
        if (op.sourceFingerprint !== sourceFingerprint || canonicalOperation(latest) !== canonicalOperation(source))
          refuse("プレビュー後に旧形式 DB が変わりました。");
        const repository = new WebRecords(tx);
        const { rows, ...settings } = data;
        const entries = rows.map((row, position) => {
          const page = newPage(null, position, row.title);
          const member: Member = { pageId: page.id, databasePageId, position, values: row.values, parentRecordId: null };
          return { rowId: row.id, page, member, record: projection(page, member) };
        });
        const legacyIds: [string, string][] = [
          ...entries.map(({ rowId, page }): [string, string] => [rowId, page.id]),
          ...Array.from(historicalIds, (id): [string, string] => [id, crypto.randomUUID()]),
        ];
        const page = { ...source.page, database: { ...settings, rows: [] },
          revision: nextRevision(source.page), updatedAt: Date.now() };
        await idbRequest(tx.objectStore("structureArchives").add({
          operationId: op.operationId, kind: "migration", source, sourceFingerprint, legacyIds,
        }));
        const versions = tx.objectStore("versions");
        await Promise.all(source.versions.filter((v) => v.database != null).map((version) =>
          idbRequest(versions.put({ ...version, legacy: true }))));
        await Promise.all([
          putPage(tx, page), repository.putRegistration({ pageId: page.id, legacyIds }, true),
          ...entries.flatMap(({ page, member }) => [putPage(tx, page, true), repository.putMember(member, settings, true)]),
        ]);
        return { ...migrationResult(op, hash, "applied"), page, records: entries.length,
          database: { revision: page.revision, settings, records: entries.map(({ record }) => record) } };
      });
    },
  };
}

export async function restoreDatabaseVersion(tx: IDBTransaction, id: string, version: WebVersion, revision?: number) {
  const repository = new WebRecords(tx);
  const { page, rows, registration } = await repository.state(id);
  if (revision === undefined) refuse("データベースの版を確認できません。");
  assertRevision(page, revision);
  const parsed = databaseDataSchema.safeParse(version.database);
  if (!parsed.success) refuse("完全な DB 履歴がありません。");
  const { rows: legacyRows, ...settings } = parsed.data;
  const metadata = await idbRequest(tx.objectStore("settings").get(metadataKey));
  if (removesRollupSource(metadata?.value, id, key => !settings.properties.some(p => p.id === key)))
    refuse("この履歴にはロールアップが参照する列がありません。");
  if (legacyRows.length && !version.legacy) refuse("旧レコードの対応を確認できません。");
  const now = Date.now();
  const changed: { page: Page; member: Member; old?: (typeof rows)[number] }[] = [];
  const rowById = new Map(rows.map((row) => [row.page.id, row]));
  const ids = new Map(registration.legacyIds);
  const kept = new Set(legacyRows.map((row) => row.id));
  if (version.legacy) {
    if (!registration.legacyIds) refuse("旧レコードの対応がありません。");
    for (const [position, snapshot] of legacyRows.entries()) {
      const pageId = ids.get(snapshot.id);
      if (!pageId) refuse("旧レコード ID がありません。");
      const old = rowById.get(pageId);
      if (!old && await repository.page(pageId)) refuse("旧レコード ID が他のページと衝突しています。");
      const values = preservedValues(settings, snapshot.values);
      changed.push({
        page: old ? { ...old.page, title: snapshot.title, deletedAt: null, revision: nextRevision(old.page), updatedAt: now }
          : { ...newPage(null, position, snapshot.title), id: pageId },
        member: { pageId, databasePageId: id, position, values, parentRecordId: old?.member.parentRecordId ?? null }, old,
      });
    }
    for (const [rowId, pageId] of ids) {
      const old = rowById.get(pageId);
      if (kept.has(rowId) || !old || old.page.deletedAt !== null) continue;
      if ((await repository.pageTree()).pages.some((page) => page.parentId === pageId))
        refuse("子ページのあるレコードは履歴から削除できません。");
      changed.push({ page: { ...old.page, deletedAt: now, revision: nextRevision(old.page), updatedAt: now }, member: old.member, old });
    }
  }
  const replaced = new Set(changed.map((row) => row.page.id));
  for (const row of rows) {
    if (!replaced.has(row.page.id)) preservedValues(settings, row.member.values);
  }
  await writeVersion(tx, page, { force: true });
  for (const entry of changed) {
    if (entry.old) await writeVersion(tx, entry.old.page, { member: entry.old.member, force: true });
    await Promise.all([putPage(tx, entry.page, !entry.old), repository.putMember(entry.member, settings, !entry.old)]);
  }
  const next = { ...page, title: version.title, doc: version.doc, database: { ...settings, rows: [] },
    revision: nextRevision(page), updatedAt: now };
  await putPage(tx, next);
  return next;
}
