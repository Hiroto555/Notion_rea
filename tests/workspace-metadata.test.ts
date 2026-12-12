import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { expect, it, onTestFinished, vi } from "vitest";
import { readSource as browserSource } from "../src/cloud-sync/browser/source";
import { readSource as desktopSource } from "../src/cloud-sync/desktop/source";
import { openDatabase } from "../src/platform/web/indexeddb";
import { addPageComment } from "../src/renderer/page-comments";
import { buildSyncedBlockNode } from "../src/renderer/synced-blocks";
import { evaluateFormula } from "../src/database/formula-engine";
import { computeRollupValue, linkRelationRecord, unlinkRelationRecord } from "../src/database/relation-rollup";
import { attachBuffer } from "../src/persistence/assets";
import { crashRecoveryWorkspaceId } from "../src/persistence/crash-recovery-file";
import { createFullBackup } from "../src/persistence/full-backup-create";
import { restoreFullBackup } from "../src/persistence/full-backup-restore";
import { Store } from "../src/persistence/store";
import { openWebPageWorkspace, type WebWorkspace } from "../src/platform/web/page-workspace";
import { encodeWebBackup, restoreWebBackup } from "../src/platform/web/workspace-backup";
import { WorkspaceMetadataSession } from "../src/renderer/workspace-metadata-session";
import { prepareDatabaseCreation, type DatabaseOperationResult } from "../src/shared/database-operation";
import { metadataKey } from "../src/shared/workspace-metadata";
import { emptyDatabase, requestSchema, type RecordProjection, type Request, type Snapshot, type Version } from "../src/shared/types";

const locks = { request: (async (key: string, _: LockOptions, callback: LockGrantedCallback<unknown>) =>
  callback({ name: key, mode: "exclusive" })) as LockManager["request"] };
const bytes = Buffer.from("見積書の添付");
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

async function fixture(host: string) {
  const root = mkdtempSync(join(tmpdir(), "folio-estimate-"));
  let dir = join(root, "original");
  mkdirSync(join(dir, "assets"), { recursive: true });
  let sqlite: Store | undefined, web: WebWorkspace | undefined, indexedDB = new IDBFactory();
  let name = "見積";
  const close = async () => { sqlite?.close(); await web?.close(); };
  onTestFinished(async () => { await close(); rmSync(root, { recursive: true, force: true }); });
  async function open() {
    if (host === "SQLite") {
      sqlite = new Store(join(dir, "workspace.sqlite"));
      crashRecoveryWorkspaceId(sqlite);
    } else web = await openWebPageWorkspace({ name, indexedDB, locks });
  }
  await open();
  const attached = sqlite ? attachBuffer(sqlite.db, join(dir, "assets"), "見積.txt", "", bytes)
    : await web!.addAsset(new File([bytes], "見積.txt"));
  const request = async <T>(r: Request) => sqlite ? sqlite.handle(requestSchema.parse(r)) as T : web!.request<T>(r);
  const load = () => request<Snapshot>({ type: "load" });
  const legacy = new Map<string, string>();
  return {
    request, load, legacy, attached,
    async start(forbidLegacy = false) {
      const session = new WorkspaceMetadataSession(request, () => {});
      const ui = web ? new Map((await web.readUi()).map(row => [row.key, row.value])) : legacy;
      session.open(await load(), web ? name : undefined, () => {
        if (forbidLegacy) throw new Error("旧設定を再読込");
        return { getItem: key => ui.get(key) ?? null };
      });
      return session;
    },
    async seed(key: string, data: unknown) {
      legacy.set(key, JSON.stringify(data));
      if (web) await web.writeUi(key, legacy.get(key)!);
    },
    async checkOriginal() {
      if (web) expect(new Map((await web.readUi()).map(row => [row.key, row.value]))).toEqual(legacy);
      const actual = sqlite ? readFileSync(join(dir, "assets", attached.url.split("//")[1]))
        : new Uint8Array(await (await web!.resolveAsset(attached.url)).blob.arrayBuffer());
      expect(hash(actual)).toBe(hash(bytes));
    },
    async restart() { await close(); await open(); },
    async cloudMetadata() {
      if (sqlite) return desktopSource(sqlite.path, null).metadata;
      const db = await openDatabase(indexedDB, name, false, false);
      try { return (await browserSource(db)).metadata; }
      finally { db.close(); }
    },
    async restore() {
      if (sqlite) {
        const backup = createFullBackup(sqlite.db, dir, join(root, "backup"));
        await close();
        dir = join(root, "restored");
        restoreFullBackup(backup.directory, dir, backup.fingerprint);
      } else {
        const file = await encodeWebBackup(await web!.captureBackup());
        await close();
        indexedDB = new IDBFactory();
        name = await restoreWebBackup(indexedDB, file);
      }
      await open();
    },
    interrupt(quota: boolean) {
      if (sqlite) {
        sqlite.db.exec(`CREATE TEMP TRIGGER fail_write AFTER ${quota ? "UPDATE" : "INSERT"} ON settings
          WHEN NEW.key='${metadataKey}' BEGIN SELECT RAISE(ABORT, '${quota ? "SQLITE_FULL" : "interrupted"}'); END`);
        return () => sqlite!.db.exec("DROP TRIGGER fail_write");
      }
      const put = IDBObjectStore.prototype.put;
      const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function(this: IDBObjectStore, ...args) {
        if (this.name === "settings" && quota) throw new DOMException("full", "QuotaExceededError");
        const pending = put.apply(this, args);
        if (this.name === "settings") pending.addEventListener("success", () => this.transaction.abort(), { once: true });
        return pending;
      });
      return () => spy.mockRestore();
    },
  };
}

