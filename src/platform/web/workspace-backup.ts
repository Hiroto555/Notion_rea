import { z } from "zod";
import { ATTACHMENT_MAX_BASE64 } from "../../shared/assets";
import { validateCrashRecoverySnapshot } from "../../shared/crash-recovery";
import { assertRecordHierarchy } from "../../shared/record-hierarchy";
import { isDocument, type Page } from "../../shared/types";
import { isLosslessDatabaseData } from "../../database/strict-database";
import { assetReferences, decodeBase64, encodeBase64, recordAttachmentUrls, sha256, verifyAsset, type WebAsset } from "./attachments";
import { idbRequest, openDatabase, transact, verifyDatabase, workspaceStores } from "./indexeddb";
import { assertPage } from "./ordinary-pages";
import { projection, preservedValues, WebRecords, type Member, type Registration } from "./record-store";
import { isWebUiKey } from "./ui-keys";
import { metadataKey, readMetadata, validateMetadata } from "../../shared/workspace-metadata";

const format = "folio-web-full-backup";
const backupVersion = 1;
export const WEB_BACKUP_MAX_BYTES = 256 * 1024 * 1024;
const rowStores = workspaceStores.filter((store) => store !== "assets");
type Rows = Record<(typeof rowStores)[number], unknown[]>;
export type BackupSnapshot = { rows: Rows; assets: WebAsset[] };

function requireBackup(condition: unknown): asserts condition {
  if (!condition) throw new Error("Web バックアップの形式・目録・参照が一致しません。");
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const id = z.string().min(1).max(500);
const integer = z.number().int().nonnegative();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const keyValue = z.object({ key: z.string(), value: z.string() }).strict();
const doc = z.custom(isDocument);
const database = z.custom(isLosslessDatabaseData).nullish();
const values = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));
const version = z.object({
  id: integer.positive(), pageId: id, title: z.string().max(500), doc, database,
  createdAt: integer, legacy: z.literal(true).optional(),
  record: z.object({ databasePageId: id, values }).strict().optional(),
}).strict();
const member = z.object({
  pageId: id, databasePageId: id, parentRecordId: id.nullable(), position: z.number().int(), values,
}).strict();
const registration = z.object({
  pageId: id, legacyIds: z.array(z.tuple([id, id])).optional(),
  trash: z.object({ revision: integer, deletedAt: integer, members: z.array(z.tuple([id, integer])) }).strict().optional(),
}).strict();
const receipt = z.object({
  lane: z.enum(["operation", "recovery"]), id, fingerprint: digest, result: z.unknown().optional(),
}).strict();
const archive = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("property"), operationId: id, source: z.json(), previewHash: digest }).strict(),
  z.object({ kind: z.literal("migration"), operationId: id, source: z.object({ registration: z.json().optional() }).catchall(z.json()), sourceFingerprint: digest,
    legacyIds: z.array(z.tuple([id, id])) }).strict(),
]);
const assetWire = z.object({
  id, name: z.string().max(180), size: integer, mime: z.string(), sha256: digest,
  bytes: z.string().max(ATTACHMENT_MAX_BASE64),
}).strict();
const envelope = z.object({
  format: z.literal(format), version: z.literal(backupVersion), sha256: digest,
  payload: z.object({
    inventory: z.record(z.enum(workspaceStores), integer),
    rows: z.record(z.enum(rowStores), z.array(z.unknown())),
    assets: z.array(assetWire),
  }).strict(),
}).strict();

function backupSize(blob: Blob) {
  if (blob.size > WEB_BACKUP_MAX_BYTES)
    throw new Error("この形式の Web バックアップは 256 MiB までです。元のワークスペースは変更していません。");
}

function unique<T, K extends string | number>(rows: T[], key: (row: T) => K) {
  const byKey = new Map(rows.map((row) => [key(row), row]));
  requireBackup(byKey.size === rows.length);
  return byKey;
}

