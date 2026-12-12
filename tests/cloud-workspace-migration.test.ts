import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { cloudManifest, type WorkspaceOwners } from "../src/cloud-sync/contract";
import { openIndexedMetadata } from "../src/cloud-sync/indexed-metadata";
import { fromIndexedRows, toIndexedRows } from "../src/cloud-sync/indexed-rows";
import { openSqliteMetadata } from "../src/cloud-sync/sqlite-metadata";
import { fromSqliteRows, sqliteOwners, toSqliteRows } from "../src/cloud-sync/sqlite-rows";
import { migrateWorkspaceMetadata, type LegacyUi } from "../src/cloud-sync/workspace-migration";
import { emptyRelationConfig } from "../src/database/relation-rollup";
import { normalizeTag } from "../src/renderer/page-tags";
import { buildSyncedBlockNode } from "../src/renderer/synced-blocks";
import { fixture } from "./fixtures/cloud-content";

const block = { id: "sync_1", name: "同期", content: "内容", updatedAt: 7 };
const comment = {
  id: "c", pageId: "root", body: "確認", quote: "引用", resolved: false, createdAt: 10,
  replies: [{ id: "r", body: "了解", createdAt: 11 }],
};
const formulas = "folio.db-formulas.v1:db";
const relations = "folio.db-relations.v1:db";
const covers = "folio.page-covers.v1";
const tags = "folio.page-tags.v1";
const comments = "folio.page-comments.v1";
const blocks = "folio.synced-blocks.v1";

function legacy(workspaceId = "personal") {
  const snapshot = fixture();
  const { content } = snapshot;
  content.pages[0].cover = "sage";
  content.pages[0].doc = {
    type: "doc", schemaVersion: 2, content: [
      buildSyncedBlockNode(block),
      { type: "paragraph", content: [{ type: "text", text: "[SYNC:foreign]" }] },
    ],
  };
  const db = content.databases[0];
  const entries = new Map([
    [formulas, JSON.stringify(db.formulas)],
    [relations, JSON.stringify({ ...db.relations, links: { ...db.relations.links, deleted: { parent: ["removed"] } } })],
    [covers, JSON.stringify({ root: "aurora", orphan: "foreign" })],
    [tags, JSON.stringify({ root: ["Folio", "日本語"], orphan: ["foreign"] })],
    [comments, JSON.stringify({ root: [comment], orphan: ["foreign"] })],
    [blocks, JSON.stringify([block, { ...block, id: "foreign" }])],
  ]);
  const owners: WorkspaceOwners = {
    workspaceId, pages: content.pages, databases: [{ pageId: "db" }], members: content.members,
  };
  const source: LegacyUi = { workspaceId, getItem: key => entries.get(key) ?? null };
  return { snapshot, source, owners, entries };
}

