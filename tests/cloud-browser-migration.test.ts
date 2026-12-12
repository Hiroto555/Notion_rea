import { createHash } from "node:crypto";
import { IDBDatabase, IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import { migrateBrowserWorkspace } from "../src/cloud-sync/browser/migration";
import { cloudManifest } from "../src/cloud-sync/contract";
import { toIndexedRows } from "../src/cloud-sync/indexed-rows";
import { readWebSelection } from "../src/platform/web/active-workspace";
import { idbRequest, openDatabase, transact, workspaceStores } from "../src/platform/web/indexeddb";
import { openWebPageWorkspace } from "../src/platform/web/page-workspace";
import { fileId, fixture } from "./fixtures/cloud-content";

const sourceName = "folio-web-restored-01000000-0000-4000-8000-000000000000";
const workspaceId = "personal";
const destination = "folio-cloud-web:" + workspaceId;
const ownStores = ["pages", "databases", "members", "versions", "assets"] as const;
const tags = "folio.page-tags.v1";

function lockManager() {
  const held = new Set<string>();
  const request = (async (key: string, options: LockOptions, run: LockGrantedCallback<unknown>) => {
    expect(options).toEqual({ mode: "exclusive", ifAvailable: true });
    if (held.has(key)) return run(null);
    held.add(key);
    try { return await run({ name: key, mode: "exclusive" }); }
    finally { held.delete(key); }
  }) as LockManager["request"];
  return { request, held };
}

async function setup() {
  const indexedDB = new IDBFactory();
  const locks = lockManager();
  const storage = {
    getItem: (key: string) => key === "folio.web-workspace.v1"
      ? JSON.stringify({ current: sourceName, previous: "folio-web" }) : null,
    setItem: vi.fn(),
  };
  const options = { indexedDB, storage, locks, workspaceId, sourceName, migrationId: "first-copy" };
  const { rows } = await toIndexedRows(fixture(), sourceName);
  const version = rows.versions[0];
  rows.versions = [{ ...version, id: 42 }, { ...version, id: 99, title: "同時刻の別履歴" }];
  const db = await openDatabase(indexedDB, sourceName, true);
  await transact(db, [...ownStores, "ui"], "readwrite", async tx => {
    for (const name of ownStores) {
      const store = tx.objectStore(name);
      await idbRequest(store.clear());
      for (const row of rows[name]) await idbRequest(store.add(row));
    }
    const { formulas, relations } = rows.metadata.databases[0];
    for (const [key, value] of [
      ["folio.db-formulas.v1:db", formulas], ["folio.db-relations.v1:db", relations],
      [tags, { root: ["日本語"] }], ["folio.open-tabs.v1", ["local-only"]],
    ]) await idbRequest(tx.objectStore("ui").add({ key, value: JSON.stringify(value) }));
  });
  db.close();
  return options;
}

type Options = Awaited<ReturnType<typeof setup>>;

async function inspect({ indexedDB }: Options) {
  const db = await idbRequest(indexedDB.open(destination));
  try {
    return await transact(db, [...ownStores, "meta"], "readonly", async tx => {
      const meta = tx.objectStore("meta");
      return {
        state: await idbRequest(meta.get("migration")),
        history: await idbRequest(meta.get("historyIds")),
        metadata: await idbRequest(meta.get("workspaceMetadata")),
        sizes: await Promise.all(ownStores.map(name => idbRequest(tx.objectStore(name).count()))),
      };
    });
  } finally { db.close(); }
}

function interrupt(phase: "staged" | "complete") {
  const put = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value, key) {
    const request = put.call(this, value, key);
    if (key === "migration" && value.phase === phase)
      request.addEventListener("success", () => this.transaction.abort());
    return request;
  });
}

afterEach(() => { vi.restoreAllMocks(); });

it("reads only v5, copies verified bytes and metadata, and never activates the new database", async () => {
  const options = await setup();
  const transaction = IDBDatabase.prototype.transaction;
  const modes: IDBTransactionMode[] = [];
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase, names, mode, settings,
  ) {
    if (this.name === sourceName) modes.push(mode ?? "readonly");
    return transaction.call(this, names, mode, settings);
  });
  const result = await migrateBrowserWorkspace(options);
  const { snapshot, metadata, sha256, historyIds } = result;
  expect(result.databaseName).toBe(destination);
  expect(metadata).toMatchObject({
    workspaceId, databases: fixture().content.databases, pageMetadata: [{ pageId: "root", tags: ["日本語"] }],
  });
  expect(JSON.stringify(snapshot.content)).not.toContain("local-only");
  const bytes = await snapshot.blobs.get(fileId)!.arrayBuffer();
  expect(createHash("sha256").update(new Uint8Array(bytes)).digest("hex")).toBe(fixture().content.assets[0].sha256);
  expect(sha256).toBe((await cloudManifest(snapshot.content)).sha256);
  const saved = await inspect(options);
  expect(saved.state).toMatchObject({ sourceName, workspaceId, migrationId: "first-copy", phase: "complete", sha256 });
  expect(saved.metadata).toEqual(metadata);
  expect(saved.history).toEqual([...historyIds]);
  const [[a, first], [b, second]] = saved.state.sourceHistory;
  expect([a, b]).toEqual([42, 99]);
  expect(first).not.toBe(second);
  expect(snapshot.content.versions.find(v => v.id === first)?.title).toBe("前");
  expect(snapshot.content.versions.find(v => v.id === second)?.title).toBe("同時刻の別履歴");
  expect(await migrateBrowserWorkspace(options)).toStrictEqual(result);
  expect(new Set(modes)).toEqual(new Set(["readonly"]));
  expect(options.storage.setItem).not.toHaveBeenCalled();
  expect(readWebSelection(options.storage)).toMatchObject({ current: sourceName, previous: "folio-web" });
});

