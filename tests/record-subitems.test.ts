import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { tableRecordTree, possibleRecordParents } from "../src/database/record-tree";
import { displayOf, sortedTableRecords, visibleRecords } from "../src/database/database-ui";
import { readPrivateCopySources } from "../src/main/shared-copy-source";
import { commitDatabaseOperation } from "../src/persistence/database-operations";
import { createFullBackup } from "../src/persistence/full-backup-create";
import { restoreFullBackup } from "../src/persistence/full-backup-restore";
import { verifyFullBackup } from "../src/persistence/full-backup-verify";
import { exportPortableRecordRecovery } from "../src/persistence/portable-recovery";
import { purgeTrash } from "../src/persistence/purge-trash";
import { RecordLifecycle } from "../src/persistence/record-lifecycle";
import { RecordRepository } from "../src/persistence/record-repository";
import { recordParentColumn } from "../src/persistence/record-version";
import { Store } from "../src/persistence/store";
import { prepareDatabaseCreation, type DatabaseOperation } from "../src/shared/database-operation";
import { type RecordProjection } from "../src/shared/types";
import { buildWorkspaceCheckpoint, validateWorkspaceCheckpoint } from "../src/sync/workspace-checkpoint";
import { subitemTitles } from "./fixtures/database-parity";

const dirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "folio-subitems-"));
  dirs.push(dir);
  const path = join(dir, "workspace.sqlite");
  const store = new Store(path);
  stores.push(store);
  const addDatabase = (title: string) => commitDatabaseOperation(store, prepareDatabaseCreation(title)).page!;
  const owner = addDatabase(subitemTitles.owner);
  const records = new RecordRepository(store);
  const parent = records.create(owner.id, subitemTitles.parent, {});
  const child = records.create(owner.id, subitemTitles.child, {});
  return { dir, path, store, owner, parent, child, records, addDatabase };
}

it("lazily migrates flat data and rejects invalid parent writes without changing existing rows", () => {
  const {store, owner, child, parent, records, addDatabase} = fixture();
  const foreign = records.create(addDatabase("Other").id, "Foreign", {});
  expect(recordParentColumn(store.db)).toBe("NULL");
  expect(records.projection(child.pageId).parentRecordId).toBeUndefined();
  expect(() => records.reparent(child.pageId, owner.id, 0, child.pageId)).toThrow(/循環/);
  expect(() => records.reparent(child.pageId, owner.id, 0, foreign.pageId)).toThrow(/同じデータベース/);
  expect(recordParentColumn(store.db)).toBe("NULL");
  expect(records.reparent(child.pageId, owner.id, 0, parent.pageId)).toMatchObject({parentRecordId: parent.pageId, revision: 1});
  expect(store.db.prepare("SELECT version FROM folio_record_schema").get()?.version).toBe(2);
  expect(store.get(child.pageId).parentId).toBeNull();
  expect(() => records.reparent(parent.pageId, owner.id, 0, child.pageId)).toThrow(/循環/);
  expect(() => records.reparent(child.pageId, owner.id, 0, null)).toThrow(/競合/);
  expect(records.reparent(child.pageId, owner.id, 1, parent.pageId).revision).toBe(1);
  expect(records.reparent(child.pageId, owner.id, 1, null)).toMatchObject({revision: 2});
  expect(records.projection(child.pageId).parentRecordId).toBeUndefined();
});

it("creates a child with a checked parent revision and an idempotent database receipt", () => {
  const {store, owner, parent, records} = fixture();
  const operation = {
    operationId: "create-child", sessionId: "subitem-session", seq: 1,
    command: {kind: "createRecord", databasePageId: owner.id, revision: 0, title: "New child", values: {},
      parent: {pageId: parent.pageId, revision: 0}},
  } satisfies DatabaseOperation;
  const result = commitDatabaseOperation(store, operation);
  expect(result).toMatchObject({status: "applied", record: {parentRecordId: parent.pageId, revision: 0}});
  expect(commitDatabaseOperation(store, operation)).toEqual(result);
  expect(records.projectionsForDatabase(owner.id)).toHaveLength(3);
  const lifecycle = new RecordLifecycle(store);
  const current = records.patch(parent.pageId, owner.id, 0, {title: "Parent changed"});
  expect(commitDatabaseOperation(store, {...operation, operationId: "stale-parent"})).toMatchObject({status: "rejected"});
  lifecycle.trashRecord(parent.pageId, current.revision);
  expect(commitDatabaseOperation(store, {...operation, operationId: "trashed-parent",
    command: {...operation.command, parent: {pageId: parent.pageId, revision: current.revision + 1}}})).toMatchObject({status: "rejected"});
  expect(records.projectionsForDatabase(owner.id)).toHaveLength(3);
});