it.each(["SQLite", "IndexedDB"])("%s: 見積を移行・再編集し、再起動と空の環境への完全復元で照合する", async host => {
  const f = await fixture(host);
  const { rows: _, ...settings } = emptyDatabase();
  settings.properties = [
    { id: "price", name: "単価", type: "number" }, { id: "qty", name: "数量", type: "number" },
    { id: "file", name: "添付", type: "attachment" },
  ];
  const create = async (title: string) => {
    const result = await f.request<DatabaseOperationResult>({ type: "database:commit",
      operation: prepareDatabaseCreation(title, null, settings) });
    expect(result.status, result.message).toBe("applied");
    return result.page!.id;
  };
  const a = await create("案件"), b = await create("明細");
  const project = await f.request<RecordProjection>({ type: "record:create", databasePageId: a, title: "案件 A", values: {} });
  const item = await f.request<RecordProjection>({ type: "record:create", databasePageId: b, title: "明細 B",
    values: { price: 1200, qty: 3, file: f.attached.url } });
  const formula = { id: "fx", name: "金額", expression: 'prop("単価") * prop("数量")' };
  await f.seed("folio.db-formulas.v1:" + b, [formula]);
  await f.seed("folio.db-relations.v1:" + a, {
    relations: [{ id: "rel", name: "明細" }],
    links: { rel: { [project.pageId]: [item.pageId, "purged-target"], "purged-source": [item.pageId] } },
    rollups: [{ id: "sum", name: "集計", relationColumnId: "rel", propertyDatabaseId: b, propertyKey: "qty", aggregation: "sum" }],
  });
  await f.seed("folio.page-tags.v1", { [a]: ["見積"], other: ["別環境"] });
  await f.seed("folio.page-covers.v1", { [a]: "aurora" });
  const before = await f.load();
  const undo = f.interrupt(false);
  const session = await f.start();
  expect(await session.flush()).toBe(false);
  undo();
  expect(await f.load()).toEqual(before);
  const concurrent = await f.start();
  expect(await session.retry()).toBe(true);
  expect(await concurrent.flush()).toBe(true);
  const initial = await f.load();
  expect(JSON.parse(initial.settings[metadataKey]).revision).toBe(1);
  expect(session.database(a).value.relations.links.rel).toEqual({ [project.pageId]: [item.pageId] });
  expect(evaluateFormula(session.database(b).value.formulas[0].expression, settings.properties, item)).toEqual({ ok: true, value: 3600 });
  const unpause = f.interrupt(true);
  session.database(b).update(prev => ({ ...prev, formulas: [{ ...formula, expression: formula.expression + " - 100" }] }));
  expect(await session.flush()).toBe(false);
  unpause();
  expect(session.hasUnsaved()).toBe(true);
  expect(await f.load()).toEqual(initial);
  expect(await session.retry()).toBe(true);
  concurrent.database(b).update(prev => ({ ...prev, formulas: [] }));
  expect(await concurrent.flush()).toBe(false);
  const comments = addPageComment({}, a, "見積を確認")[a];
  expect(await session.page(a, { comments })).toBe(true);
  const block = { id: "note", name: "備考", content: "税別", updatedAt: 1 };
  expect(await session.edit({ ...session.data, syncedBlocks: [{ ...block, content: "変更前" }] })).toBe(true);
  const propagate = vi.fn();
  session.onBlockSaved = propagate;
  const release = f.interrupt(true);
  expect(await session.edit({ ...session.data, syncedBlocks: [block] })).toBe(false);
  expect(propagate).not.toHaveBeenCalled();
  expect((await f.start(true)).data.syncedBlocks[0].content).toBe("変更前");
  release();
  expect(await session.retry()).toBe(true);
  expect(propagate).toHaveBeenCalledExactlyOnceWith(block);
  const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "改訂見積" }] }] };
  expect(await f.request({ type: "save:commit", operation: {
    operationId: crypto.randomUUID(), sessionId: "estimate", seq: 1, databasePageId: b, pageId: item.pageId,
    revision: item.revision, patch: { doc: body }, values: { qty: 4 },
  } })).toMatchObject({ status: "applied" });
  for (const change of [unlinkRelationRecord, linkRelationRecord]) {
    session.database(a).update(prev => ({ ...prev, relations: change(prev.relations, "rel", project.pageId, item.pageId) }));
    expect(await session.flush()).toBe(true);
    if (change === unlinkRelationRecord) expect((await f.start(true)).database(a).value.relations.links.rel[project.pageId]).toEqual([]);
  }
  const history = await f.request<Version[]>({ type: "versions", id: item.pageId });
  expect(history[0].pageId).toBe(item.pageId);
  for (const reopen of [f.restart, f.restore]) {
    await reopen();
    const current = await f.start(true);
    const snapshot = await f.load();
    const row = snapshot.records!.find(row => row.pageId === item.pageId)!;
    expect(snapshot.pages.find(p => p.id === item.pageId)?.doc).toMatchObject(body);
    expect(row.values.file).toBe(f.attached.url);
    expect(evaluateFormula(current.database(b).value.formulas[0].expression, settings.properties, row)).toEqual({ ok: true, value: 4700 });
    const { relations } = current.database(a).value;
    expect(relations.links.rel[project.pageId]).toEqual([row.pageId]);
    expect(computeRollupValue(relations.rollups[0], [{ ...row, id: row.pageId }])).toBe("4");
    expect(current.data.pageMetadata).toEqual([{ pageId: a, tags: ["見積"], coverPreset: "aurora", comments }]);
    expect(current.data.syncedBlocks).toEqual([block]);
    expect(await f.request({ type: "versions", id: item.pageId })).toEqual(history);
    await f.checkOriginal();
  }
  const restored = await f.start(true);
  restored.database(b).update(prev => ({ ...prev, formulas: [] }));
  expect(await restored.flush()).toBe(true);
  await f.restart();
  expect((await f.start(true)).database(b).value.formulas).toEqual([]);
  expect((await f.cloudMetadata()).databases.find(row => row.pageId === b)?.formulas).toEqual([]);
  await f.checkOriginal();
  await f.request({ type: "record:trash", databasePageId: b, pageId: item.pageId, revision: item.revision + 1 });
  await f.request({ type: "purgeTrash", id: item.pageId });
  expect((await f.start(true)).database(a).value.relations.links.rel[project.pageId]).toEqual([]);
});

