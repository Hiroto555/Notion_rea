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
import { blankDoc, isDocument, type Doc, type Page, type PagePatch, type Request, type Snapshot, type Version } from "../../shared/types";
import { createWebRequestRouter, UnsupportedWebRequestError, type WebPageRequestHandlers } from "../../shared/web-request-policy";
import { idbRequest, openDatabase, saveReceiptIndex, transact, verifyDatabase, type StoreName } from "./indexeddb";
import { assertLive, assertNoLocalAssets, editedPage, PageInputError, PageTree } from "./ordinary-pages";

type Receipt<T> = { lane: "operation" | "recovery"; id: string; fingerprint: string; result: T };
type Draft = { key: "current"; generation: number; snapshot: CrashRecoverySnapshot };
type Setting = { key: string; value: string };

const draftKey = "current";
const versionMinIntervalMs = 120_000; // Match the desktop workspace autosave interval.
const readOnlyMessage = "書き込み権限を取得できません。別のタブを閉じるか、対応するブラウザで開いてください。";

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

/** Local-page request transport for later Web host bindings; no Web entry point. */
export async function openWebPageWorkspace(options: {
  name: string;
  indexedDB?: IDBFactory;
  locks?: Pick<LockManager, "request">;
  onVersionChange?: (nextVersion: number | null) => void;
}): Promise<{ request<T>(input: Request): Promise<T>; close(): Promise<void> }> {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  if (!factory) throw new Error("IndexedDB を利用できません。");
  const release = await acquireWriter(options.locks ?? globalThis.navigator?.locks, options.name);
  let db: IDBDatabase;
  try {
    db = await openDatabase(factory, options.name, !!release);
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
    const operation = transact(db, names, mode, body);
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
    const store = tx.objectStore("pages");
    await Promise.all(pages.map((page) => idbRequest(insert ? store.add(page) : store.put(page))));
  }

  function versionIndex(tx: IDBTransaction): IDBIndex {
    return tx.objectStore("versions").index("pageId");
  }

  async function edit(tx: IDBTransaction, old: Page, next: Page, patch: PagePatch, forceVersion = false): Promise<Page> {
    if (patch.title !== undefined || patch.doc !== undefined) {
      const versions = tx.objectStore("versions");
      const keys = await idbRequest(versionIndex(tx).getAllKeys(old.id));
      const last = forceVersion || !keys.length ? undefined : await idbRequest<Version | undefined>(versions.get(keys.at(-1)!));
      const elapsed = last ? next.updatedAt - last.createdAt : undefined;
      if (elapsed === undefined || elapsed < 0 || elapsed >= versionMinIntervalMs) {
        await idbRequest(versions.add({ pageId: old.id, title: old.title, doc: old.doc, database: null, createdAt: next.updatedAt }));
        await Promise.all(keys.slice(0, Math.max(0, keys.length - 99)).map((key) => idbRequest(versions.delete(key))));
      }
    }
    await idbRequest(tx.objectStore("pages").put(next));
    return next;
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
      const prior: Receipt<T> | undefined = await idbRequest(store.get(["operation", captured.operationId]));
      if (prior) return prior.fingerprint === fingerprint ? prior.result :
        result(captured, fingerprint, "rejected", "同じ操作IDに異なる要求があります。入力を保持しています。");
      if (!apply)
        return result(captured, fingerprint, "unknown", "操作結果を確認できません。入力を保持しています。");
      let outcome: T;
      try {
        outcome = await apply(tx, captured, fingerprint);
      } catch (error) {
        // Domain errors occur before mutation. IDB request/commit failures must
        // abort everything; do not leave a terminal receipt for those errors.
        if (!(error instanceof PageInputError)) throw error;
        outcome = result(captured, fingerprint, "rejected", error.message);
      }
      await idbRequest(store.add({ lane: "operation", id: captured.operationId, fingerprint, result: outcome }));
      return outcome;
    });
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
    if (operation.databasePageId !== null || operation.patch.database !== undefined)
      throw new UnsupportedWebRequestError(commit ? "save:commit" : "save:resolve");
    return withReceipt(operation, commit ? ["pages", "versions"] : [], saveResult,
      commit ? async (tx, op, fingerprint) => {
        const old: Page | undefined = await idbRequest(tx.objectStore("pages").get(op.pageId));
        assertLive(old);
        const next = editedPage(old, op.revision, op.patch);
        const page = await edit(tx, old, next, op.patch);
        await compactSaveReceipts(tx, op);
        return { ...saveResult(op, fingerprint, "applied"), page };
      } : undefined);
  }

  const pageResult = (op: PageOperation, fingerprint: string,
      status: PageOperationResult["status"], message?: string): PageOperationResult => ({
    status, operationId: op.operationId, sessionId: op.sessionId, seq: op.seq,
    commandKind: op.command.kind, fingerprint, ...(message === undefined ? {} : { message }),
  });
  function pageCommand(operation: PageOperation, commit: boolean): Promise<PageOperationResult> {
    return withReceipt(operation, commit ? ["pages"] : [], pageResult, commit ? async (tx, op, fingerprint) => {
      const tree = new PageTree(await sortedPages(tx));
      const command = op.command;
      const pages = command.kind === "createPage" ? [tree.create(command.parentId, command.title, command.doc)] :
        tree.duplicate(command.pageId, command.revision);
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
    return run(["pages", "receipts"], "readwrite", async (tx) => {
      const store = tx.objectStore("receipts");
      const prior: Receipt<Page> | undefined = await idbRequest(store.get(["recovery", recoveryId]));
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new Error("Recovery copy ID already belongs to different input");
        return prior.result;
      }
      const page = new PageTree(await sortedPages(tx)).create(null, captured.title, doc);
      if (captured.sourcePageId)
        page.recoveredFrom = { pageId: captured.sourcePageId, recoveredAt: Date.now() };
      await writePages(tx, [page], true);
      await idbRequest(store.add({ lane: "recovery", id: recoveryId, fingerprint, result: page }));
      return page;
    });
  }

  const route = createWebRequestRouter({
    "startup:status": async (): Promise<StartupStatus> =>
      release ? { mode: "writable" } : { mode: "readOnly", message: readOnlyMessage },
    load: () => run(["pages", "settings"], "readonly", async (tx): Promise<Snapshot> => {
      const [pages, settings] = await Promise.all([
        sortedPages(tx), idbRequest<Setting[]>(tx.objectStore("settings").getAll()),
      ]);
      return { pages, settings: Object.fromEntries(settings.map(({ key, value }) => [key, value])) };
    }),
    setting: ({ key, value }) => run(["settings"], "readwrite", async (tx) => {
      await idbRequest(tx.objectStore("settings").put({ key, value }));
      return true;
    }),
    search: ({ query }) => run(["pages"], "readonly", async (tx) => searchPages(await sortedPages(tx), query)),
    pageSource: ({ id }) => run(["pages"], "readonly", async (tx) =>
      JSON.stringify(await idbRequest(tx.objectStore("pages").get(id)))),
    versions: ({ id }) => run(["versions"], "readonly", async (tx) =>
      (await idbRequest<Version[]>(versionIndex(tx).getAll(id))).reverse()),
    create: async ({ kind, parentId, title }) => {
      if (kind !== "page") throw new UnsupportedWebRequestError("create");
      return run(["pages"], "readwrite", async (tx) => {
        const page = new PageTree(await sortedPages(tx)).create(parentId, title);
        await writePages(tx, [page], true);
        return page;
      });
    },
    update: ({ id, revision, patch }) => {
      const captured = structuredClone(patch);
      return run(["pages", "versions"], "readwrite", async (tx) => {
        const old: Page | undefined = await idbRequest(tx.objectStore("pages").get(id));
        assertLive(old);
        return edit(tx, old, editedPage(old, revision, captured), captured);
      });
    },
    move: ({ id, parentId, beforeId, expectedRevision }) => run(["pages"], "readwrite", async (tx) => {
      const tree = new PageTree(await sortedPages(tx));
      const page = tree.move(id, parentId, beforeId, expectedRevision);
      if (page !== tree.byId.get(id)) await writePages(tx, [page], false);
      return page;
    }),
    duplicate: ({ id, revision }) => run(["pages"], "readwrite", async (tx) => {
      const pages = new PageTree(await sortedPages(tx)).duplicate(id, revision);
      await writePages(tx, pages, true);
      return pages[0];
    }),
    trash: ({ id, revision }) => run(["pages"], "readwrite", async (tx) =>
      writePages(tx, new PageTree(await sortedPages(tx)).trash(id, revision), false)),
    restore: ({ id, revision }) => run(["pages"], "readwrite", async (tx) =>
      writePages(tx, new PageTree(await sortedPages(tx)).restore(id, revision), false)),
    restoreVersion: async ({ id, versionId, revision, databasePageId }) => {
      if (databasePageId !== undefined) throw new UnsupportedWebRequestError("restoreVersion");
      return run(["pages", "versions"], "readwrite", async (tx) => {
        const [old, version] = await Promise.all([
          idbRequest<Page | undefined>(tx.objectStore("pages").get(id)),
          idbRequest<Version | undefined>(tx.objectStore("versions").get(versionId)),
        ]);
        assertLive(old);
        if (!version || version.pageId !== id || version.database != null ||
            !isDocument(version.doc) || typeof version.title !== "string" || version.title.length > 500)
          throw new Error("対応する履歴がありません。");
        const patch = { title: version.title, doc: version.doc };
        return edit(tx, old, editedPage(old, revision ?? old.revision, patch), patch, true);
      });
    },
    purgeTrash: ({ id, expected }) => run(["pages", "versions"], "readwrite", async (tx) => {
      const ids = new PageTree(await sortedPages(tx)).purge(id, expected);
      for (const target of ids) {
        const keys = await idbRequest(versionIndex(tx).getAllKeys(target));
        await Promise.all([
          idbRequest(tx.objectStore("pages").delete(target)),
          ...keys.map((key) => idbRequest(tx.objectStore("versions").delete(key))),
        ]);
      }
      // Retain receipts: retrying a command that created a purged page must
      // return the original outcome, never recreate it.
      return ids;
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
        const draft: Draft = { key: draftKey, generation: actual + 1, snapshot };
        await idbRequest(tx.objectStore("drafts").put(draft));
        return ready(draft);
      });
    },
    "recovery:copy": ({ recoveryId, input }) => recoveryCopy(recoveryId, input),
  } satisfies WebPageRequestHandlers);
  return {
    async request<T>(input: Request): Promise<T> {
      ensureOpen();
      return (await route(input)) as T;
    },
    close,
  };
}
