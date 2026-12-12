import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { cloudManifest, type WorkspaceMetadata } from "../src/cloud-sync/contract";
import { migrateDesktopWorkspace, readDesktopCopy } from "../src/cloud-sync/desktop/migration";
import { readSource, sourceBytes } from "../src/cloud-sync/desktop/source";
import { fromSqliteRows } from "../src/cloud-sync/sqlite-rows";
import { emptyRelationConfig } from "../src/database/relation-rollup";
import { attachBuffer } from "../src/persistence/assets";
import { crashRecoveryWorkspaceId } from "../src/persistence/crash-recovery-file";
import { RecordRepository } from "../src/persistence/record-repository";
import { markRecordStoreVersion } from "../src/persistence/record-version";
import { Store } from "../src/persistence/store";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "folio-desktop-copy-"));
  directories.push(dir);
  const sourcePath = join(dir, "workspace.sqlite"), assets = join(dir, "assets");
  const cloudDirectory = join(dir, "cloud"), target = join(cloudDirectory, "cloud.sqlite");
  mkdirSync(assets);
  const store = new Store(sourcePath);
  try {
    const workspaceId = crashRecoveryWorkspaceId(store);
    const record = store.create(null, "page", "レコード");
    const database = store.create(null, "database", "進捗");
    const file = attachBuffer(store.db, assets, "資料.txt", "", Buffer.from("abc"));
    const empty = attachBuffer(store.db, assets, "empty.txt", "", Buffer.alloc(0));
    store.transaction(() => {
      const repo = new RecordRepository(store);
      repo.createSchema();
      markRecordStoreVersion(store.db);
      repo.attachForMigration(record.id, database.id, 1, { status: "完了" });
      for (const [id, status] of [[7, "未着手"], [42, "進行中"]] as const) {
        store.db.prepare("INSERT INTO versions(id,pageId,createdAt,title,doc) VALUES(?,?,100,?,?)")
          .run(id, record.id, record.title, JSON.stringify(record.doc));
        store.db.prepare("INSERT INTO record_value_versions VALUES(?,?)").run(id, JSON.stringify({ status, file: file.url }));
      }
    });
    const metadata: WorkspaceMetadata = {
      workspaceId, format: "folio-workspace-metadata/v1",
      databases: [{ pageId: database.id, formulas: [{ id: "calc", name: "数式", expression: "1+2" }],
        relations: emptyRelationConfig() }],
      pageMetadata: [{ pageId: record.id, tags: ["移行"] }], syncedBlocks: [],
    };
    const options = { sourcePath, cloudDirectory, metadata, migrationId: randomUUID() };
    return { options, target, file, empty, filePath: join(assets, file.id) };
  } finally {
    store.close();
  }
}

function change(path: string, sql: string) {
  const db = new DatabaseSync(path);
  try { db.exec(sql); } finally { db.close(); }
}

function pending(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const state = db.prepare("SELECT * FROM cloud_migration").get()!;
    expect(state.manifest_sha256).toBeNull();
    return {
      binding: { sourceId: String(state.source_id), sourceGeneration: String(state.source_generation),
        migrationId: String(state.migration_id) },
      ids: new Map(db.prepare("SELECT id, uuid FROM versions").all().map(row => [row.id, row.uuid])),
      copied: db.prepare("SELECT id FROM verified_assets").all().map(row => row.id),
    };
  } finally {
    db.close();
  }
}

const interrupt = () => { throw new Error("interrupted"); };

it("resumes after one durable blob, retaining equal-time value histories and leaving the original unchanged", async () => {
  const { options, target, file, filePath, empty } = workspace();
  const original = readFileSync(options.sourcePath);
  await expect(migrateDesktopWorkspace({ ...options, onAssetCopied: interrupt })).rejects.toThrow("interrupted");
  const { binding, ids, copied } = pending(target);
  expect(copied).toHaveLength(1);
  await expect(readDesktopCopy(options.cloudDirectory, binding)).rejects.toThrow("Incomplete");
  const resumed: string[] = [];
  const result = await migrateDesktopWorkspace({ ...options, sourceGeneration: binding.sourceGeneration,
    onAssetCopied: id => resumed.push(id) });
  expect(resumed).toHaveLength(1);
  expect([...copied, ...resumed].sort()).toEqual([file.id, empty.id].sort());
  expect(result.binding).toEqual(binding);
  expect(result.historyIds).toEqual(ids);
  expect(ids.get(7)).not.toBe(ids.get(42));
  const source = readSource(options.sourcePath, options.metadata);
  const expected = await fromSqliteRows({
    ...source, assets: source.assets.map(row => ({ ...row, bytes: sourceBytes(options.sourcePath, row.id) })),
  }, result.historyIds);
  expect(result.snapshot.content).toStrictEqual(expected.content);
  const retry = await migrateDesktopWorkspace({ ...options, onAssetCopied: interrupt });
  expect(retry.historyIds).toEqual(ids);
  expect(retry.snapshot.content).toEqual(result.snapshot.content);
  expect(readFileSync(options.sourcePath).equals(original)).toBe(true);
  expect(readFileSync(filePath, "utf8")).toBe("abc");
  rmSync(options.sourcePath);
  rmSync(filePath);
  const saved = await readDesktopCopy(options.cloudDirectory, binding);
  expect(saved.metadata).toEqual(options.metadata);
  expect(saved.historyIds).toEqual(ids);
  expect(await cloudManifest(saved.snapshot.content)).toEqual(await cloudManifest(result.snapshot.content));
  expect(saved.snapshot.content.versions).toHaveLength(2);
  for (const [id, status] of [[7, "未着手"], [42, "進行中"]] as const)
    expect(saved.snapshot.content.versions.find(row => row.id === ids.get(id)))
      .toMatchObject({ createdAt: 100, record: { values: { status } } });
  expect(await saved.snapshot.blobs.get(file.id)!.text()).toBe("abc");
  expect(saved.snapshot.blobs.get(empty.id)!.size).toBe(0);
});

