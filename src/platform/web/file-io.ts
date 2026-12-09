import { zipSync, strToU8 } from "fflate";
import { MarkdownManager } from "@tiptap/markdown";
import { exportMarkdown } from "../../document-io/markdown";
import { extensions } from "../../shared/editor-schema";
import { FILE_MAX_BYTES, fileFits } from "../../shared/limits";
import type { AttachedFile } from "../../shared/assets";
import type { Doc, Snapshot } from "../../shared/types";
import { assetReferences, encodeBase64, recordAttachmentUrls, safeDownloadName, type WebAsset } from "./attachments";
import type { WebWorkspace } from "./page-workspace";
import { encodeWebBackup, restoreWebBackup } from "./workspace-backup";

export interface BrowserFilePort {
  pick(accept: string): Promise<File | null>;
  download(name: string, content: Blob): void;
  renderHtml(content: string, resolve: (url: string) => Promise<WebAsset>): Promise<string>;
  print(html: string): Promise<void>;
  openExternal(url: string): void;
}

export type WebDocumentInput = { name: string; format: "md" | "html" | "json" | "pdf"; content: string }
  | { name: string; format: "md"; doc: Doc };
const webBackupName = "Folio.folio-web.json";
const typeForFormat = { md: "text/markdown", html: "text/html", json: "application/json" };

function mapDocumentAssetUrls(doc: Doc, urls: Map<string, string>): Doc {
  const mapAttrs = (attrs: Doc["attrs"]) => {
    if (!attrs) return attrs;
    const next = { ...attrs };
    for (const key of ["src", "href"] as const) {
      const value = attrs[key];
      if (typeof value === "string" && urls.has(value)) next[key] = urls.get(value)!;
    }
    return next;
  };
  return {
    ...doc, attrs: mapAttrs(doc.attrs),
    marks: doc.marks?.map((mark) => ({ ...mark, attrs: mapAttrs(mark.attrs) })),
    content: doc.content?.map((child) => mapDocumentAssetUrls(child, urls)),
  };
}

async function readWebDocument(file: File, markdownOnly = false) {
  const match = (markdownOnly ? /\.(md|markdown)$/i : /\.(md|markdown|html|htm)$/i).exec(file.name);
  if (!match || file.size > FILE_MAX_BYTES) throw new Error("対応形式は 30 MB 以下の文書です。");
  const format = match[0].toLowerCase();
  const mimeTypes = [".md", ".markdown"].includes(format)
    ? ["text/markdown", "text/x-markdown", "text/plain"] : ["text/html", "text/plain"];
  if (file.type && file.type !== "application/octet-stream" && !mimeTypes.includes(file.type))
    throw new Error("文書の拡張子と MIME が一致しません。");
  const content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  return { name: file.name.slice(0, -match[0].length).slice(0, 500) || "無題", format, content };
}

async function assetArchive() {
  const entries: Record<string, Uint8Array> = Object.create(null);
  const paths = new Map<string, string>();
  let bytes = 0;
  const put = (path: string, data: Uint8Array) => {
    bytes += data.byteLength;
    if (bytes > 256 * 1024 * 1024) throw new Error("Markdown ZIP のサイズが上限を超えています。");
    entries[path] = data;
  };
  return {
    put,
    async addAsset(url: string, resolve: (url: string) => Promise<WebAsset>) {
      const known = paths.get(url);
      if (known) return known;
      const asset = await resolve(url);
      const extension = /\.[a-z0-9]{1,12}$/i.exec(asset.name)?.[0] ?? ".bin";
      const path = `assets/${paths.size + 1}${extension}`;
      put(path, new Uint8Array(await asset.blob.arrayBuffer()));
      paths.set(url, path);
      return path;
    },
    get hasAssets() { return paths.size !== 0; },
    blob() {
      return new Blob([new Uint8Array(zipSync(entries, { level: 0 }))], { type: "application/zip" });
    },
  };
}

