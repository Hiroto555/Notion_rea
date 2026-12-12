import { searchPages } from "../../persistence/search-query";
import {
  assertRecoveryJson, CRASH_RECOVERY_MAX_BYTES, validateCrashRecoverySnapshot,
  type CrashRecoveryRead, type CrashRecoverySnapshot,
} from "../../shared/crash-recovery";
import type { PageOperation, PageOperationResult } from "../../shared/page-operation";
import {
  canonicalOperation, operationFingerprint, type SaveOperation, type SaveResult,
} from "../../shared/save-contract";
import type { StartupStatus } from "../../shared/startup-status";
import {
  blankDoc, databaseDataSchema, emptyDatabase, isDocument, type Doc, type Page, type PagePatch, type Request, type Snapshot,
} from "../../shared/types";
import type { DatabaseOperation, DatabaseOperationResult } from "../../shared/database-operation";
import { createWebRequestRouter, type WebDatabaseRequestHandlers, type WebPageRequestHandlers } from "../../shared/web-request-policy";
import { databaseReceiptIndex, idbRequest, openDatabase, saveReceiptIndex, transact, verifyDatabase, type StoreName } from "./indexeddb";
import { assertLive, assertPage, editedMetadata, editedPage, PageInputError } from "./ordinary-pages";
import {
  databaseStores, databaseWriteStores, preservedValues, putPage, refuse, WebRecords, writeVersion, type WebVersion,
} from "./record-store";
import { restoreDatabaseVersion, structuralHandlers } from "./database-structure";
import { purgeWebTrash } from "./purge-trash";
import { AssetInputError, assetId, prepareAsset, requireAssetReferences, verifyAsset, type WebAsset } from "./attachments";
import { captureWebBackup, type BackupSnapshot } from "./workspace-backup";
import { isWebUiKey } from "./ui-keys";
import { metadataKey, prepareMetadataSave, purgeMetadata, validateMetadata } from "../../shared/workspace-metadata";

type Receipt<T> = { lane: "operation" | "recovery"; id: string; fingerprint: string; result: T };
type Draft = { key: "current"; generation: number; snapshot: CrashRecoverySnapshot };
type Setting = { key: string; value: string };

const draftKey = "current";
const maxDatabaseReceiptSnapshots = 200;
const readOnlyMessage = "書き込み権限を取得できません。別のタブを閉じるか、対応するブラウザで開いてください。";

function guardUnregisteredSubtree(owners: Set<string>) {
  return (page: Page) => {
    assertPage(page);
    if (owners.has(page.id)) refuse("登録済みデータベースを含むページは操作できません。");
    if (page.kind === "database" && !databaseDataSchema.safeParse(page.database).success)
      refuse("旧形式 DB の保存内容を確認できません。");
  };
}

async function acquireWriter(locks: Pick<LockManager, "request"> | undefined, name: string) {
  if (!locks) return undefined;
  return new Promise<(() => Promise<void>) | undefined>((resolve, reject) => {
    const held = locks.request(`folio-web-workspace:${name}`, { mode: "exclusive", ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(undefined);
        return;
      }
      return new Promise<void>((release) => resolve(async () => {
        release();
        await held;
      }));
    });
    void held.catch(reject);
  });
}

export type WebWorkspaceOptions = {
  name: string;
  create?: boolean;
  indexedDB?: IDBFactory;
  locks?: Pick<LockManager, "request">;
  onVersionChange?: (nextVersion: number | null) => void;
};

