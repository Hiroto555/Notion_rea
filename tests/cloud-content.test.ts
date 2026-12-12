import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { cloudManifest, MAX_ENTITY_BYTES, normalizeCloudContent } from "../src/cloud-sync/contract";
import { fromIndexedRows, toIndexedRows } from "../src/cloud-sync/indexed-rows";
import { fromSqliteRows, toSqliteRows } from "../src/cloud-sync/sqlite-rows";
import { ATTACHMENT_MAX_BYTES } from "../src/shared/assets";
import { pie } from "./fixtures/database-parity";
import { fileId, fixture, otherVersionId, persistIndexed, persistSqlite, versionId } from "./fixtures/cloud-content";

it("round trips the same content and bytes through SQLite and IndexedDB in either order", async () => {
  const source = fixture();
  const expected = normalizeCloudContent(source.content);
  const sql = await toSqliteRows(source, "personal");
  const web = await toIndexedRows(source, "personal");
  expect(JSON.parse(sql.rows.assets[0].metadata)).toMatchObject({
    mime: "text/plain", extension: ".txt", storageName: fileId,
  });
  expect(web.rows.assets[0].mime).toBe("application/octet-stream");
  const desktop = await fromSqliteRows(persistSqlite(sql.rows), sql.historyIds);
  const browser = await fromIndexedRows(await persistIndexed(web.rows), web.historyIds);
  for (const result of [desktop, browser]) {
    expect(result.content).toStrictEqual(expected);
    expect(result.content.pages.find(p => p.id === "db")!.database!.views.at(-1)!.chart).toEqual(pie);
    expect(result.content.members.find(m => m.pageId === "child")).toMatchObject({
      parentRecordId: "parent", values: { file: "folio-asset://" + fileId, amount: 9, flag: false },
    });
    expect(await result.blobs.get(fileId)!.text()).toBe("クラウド同期");
    expect(JSON.stringify(result.content)).not.toContain("storageName");
  }
  expect(await toIndexedRows(desktop, "personal")).toStrictEqual(web);
  expect(await toSqliteRows(browser, "personal")).toStrictEqual(sql);
  const initial = await cloudManifest(expected);
  expect(await cloudManifest(desktop.content)).toEqual(initial);
  expect(await cloudManifest(browser.content)).toEqual(initial);
  for (const snapshot of [desktop, browser]) {
    snapshot.content.members[0].values = { flag: false, amount: 10, file: "folio-asset://" + fileId };
  }
  const changed = await cloudManifest(desktop.content);
  expect(await cloudManifest(browser.content)).toEqual(changed);
  expect(changed.entities.filter((row, i) => row.sha256 !== initial.entities[i].sha256))
    .toMatchObject([{ kind: "members", id: "child" }]);
});

it("separates equal local history IDs even for the same page and millisecond, preserving value joins", async () => {
  const source = fixture();
  const sql = await toSqliteRows(source, "personal");
  const web = await toIndexedRows(source, "personal");
  expect(sql.rows.versions[0].id).toBe(1);
  expect(web.rows.versions[0].id).toBe(1);
  web.historyIds.set(1, otherVersionId);
  web.rows.versions[0].record!.values.amount = 8;
  const a = await fromSqliteRows(sql.rows, sql.historyIds);
  const b = await fromIndexedRows(web.rows, web.historyIds);
  a.content.versions.push(...b.content.versions);
  const combined = await toSqliteRows(a, "personal");
  expect(combined.historyIds).toEqual(new Map([[1, versionId], [2, otherVersionId]]));
  const read = await fromSqliteRows(persistSqlite(combined.rows), combined.historyIds);
  expect(read.content.versions.map(row => [row.id, row.record!.values.amount]))
    .toEqual([[versionId, 3], [otherVersionId, 8]]);
  const restored = await toIndexedRows(read, "personal");
  expect((await fromIndexedRows(await persistIndexed(restored.rows), restored.historyIds)).content).toEqual(read.content);
  await expect(fromIndexedRows(web.rows, new Map())).rejects.toThrow("Missing history identity");
  combined.historyIds.set(2, versionId);
  await expect(fromSqliteRows(combined.rows, combined.historyIds)).rejects.toThrow("Duplicate cloud ID");
  sql.rows.record_value_versions = [];
  await expect(fromSqliteRows(sql.rows, sql.historyIds)).rejects.toThrow("record history");
});

it.each(["formulas", "relations"] as const)("does not treat missing %s as an intentionally empty selection", async name => {
  const source = fixture();
  const sql = await toSqliteRows(source, "personal");
  const web = await toIndexedRows(source, "personal");
  for (const { rows } of [sql, web]) Reflect.deleteProperty(rows.metadata.databases[0], name);
  await expect(fromSqliteRows(sql.rows, sql.historyIds)).rejects.toThrow();
  await expect(fromIndexedRows(web.rows, web.historyIds)).rejects.toThrow();
});