it("preserves sibling copies and remaps copied databases, but detaches on permanent deletion", () => {
  const {store, owner, parent, child, records} = fixture();
  const lifecycle = new RecordLifecycle(store);
  records.reparent(child.pageId, owner.id, 0, parent.pageId);
  const sibling = lifecycle.duplicateRecord(child.pageId, 1);
  expect(sibling.parentRecordId).toBe(parent.pageId);
  const copy = lifecycle.duplicateDatabase(owner.id, owner.revision);
  const copied = records.projectionsForDatabase(copy.id);
  const copiedParent = copied.find(row => row.title === "Parent")!;
  expect(copiedParent.pageId).not.toBe(parent.pageId);
  expect(copied.filter(row => row.parentRecordId === copiedParent.pageId)).toHaveLength(2);
  lifecycle.trashRecord(parent.pageId, 0);
  expect(records.projection(child.pageId)).toMatchObject({parentRecordId: parent.pageId, deletedAt: null});
  expect(() => records.reparent(sibling.pageId, owner.id, 0, parent.pageId)).toThrow(/削除されていない/);
  lifecycle.restoreRecord(parent.pageId, 1);
  expect(records.projection(child.pageId).parentRecordId).toBe(parent.pageId);
  lifecycle.trashRecord(parent.pageId, 2);
  expect(purgeTrash(store, parent.pageId)).toEqual([parent.pageId]);
  expect(records.projection(child.pageId).parentRecordId).toBeUndefined();
  expect(records.projection(child.pageId).revision).toBe(2);
  expect(records.projection(sibling.pageId).revision).toBe(1);
});

it("verifies and restores real SQLite backups and checks hierarchy through reopening", () => {
  const {dir, path, store, owner, parent, child, records} = fixture();
  const legacy = createFullBackup(store.db, dir, join(dir, "legacy"));
  expect(verifyFullBackup(join(dir, "legacy")).fingerprint).toBe(legacy.fingerprint);
  records.reparent(child.pageId, owner.id, 0, parent.pageId);
  const backup = createFullBackup(store.db, dir, join(dir, "backup"));
  const restored = restoreFullBackup(join(dir, "backup"), join(dir, "restored"), backup.fingerprint);
  const reopened = new Store(path, {readOnly: true});
  const restoredStore = new Store(join(restored.directory, "workspace.sqlite"));
  stores.push(reopened, restoredStore);
  for (const saved of [reopened, restoredStore]) {
    expect(new RecordRepository(saved).projection(child.pageId).parentRecordId).toBe(parent.pageId);
    expect(saved.get(child.pageId).parentId).toBeNull();
  }
  store.db.prepare("UPDATE record_memberships SET parent_record_id=? WHERE page_id=?")
    .run(child.pageId, parent.pageId);
  expect(() => createFullBackup(store.db, dir, join(dir, "broken"))).toThrow(/循環/);
});

it("restores a trashed database after permanently deleting only a parent record", () => {
  const {store, owner, parent, child, records} = fixture();
  const lifecycle = new RecordLifecycle(store);
  records.reparent(child.pageId, owner.id, child.revision, parent.pageId);
  lifecycle.trashDatabase(owner.id, owner.revision);
  expect(purgeTrash(store, parent.pageId)).toEqual([parent.pageId]);
  expect(lifecycle.restoreDatabase(owner.id, owner.revision + 1).deletedAt).toBeNull();
  expect(records.projectionsForDatabase(owner.id)).toEqual([
    expect.objectContaining({pageId: child.pageId, revision: 4, deletedAt: null}),
  ]);
  expect(records.projection(child.pageId).parentRecordId).toBeUndefined();
});