function validPage(value: unknown): Page {
  requireBackup(record(value) && id.safeParse(value.id).success &&
    (value.parentId === null || id.safeParse(value.parentId).success) &&
    typeof value.title === "string" && value.title.length <= 500 &&
    typeof value.icon === "string" && typeof value.cover === "string" && typeof value.favorite === "boolean" &&
    [value.createdAt, value.updatedAt, value.deletedAt ?? 0].every((time) => integer.safeParse(time).success) &&
    Object.hasOwn(value, "deletedAt") && (value.kind === "page" ? value.database === null :
      value.kind === "database" && isLosslessDatabaseData(value.database)));
  const page = value as unknown as Page;
  assertPage(page);
  return page;
}

async function validateSnapshot({ rows, assets }: BackupSnapshot) {
  const pages = unique(rows.pages.map(validPage), (page) => page.id);
  const members = unique(member.array().parse(rows.members), (row) => row.pageId);
  const owners = unique(registration.array().parse(rows.databases), (row) => row.pageId);
  const verifiedParents = new Set<string>();
  for (const page of pages.values()) {
    const path = new Set<string>();
    let current: Page | undefined = page;
    while (current && !verifiedParents.has(current.id)) {
      requireBackup(!path.has(current.id));
      path.add(current.id);
      if (current.parentId !== null) requireBackup(pages.has(current.parentId) && !members.has(current.parentId));
      current = current.parentId === null ? undefined : pages.get(current.parentId);
    }
    for (const step of path) verifiedParents.add(step);
  }
  const recordsByOwner = new Map<string, ReturnType<typeof projection>[]>();
  const recordAssets = new Set<string>();
  for (const { pageId } of owners.values()) {
    const page = pages.get(pageId);
    requireBackup(page?.kind === "database" && !members.has(pageId) &&
      page.database?.schemaVersion === 2 && page.database.rows.length === 0);
    recordsByOwner.set(pageId, []);
  }
  for (const row of members.values()) {
    const page = pages.get(row.pageId), owner = pages.get(row.databasePageId);
    requireBackup(page && owner?.database && owners.has(owner.id));
    preservedValues(owner.database, row.values);
    for (const url of recordAttachmentUrls(owner.database, row.values)) recordAssets.add(url);
    recordsByOwner.get(owner.id)!.push(projection(page, row));
  }
  for (const records of recordsByOwner.values()) assertRecordHierarchy(records);
  for (const entry of unique(version.array().parse(rows.versions), (entry) => entry.id).values()) {
    requireBackup(pages.has(entry.pageId));
    if (entry.record) requireBackup(members.get(entry.pageId)?.databasePageId === entry.record.databasePageId);
  }
  const settings = unique(keyValue.array().parse(rows.settings), (row) => row.key);
  const metadata = readMetadata(settings.get(metadataKey)?.value);
  if (metadata) {
    for (const row of metadata.data.databases) requireBackup(owners.has(row.pageId));
    validateMetadata(metadata.data, pages, members);
  }
  for (const row of unique(keyValue.array().parse(rows.ui), (row) => row.key).values()) {
    requireBackup(isWebUiKey(row.key));
    JSON.parse(row.value);
  }
  requireBackup(rows.drafts.length <= 1);
  for (const row of rows.drafts) {
    const draft = z.object({ key: z.literal("current"), generation: integer.positive(), snapshot: z.unknown() }).strict().parse(row);
    validateCrashRecoverySnapshot(draft.snapshot);
  }
  for (const row of unique(receipt.array().parse(rows.receipts), ({ lane, id }) => JSON.stringify([lane, id])).values()) {
    if (row.lane === "recovery") validPage(row.result);
    else if (row.result !== undefined) {
      requireBackup(record(row.result) && row.result.operationId === row.id && row.result.fingerprint === row.fingerprint &&
        ["applied", "conflict", "rejected", "unknown"].includes(String(row.result.status)));
      if (row.result.page !== undefined) validPage(row.result.page);
    }
  }
  unique(archive.array().parse(rows.structureArchives), (row) => row.operationId);
  requireBackup(rows.meta.length === 1 && keyValue.safeParse(rows.meta[0]).success &&
    (rows.meta[0] as { key: string }).key === "format" &&
    (rows.meta[0] as { value: string }).value === "folio-web-workspace");

  const byId = unique(assets, (asset) => asset.id);
  for (const asset of byId.values()) await verifyAsset(asset, asset.id);
  const ui = (rows.ui as { value: string }[]).map(({ value }) => JSON.parse(value));
  for (const { id, image } of assetReferences([rows, ui], recordAssets)) {
    const asset = byId.get(id);
    requireBackup(asset && (!image || asset.mime.startsWith("image/")));
  }
}