export function createWebFiles(options: {
  workspace: WebWorkspace;
  port: BrowserFilePort;
  factory: IDBFactory;
  flushUi(): Promise<void>;
  activate(name: string): Promise<void>;
}) {
  const { workspace, port } = options;
  const resolve = workspace.resolveAsset;
  const pickAttachment = async (): Promise<AttachedFile | null> => {
    const file = await port.pick("");
    return file ? workspace.addAsset(file) : null;
  };
  return {
    pickAttachment,
    attachFile: workspace.addAsset,
    attachmentInfo: async (url: string) => ({ name: (await resolve(url)).name }),
    resolveImage: async (url: string) => {
      const { mime, blob } = await resolve(url);
      if (!mime.startsWith("image/")) throw new Error("画像ではない添付です。");
      return blob;
    },
    async downloadAttachment(url: string) {
      const { name, blob } = await resolve(url);
      port.download(name, blob);
    },
    async importDocument() {
      const file = await port.pick(".md,.markdown,.html,.htm");
      return file ? readWebDocument(file) : null;
    },
    readMarkdownFile: (file: File) => readWebDocument(file, true),
    async exportDocument(input: WebDocumentInput) {
      const { format, name } = input;
      const stem = safeDownloadName(name);
      if ("doc" in input) {
        const archive = await assetArchive();
        const urls = new Map<string, string>();
        for (const { id } of assetReferences(input.doc)) {
          const url = `folio-asset://${id}`;
          urls.set(url, await archive.addAsset(url, resolve));
        }
        const manager = new MarkdownManager({ extensions: extensions() });
        const markdown = exportMarkdown(name, manager.serialize(mapDocumentAssetUrls(input.doc, urls)));
        if (!fileFits(markdown)) throw new Error("文書の書き出しは 30 MB までです。");
        if (archive.hasAssets) {
          archive.put(stem + ".md", strToU8(markdown));
          return port.download(stem + ".zip", archive.blob());
        }
        return port.download(stem + ".md", new Blob([markdown], { type: typeForFormat.md }));
      }
      const { content } = input;
      if (!fileFits(content)) throw new Error("文書の書き出しは 30 MB までです。");
      if (format === "pdf") return port.print(await port.renderHtml(content, resolve));
      const output = format === "html" ? await port.renderHtml(content, resolve) : content;
      port.download(stem + "." + format, new Blob([output], { type: typeForFormat[format] }));
    },
    async exportWorkspaceMarkdown() {
      const { pages, records } = await workspace.request<Snapshot>({ type: "load" });
      const archive = await assetArchive();
      const names = new Map(pages.map((page, index) => [page.id, `pages/${index + 1}-${safeDownloadName(page.title)}.md`]));
      const byOwner = new Map<string, NonNullable<Snapshot["records"]>>();
      const ownerByRecord = new Map<string, string>();
      for (const row of records ?? []) {
        ownerByRecord.set(row.pageId, row.databasePageId);
        const group = byOwner.get(row.databasePageId) ?? [];
        group.push(row);
        byOwner.set(row.databasePageId, group);
      }
      const manager = new MarkdownManager({ extensions: extensions() });
      for (const page of pages) {
        if (page.documentError) throw new Error("本文を確認できないページがあるため書き出しを中止しました。");
        const data = page.database;
        const { rows: legacyRows, ...settings } = data ?? {};
        const rows = byOwner.get(page.id) ?? legacyRows ?? [];
        const relativeAssets = new Map<string, string>();
        const recordAssets = data ? rows.flatMap((row) => recordAttachmentUrls(data, row.values)) : [];
        const attachmentColumns = new Set(data?.properties.filter((property) => property.type === "attachment").map((p) => p.id));
        for (const { id } of assetReferences(page, recordAssets)) {
          const url = `folio-asset://${id}`;
          relativeAssets.set(url, "../" + await archive.addAsset(url, resolve));
        }
        const markdown = manager.serialize(mapDocumentAssetUrls(page.doc, relativeAssets));
        const db = data ? "\n\n```json\n" + JSON.stringify({
          settings,
          rows: rows.map((row) => ({ ...row, values: Object.fromEntries(Object.entries(row.values).map(([id, value]) =>
            [id, typeof value === "string" && attachmentColumns.has(id)
              ? relativeAssets.get(value) ?? value : value])) })),
        }, null, 2) + "\n```" : "";
        const cover = relativeAssets.get(page.cover);
        archive.put(names.get(page.id)!, strToU8(exportMarkdown(page.title, (cover ? `![カバー](${cover})\n\n` : "") + markdown + db)));
      }
      archive.put("folio-index.json", strToU8(JSON.stringify(pages.map((page) => ({
        id: page.id, file: names.get(page.id), parentId: page.parentId, deletedAt: page.deletedAt,
        databasePageId: ownerByRecord.get(page.id),
      })), null, 2)));
      port.download("Folio-Markdown.zip", archive.blob());
    },
    async downloadBackup() {
      await options.flushUi();
      port.download(webBackupName, await encodeWebBackup(await workspace.captureBackup()));
    },
    chooseBackup: () => port.pick(".json"),
    async verifyAndRestore(file: File) {
      if (!workspace.writable) throw new Error("書き込み可能なタブで開き直してください。");
      return restoreWebBackup(options.factory, file);
    },
    activateRestored: options.activate,
    openExternal: (url: string) => {
      if (!["https:", "http:"].includes(new URL(url).protocol))
        throw new Error("この種類のリンクは開けません。");
      port.openExternal(url);
    },
    downloadPendingJournal(content: string) {
      port.download("Folio-Pending.json", new Blob([content], { type: "application/json" }));
    },
  };
}

export type WebFiles = ReturnType<typeof createWebFiles>;

export async function assetDataUrl(asset: WebAsset) {
  return `data:${asset.mime};base64,${encodeBase64(new Uint8Array(await asset.blob.arrayBuffer()))}`;
}