it("only imports explicitly scoped DB metadata and keeps local history numbers out of content hashes", async () => {
  const source = fixture();
  const { rows } = await toIndexedRows(source, "personal");
  rows.versions[0].id = 418;
  const ids = new Map([[418, versionId]]);
  const read = await fromIndexedRows(rows, ids);
  expect(await cloudManifest(read.content)).toEqual(await cloudManifest(source.content));
  const metadata = rows.metadata;
  rows.metadata = Object.assign({ "folio.open-tabs.v1": "[]" }, metadata);
  await expect(fromIndexedRows(rows, ids)).rejects.toThrow();
  rows.metadata = { ...metadata, workspaceId: "other" };
  await expect(fromIndexedRows(rows, ids)).rejects.toThrow("Wrong metadata workspace");
  rows.metadata = metadata;
  rows.metadata.databases.push(metadata.databases[0]);
  await expect(fromIndexedRows(rows, ids)).rejects.toThrow("Duplicate cloud ID");
});

it("detects dropped expressions and links, including a partial loss in otherwise valid data", async () => {
  const { content } = fixture();
  const original = await cloudManifest(content);
  const formulas = content.databases[0].formulas;
  content.databases[0].formulas = [];
  expect((await cloudManifest(content)).sha256).not.toBe(original.sha256);
  content.databases[0].formulas = formulas;
  content.databases[0].relations.links.rel.parent.pop();
  expect((await cloudManifest(content)).sha256).not.toBe(original.sha256);
  content.databases[0].relations.links.rel.parent.push("missing");
  expect(() => normalizeCloudContent(content)).toThrow("Missing relation target");
  content.databases[0].relations.links.rel.parent.pop();
  content.databases[0].formulas[0].expression = "";
  expect(() => normalizeCloudContent(content)).toThrow();
  content.databases[0].formulas = [];
  content.databases[0].relations.relations = [];
  expect(() => normalizeCloudContent(content)).toThrow("Missing relation column");
  content.databases[0].relations.links = {};
  expect(() => normalizeCloudContent(content)).toThrow("Missing rollup dependency");
});

it("refuses links left by a deleted relation after the migration boundary", async () => {
  const source = fixture();
  const web = await toIndexedRows(source, "personal");
  const config = web.rows.metadata.databases[0].relations;
  config.links.deleted = { parent: ["removed"] };
  await expect(fromIndexedRows(web.rows, web.historyIds)).rejects.toThrow("Missing relation column");
  Reflect.deleteProperty(config, "links");
  await expect(fromIndexedRows(web.rows, web.historyIds)).rejects.toThrow();
});

it("rejects broken hierarchy, unknown formats and device-only data", () => {
  const { content } = fixture();
  expect(() => normalizeCloudContent({ ...content, format: "folio-checkpoint/v1" })).toThrow();
  expect(() => normalizeCloudContent({ ...content, drafts: [] })).toThrow();
  expect(() => normalizeCloudContent({ ...content, databases: [] })).toThrow("Missing database");
  content.members[0].parentRecordId = "child";
  expect(() => normalizeCloudContent(content)).toThrow(/循環/);
  content.members[0].parentRecordId = "absent";
  expect(() => normalizeCloudContent(content)).toThrow(/親/);
  content.pages[0].parentId = "db";
  expect(() => normalizeCloudContent(content)).toThrow("invalid parent page");
  content.pages[0].parentId = "root";
  expect(() => normalizeCloudContent(content)).toThrow("Page cycle");
});

it("rejects SQLite history with inline legacy records that Web cannot restore", async () => {
  const source = fixture();
  const database = source.content.pages.find(p => p.id === "db")!.database!;
  const sql = await toSqliteRows(source, "personal");
  const version = { ...sql.rows.versions[0], id: 2, pageId: "db", database: JSON.stringify(database) };
  sql.rows.versions.push(version);
  sql.historyIds.set(2, otherVersionId);
  expect((await fromSqliteRows(sql.rows, sql.historyIds)).content.versions).toHaveLength(2);
  version.database = JSON.stringify({ ...database, rows: [{ id: "legacy", title: "旧行", values: {} }] });
  await expect(fromSqliteRows(sql.rows, sql.historyIds)).rejects.toThrow("inline rows");
});

