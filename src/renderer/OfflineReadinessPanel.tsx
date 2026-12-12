import {
  evaluateOfflineReadiness, evaluateQuota, type Fingerprint, type OfflinePage, type ReadinessInput,
} from "../offline-readiness";
import { readWebSelection } from "../platform/web/active-workspace";
import { assetReferences, recordAttachmentUrls, sha256, verifyAsset, type WebAsset } from "../platform/web/attachments";
import { idbRequest, openDatabase, transact, verifyDatabase } from "../platform/web/indexeddb";
import { assertPage } from "../platform/web/ordinary-pages";
import { databaseStores, projection, WebRecords } from "../platform/web/record-store";
import { assertRecordHierarchy } from "../shared/record-hierarchy";
import { databaseDataSchema, type Doc, type Page } from "../shared/types";
import { metadataKey, readMetadata, validateMetadata } from "../shared/workspace-metadata";
import { parseDocumentLink } from "./document-links";

export function selectedWorkspace() {
  try { return readWebSelection(window.localStorage).current; }
  catch { return null; }
}

async function snapshot(tx: IDBTransaction) {
  const records = new WebRecords(tx);
  const [pages, members, owners, setting] = await Promise.all([
    idbRequest<Page[]>(tx.objectStore("pages").getAll()), records.members(), records.ownerIds(),
    idbRequest(tx.objectStore("settings").get(metadataKey)),
  ]);
  return {
    pages: new Map(pages.map(page => [page.id, page])),
    members: new Map(members.map(member => [member.pageId, member])),
    owners: new Set(owners), metadata: setting?.value as string | undefined,
  };
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;

async function fingerprint(data: Snapshot, page: Page): Promise<Fingerprint> {
  const bytes = new Blob([JSON.stringify([page, data.members.get(page.id)])]);
  return { size: bytes.size, sha256: await sha256(bytes) };
}

function linkedPages(doc: Doc) {
  const pending = [doc], targets: string[] = [];
  while (pending.length) {
    const node = pending.pop()!;
    for (const mark of node.marks ?? []) {
      if (mark.type !== "link" || typeof mark.attrs?.href !== "string") continue;
      const link = parseDocumentLink(mark.attrs.href);
      if (link?.kind === "page") targets.push(link.id);
    }
    for (const child of node.content ?? []) pending.push(child);
  }
  return targets;
}

// Only the personal Web store is authoritative here. Links never grant read access.
async function inventory(data: Snapshot, signal: AbortSignal) {
  const { pages, members, owners } = data;
  const metadata = readMetadata(data.metadata)?.data;
  if (metadata) validateMetadata(metadata, pages, members);
  assertRecordHierarchy([...members.values()]);
  const links = new Map<string, { subpageIds: string[]; rowIds: string[]; relatedPageIds: string[] }>();
  for (const page of pages.values()) {
    if (page.deletedAt !== null) continue;
    assertPage(page);
    links.set(page.id, { subpageIds: [], rowIds: [], relatedPageIds: linkedPages(page.doc) });
  }
  const readablePageIds = new Set(links.keys());
  for (const owner of owners) {
    const page = pages.get(owner);
    if (page?.kind !== "database" || page.database?.rows.length !== 0) throw new Error("Invalid database");
  }
  for (const member of members.values()) {
    const page = pages.get(member.pageId);
    if (!page || !owners.has(member.databasePageId)) throw new Error("Invalid membership");
    if (!readablePageIds.has(page.id)) continue;
    projection(page, member);
    links.get(member.databasePageId)!.rowIds.push(page.id);
  }
  for (const { pageId, relations } of metadata?.databases ?? []) {
    if (!readablePageIds.has(pageId)) continue;
    for (const column of Object.values(relations.links))
      for (const [source, targets] of Object.entries(column)) links.get(source)?.relatedPageIds.push(...targets);
  }
  const expected = new Map<string, OfflinePage>(), images = new Map<string, boolean>();
  let databases = 0, inlineRows = 0;
  for (const [id, dependencies] of links) {
    signal.throwIfAborted();
    const page = pages.get(id)!;
    if (page.parentId !== null) links.get(page.parentId)!.subpageIds.push(id);
    if (page.kind === "database") {
      databases++;
      inlineRows += databaseDataSchema.parse(page.database).rows.length;
    }
    const member = members.get(id);
    const files = member ? recordAttachmentUrls(pages.get(member.databasePageId)!.database!, member.values) : [];
    const attachmentIds: string[] = [];
    for (const { id, image } of assetReferences(page, files)) {
      attachmentIds.push(id);
      images.set(id, image || images.get(id) === true);
    }
    expected.set(id, {
      ...await fingerprint(data, page), kind: member ? "row" : page.kind,
      ...dependencies, attachmentIds,
    });
  }
  return { readablePageIds, pages: expected, images, databases, inlineRows };
}

export function workspaceResult(input: ReadinessInput, absentFiles = new Set<string>()) {
  const result = evaluateOfflineReadiness(input);
  if (!result) return null;
  // Web stores each file's manifest and blob together. A missing record has no known byte size.
  const missing = [...result.missing];
  const failures = result.failures.filter(item => {
    if (item.kind !== "attachment" || item.reason !== "manifest" || !absentFiles.has(item.id)) return true;
    missing.push(item);
    return false;
  });
  return {
    label: !failures.length && missing.length ? "未取得あり" : result.label,
    ready: result.status === "ready",
    counts: result.counts, missing, failures,
  };
}

async function checkSavedData(workspaceId: string | null, signal: AbortSignal) {
  if (!workspaceId || selectedWorkspace() !== workspaceId) throw new Error("Workspace changed");
  const db = await openDatabase(indexedDB, workspaceId, false, false);
  db.onversionchange = () => db.close();
  try {
    await verifyDatabase(db);
    const source = await transact(db, [...databaseStores, "settings"], "readonly", snapshot);
    const expected = await inventory(source, signal);
    if (!expected.readablePageIds.size) return "empty" as const;
    const { actual, files } = await transact(db, [...databaseStores, "settings", "assets"], "readonly", async tx => {
      const actual = await snapshot(tx);
      signal.throwIfAborted();
      if (selectedWorkspace() !== workspaceId || actual.metadata !== source.metadata ||
          actual.pages.size !== source.pages.size || actual.members.size !== source.members.size ||
          actual.owners.size !== source.owners.size || [...source.owners].some(id => !actual.owners.has(id)) ||
          [...actual.pages.values()].some(page => !source.pages.has(page.id) ||
            (page.deletedAt === null) !== expected.readablePageIds.has(page.id)))
        throw new Error("Workspace changed");
      const files = await Promise.all([...expected.images.keys()].map(async id =>
        [id, await idbRequest<WebAsset | undefined>(tx.objectStore("assets").get(id))] as const));
      return { actual, files };
    });
    const localPages = new Map<string, Fingerprint>();
    for (const id of expected.readablePageIds) {
      signal.throwIfAborted();
      localPages.set(id, await fingerprint(actual, actual.pages.get(id)!));
    }
    const attachments = new Map<string, Fingerprint>(), localFiles = new Map<string, Fingerprint | null>();
    const absent = new Set<string>();
    for (const [id, file] of files) {
      signal.throwIfAborted();
      if (!file) { absent.add(id); continue; }
      attachments.set(id, file);
      try {
        const checked = await verifyAsset(file, id);
        localFiles.set(id, expected.images.get(id) && !checked.mime.startsWith("image/") ? null : checked);
      } catch { localFiles.set(id, null); }
    }
    if (selectedWorkspace() !== workspaceId) throw new Error("Workspace changed");
    const result = workspaceResult({
      enabled: true, selection: { kind: "workspace" },
      inventory: { workspaceId, readablePageIds: expected.readablePageIds, pages: expected.pages, attachments },
      local: { workspaceId, pages: localPages, attachments: localFiles },
    }, absent)!;
    return { ...result, databases: expected.databases, rows: result.counts.rows + expected.inlineRows };
  } finally { db.close(); }
}

async function checkQuota() {
  const { usage, quota } = await navigator.storage.estimate();
  if (usage === undefined || quota === undefined) return null;
  return evaluateQuota({
    enabled: true, transfer: "new-large",
    meters: [{ kind: "browser", usedBytes: usage, limitBytes: quota }],
  });
}

export async function checkOfflineReadiness(workspaceId: string | null, signal: AbortSignal) {
  const [result, quota] = await Promise.all([
    checkSavedData(workspaceId, signal).catch(() => null),
    checkQuota().catch(() => null),
  ]);
  return { result, quota };
}

export type OfflineReport = Awaited<ReturnType<typeof checkOfflineReadiness>>;

export function OfflineReadinessPanel({ report, shellReady, retry }: {
  report: OfflineReport | null;
  shellReady: boolean;
  retry(): void;
}) {
  const { result, quota } = report ?? {};
  return <section aria-label="持ち出し準備" aria-busy={!report}
    style={{ maxHeight: "55vh", overflowY: "auto", overflowWrap: "anywhere", lineHeight: 1.6 }}>
    <p>このブラウザに保存済みのワークスペースを検証します。未保存の変更やクラウド上のデータは対象外です。</p>
    {!report ? <p>検証中…</p> : <>
      {result === "empty" ? <p>検証対象のページがありません。</p> : result ? <>
        <p><strong>{!shellReady && result.ready ? "保存済みデータの検証完了" : result.label}</strong></p>
        <p>全ページ {result.counts.pages} 件（サブページ {result.counts.subpages} 件、DB {result.databases} 件、
          関連先 {result.counts.relatedPages} 件を含む）<br />DB 行 {result.rows} 件・添付 {result.counts.attachments} 件</p>
        {([["未取得一覧", result.missing], ["検証失敗一覧", result.failures]] as const).map(([title, items]) =>
          items.length > 0 && <div key={title}>
            <p>{title}（{items.length} 件）</p>
            <ul>{items.map(({ kind, id }) =>
              <li key={kind + ":" + id}>{kind === "page" ? "ページ" : "添付"}：{id}</li>)}</ul>
          </div>)}
      </> : <p role="alert">検証失敗。ワークスペースと保存状態を確認して、再検証してください。</p>}
      {!shellReady && <p>オフラインで開けることも確認してください。</p>}
      {!quota ? <p>ブラウザの保存容量を確認できません。</p> :
        quota.holdTransfer ? <p role="alert">容量警告：ブラウザの使用量が90%以上です。新規の大容量転送は保留してください。保存や転送の再開は続けられます。</p> :
        quota.warning ? <p role="alert">容量警告：ブラウザの使用量が70%以上です。空き容量を確保してください。</p> :
        <p>ブラウザの使用量は70%未満です。</p>}
      {(!quota || quota.recommendExternalBackup) && <p>完全バックアップを別媒体に退避し、復元できることを確認してください。</p>}
      <button type="button" onClick={retry} style={{ border: "1px solid", marginTop: ".5rem" }}>再検証</button>
    </>}
  </section>;
}