it.each(["SQLite", "IndexedDB"])("%s: 未応答の保存を再送しても後続編集を保ち、空集合を正本にする", async host => {
  const f = await fixture(host);
  const before = await f.load();
  const id = host === "SQLite" ? before.settings["folio.recovery.workspaceId"] : "見積";
  const empty = { databases: [], pageMetadata: [], syncedBlocks: [] };
  expect(await f.request({ type: "workspace:metadata", workspaceId: "other", revision: 0, data: empty })).toMatchObject({ ok: false });
  expect(await f.load()).toEqual(before);
  let drop = true;
  const session = new WorkspaceMetadataSession(async <T>(request: Request) => {
    const result = await f.request<T>(request);
    if (drop) {
      drop = false;
      throw new Error("応答なし");
    }
    return result;
  }, () => {});
  session.open(before, id, () => ({ getItem: () => null }));
  expect(await session.flush()).toBe(false);
  const block = { id: "memo", name: "備考", content: "税別", updatedAt: 1 };
  expect(await session.edit({ ...empty, syncedBlocks: [block] })).toBe(false);
  expect(await session.retry()).toBe(true);
  expect(JSON.parse((await f.load()).settings[metadataKey])).toEqual({ revision: 2, data: { ...empty, syncedBlocks: [block] } });
  expect(await session.edit(empty)).toBe(true);
  session.open(before, id, () => { throw new Error("古い読込結果"); });
  await f.restart();
  expect((await f.start(true)).data).toEqual(empty);
});

