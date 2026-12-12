import { fileFits } from "../shared/limits";
import { metadataKey, removesRollupSource } from "../shared/workspace-metadata";
import {
  requestSchema,
  blankDoc,
  type FilterValue,
  type RecordPatch,
  type RecordProjection,
  type Page,
  type DatabaseSettings,
  type DatabaseProjection,
} from "../shared/types";
import { assertRecordHierarchy } from "../shared/record-hierarchy";
import { assertRecordAttachment } from "./assets";
import { enableRecordHierarchy, recordParentColumn } from "./record-version";
import type { Store } from "./store";

/** Record commands are available through IPC, but the experimental schema is
 * not enabled by startup. Migration/versioning, recovery and UI integration
 * must be completed before enabling the schema for an actual workspace. */
export class RecordRepository {
  constructor(private readonly store: Store) {}

  createSchema(): void {
    this.requireTransaction();
    this.store.db.exec(`
      CREATE TABLE IF NOT EXISTS record_databases (
        database_page_id TEXT PRIMARY KEY REFERENCES pages(id)
      );
      CREATE TABLE IF NOT EXISTS record_memberships (
        page_id TEXT PRIMARY KEY REFERENCES pages(id),
        database_page_id TEXT NOT NULL REFERENCES pages(id),
        position INTEGER NOT NULL,
        values_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS record_memberships_database ON record_memberships(database_page_id, position);
      CREATE TABLE IF NOT EXISTS record_value_versions (
        version_id INTEGER PRIMARY KEY REFERENCES versions(id) ON DELETE CASCADE,
        values_json TEXT NOT NULL
      );
    `);
  }

  /** Mark even an empty migrated database so legacy whole-row writes fail. */
  registerDatabase(databasePageId: string): void {
    this.requireTransaction();
    const database = this.store.get(databasePageId);
    if (
      database.kind !== "database" ||
      database.documentError ||
      !database.database
    )
      throw new Error("Invalid database");
    this.store.db
      .prepare(
        "INSERT INTO record_databases(database_page_id) VALUES(?) ON CONFLICT DO NOTHING",
      )
      .run(databasePageId);
  }

  attachForMigration(
    pageId: string,
    databasePageId: string,
    position: number,
    values: Record<string, FilterValue>,
  ): void {
    this.requireTransaction();
    const page = this.store.get(pageId),
      database = this.store.get(databasePageId);
    if (
      page.kind !== "page" ||
      page.documentError ||
      database.kind !== "database" ||
      database.documentError ||
      !database.database ||
      !Number.isSafeInteger(position)
    )
      throw new Error("Invalid record membership");
    this.registerDatabase(databasePageId);
    const clean = this.validateValues(values, false);
    for (const property of database.database.properties)
      if (property.type === "attachment" && Object.hasOwn(clean, property.id))
        assertRecordAttachment(this.store.db, this.store.path, clean[property.id]);
    this.store.db
      .prepare(
        "INSERT INTO record_memberships(page_id,database_page_id,position,values_json) VALUES(?,?,?,?)",
      )
      .run(pageId, databasePageId, position, JSON.stringify(clean));
  }

  projection(pageId: string): RecordProjection {
    const member = this.member(pageId),
      page = this.store.get(pageId);
    return {
      pageId,
      databasePageId: member.database_page_id,
      ...(member.parent_record_id === null ? {} : { parentRecordId: member.parent_record_id }),
      revision: page.revision,
      title: page.title,
      icon: page.icon,
      values: this.parseValues(member.values_json),
      deletedAt: page.deletedAt,
    };
  }

  /** Read-only projections for one owner, decoded from its membership rows
   * only. A caller that also reads the owner must hold the same SQLite
   * snapshot. Any unreadable member rejects the whole collection so a partial
   * record list is never presented as editable. */
  projectionsForDatabase(databasePageId: string): RecordProjection[] {
    const rows = this.store.db
      .prepare(
        `SELECT page_id,database_page_id,values_json,${recordParentColumn(this.store.db)} AS parent_record_id FROM record_memberships WHERE database_page_id=? ORDER BY position,page_id`,
      )
      .all(databasePageId) as {
      page_id: string;
      database_page_id: string;
      values_json: string;
      parent_record_id: string | null;
    }[];
    const records = rows.map((row) =>
      this.readProjection(row.page_id, row.database_page_id, row.values_json, row.parent_record_id),
    );
    assertRecordHierarchy(records);
    return records;
  }

  private readProjection(
    pageId: string,
    databasePageId: string,
    valuesJson: string,
    parentRecordId: string | null,
  ): RecordProjection {
    const page = this.store.get(pageId);
    if (page.documentError)
      throw new Error(
        "関連するレコードを安全に読み込めません。原本を保全し、編集を停止しています。",
      );
    return {
      pageId,
      databasePageId,
      ...(parentRecordId === null ? {} : { parentRecordId }),
      revision: page.revision,
      title: page.title,
      icon: page.icon,
      values: this.parseValues(valuesJson),
      deletedAt: page.deletedAt,
    };
  }