describe.each(["SQLite", "IndexedDB"])("%s cloud-only workspace metadata", platform => {
  it("imports only known content once, preserving old values, page covers and cross-page links", async () => {
    const dir = mkdtempSync(join(tmpdir(), "folio-metadata-"));
    const factory = new IDBFactory();
    const open = async () => platform === "SQLite"
      ? openSqliteMetadata(join(dir, "metadata.sqlite")) : openIndexedMetadata(factory);
    let store = await open();
    try {
      const { snapshot, entries, source, owners } = legacy();
      const allowed = [...entries.keys()];
      const reads = new Set<string>();
      for (const key of ["folio.open-tabs.v1", "folio.page-locks.v1", "folio.reading-preferences.v1",
        "folio.writing-goals.v1", "drafts", "receipts", "path", "key", formulas + "2",
        "folio.db-formulas.v1:root", "folio.db-relations.v1:unknown-database"]) entries.set(key, "not JSON");
      const before = new Map(entries);
      source.getItem = key => { reads.add(key); return entries.get(key) ?? null; };
      const data = await migrateWorkspaceMetadata(store, owners, source);
      expect(reads).toEqual(new Set(allowed));
      expect(entries).toEqual(before);
      expect(data).toStrictEqual({
        format: "folio-workspace-metadata/v1", workspaceId: owners.workspaceId,
        databases: snapshot.content.databases, syncedBlocks: [block],
        pageMetadata: [{ pageId: "root", coverPreset: "aurora", tags: ["Folio", "日本語"], comments: [comment] }],
      });

      store.close();
      store = await open();
      entries.set(covers, JSON.stringify({ root: "forest" }));
      reads.clear();
      expect(await migrateWorkspaceMetadata(store, owners, source)).toStrictEqual(data);
      expect(reads.size).toBe(0);
      const other = { ...owners, workspaceId: "second" };
      const separate = await migrateWorkspaceMetadata(store, other, { ...source, workspaceId: "second" });
      expect(separate.pageMetadata[0].coverPreset).toBe("forest");
      expect(await migrateWorkspaceMetadata(store, owners, source)).toStrictEqual(data);

      const sql = await toSqliteRows(snapshot, owners.workspaceId);
      const web = await toIndexedRows(snapshot, owners.workspaceId);
      sql.rows.metadata = await migrateWorkspaceMetadata(store, sqliteOwners(sql.rows), source);
      web.rows.metadata = await migrateWorkspaceMetadata(store, web.rows, source);
      const desktop = await fromSqliteRows(sql.rows, sql.historyIds);
      const browser = await fromIndexedRows(web.rows, web.historyIds);
      expect(desktop.content).toStrictEqual(browser.content);
      expect(desktop.content.pages.find(row => row.id === "root")!.cover).toBe("sage");
      expect(JSON.stringify(desktop.content)).not.toMatch(/folio\.|workspaceId/);
      expect((await toIndexedRows(desktop, owners.workspaceId)).rows.metadata).toStrictEqual(data);
      expect((await toSqliteRows(browser, owners.workspaceId)).rows.metadata).toStrictEqual(data);
      const manifest = await cloudManifest(desktop.content);
      expect(manifest.entities.slice(-2)).toMatchObject([
        { kind: "pageMetadata", id: "root" }, { kind: "syncedBlocks", id: block.id },
      ]);
      browser.content.pageMetadata[0].comments![0].replies[0].body += "!";
      expect((await cloudManifest(browser.content)).sha256).not.toBe(manifest.sha256);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not publish a partial migration, guess unknown owners, or resurrect cleared content", async () => {
    const store = platform === "SQLite" ? openSqliteMetadata(":memory:") : await openIndexedMetadata(new IDBFactory());
    const { owners, source, entries } = legacy();
    try {
      for (const workspaceId of [null, "other"]) {
        await expect(migrateWorkspaceMetadata(store, owners, { ...source, workspaceId })).rejects.toThrow("Unverified");
      }
      entries.set(comments, JSON.stringify({ root: [{ ...comment, pageId: "child" }] }));
      await expect(migrateWorkspaceMetadata(store, owners, source)).rejects.toThrow("Wrong comment owner");
      entries.clear();
      await expect(migrateWorkspaceMetadata(store, owners, source)).rejects.toThrow("Missing " + formulas);
      source.confirmedEmpty = new Set([formulas]);
      await expect(migrateWorkspaceMetadata(store, owners, source)).rejects.toThrow("Missing " + relations);
      source.confirmedEmpty = new Set([formulas, relations]);
      const [a, b] = await Promise.all([
        migrateWorkspaceMetadata(store, owners, source), migrateWorkspaceMetadata(store, owners, legacy().source),
      ]);
      expect(a).toStrictEqual(b);
      expect(a.databases).toStrictEqual([{ pageId: "db", formulas: [], relations: emptyRelationConfig() }]);
      expect(a.pageMetadata).toEqual([]);
      expect(a.syncedBlocks).toEqual([]);
    } finally {
      store.close();
    }
  });
});

it("rejects invalid selected values, ambiguous registrations and broken active references without modifying legacy data", async () => {
  const store = openSqliteMetadata(":memory:");
  try {
    const { entries, owners, source, snapshot } = legacy();
    const config = snapshot.content.databases[0].relations;
    const cases: [string, unknown][] = [
      [covers, { root: "/some/local/path" }], [tags, { root: ["#bad tag"] }],
      [comments, { root: [{ ...comment, extra: "draft" }] }], [blocks, [block, block]],
      [formulas, [{ id: "fx", name: "x", expression: " " }]],
      [relations, { ...config, links: { rel: { child: ["unknown"] } } }],
      [relations, { ...config, links: { rel: { root: ["parent"] } } }],
      [relations, { ...config, rollups: [{ ...config.rollups[0], propertyDatabaseId: "unknown" }] }],
    ];
    for (const [key, value] of cases) {
      const previous = entries.get(key)!;
      entries.set(key, JSON.stringify(value));
      await expect(migrateWorkspaceMetadata(store, owners, source)).rejects.toThrow();
      expect(entries.get(key)).toBe(JSON.stringify(value));
      entries.set(key, previous);
    }
    const unread = { ...source, getItem: () => { throw new Error("Unexpected UI read"); } };
    for (const databases of [[], [...owners.databases, ...owners.databases], [{ pageId: "root" }],
      [...owners.databases, { pageId: "orphan" }], [{ pageId: "unknown-database" }]]) {
      await expect(migrateWorkspaceMetadata(store, { ...owners, databases }, unread))
        .rejects.toThrow(/database|Duplicate|Invalid/);
    }
    expect((await migrateWorkspaceMetadata(store, owners, source)).databases).toEqual(snapshot.content.databases);
  } finally {
    store.close();
  }
});

it("preserves cross-DB links and rollups but rejects a source belonging to another DB", async () => {
  const store = openSqliteMetadata(":memory:");
  try {
    const { snapshot, entries, owners, source } = legacy();
    const db = owners.pages.find(row => row.id === "db")!;
    owners.pages.push({ ...db, id: "other" });
    owners.databases.push({ pageId: "other" });
    const member = snapshot.content.members.find(row => row.pageId === "child")!;
    member.databasePageId = "other";
    member.parentRecordId = null;
    entries.set("folio.db-formulas.v1:other", "[]");
    entries.set("folio.db-relations.v1:other", JSON.stringify(emptyRelationConfig()));
    const config = snapshot.content.databases[0].relations;
    config.rollups[0].propertyDatabaseId = "other";
    config.links.rel.child = ["root"];
    entries.set(relations, JSON.stringify(config));
    await expect(migrateWorkspaceMetadata(store, owners, source)).rejects.toThrow("Invalid relation source");
    delete config.links.rel.child;
    entries.set(relations, JSON.stringify(config));
    const data = await migrateWorkspaceMetadata(store, owners, source);
    expect(data.databases[0].relations).toEqual(config);
  } finally {
    store.close();
  }
});

it("keeps original v1 manifests stable when the new collections are empty", async () => {
  const { pageMetadata, syncedBlocks, ...original } = fixture().content;
  expect(await cloudManifest(original)).toEqual(await cloudManifest({ ...original, pageMetadata, syncedBlocks }));
});

it("repairs only an emoji clipped at the legacy tag limit without rewriting the old map", async () => {
  const { entries, owners, source } = legacy();
  const store = openSqliteMetadata(":memory:");
  try {
    const prefix = "a".repeat(31);
    const clipped = normalizeTag(prefix + "\u{1f600}");
    const intact = normalizeTag("a".repeat(30) + "\u{1f600}");
    const raw = JSON.stringify({ root: [clipped, intact] });
    entries.set(tags, raw);
    const data = await migrateWorkspaceMetadata(store, owners, source);
    expect(data.pageMetadata[0].tags).toEqual([prefix + "\ufffd", intact]);
    expect(entries.get(tags)).toBe(raw);
  } finally {
    store.close();
  }
});

it("keeps distinct clipped tags separate across pages, even with an existing replacement character", async () => {
  const { entries, owners, source } = legacy();
  const store = openSqliteMetadata(":memory:");
  try {
    const prefix = "x".repeat(31);
    const a = normalizeTag(prefix + "\u{1f600}");
    const b = normalizeTag(prefix + "\u{1f900}");
    const valid = prefix + "\ufffd";
    entries.set(tags, JSON.stringify({ root: [a, b], child: [valid, b] }));
    const { pageMetadata } = await migrateWorkspaceMetadata(store, owners, source);
    const [child, root] = pageMetadata;
    expect(child.tags![0]).toBe(valid);
    expect(child.tags![1]).toBe(root.tags![1]);
    expect(new Set([...child.tags!, ...root.tags!]).size).toBe(3);
  } finally {
    store.close();
  }
});