export async function openWebPageWorkspace(options: WebWorkspaceOptions) {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  if (!factory) throw new Error("IndexedDB を利用できません。");
  const release = await acquireWriter(options.locks ?? globalThis.navigator?.locks, options.name);
  let db: IDBDatabase;
  try {
    db = await openDatabase(factory, options.name, !!release, options.create);
  } catch (error) {
    await release?.();
    throw error;
  }

  let closing: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  const close = () => {
    if (closing) return closing;
    db.close();
    closing = Promise.allSettled(pending).then(() => release?.());
    return closing;
  };
  const closeFromEvent = () => { void close().catch(() => {}); };
  db.onversionchange = ({ newVersion }) => {
    closeFromEvent();
    options.onVersionChange?.(newVersion);
  };
  db.onclose = closeFromEvent;
  try {
    await verifyDatabase(db);
  } catch (error) {
    await close();
    throw error;
  }

  function ensureOpen() {
    if (closing) throw new Error("ワークスペースの接続が閉じられました。再読み込みしてください。");
  }

  function run<T>(names: StoreName[], mode: "readonly" | "readwrite",
      body: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    ensureOpen();
    if (mode === "readwrite" && !release) throw new Error(readOnlyMessage);
    const scope = mode === "readwrite" && (names.includes("pages") || names.includes("drafts"))
      ? [...names, "assets" as const] : names;
    const operation = transact(db, scope, mode, body);
    pending.add(operation);
    void operation.then(() => pending.delete(operation), () => pending.delete(operation));
    return operation;
  }

  function sortedPages(tx: IDBTransaction): Promise<Page[]> {
    return idbRequest(tx.objectStore("pages").getAll()).then((pages: Page[]) =>
      pages.sort((a, b) => a.position - b.position));
  }

  const readDraft = async (tx: IDBTransaction): Promise<Draft | undefined> => {
    const draft: Draft | undefined = await idbRequest(tx.objectStore("drafts").get(draftKey));
    if (!draft) return;
    if (!Number.isSafeInteger(draft.generation) || draft.generation <= 0)
      throw new Error("復旧データの世代が不正です。原本を保持しています。");
    return { ...draft, snapshot: validateCrashRecoverySnapshot(draft.snapshot) };
  };
  const ready = (draft: Draft): CrashRecoveryRead => ({
    status: "ready", generation: draft.generation, snapshot: draft.snapshot,
  });

  async function writePages(tx: IDBTransaction, pages: Page[], insert: boolean) {
    await Promise.all(pages.map((page) => putPage(tx, page, insert)));
  }

  function versionIndex(tx: IDBTransaction): IDBIndex {
    return tx.objectStore("versions").index("pageId");
  }

  async function edit(tx: IDBTransaction, old: Page, next: Page, patch: PagePatch, forceVersion = false): Promise<Page> {
    if (patch.title !== undefined || patch.doc !== undefined || patch.database !== undefined)
      await writeVersion(tx, old, { force: forceVersion });
    await putPage(tx, next);
    return next;
  }

  async function updatePage(tx: IDBTransaction, id: string, revision: number, patch: PagePatch): Promise<Page> {
    const records = new WebRecords(tx);
    if (await records.member(id)) refuse("レコードの所属を指定してください。");
    const old = await records.page(id);
    assertPage(old);
    if (await records.registration(id)) return (await records.updateDatabase(id, revision, patch)).page;
    if (old.kind === "database") {
      if (old.deletedAt !== null) refuse("削除済みのページです。");
      const before = databaseDataSchema.safeParse(old.database);
      const { database, ...metadata } = patch;
      const data = database === undefined ? before : databaseDataSchema.safeParse(database);
      if (!before.success || !data.success) refuse("旧形式 DB を安全に保存できません。");
      for (const row of data.data.rows) preservedValues(data.data, row.values);
      return edit(tx, old, { ...editedMetadata(old, revision, metadata), database: data.data }, patch);
    }
    return edit(tx, old, editedPage(old, revision, patch), patch);
  }

  async function withReceipt<O extends { operationId: string }, T>(
    operation: O, names: StoreName[],
    result: (operation: O, fingerprint: string, status: "unknown" | "rejected", message: string) => T,
    apply?: (tx: IDBTransaction, operation: O, fingerprint: string) => Promise<T>,
  ): Promise<T> {
    // Own the exact fingerprinted input, including docs the request schema
    // validates but does not recursively clone.
    const captured = structuredClone(operation);
    const fingerprint = await operationFingerprint(captured);
    return run(["receipts", ...names], apply ? "readwrite" : "readonly", async (tx) => {
      const store = tx.objectStore("receipts");
      const prior: Receipt<T | undefined> | undefined = await idbRequest(store.get(["operation", captured.operationId]));
      if (prior) {
        if (prior.fingerprint !== fingerprint)
          return result(captured, fingerprint, "rejected", "同じ操作IDに異なる要求があります。入力を保持しています。");
        return prior.result ?? result(captured, fingerprint, "unknown", "保存結果の保管期限を過ぎました。入力を保持しています。");
      }
      if (!apply)
        return result(captured, fingerprint, "unknown", "操作結果を確認できません。入力を保持しています。");
      let outcome: T;
      try {
        try { await requireAssetReferences(tx, captured); }
        catch (error) {
          if (error instanceof AssetInputError) throw new PageInputError(error.message);
          throw error;
        }
        outcome = await apply(tx, captured, fingerprint);
      } catch (error) {
        // Domain errors occur before mutation. IDB request/commit failures must
        // abort everything; do not leave a terminal receipt for those errors.
        if (!(error instanceof PageInputError)) throw error;
        outcome = result(captured, fingerprint, "rejected", error.message);
      }
      await idbRequest(store.add({ lane: "operation", id: captured.operationId, fingerprint, result: outcome }));
      if (outcome && typeof outcome === "object" && "database" in outcome)
        await compactDatabaseReceipts(store, captured.operationId);
      return outcome;
    });
  }

  async function compactDatabaseReceipts(store: IDBObjectStore, currentId: string) {
    const keys = await idbRequest(store.index(databaseReceiptIndex).getAllKeys());
    const excess = keys.length - maxDatabaseReceiptSnapshots;
    if (excess <= 0) return;
    for (const key of keys.filter((entry) => (entry as [string, string])[1] !== currentId).slice(0, excess)) {
      const { lane, id, fingerprint } = await idbRequest<Receipt<unknown>>(store.get(key));
      // Keep the operation identity even after its large response is evicted.
      await idbRequest(store.put({ lane, id, fingerprint }));
    }
  }

  const saveResult = (op: SaveOperation, fingerprint: string,
      status: SaveResult["status"], message?: string): SaveResult => ({
    status, operationId: op.operationId, sessionId: op.sessionId, seq: op.seq,
    pageId: op.pageId, fingerprint, ...(message === undefined ? {} : { message }),
  });
  async function compactSaveReceipts(tx: IDBTransaction, op: SaveOperation) {
    const store = tx.objectStore("receipts");
    const prior = await idbRequest<Receipt<SaveResult>[]>(
      store.index(saveReceiptIndex).getAll([op.pageId, op.pageId, op.sessionId]),
    );
    // Like SQLite, a later applied revision in this edit lane supersedes the
    // earlier ACK body, but not its identity, fingerprint, or applied status.
    await Promise.all(prior.flatMap((receipt) => {
      const { page, record, ...result } = receipt.result;
      return result.status === "applied" && result.seq < op.seq && page && page.revision <= op.revision ?
        [idbRequest(store.put({ ...receipt, result }))] : [];
    }));
  }

  function save(operation: SaveOperation, commit: boolean): Promise<SaveResult> {
    return withReceipt(operation, commit ? databaseWriteStores : [], saveResult,
      commit ? async (tx, op, fingerprint) => {
        const saved = op.databasePageId === null ?
          { page: await updatePage(tx, op.pageId, op.revision, op.patch) } :
          await new WebRecords(tx).updateRecord(op.pageId, op.databasePageId, op.revision, op.patch, op.values);
        await compactSaveReceipts(tx, op);
        return { ...saveResult(op, fingerprint, "applied"), ...saved };
      } : undefined);
  }

  const pageResult = (op: PageOperation, fingerprint: string,
      status: PageOperationResult["status"], message?: string): PageOperationResult => ({
    status, operationId: op.operationId, sessionId: op.sessionId, seq: op.seq,
    commandKind: op.command.kind, fingerprint, ...(message === undefined ? {} : { message }),
  });
  function pageCommand(operation: PageOperation, commit: boolean): Promise<PageOperationResult> {
    return withReceipt(operation, commit ? databaseStores : [], pageResult, commit ? async (tx, op, fingerprint) => {
      const repo = new WebRecords(tx);
      const tree = await repo.pageTree();
      const command = op.command;
      if (command.kind === "duplicatePage") assertLive(tree.byId.get(command.pageId));
      const pages = command.kind === "createPage" ? [tree.create(command.parentId, command.title, command.doc)] :
        tree.duplicate(command.pageId, command.revision, guardUnregisteredSubtree(new Set(await repo.ownerIds())));
      await writePages(tx, pages, true);
      return { ...pageResult(op, fingerprint, "applied"), page: pages[0] };
    } : undefined);
  }

  async function recoveryCopy(recoveryId: string, input: { title: string; doc?: Doc; sourcePageId?: string; payload: unknown }) {
    assertRecoveryJson(input);
    const captured = structuredClone(input);
    if (new TextEncoder().encode(canonicalOperation(captured)).byteLength > CRASH_RECOVERY_MAX_BYTES)
      throw new Error("Recovery copy exceeds limit");
    const fingerprint = await operationFingerprint(captured);
    const base = captured.doc ?? blankDoc();
    const doc: Doc = { ...base, content: [
      ...(base.content ?? []),
      { type: "paragraph", content: [{ type: "text", text: "復旧入力（元のページは変更していません）" }] },
      { type: "codeBlock", attrs: { language: "json" },
        content: [{ type: "text", text: JSON.stringify(captured.payload, null, 2) }] },
    ] };
    if (!isDocument(doc)) throw new Error("Recovery copy document exceeds supported limits");
    return run([...databaseStores, "receipts"], "readwrite", async (tx) => {
      const store = tx.objectStore("receipts");
      const prior: Receipt<Page> | undefined = await idbRequest(store.get(["recovery", recoveryId]));
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Error("Recovery copy ID already belongs to different input");
        return prior.result;
      }
      const page = (await new WebRecords(tx).pageTree()).create(null, captured.title, doc);
      if (captured.sourcePageId)
        page.recoveredFrom = { pageId: captured.sourcePageId, recoveredAt: Date.now() };
      await writePages(tx, [page], true);
      await idbRequest(store.add({ lane: "recovery", id: recoveryId, fingerprint, result: page }));
      return page;
    });
  }

  const databaseResult = (op: DatabaseOperation, fingerprint: string, status: DatabaseOperationResult["status"],
    message?: string): DatabaseOperationResult => ({ status, fingerprint, operationId: op.operationId, sessionId: op.sessionId,
    seq: op.seq, commandKind: op.command.kind, ...(message ? { message } : {}) });
  const structural = structuralHandlers(run, withReceipt);
  const databaseHandlers = {
    "database:commit": ({ operation }) => withReceipt(operation, databaseWriteStores, databaseResult, async (tx, op, hash) => {
      const repo = new WebRecords(tx), command = op.command;
      const result = databaseResult(op, hash, "applied");
      switch (command.kind) {
        case "createDatabase": {
          const page = await repo.createDatabase(command.parentId, command.title, command.settings);
          return { ...result, page, database: { settings: command.settings, records: [], revision: page.revision } };
        }
        case "createRecord": {
          const created = await repo.createRecord(command.databasePageId, command.title, command.values, command.parent, command.revision);
          return { ...result, ...created };
        }
        case "updateDatabase":
          return { ...result, ...await repo.updateDatabase(command.databasePageId, command.revision, command.patch, command.settings) };
      }
    }),
    "database:resolve": ({ operation }) => withReceipt(operation, [], databaseResult),
    "database:read": ({ databasePageId }) => run(databaseStores, "readonly", async (tx) =>
      (await new WebRecords(tx).state(databasePageId)).snapshot),
    "database:load": ({ databasePageId }) => run(databaseStores, "readonly", async (tx) =>
      (await new WebRecords(tx).state(databasePageId)).snapshot.database),
    "database:settings": ({ databasePageId, revision, settings }) => run(databaseWriteStores, "readwrite", async (tx) =>
      (await new WebRecords(tx).updateDatabase(databasePageId, revision, {}, settings)).database),
    "record:get": ({ pageId }) => run(databaseStores, "readonly", async (tx) =>
      (await new WebRecords(tx).row(pageId, undefined, false)).record),
    "record:read": ({ pageId }) => run(databaseStores, "readonly", async (tx) => {
      const { page, record } = await new WebRecords(tx).row(pageId);
      return { page, record };
    }),
    "record:create": ({ databasePageId, title, values }) => run(databaseStores, "readwrite", async (tx) =>
      (await new WebRecords(tx).createRecord(databasePageId, title, values)).record),
    "record:pageUpdate": ({ pageId, databasePageId, revision, patch }) => {
      const captured = structuredClone(patch);
      return run(databaseWriteStores, "readwrite", async (tx) =>
        (await new WebRecords(tx).updateRecord(pageId, databasePageId, revision, captured)).page);
    },
    "record:patch": ({ pageId, databasePageId, revision, patch: { title, values } }) =>
      run(databaseWriteStores, "readwrite", async (tx) =>
        (await new WebRecords(tx).updateRecord(pageId, databasePageId, revision, { title }, values, true)).record),
    "record:reparent": ({ pageId, databasePageId, revision, parentRecordId }) => run(databaseStores, "readwrite", (tx) =>
      new WebRecords(tx).reparent(pageId, databasePageId, revision, parentRecordId)),
    "record:trash": ({ pageId, databasePageId, revision }) => run(databaseStores, "readwrite", async (tx) => {
      await new WebRecords(tx).recordLifecycle("trash", pageId, revision, databasePageId);
    }),
    "record:restore": ({ pageId, databasePageId, revision }) => run(databaseStores, "readwrite", async (tx) =>
      (await new WebRecords(tx).recordLifecycle("restore", pageId, revision, databasePageId)).record),
    "record:duplicate": ({ pageId, databasePageId, revision }) => run(databaseStores, "readwrite", async (tx) =>
      (await new WebRecords(tx).recordLifecycle("duplicate", pageId, revision, databasePageId)).record),
    "property:preview": structural.previewProperty,
    "property:commit": ({ operation }) => structural.property(operation, true),
    "property:resolve": ({ operation }) => structural.property(operation, false),
    "migration:preview": ({ databasePageId }) => structural.previewMigration(databasePageId),
    "migration:commit": ({ operation }) => structural.migration(operation, true),
    "migration:resolve": ({ operation }) => structural.migration(operation, false),
  } satisfies WebDatabaseRequestHandlers;

  const lifecycle = (kind: "duplicate" | "trash" | "restore", id: string, revision?: number) => run(databaseStores, "readwrite", async (tx) => {
    const repo = new WebRecords(tx), page = await repo.page(id);
    assertPage(page);
    if (await repo.registration(id)) {
      const next = await repo.ownerLifecycle(kind, id, revision ?? page.revision);
      return kind === "trash" ? undefined : next;
    }
    if (await repo.member(id)) {
      const next = await repo.recordLifecycle(kind, id, revision ?? page.revision);
      return kind === "trash" ? undefined : next.page;
    }
    const [tree, ownerIds] = await Promise.all([repo.pageTree(), repo.ownerIds()]);
    const pages = tree[kind](id, revision, guardUnregisteredSubtree(new Set(ownerIds)));
    await writePages(tx, pages, kind === "duplicate");
    return kind === "duplicate" ? pages[0] : undefined;
  });

  const route = createWebRequestRouter({
    "startup:status": async (): Promise<StartupStatus> =>
      release ? { mode: "writable" } : { mode: "readOnly", message: readOnlyMessage },
    load: () => run([...databaseStores, "settings"], "readonly", async (tx): Promise<Snapshot> => {
      const repo = new WebRecords(tx);
      const recordDatabaseIds = await repo.ownerIds();
      const [pages, settings, databases] = await Promise.all([
        sortedPages(tx), idbRequest<Setting[]>(tx.objectStore("settings").getAll()),
        Promise.all(recordDatabaseIds.map((id) => repo.state(id, false))),
      ]);
      return { pages, settings: Object.fromEntries(settings.map(({ key, value }) => [key, value])),
        ...(recordDatabaseIds.length ? { recordDatabaseIds, records: databases.flatMap(({ snapshot }) => snapshot.database.records) } : {}) };
    }),
    "workspace:metadata": request => run([...databaseStores, "settings"], "readwrite", async tx => {
      const settings = tx.objectStore("settings");
      const prior = await idbRequest<Setting | undefined>(settings.get(metadataKey));
      const repo = new WebRecords(tx);
      const pages = new Map<string, Pick<Page, "database">>();
      for (const id of await idbRequest(tx.objectStore("pages").getAllKeys()))
        pages.set(String(id), { database: null });
      if (request.data.databases.length) {
        for (const id of await repo.ownerIds()) {
          const page = await repo.page(id);
          assertPage(page);
          pages.set(id, page);
        }
      }
      const members = new Map((await repo.members()).map(row => [row.pageId, row]));
      const save = prepareMetadataSave(db.name, prior?.value, request, data => validateMetadata(data, pages, members));
      if (save.value) await idbRequest(settings.put({ key: metadataKey, value: save.value }));
      return save.result;
    }),
    setting: ({ key, value }) => run(["settings"], "readwrite", async (tx) => {
      await idbRequest(tx.objectStore("settings").put({ key, value }));
      return true;
    }),
    search: ({ query }) => run(databaseStores, "readonly", async (tx) => {
      const [pages, members] = await Promise.all([sortedPages(tx), new WebRecords(tx).members()]);
      return searchPages(pages, query, new Map(members.map((member) => [member.pageId, Object.values(member.values).join(" ")])));
    }),
    pageSource: ({ id }) => run(["pages"], "readonly", async (tx) =>
      JSON.stringify(await idbRequest(tx.objectStore("pages").get(id)))),
    versions: ({ id }) => run(["versions"], "readonly", async (tx) =>
      (await idbRequest<WebVersion[]>(versionIndex(tx).getAll(id))).reverse()
        .map(({ record: _record, legacy: _legacy, ...version }) => version)),
    create: ({ kind, parentId, title }) => run(databaseStores, "readwrite", async (tx) => {
        const repo = new WebRecords(tx);
        if (kind === "database") {
          const { rows: _, ...settings } = emptyDatabase();
          return repo.createDatabase(parentId, title, settings);
        }
        const page = (await repo.pageTree()).create(parentId, title);
        await writePages(tx, [page], true);
        return page;
    }),
    update: ({ id, revision, patch }) => {
      const captured = structuredClone(patch);
      return run(databaseWriteStores, "readwrite", (tx) => updatePage(tx, id, revision, captured));
    },
    move: ({ id, parentId, beforeId, expectedRevision }) => run(databaseStores, "readwrite", async (tx) => {
      const repo = new WebRecords(tx);
      const [tree, ownerIds] = await Promise.all([repo.pageTree(), repo.ownerIds()]);
      const owners = new Set(ownerIds);
      const page = tree.move(id, parentId, beforeId, expectedRevision, (entry) => {
        assertPage(entry);
        if (owners.has(entry.id) && (expectedRevision === undefined || entry.deletedAt !== null))
          refuse("登録済みデータベースを含むページの移動には版の確認が必要です。");
        if (entry.kind === "database" && !databaseDataSchema.safeParse(entry.database).success)
          refuse("DB の保存内容を確認できません。");
      });
      if (page !== tree.byId.get(id)) await writePages(tx, [page], false);
      return page;
    }),
    duplicate: ({ id, revision }) => lifecycle("duplicate", id, revision),
    trash: ({ id, revision }) => lifecycle("trash", id, revision),
    restore: ({ id, revision }) => lifecycle("restore", id, revision),
    restoreVersion: ({ id, versionId, revision, databasePageId }) => run([...databaseWriteStores, "settings"], "readwrite", async (tx) => {
      const repo = new WebRecords(tx);
      const version = await idbRequest<WebVersion | undefined>(tx.objectStore("versions").get(versionId));
      if (!version || version.pageId !== id || !isDocument(version.doc) ||
          typeof version.title !== "string" || version.title.length > 500)
        refuse("対応する履歴がありません。");
      const patch = { title: version.title, doc: version.doc };
      const membership = await repo.member(id);
      if (membership) {
        const { page, member, data } = await repo.row(id, databasePageId);
        if (revision === undefined || version.record?.databasePageId !== member.databasePageId)
          refuse("レコードの版または所属が一致しません。");
        const next = editedMetadata(page, revision, patch);
        const values = preservedValues(data, version.record.values);
        await writeVersion(tx, page, { member, force: true });
        await Promise.all([putPage(tx, next), repo.putMember({ ...member, values }, data)]);
        return next;
      }
      if (databasePageId !== undefined) refuse("レコードの所属が変わりました。");
      if (await repo.registration(id)) return restoreDatabaseVersion(tx, id, version, revision);
      const old = await repo.page(id);
      if (old?.kind === "database") {
        assertPage(old);
        if (old.deletedAt !== null) refuse("削除済みのページです。");
        const database = databaseDataSchema.safeParse(version.database ?? old.database);
        if (!database.success) refuse("完全な DB 履歴がありません。");
        for (const row of database.data.rows) preservedValues(database.data, row.values);
        const next = { ...editedMetadata(old, revision ?? old.revision, patch), database: database.data };
        return edit(tx, old, next, patch, true);
      }
      assertLive(old);
      if (version.database != null || version.record) refuse("対応する履歴がありません。");
      return edit(tx, old, editedPage(old, revision ?? old.revision, patch), patch, true);
    }),
    purgeTrash: ({ id, expected }) => run([...databaseWriteStores, "settings"], "readwrite", async tx => {
      const removed = await purgeWebTrash(tx, await sortedPages(tx), id, expected);
      const settings = tx.objectStore("settings");
      const raw = await idbRequest<Setting | undefined>(settings.get(metadataKey));
      const value = purgeMetadata(raw?.value, new Set(removed));
      if (value) await idbRequest(settings.put({ key: metadataKey, value }));
      return removed;
    }),
    "page:commit": ({ operation }) => pageCommand(operation, true),
    "page:resolve": ({ operation }) => pageCommand(operation, false),
    "save:commit": ({ operation }) => save(operation, true),
    "save:resolve": ({ operation }) => save(operation, false),
    "recovery:read": async (): Promise<CrashRecoveryRead> => {
      try {
        const draft = await run(["drafts"], "readonly", readDraft);
        return draft ? ready(draft) : { status: "empty", generation: 0 };
      } catch {
        return { status: "blocked", generation: 0, message: "復旧データを確認できません。原本を保持しています。" };
      }
    },
    "recovery:write": async ({ expectedGeneration, snapshot: input }) => {
      if (expectedGeneration >= Number.MAX_SAFE_INTEGER) throw new Error("Invalid recovery generation");
      const snapshot = validateCrashRecoverySnapshot(input);
      const canonical = canonicalOperation(snapshot);
      return run(["drafts"], "readwrite", async (tx) => {
        const prior = await readDraft(tx);
        const actual = prior?.generation ?? 0;
        if (actual !== expectedGeneration) {
          if (prior && actual === expectedGeneration + 1 && canonicalOperation(prior.snapshot) === canonical)
            return ready(prior); // Exact replay after losing the commit's acknowledgement.
          throw new Error("Recovery generation changed; checkpoint retained");
        }
        await requireAssetReferences(tx, snapshot);
        const draft: Draft = { key: draftKey, generation: actual + 1, snapshot };
        await idbRequest(tx.objectStore("drafts").put(draft));
        return ready(draft);
      });
    },
    "recovery:copy": ({ recoveryId, input }) => recoveryCopy(recoveryId, input),
    ...databaseHandlers,
  } satisfies WebPageRequestHandlers & WebDatabaseRequestHandlers);
  return {
    async request<T>(input: Request): Promise<T> {
      ensureOpen();
      return (await route(input)) as T;
    },
    writable: !!release,
    async addAsset(file: File) {
      ensureOpen();
      if (!release) throw new Error(readOnlyMessage);
      const asset = await prepareAsset(file);
      await run(["assets"], "readwrite", async (tx) => { await idbRequest(tx.objectStore("assets").add(asset)); });
      return { url: `folio-asset://${asset.id}`, name: asset.name, image: asset.mime.startsWith("image/") };
    },
    async resolveAsset(url: string) {
      const id = assetId(url);
      const asset = await run(["assets"], "readonly", (tx) => idbRequest<WebAsset>(tx.objectStore("assets").get(id)));
      return verifyAsset(asset, id);
    },
    readUi: () => run(["ui"], "readonly", (tx) =>
      idbRequest<{ key: string; value: string }[]>(tx.objectStore("ui").getAll())),
    writeUi: (key: string, value: string) => run(["ui"], "readwrite", async (tx) => {
      if (!isWebUiKey(key)) throw new Error("画面設定の種類を確認できません。");
      JSON.parse(value);
      await idbRequest(tx.objectStore("ui").put({ key, value }));
    }),
    captureBackup: (): Promise<BackupSnapshot> => {
      ensureOpen();
      return captureWebBackup(db);
    },
    close,
  };
}

export type WebWorkspace = Awaited<ReturnType<typeof openWebPageWorkspace>>;