it.each(["SQLite", "IndexedDB"])("%s: 初回移行の拒否後に編集した同期ブロックだけ再試行成功時に反映する", async host => {
  const f = await fixture(host);
  const blocks = ["a", "b"].map(id => ({ id, name: id, content: "旧", updatedAt: 1 }));
  const page = await f.request<{ id: string }>({ type: "create", kind: "page", parentId: null, title: "見積" });
  await f.request({ type: "update", id: page.id, revision: 0, patch: {
    doc: { type: "doc", content: blocks.map(buildSyncedBlockNode) },
  } });
  let reject = true;
  const session = new WorkspaceMetadataSession(async <T>(request: Request) =>
    reject ? { ok: false, message: "中断" } as T : f.request<T>(request), () => {});
  const propagate = vi.fn();
  session.onBlockSaved = propagate;
  session.open(await f.load(), host === "SQLite" ? undefined : "見積", () => ({
    getItem: key => key === "folio.synced-blocks.v1" ? JSON.stringify(blocks) : null,
  }));
  expect(await session.flush()).toBe(false);
  expect(session.data.syncedBlocks).toEqual(blocks);
  const edited = { ...blocks[0], content: "改訂", updatedAt: 2 };
  expect(await session.edit({ ...session.data, syncedBlocks: [edited, session.data.syncedBlocks[1]] })).toBe(false);
  expect(propagate).not.toHaveBeenCalled();
  reject = false;
  expect(await session.retry()).toBe(true);
  expect(propagate).toHaveBeenCalledExactlyOnceWith(edited);
  expect((await f.start(true)).data.syncedBlocks).toEqual([edited, blocks[1]]);
});

it.each(["SQLite", "IndexedDB"])("%s: 集計対象列が消える履歴復元を変更前に拒否する", async host => {
  const f = await fixture(host);
  const { rows: _, ...settings } = emptyDatabase();
  const owner = await f.request<DatabaseOperationResult>({ type: "database:commit",
    operation: prepareDatabaseCreation("履歴", null, settings) });
  const id = owner.page!.id;
  await f.request({ type: "database:settings", databasePageId: id, revision: 0,
    settings: { ...settings, properties: [...settings.properties, { id: "qty", name: "数量", type: "number" }] } });
  const [prior] = await f.request<Version[]>({ type: "versions", id });
  const session = await f.start();
  expect(await session.database(id).update(row => ({ ...row, relations: {
    relations: [{ id: "rel", name: "関連" }], links: {},
    rollups: [{ id: "sum", name: "合計", relationColumnId: "rel", propertyKey: "qty", aggregation: "sum" }],
  } }))).toBe(true);
  const before = await f.load();
  await expect(f.request({ type: "restoreVersion", id, versionId: prior.id, revision: 1 })).rejects.toThrow("ロールアップ");
  expect(await f.load()).toEqual(before);
  await f.restore();
  expect((await f.start(true)).database(id).value.relations.rollups[0].propertyKey).toBe("qty");
});
