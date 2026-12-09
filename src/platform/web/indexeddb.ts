import { newPage } from "./ordinary-pages";

export const WORKSPACE_DB_VERSION = 5;
const pageStores = ["pages", "settings", "versions", "receipts", "drafts", "meta"] as const;
const databaseStores = [...pageStores, "databases", "members", "structureArchives"] as const;
export const workspaceStores = [...databaseStores, "assets", "ui"] as const;
const stores = workspaceStores;
export type StoreName = (typeof stores)[number];
export const memberOwnerIndex = "databasePageId";
export const saveReceiptIndex = "savePageSession";
export const databaseReceiptIndex = "databaseSnapshotReceipts";
// Only full save ACKs have all three keys, so compacted and non-save
// receipts don't accumulate in this index.
const saveReceiptKeyPath = ["result.page.id", "result.pageId", "result.sessionId"];
// Only a full database ACK has both a page and a database revision.
const databaseReceiptKeyPath = ["result.page.updatedAt", "result.database.revision"];
const format = { key: "format", value: "folio-web-workspace" };

function validPageLayout(tx: IDBTransaction): boolean {
  const versions = tx.objectStore("versions");
  return tx.objectStore("pages").keyPath === "id" &&
    tx.objectStore("settings").keyPath === "key" &&
    versions.keyPath === "id" && versions.autoIncrement &&
    versions.index("pageId").keyPath === "pageId" && !versions.index("pageId").unique;
}

function validRecoveryLayout(tx: IDBTransaction): boolean {
  return tx.objectStore("meta").keyPath === "key" &&
    JSON.stringify(tx.objectStore("receipts").keyPath) === '["lane","id"]' &&
    tx.objectStore("drafts").keyPath === "key";
}

function validReceiptIndex(index: IDBIndex, keyPath = saveReceiptKeyPath): boolean {
  return !index.unique && !index.multiEntry && JSON.stringify(index.keyPath) === JSON.stringify(keyPath);
}

function addDatabaseLayout(db: IDBDatabase, tx: IDBTransaction): void {
  db.createObjectStore("databases", { keyPath: "pageId" });
  db.createObjectStore("members", { keyPath: "pageId" }).createIndex(memberOwnerIndex, "databasePageId");
  db.createObjectStore("structureArchives", { keyPath: "operationId" });
  tx.objectStore("receipts").createIndex(databaseReceiptIndex, databaseReceiptKeyPath);
}

function addFileLayout(db: IDBDatabase): void {
  db.createObjectStore("assets", { keyPath: "id" });
  db.createObjectStore("ui", { keyPath: "key" });
}

function validDatabaseLayout(tx: IDBTransaction): boolean {
  const members = tx.objectStore("members");
  const index = members.index(memberOwnerIndex);
  return tx.objectStore("databases").keyPath === "pageId" && members.keyPath === "pageId" &&
    index.keyPath === "databasePageId" && !index.unique && !index.multiEntry &&
    tx.objectStore("structureArchives").keyPath === "operationId";
}

export function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function transact<T>(
  db: IDBDatabase,
  names: StoreName[],
  mode: IDBTransactionMode,
  run: (transaction: IDBTransaction) => Promise<T>,
): Promise<T> {
  const transaction = mode === "readwrite"
    ? db.transaction(names, mode, { durability: "strict" })
    : db.transaction(names, mode);
  const finished = new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new DOMException("IndexedDB transaction aborted", "AbortError"));
  });
  // Only IndexedDB requests may be awaited while a transaction is active.
  // Even the last request's success is not a write acknowledgement.
  try {
    const [value] = await Promise.all([run(transaction), finished]);
    return value;
  } catch (error) {
    try { transaction.abort(); } catch { /* already finished */ }
    await finished.catch(() => {});
    throw error;
  }
}