  /** Read a live record, its document, membership and owner from one SQLite
   * snapshot. This does not install the document into an Editor. */
  readSnapshot(pageId: string): { page: Page; record: RecordProjection } {
    const read = () => {
      const member = this.member(pageId);
      const page = this.store.get(pageId);
      const owner = this.store.get(member.database_page_id);
      if (
        page.kind !== "page" ||
        page.database !== null ||
        page.deletedAt !== null ||
        page.documentError ||
        owner.kind !== "database" ||
        !owner.database ||
        owner.deletedAt !== null ||
        owner.documentError ||
        !this.store.db
          .prepare("SELECT 1 FROM record_databases WHERE database_page_id=?")
          .get(owner.id)
      )
        throw new Error(
          "レコードまたは所有データベースを安全に読み込めません。",
        );
      const record = this.projection(pageId);
      if (
        record.revision !== page.revision ||
        record.databasePageId !== owner.id
      )
        throw new Error("レコードの読み取りが一致しません。");
      return { page, record };
    };
    if (this.store.db.isTransaction) return read();
    this.store.db.exec("BEGIN");
    try {
      const result = read();
      this.store.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.store.db.exec("ROLLBACK");
      throw error;
    }
  }

  create(
    databasePageId: string,
    title: string,
    values: Record<string, FilterValue>,
  ): RecordProjection {
    return this.store.transaction(() => this.createInTransaction(databasePageId, title, values));
  }

  createInTransaction(
    databasePageId: string,
    title: string,
    values: Record<string, FilterValue>,
    parent?: { pageId: string; revision: number },
  ): RecordProjection {
    this.requireTransaction();
    requestSchema.parse({
      type: "update",
      id: databasePageId,
      revision: 0,
      patch: { title },
    });
    const clean = this.validateValues(values, false) as Record<
      string,
      FilterValue
    >;

      const database = this.store.get(databasePageId);
      if (
        database.kind !== "database" ||
        !database.database ||
        database.deletedAt !== null ||
        database.documentError ||
        !this.store.db
          .prepare("SELECT 1 FROM record_databases WHERE database_page_id=?")
          .get(databasePageId)
      )
        throw new Error("レコードの作成先を開けません。");
      if (parent) {
        const target = this.liveRecord(parent.pageId, databasePageId);
        if (target.revision !== parent.revision) throw new Error("親の版が変わりました。");
        enableRecordHierarchy(this.store.db);
      }
      const id = this.store.allocatePageId(),
        now = Date.now();
      const row = this.store.db
        .prepare(
          "SELECT MAX(position) AS position FROM record_memberships WHERE database_page_id=?",
        )
        .get(databasePageId) as { position: number | null };
      const position = (row.position ?? -1) + 1;
      this.store.write(
        {
          id,
          schemaVersion: 1,
          parentId: null,
          title,
          icon: "📄",
          cover: "",
          position,
          doc: blankDoc(),
          kind: "page",
          database: null,
          favorite: false,
          createdAt: now,
          updatedAt: now,
          revision: 0,
          deletedAt: null,
        },
        true,
      );
      this.attachForMigration(id, databasePageId, position, clean);
      if (parent) this.writeRecordParent(id, parent.pageId);
      return this.projection(id);
  }

  reparent(pageId: string, databasePageId: string, revision: number, parentRecordId: string | null): RecordProjection {
    requestSchema.parse({ type: "record:reparent", pageId, databasePageId, revision, parentRecordId });
    return this.store.transaction(() => {
      this.store.assertRecordWriteSchema();
      const page = this.liveRecord(pageId, databasePageId);
      const owner = this.store.get(databasePageId);
      if (owner.kind !== "database" || !owner.database || owner.deletedAt !== null || owner.documentError)
        throw new Error("データベースを編集できません。");
      if (page.revision !== revision) throw new Error("保存の競合を検出しました。");
      if (parentRecordId !== null) this.liveRecord(parentRecordId, databasePageId);
      if (this.member(pageId).parent_record_id === parentRecordId) return this.projection(pageId);
      if (!Number.isSafeInteger(revision + 1)) throw new Error("Record revision limit reached");
      const records = this.projectionsForDatabase(databasePageId);
      assertRecordHierarchy(records.map(record => record.pageId === pageId
        ? { ...record, parentRecordId } : record));
      enableRecordHierarchy(this.store.db);
      this.writeRecordParent(pageId, parentRecordId);
      this.store.write({ ...page, revision: revision + 1, updatedAt: Date.now() });
      return this.projection(pageId);
    });
  }