it("uses deterministic UTF-8 hashes, ignoring row and object key order but preserving user order", async () => {
  const { content } = fixture();
  const expected = await cloudManifest(content);
  const file = expected.entities.find(e => e.kind === "assets")!;
  const { id, mime, name, sha256, size } = content.assets[0];
  const json = JSON.stringify({ id, mime, name, sha256, size });
  expect(file.bytes).toBe(Buffer.byteLength(json));
  expect(file.sha256).toBe(createHash("sha256").update(json).digest("hex"));
  content.pages.reverse();
  content.members.reverse();
  content.members[0].values = { flag: false, amount: 9, file: "folio-asset://" + fileId };
  expect(await cloudManifest(content)).toEqual(expected);
  content.databases[0].relations.links.rel.parent.reverse();
  expect((await cloudManifest(content)).sha256).not.toBe(expected.sha256);
});

it("normalizes IndexedDB negative zero in current and historical cells like SQLite JSON", async () => {
  const source = fixture();
  source.content.members[1].values.amount = 0;
  source.content.versions[0].record!.values.amount = 0;
  const web = await toIndexedRows(source, "personal");
  web.rows.members[0].values.amount = -0;
  web.rows.versions[0].record!.values.amount = -0;
  const stored = await persistIndexed(web.rows);
  const read = await fromIndexedRows(stored, web.historyIds);
  expect(stored.members[0].values.amount).toBe(-0);
  expect(read.content).toStrictEqual(normalizeCloudContent(source.content));
  stored.members[0].values.amount = NaN;
  await expect(fromIndexedRows(stored, web.historyIds)).rejects.toThrow();
});

it("bounds each entity, not the whole workspace, and counts multibyte text as UTF-8", async () => {
  const { content } = fixture();
  const row = content.members[0];
  row.values.note = "";
  const space = MAX_ENTITY_BYTES - Buffer.byteLength(JSON.stringify(row));
  row.values.note = "あ".repeat(Math.floor(space / 3)) + "x".repeat(space % 3);
  const manifest = await cloudManifest(content);
  expect(manifest.entities.find(e => e.id === "parent" && e.kind === "members")!.bytes).toBe(MAX_ENTITY_BYTES);
  row.values.note += "x";
  expect(() => normalizeCloudContent(content)).toThrow("JSON_LIMIT");
});

it("checks attachment limits, references and actual bytes on both sides", async () => {
  const source = fixture();
  const web = await toIndexedRows(source, "personal");
  const sql = await toSqliteRows(source, "personal");
  const file = web.rows.assets[0];
  file.blob = new Blob([new Uint8Array(file.size)], { type: file.mime });
  await expect(fromIndexedRows(web.rows, web.historyIds)).rejects.toThrow();
  sql.rows.assets[0].bytes[0] ^= 1;
  await expect(fromSqliteRows(sql.rows, sql.historyIds)).rejects.toThrow();
  const { content } = source;
  content.assets[0].size = ATTACHMENT_MAX_BYTES;
  expect(normalizeCloudContent(content).assets[0].size).toBe(20_000_000);
  content.assets[0].size++;
  expect(() => normalizeCloudContent(content)).toThrow();
  content.assets = [];
  expect(() => normalizeCloudContent(content)).toThrow("Missing or invalid attachment");
  delete content.members[1].values.file;
  expect(() => normalizeCloudContent(content)).toThrow("Missing or invalid attachment");
});

it("maps valid desktop filenames to portable names without accepting local paths", async () => {
  const sql = await toSqliteRows(fixture(), "personal");
  const asset = sql.rows.assets[0];
  const metadata = JSON.parse(asset.metadata);
  asset.metadata = JSON.stringify({ ...metadata, name: "Meeting 12:30.txt" });
  const snapshot = await fromSqliteRows(sql.rows, sql.historyIds);
  const web = await toIndexedRows(snapshot, "personal");
  expect(web.rows.assets[0].name).toBe("Meeting 12_30.txt");
  expect((await fromIndexedRows(web.rows, web.historyIds)).content).toEqual(snapshot.content);
  asset.metadata = JSON.stringify({ ...metadata, name: "/private/file.txt" });
  await expect(fromSqliteRows(sql.rows, sql.historyIds)).rejects.toThrow();
});

it("accepts empty files but refuses non-images in the document's image field", async () => {
  const { content } = fixture();
  const file = content.assets[0];
  file.size = 0;
  file.sha256 = createHash("sha256").digest("hex");
  const blobs = new Map([[fileId, new Blob([], { type: file.mime })]]);
  const sql = await toSqliteRows({ content, blobs }, "personal");
  expect(sql.rows.assets[0].bytes.byteLength).toBe(0);
  content.pages[0].doc = {
    type: "doc", content: [{ type: "image", attrs: { src: "folio-asset://" + fileId, alt: "image" } }],
  };
  expect(() => normalizeCloudContent(content)).toThrow("Missing or invalid attachment");
});