it("does not infer an owner from matching pages or create one in the old database", async () => {
  const { options, target } = workspace();
  await expect(migrateDesktopWorkspace({ ...options, metadata: null })).rejects.toThrow("Unverified");
  await expect(migrateDesktopWorkspace({ ...options, metadata: { ...options.metadata, workspaceId: "other" } }))
    .rejects.toThrow("Unverified");
  change(options.sourcePath, "DELETE FROM settings WHERE key='folio.recovery.workspaceId'");
  const before = readFileSync(options.sourcePath);
  await expect(migrateDesktopWorkspace(options)).rejects.toThrow("Unverified");
  expect(readFileSync(options.sourcePath).equals(before)).toBe(true);
  expect(existsSync(target)).toBe(false);
});

it("refuses a different migration, metadata, or source history even with unchanged timestamps", async () => {
  const { options, target } = workspace();
  await expect(migrateDesktopWorkspace({ ...options, onAssetCopied: interrupt })).rejects.toThrow("interrupted");
  const initial = pending(target);
  await expect(migrateDesktopWorkspace({ ...options, migrationId: randomUUID() })).rejects.toThrow("changed");
  await expect(migrateDesktopWorkspace({ ...options, metadata: { ...options.metadata, pageMetadata: [] } }))
    .rejects.toThrow("changed");
  change(options.sourcePath, "UPDATE record_value_versions SET values_json='{}' WHERE version_id=7");
  await expect(migrateDesktopWorkspace(options)).rejects.toThrow("changed");
  expect(pending(target)).toEqual(initial);
});

it("checks the source again at publication and never resumes across a mid-copy edit", async () => {
  const { options, target } = workspace();
  await expect(migrateDesktopWorkspace({ ...options, onAssetCopied() {
    change(options.sourcePath, "UPDATE versions SET title='edited' WHERE id=42");
  } })).rejects.toThrow("generation changed");
  const before = pending(target);
  await expect(migrateDesktopWorkspace(options)).rejects.toThrow("changed");
  expect(pending(target)).toEqual(before);
});

it("rejects equal-size corruption, then uses the same allocation after repair", async () => {
  const { options, target, filePath, file } = workspace();
  writeFileSync(filePath, "bad");
  await expect(migrateDesktopWorkspace(options)).rejects.toThrow("破損");
  const before = pending(target);
  expect(before.copied).not.toContain(file.id);
  writeFileSync(filePath, "abc");
  expect((await migrateDesktopWorkspace(options)).historyIds).toEqual(before.ids);
});

it("commits each attachment before opening the next source file", async () => {
  const { options, target, file, empty } = workspace();
  const [first, second] = [file.id, empty.id].sort();
  const later = join(dirname(options.sourcePath), "assets", second);
  const bytes = readFileSync(later);
  rmSync(later);
  await expect(migrateDesktopWorkspace(options)).rejects.toThrow("ENOENT");
  const before = pending(target);
  expect(before.copied).toEqual([first]);
  writeFileSync(later, bytes);
  const result = await migrateDesktopWorkspace(options);
  expect(result.historyIds).toEqual(before.ids);
  expect([...result.snapshot.blobs.keys()]).toEqual([first, second]);
  expect([...result.snapshot.blobs.values()].map(blob => blob.size).sort()).toEqual([0, 3]);
});

it("rechecks completed inventory and refuses to replace corrupted bytes", async () => {
  const { options, target } = workspace();
  const { binding, snapshot } = await migrateDesktopWorkspace(options);
  change(target, "UPDATE verified_assets SET bytes=zeroblob(size) WHERE size>0");
  expect(() => snapshot.blobs.get(snapshot.content.assets.find(row => row.size > 0)!.id)).toThrow("Corrupt");
  await expect(readDesktopCopy(options.cloudDirectory, binding)).rejects.toThrow("Corrupt");
  await expect(migrateDesktopWorkspace(options)).rejects.toThrow("Corrupt");
});

it("does not remint or accept a substituted UUID during resume", async () => {
  const { options, target } = workspace();
  await expect(migrateDesktopWorkspace({ ...options, onAssetCopied: interrupt })).rejects.toThrow("interrupted");
  change(target, `UPDATE versions SET uuid='${randomUUID()}' WHERE id=42`);
  await expect(migrateDesktopWorkspace(options)).rejects.toThrow("checkpoint mismatch");
});

it("does not reuse IDs across independent first devices with identical local numbers", async () => {
  const a = await migrateDesktopWorkspace(workspace().options);
  const b = await migrateDesktopWorkspace(workspace().options);
  expect(a.historyIds.get(7)).not.toBe(b.historyIds.get(7));
});

it("shares one durable assignment across simultaneous callers", async () => {
  const { options } = workspace();
  const copies: string[] = [];
  const start = () => migrateDesktopWorkspace({ ...options, onAssetCopied: id => copies.push(id) });
  const [a, b] = await Promise.all([start(), start()]);
  expect(a.historyIds).toEqual(b.historyIds);
  expect(a.snapshot.content).toEqual(b.snapshot.content);
  expect(copies).toHaveLength(2);
});

it("rejects a private workspace as the destination even when it is also the source", async () => {
  const { options, target } = workspace();
  mkdirSync(options.cloudDirectory);
  copyFileSync(options.sourcePath, target);
  const original = readFileSync(target);
  await expect(migrateDesktopWorkspace({ ...options, sourcePath: target })).rejects.toThrow("Not a cloud database");
  expect(readFileSync(target).equals(original)).toBe(true);
});