export function openDatabase(factory: IDBFactory, name: string, writable: boolean, create = true): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, WORKSPACE_DB_VERSION);
    let refusal: Error | undefined;
    request.onblocked = () => {
      refusal = new Error("別のタブがワークスペースを使用中です。閉じてから再試行してください。");
      reject(refusal);
    };
    request.onupgradeneeded = ({ oldVersion }) => {
      const db = request.result;
      if (refusal || !writable || (oldVersion === 0 && !create)) {
        refusal ??= new Error("ワークスペースの初期化・更新には他のタブを閉じ、書き込み可能な環境で開く必要があります。");
        request.transaction!.abort();
        return;
      }
      const tx = request.transaction!;
      const refuseOldLayout = () => {
        refusal = new Error("旧版のワークスペースの形式を確認できません。保存データは変更していません。");
        tx.abort();
      };
      if (oldVersion === 1) {
        try {
          if (db.objectStoreNames.length !== 3 || !validPageLayout(tx))
            throw new Error("Invalid page store layout");
        } catch {
          refuseOldLayout();
          return;
        }
      }
      if (oldVersion >= 2) {
        try {
          const receipts = tx.objectStore("receipts");
          if (db.objectStoreNames.length !== (oldVersion === 4 ? databaseStores.length : pageStores.length) ||
              !validPageLayout(tx) || !validRecoveryLayout(tx) ||
              (oldVersion === 4 && (!validDatabaseLayout(tx) ||
                !validReceiptIndex(receipts.index(databaseReceiptIndex), databaseReceiptKeyPath))) ||
              (oldVersion >= 3 && !receipts.indexNames.contains(saveReceiptIndex)) ||
              (receipts.indexNames.contains(saveReceiptIndex) && !validReceiptIndex(receipts.index(saveReceiptIndex)))) {
            refuseOldLayout();
            return;
          }
          const marker = tx.objectStore("meta").get(format.key);
          marker.onsuccess = () => {
            if (marker.result?.value !== format.value) refuseOldLayout();
            else {
              if (!receipts.indexNames.contains(saveReceiptIndex))
                receipts.createIndex(saveReceiptIndex, saveReceiptKeyPath);
              if (oldVersion < 4) addDatabaseLayout(db, tx);
              addFileLayout(db);
            }
          };
          return;
        } catch {
          refuseOldLayout();
          return;
        }
      }
      if (oldVersion === 0) {
        db.createObjectStore("pages", { keyPath: "id" });
        db.createObjectStore("settings", { keyPath: "key" });
        db.createObjectStore("versions", { keyPath: "id", autoIncrement: true })
          .createIndex("pageId", "pageId");
      }
      if (oldVersion < 2) {
        db.createObjectStore("receipts", { keyPath: ["lane", "id"] });
        db.createObjectStore("drafts", { keyPath: "key" });
        db.createObjectStore("meta", { keyPath: "key" }).add(format);
      }
      tx.objectStore("receipts").createIndex(saveReceiptIndex, saveReceiptKeyPath);
      addDatabaseLayout(db, tx);
      addFileLayout(db);
      // The seed belongs to creation, never to opening or upgrading an
      // existing workspace (even if the user has removed every page).
      if (oldVersion === 0) {
        const title = "ようこそ、Folioへ";
        const page = newPage(null, 1, title, {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text",
            text: "ページはこのブラウザに保存されます。新しいページを作成して、書き始めましょう。" }] }],
        });
        tx.objectStore("pages").add({ ...page, favorite: true, icon: "✳️", cover: "sage" });
        tx.objectStore("settings").add({ key: "activePage", value: page.id });
      }
    };
    request.onerror = () => reject(refusal ?? request.error);
    request.onsuccess = () => {
      if (refusal) request.result.close();
      else resolve(request.result);
    };
  });
}

export function verifyDatabase(db: IDBDatabase): Promise<void> {
  return transact(db, [...stores], "readonly", async (tx) => {
    if (db.objectStoreNames.length !== stores.length ||
        !validPageLayout(tx) || !validRecoveryLayout(tx) || !validDatabaseLayout(tx) ||
        tx.objectStore("assets").keyPath !== "id" || tx.objectStore("ui").keyPath !== "key" ||
        !validReceiptIndex(tx.objectStore("receipts").index(saveReceiptIndex)) ||
        !validReceiptIndex(tx.objectStore("receipts").index(databaseReceiptIndex), databaseReceiptKeyPath) ||
        (await idbRequest(tx.objectStore("meta").get(format.key)))?.value !== format.value)
      throw new Error("ワークスペースの形式を確認できません。保存データは変更していません。");
  });
}