  private liveRecord(id: string, owner: string): Page {
    const page = this.store.get(id);
    if (this.member(id).database_page_id !== owner || page.deletedAt !== null ||
        page.kind !== "page" || page.database !== null || page.documentError)
      throw new Error("同じデータベース内の削除されていないレコードを選んでください。");
    return page;
  }

  /** Internal copy/write primitive; callers validate the graph in their transaction. */
  writeRecordParent(pageId: string, parentRecordId: string | null): void {
    this.requireTransaction();
    this.store.db.prepare("UPDATE record_memberships SET parent_record_id=? WHERE page_id=?")
      .run(parentRecordId, pageId);
  }

  databaseProjection(databasePageId: string): DatabaseProjection {
    const database = this.store.get(databasePageId);
    if (
      !database.database ||
      database.kind !== "database" ||
      database.deletedAt !== null ||
      database.documentError ||
      !this.store.db
        .prepare("SELECT 1 FROM record_databases WHERE database_page_id=?")
        .get(databasePageId)
    )
      throw new Error("データベースを開けません。");
    const { rows: _rows, ...settings } = database.database;
    return {
      settings,
      revision: database.revision,
      // Include independently trashed records so the UI can offer restore;
      // normal table/board/calendar/gallery views filter by deletedAt.
      records: this.projectionsForDatabase(databasePageId),
    };
  }

  updateSettings(
    databasePageId: string,
    revision: number,
    settings: DatabaseSettings,
  ): DatabaseProjection {
    const request = requestSchema.parse({
      type: "database:settings",
      databasePageId,
      revision,
      settings,
    });
    if (request.type !== "database:settings")
      throw new Error("Invalid settings request");
    return this.store.transaction(() => {
      const database = this.store.get(databasePageId);
      if (database.revision !== revision)
        throw new Error("保存の競合を検出しました。");
      if (
        database.kind !== "database" ||
        !database.database ||
        database.deletedAt !== null ||
        database.documentError ||
        !this.store.db
          .prepare("SELECT 1 FROM record_databases WHERE database_page_id=?")
          .get(databasePageId)
      )
        throw new Error("データベースを保存できません。");
      const attachmentIds = (properties: DatabaseSettings["properties"]) =>
        JSON.stringify(properties.filter((property) => property.type === "attachment").map((property) => property.id).sort());
      if (attachmentIds(database.database.properties) !== attachmentIds(settings.properties))
        throw new Error("添付列はプロパティの編集から変更してください。");
      const metadata = this.store.db.prepare("SELECT value FROM settings WHERE key=?").get(metadataKey)?.value as string | undefined;
      if (removesRollupSource(metadata, databasePageId, key => !settings.properties.some(p => p.id === key)))
        throw new Error("この列を参照するロールアップを先に削除してください。");
      this.store.recordVersion(database);
      this.store.write({
        ...database,
        database: { ...settings, rows: [] },
        revision: database.revision + 1,
        updatedAt: Date.now(),
      });
      return this.databaseProjection(databasePageId);
    });
  }

  /** Atomic title/value patch and history. Never returns a document snapshot. */
  patch(
    pageId: string,
    databasePageId: string,
    revision: number,
    patch: RecordPatch,
  ): RecordProjection {
    requestSchema.parse({ type: "record:patch", pageId, databasePageId, revision, patch });
    if (
      !Number.isSafeInteger(revision) ||
      revision < 0 ||
      !patch ||
      typeof patch !== "object" ||
      Array.isArray(patch) ||
      Object.keys(patch).some((k) => k !== "title" && k !== "values")
    )
      throw new Error("Invalid record patch");
    const titlePatch = patch.title === undefined ? {} : { title: patch.title };
    requestSchema.parse({
      type: "update",
      id: pageId,
      revision,
      patch: titlePatch,
    });
    const changes =
      patch.values === undefined ? {} : this.validateValues(patch.values, true);
    return this.store.transaction(() => {
      this.store.assertRecordWriteSchema();
      const member = this.member(pageId),
        page = this.store.get(pageId),
        database = this.store.get(databasePageId);
      if (member.database_page_id !== databasePageId)
        throw new Error("Record owner mismatch; original retained");
      if (page.revision !== revision)
        throw new Error(
          "保存の競合を検出しました。再読み込みして変更を確認してください。",
        );
      if (!Number.isSafeInteger(page.revision + 1))
        throw new Error("Record revision limit reached; original retained");
      if (
        page.id !== pageId ||
        page.kind !== "page" ||
        page.database !== null ||
        page.deletedAt !== null ||
        database.id !== databasePageId ||
        database.kind !== "database" ||
        !database.database ||
        database.database.rows.length !== 0 ||
        database.deletedAt !== null ||
        page.documentError ||
        database.documentError ||
        !this.store.db.prepare("SELECT 1 FROM record_databases WHERE database_page_id=?").get(databasePageId)
      )
        throw new Error("削除済みまたは未対応のレコードです。");
      const values = new Map(
        Object.entries(this.parseValues(member.values_json)),
      );
      for (const [key, value] of Object.entries(changes)) {
        if (value === null) values.delete(key);
        else {
          if (database.database.properties.some((property) => property.id === key && property.type === "attachment"))
            assertRecordAttachment(this.store.db, this.store.path, value);
          values.set(key, value);
        }
      }
      const nextValues = Object.fromEntries(values);
      if (!fileFits(JSON.stringify(nextValues)))
        throw new Error("Record values exceed the file limit");
      this.store.recordVersion(page);
      this.store.db
        .prepare("UPDATE record_memberships SET values_json=? WHERE page_id=?")
        .run(JSON.stringify(nextValues), pageId);
      this.store.write({
        ...page,
        ...titlePatch,
        updatedAt: Date.now(),
        revision: page.revision + 1,
      });
      return this.projection(pageId);
    });
  }