it("refuses the ordinary writer or a competing migration without stealing either lock", async () => {
  const options = await setup();
  const writer = await openWebPageWorkspace({ ...options, name: sourceName });
  expect(writer.writable).toBe(true);
  await expect(migrateBrowserWorkspace(options)).rejects.toThrow("busy");
  await writer.close();
  expect(await options.indexedDB.databases()).toEqual([{ name: sourceName, version: 5 }]);
  options.locks.held.add(destination);
  await expect(migrateBrowserWorkspace(options)).rejects.toThrow("busy");
  options.locks.held.delete(destination);
  const first = migrateBrowserWorkspace(options);
  await expect(migrateBrowserWorkspace(options)).rejects.toThrow("busy");
  await first;
  expect(options.locks.held.size).toBe(0);
});

it.each(["quota", "staged", "complete"] as const)("resumes with the reserved UUIDs after %s failure", async failure => {
  const options = await setup();
  const add = IDBObjectStore.prototype.add;
  const fault = failure === "quota"
    ? vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === "assets") throw new DOMException("quota", "QuotaExceededError");
      return add.call(this, value, key);
    })
    : interrupt(failure);
  await expect(migrateBrowserWorkspace(options)).rejects.toMatchObject({
    name: failure === "quota" ? "QuotaExceededError" : "AbortError",
  });
  fault.mockRestore();
  const before = await inspect(options);
  expect(before.state.phase).toBe(failure === "complete" ? "staged" : "reserved");
  if (failure !== "complete") {
    expect(before.sizes).toEqual([0, 0, 0, 0, 0]);
    expect(before.metadata).toBeUndefined();
    expect(before.history).toBeUndefined();
  }
  expect(options.storage.setItem).not.toHaveBeenCalled();
  expect(options.locks.held.size).toBe(0);
  const retry = await migrateBrowserWorkspace(options);
  expect(retry.sha256).toBe(before.state.sha256);
  expect((await inspect(options)).state).toEqual({ ...before.state, phase: "complete" });
  expect([...retry.historyIds.values()].sort()).toEqual(before.state.sourceHistory.map(([, id]: [number, string]) => id).sort());
});

it.each(["assets", "historyIds", "workspaceMetadata", "pages"])("checks persisted %s before completion", async field => {
  const options = await setup();
  const add = IDBObjectStore.prototype.add;
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value, key) {
    if (this.name === field && field === "assets")
      value = { ...value, blob: new Blob([new Uint8Array(value.size)], { type: value.mime }) };
    if (key === field && field === "historyIds") value = [...value, [3, crypto.randomUUID()]];
    if (key === field && field === "workspaceMetadata") value = { ...value, pageMetadata: [] };
    if (this.name === field && field === "pages") value = { ...value, title: "changed" };
    return add.call(this, value, key);
  });
  await expect(migrateBrowserWorkspace(options)).rejects.toThrow();
  expect((await inspect(options)).state.phase).toBe("staged");
  await expect(migrateBrowserWorkspace(options)).rejects.toThrow();
  expect(options.storage.setItem).not.toHaveBeenCalled();
});

it("rejects changed source generations and other migration IDs without replacing the reservation", async () => {
  const options = await setup();
  const fault = interrupt("staged");
  await expect(migrateBrowserWorkspace(options)).rejects.toMatchObject({ name: "AbortError" });
  fault.mockRestore();
  const before = await inspect(options);
  await expect(migrateBrowserWorkspace({ ...options, migrationId: "another" })).rejects.toThrow("Different migration");
  const db = await openDatabase(options.indexedDB, sourceName, true);
  await transact(db, ["ui"], "readwrite", tx => idbRequest(tx.objectStore("ui").delete(tags)));
  db.close();
  await expect(migrateBrowserWorkspace(options)).rejects.toThrow("generation changed");
  expect(await inspect(options)).toEqual(before);
});

it("refuses an unselected, missing or pre-v5 source without creating or upgrading it", async () => {
  const options = await setup();
  const indexedDB = new IDBFactory();
  await expect(migrateBrowserWorkspace({ ...options, sourceName: "folio-web" })).rejects.toThrow("Selected");
  await expect(migrateBrowserWorkspace({ ...options, indexedDB })).rejects.toThrow();
  expect(await indexedDB.databases()).toEqual([]);
  (await idbRequest(indexedDB.open(sourceName, 4))).close();
  await expect(migrateBrowserWorkspace({ ...options, indexedDB })).rejects.toThrow();
  expect(await indexedDB.databases()).toEqual([{ name: sourceName, version: 4 }]);
});

it("never accepts missing DB configuration or corrupted source bytes", async () => {
  const options = await setup();
  const db = await openDatabase(options.indexedDB, sourceName, true);
  const key = "folio.db-formulas.v1:db";
  await transact(db, [...workspaceStores], "readwrite", async tx => {
    await idbRequest(tx.objectStore("ui").delete(key));
    const assets = tx.objectStore("assets");
    const file = await idbRequest(assets.get(fileId));
    await idbRequest(assets.put({ ...file, sha256: "0".repeat(64) }));
  });
  db.close();
  await expect(migrateBrowserWorkspace(options)).rejects.toThrow("Missing " + key);
  await expect(migrateBrowserWorkspace({ ...options, confirmedEmpty: new Set([key]) })).rejects.toThrow("破損");
  expect((await inspect(options)).state).toBeUndefined();
});