export function captureWebBackup(db: IDBDatabase): Promise<BackupSnapshot> {
  return transact(db, [...workspaceStores], "readonly", async (tx) => {
    const [entries, assets] = await Promise.all([
      Promise.all(rowStores.map(async (store) => [store, await idbRequest(tx.objectStore(store).getAll())])),
      idbRequest<WebAsset[]>(tx.objectStore("assets").getAll()),
    ]);
    return { rows: Object.fromEntries(entries) as Rows, assets };
  });
}

export async function encodeWebBackup(snapshot: BackupSnapshot): Promise<Blob> {
  if (snapshot.assets.reduce((sum, asset) => sum + 4 * Math.ceil(asset.size / 3), 0) > WEB_BACKUP_MAX_BYTES)
    throw new Error("添付の合計が Web バックアップの上限を超えています。");
  await validateSnapshot(snapshot);
  const { rows, assets } = snapshot;
  const inventory = Object.fromEntries(workspaceStores.map((key) =>
    [key, key === "assets" ? assets.length : rows[key].length]));
  const inline = [];
  for (const { blob, ...meta } of assets)
    inline.push({ ...meta, bytes: encodeBase64(new Uint8Array(await blob.arrayBuffer())) });
  const payload = JSON.stringify({ inventory, rows, assets: inline });
  const body = new Blob([payload]);
  backupSize(body);
  const hash = await sha256(body);
  const backup = new Blob([`{"format":"${format}","version":${backupVersion},"sha256":"${hash}","payload":`, body, "}"],
    { type: "application/json" });
  backupSize(backup);
  return backup;
}

export async function decodeWebBackup(file: Blob): Promise<BackupSnapshot> {
  backupSize(file);
  // Hash the original parsed member order, not a schema parser's reconstructed object order.
  const raw: unknown = JSON.parse(await file.text());
  const { sha256: hash, payload } = envelope.parse(raw);
  requireBackup(record(raw) && await sha256(new Blob([JSON.stringify(raw.payload)])) === hash);
  const { inventory, rows } = payload;
  for (const store of workspaceStores)
    requireBackup(inventory[store] === (store === "assets" ? payload.assets.length : rows[store].length));
  const assets = payload.assets.map(({ bytes, ...meta }) => ({
    ...meta, blob: new Blob([decodeBase64(bytes)], { type: meta.mime }),
  }));
  const snapshot = { rows, assets };
  await validateSnapshot(snapshot);
  return snapshot;
}

/** The returned name has a complete transaction and verified store layout.
 * It is still inactive until the caller publishes the workspace selection. */
export async function restoreWebBackup(factory: IDBFactory, file: Blob): Promise<string> {
  const snapshot = await decodeWebBackup(file);
  const name = `folio-web-restored-${crypto.randomUUID()}`;
  const db = await openDatabase(factory, name, true);
  try {
    await transact(db, [...workspaceStores], "readwrite", async (tx) => {
      for (const storeName of rowStores) {
        const store = tx.objectStore(storeName);
        await idbRequest(store.clear());
        for (const row of snapshot.rows[storeName]) await idbRequest(store.add(row));
      }
      const assets = tx.objectStore("assets");
      for (const asset of snapshot.assets) await idbRequest(assets.add(asset));
    });
    await verifyDatabase(db);
    await transact(db, ["pages", "members", "databases"], "readonly", async (tx) => {
      const repo = new WebRecords(tx);
      for (const owner of await repo.ownerIds()) await repo.state(owner, false);
    });
    return name;
  } catch (error) {
    db.close();
    await idbRequest(factory.deleteDatabase(name));
    throw error;
  } finally {
    db.close();
  }
}