  /** Restore an understood record version together with its value snapshot. */
  restoreVersion(
    pageId: string,
    versionId: number,
    expectedRevision: number | undefined,
    expectedOwner?: string,
  ): Page {
    return this.store.transaction(() => {
      const member = this.member(pageId);
      if (expectedOwner !== undefined && member.database_page_id !== expectedOwner) throw new Error("レコードの所属が変わりました。");
      const page = this.store.get(pageId);
      const database = this.store.get(member.database_page_id);
      if (expectedRevision === undefined || page.revision !== expectedRevision)
        throw new Error("保存の競合を検出しました。");
      if (
        page.deletedAt ||
        database.deletedAt ||
        page.documentError ||
        database.documentError
      )
        throw new Error("削除済みまたは未対応のレコードです。");
      const row = this.store.db
        .prepare(
          "SELECT v.title,v.doc,r.values_json FROM versions v JOIN record_value_versions r ON r.version_id=v.id WHERE v.pageId=? AND v.id=?",
        )
        .get(pageId, versionId) as
        { title: string; doc: string; values_json: string } | undefined;
      if (!row)
        throw new Error(
          "レコードの完全な履歴がありません。原本を保持しています。",
        );
      let doc: unknown;
      try {
        doc = JSON.parse(row.doc);
      } catch {
        throw new Error("履歴の文書を読めません。原本を保持しています。");
      }
      const values = this.parseValues(row.values_json);
      for (const property of database.database?.properties ?? [])
        if (property.type === "attachment" && Object.hasOwn(values, property.id))
          assertRecordAttachment(this.store.db, this.store.path, values[property.id]);
      const request = requestSchema.parse({
        type: "update",
        id: pageId,
        revision: page.revision,
        patch: { title: row.title, doc },
      });
      if (request.type !== "update") throw new Error("Invalid history request");
      this.store.recordVersion(page, {force: true});
      this.store.db
        .prepare("UPDATE record_memberships SET values_json=? WHERE page_id=?")
        .run(JSON.stringify(values), pageId);
      this.store.write({
        ...page,
        ...request.patch,
        revision: page.revision + 1,
        updatedAt: Date.now(),
      });
      return this.store.get(pageId);
    });
  }

  private member(pageId: string) {
    const row = this.store.db
      .prepare(
        `SELECT database_page_id,values_json,${recordParentColumn(this.store.db)} AS parent_record_id FROM record_memberships WHERE page_id=?`,
      )
      .get(pageId) as
      { database_page_id: string; values_json: string; parent_record_id: string | null } | undefined;
    if (!row) throw new Error("Record membership not found");
    return row;
  }

  parseValues(raw: string): Record<string, FilterValue> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("Invalid record values; original retained");
    }
    return this.validateValues(parsed, false) as Record<string, FilterValue>;
  }

  private validateValues(
    input: unknown,
    allowNull: boolean,
  ): Record<string, FilterValue | null> {
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(input))
    )
      throw new Error("Invalid record values");
    const entries = Object.entries(input);
    if (
      entries.length > 1000 ||
      entries.some(
        ([key, value]) =>
          !key ||
          key.length > 500 ||
          !(
            typeof value === "string" ||
            typeof value === "boolean" ||
            (typeof value === "number" && Number.isFinite(value)) ||
            (allowNull && value === null)
          ),
      ) ||
      !fileFits(JSON.stringify(input))
    )
      throw new Error("Invalid record values");
    return Object.fromEntries(entries) as Record<string, FilterValue | null>;
  }

  private requireTransaction(): void {
    if (!this.store.db.isTransaction)
      throw new Error("Record schema and migration require a transaction");
  }
}