it("reads legacy checkpoints and rejects cyclic, foreign, or mislabeled hierarchy checkpoints", () => {
  const {store, owner, parent, child, records, addDatabase} = fixture();
  const foreign = records.create(addDatabase("Foreign DB").id, "Foreign", {});
  const before = buildWorkspaceCheckpoint(store.db);
  expect(before.version).toBe(1);
  expect(validateWorkspaceCheckpoint(before)).toBe(true);
  records.reparent(child.pageId, owner.id, 0, parent.pageId);
  const after = buildWorkspaceCheckpoint(store.db);
  expect(after.version).toBe(2);
  expect(validateWorkspaceCheckpoint(after, before)).toBe(true);
  const memberships = (after.payload as {tables: {record_memberships: (string | number | null)[][]}}).tables.record_memberships;
  const childRow = memberships.find(row => row[0] === child.pageId)!;
  expect(childRow[4]).toBe(parent.pageId);
  expect(validateWorkspaceCheckpoint({...after, version: 1})).toBe(false);
  childRow[4] = child.pageId;
  expect(validateWorkspaceCheckpoint(after)).toBe(false);
  childRow[4] = foreign.pageId;
  expect(validateWorkspaceCheckpoint(after)).toBe(false);
});

it("refuses partial recovery and shared copying rather than flattening subitems", () => {
  const {dir, store, owner, parent, child, records} = fixture();
  records.reparent(child.pageId, owner.id, child.revision, parent.pageId);
  expect(() => exportPortableRecordRecovery(store, dir, [{
    page: store.get(child.pageId), baseValues: child.values, valuesPatch: {},
  }])).toThrow(/サブアイテムを保持できません/);
  expect(() => readPrivateCopySources(store, dir, [owner.id]))
    .toThrow(expect.objectContaining({code: "COPY_SOURCE_RECORD_HIERARCHY"}));
  expect(() => readPrivateCopySources(store, dir, [child.pageId]))
    .toThrow(expect.objectContaining({code: "COPY_SOURCE_RECORD_HIERARCHY"}));
});

it("sorts siblings, reveals context without selecting it, and promotes children of a hidden parent", () => {
  const row = (pageId: string, title: string, parentRecordId?: string): RecordProjection =>
    ({pageId, title, parentRecordId, databasePageId: "db", revision: 0, icon: "", values: {}, deletedAt: null});
  const root = row("r", "Z root"), other = row("o", "M root");
  const a = row("a", "A child", "r"), b = row("b", "B child", "r"), grandchild = row("g", "A match", "a");
  const settings = prepareDatabaseCreation("DB").command;
  if (settings.kind !== "createDatabase") throw new Error("unexpected command");
  settings.settings.views[0].sorts = [{id: "sort", propertyId: "title", direction: "asc"}];
  const projection = {settings: settings.settings, records: [b, root, grandchild, other, a], revision: 0};
  const display = displayOf(projection);
  const ordered = sortedTableRecords(display);
  const ids = (records: readonly RecordProjection[]) => records.map(record => record.pageId);
  expect(ids(tableRecordTree(ordered, ordered, new Set(), false).rows)).toEqual(["o", "r", "a", "g", "b"]);
  expect(ids(tableRecordTree(ordered, ordered, new Set(["r"]), false).selectable)).toEqual(["o", "r"]);
  settings.settings.views[0].filterText = "match";
  const filtered = displayOf(projection);
  const focused = tableRecordTree(sortedTableRecords(filtered), visibleRecords(filtered), new Set(["r"]), true);
  expect(ids(focused.rows)).toEqual(["r", "a", "g"]);
  expect(ids(focused.selectable)).toEqual(["g"]);
  expect(focused.branches.get("a")).toMatchObject({depth: 1, context: true});
  expect(focused.branches.get("g")).toMatchObject({depth: 2, context: false});
  const active = ordered.filter(record => record.pageId !== root.pageId);
  expect(tableRecordTree(active, active, new Set(), false).branches.get("a")?.depth).toBe(0);
  expect(ids(possibleRecordParents(root, [root, other, a, b, grandchild]))).toEqual(["o"]);
});
