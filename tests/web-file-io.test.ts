import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { unzipSync, strFromU8 } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ATTACHMENT_MAX_BYTES } from "../src/shared/assets";
import { emptyCrashRecoverySnapshot } from "../src/shared/crash-recovery";
import type { Doc, Page, RecordProjection, Snapshot } from "../src/shared/types";
import { createWebFiles, type BrowserFilePort } from "../src/platform/web/file-io";
import { readWebSelection } from "../src/platform/web/active-workspace";
import { assetId, sha256 } from "../src/platform/web/attachments";
import { idbRequest, transact, WORKSPACE_DB_VERSION } from "../src/platform/web/indexeddb";
import { openWebPageWorkspace } from "../src/platform/web/page-workspace";
import { decodeWebBackup, encodeWebBackup, restoreWebBackup } from "../src/platform/web/workspace-backup";
import { createWebHost } from "../src/renderer/web-host";
import { isWebDocumentLink } from "../src/renderer/web-browser-files";
import { assertImportedImages } from "../src/document-io/rich-html-guard";
import { preparePropertyOperation, type PropertyPreviewResult } from "../src/shared/property-operation";

const name = "workspace-test";
const held = new Set<string>();
const locks = {
  request: (async (key: string, _options: LockOptions, callback: LockGrantedCallback<unknown>) => {
    if (held.has(key)) return callback(null);
    held.add(key);
    try { return await callback({ name: key, mode: "exclusive" }); }
    finally { held.delete(key); }
  }) as LockManager["request"],
};
const filePort = () => ({
  pick: vi.fn<BrowserFilePort["pick"]>().mockResolvedValue(null),
  download: vi.fn<BrowserFilePort["download"]>(),
  renderHtml: vi.fn<BrowserFilePort["renderHtml"]>().mockResolvedValue("<article>sanitized</article>"),
  print: vi.fn<BrowserFilePort["print"]>().mockResolvedValue(undefined),
  openExternal: vi.fn<BrowserFilePort["openExternal"]>(),
});
const png = () => new File([Uint8Array.from(Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJNcAAAAASUVORK5CYII=", "base64"))],
  "1 pixel.png", { type: "image/png" });
const imageDoc = (src: string): Doc => ({ type: "doc", content: [{ type: "image", attrs: { src, alt: "image" } }] });
const textDoc = (text: string): Doc => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const missing = "folio-asset://01234567-89ab-4def-8023-456789abcdef";
const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(closes.splice(0).map((close) => close()));
});

async function fixture() {
  const indexedDB = new IDBFactory();
  const open = async (dbName = name) => {
    const workspace = await openWebPageWorkspace({ name: dbName, indexedDB, locks });
    closes.push(workspace.close);
    return workspace;
  };
  const workspace = await open();
  const port = filePort();
  const files = createWebFiles({ workspace, port, factory: indexedDB, flushUi: async () => {}, activate: vi.fn() });
  const load = () => workspace.request<Snapshot>({ type: "load" });
  const create = () => workspace.request<Page>({ type: "create", parentId: null, kind: "page", title: "表題" });
  const raw = () => idbRequest(indexedDB.open(name, WORKSPACE_DB_VERSION));
  return { indexedDB, workspace, open, port, files, load, create, raw };
}

describe("Web file ports (no DOM)", () => {
  it("refuses an import that would render a broken remote image under the Web CSP", () => {
    const remote = imageDoc("https://example.com/image.png");
    expect(() => assertImportedImages(remote, true)).toThrow("外部画像");
    expect(() => assertImportedImages(remote)).not.toThrow();
    expect(() => assertImportedImages(imageDoc(missing), true)).not.toThrow();
  });

  it("cancels picks without writing and checks File size, encoding and MIME", async () => {
    const f = await fixture();
    await expect(f.files.pickAttachment()).resolves.toBeNull();
    await expect(f.files.importDocument()).resolves.toBeNull();
    await expect(f.files.chooseBackup()).resolves.toBeNull();
    expect((await f.workspace.captureBackup()).assets).toHaveLength(0);
    await expect(f.files.attachFile(new File([new Uint8Array(ATTACHMENT_MAX_BYTES + 1)], "large.bin"))).rejects.toThrow("20 MB");
    await expect(f.files.attachFile(new File(["not an image"], "wrong.png", { type: "image/png" }))).rejects.toThrow("MIME");
    f.port.pick.mockResolvedValueOnce(new File(["body"], "notes.md", { type: "image/gif" }))
      .mockResolvedValueOnce(new File([new Uint8Array([255])], "bad.md"))
      .mockResolvedValueOnce(new File(["こんにちは"], "notes.md", { type: "text/plain" }));
    await expect(f.files.importDocument()).rejects.toThrow("MIME");
    await expect(f.files.importDocument()).rejects.toThrow();
    await expect(f.files.importDocument()).resolves.toEqual({ name: "notes", format: ".md", content: "こんにちは" });
    await expect(f.files.readMarkdownFile(new File(["body"], "notes.md", { type: "text/html" }))).rejects.toThrow("MIME");
    await expect(f.files.readMarkdownFile(new File(["body"], "notes.html", { type: "text/html" }))).rejects.toThrow();
  });

  it("keeps active attachments inert, confirms registered references and checks stored bytes", async () => {
    const f = await fixture();
    f.port.pick.mockResolvedValueOnce(png());
    const image = (await f.files.pickAttachment())!;
    const active = await f.files.attachFile(new File(["<script>active</script>"], "untrusted.html", { type: "text/html" }));
    expect(active.image).toBe(false);
    await f.files.downloadAttachment(active.url);
    expect(f.port.download).toHaveBeenCalledWith("untrusted.html", expect.objectContaining({ type: "application/octet-stream" }));
    await expect(f.files.resolveImage(active.url)).rejects.toThrow();
    await expect(f.files.resolveImage(image.url)).resolves.toMatchObject({ type: "image/png" });
    await expect(f.files.downloadAttachment("blob:forged")).rejects.toThrow();
    await expect(f.files.attachmentInfo(missing)).rejects.toThrow();

    const id = assetId(image.url), raw = await f.raw();
    try {
      await transact(raw, ["assets"], "readwrite", async (tx) => {
        const store = tx.objectStore("assets");
        const asset = await idbRequest(store.get(id));
        await idbRequest(store.put({ ...asset, blob: new Blob([new Uint8Array(asset.size)], { type: "image/png" }) }));
      });
    } finally { raw.close(); }
    await expect(f.files.resolveImage(image.url)).rejects.toThrow("破損");
    await expect(f.files.downloadBackup()).rejects.toThrow("破損");
    expect(f.port.download).toHaveBeenCalledTimes(1);
  });

  it("keeps old cover, body, history and record fields when replacement is refused", async () => {
    const f = await fixture();
    const page = await f.create();
    const { url } = await f.files.attachFile(png());
    const saved = await f.workspace.request<Page>({ type: "update", id: page.id, revision: 0, patch: { cover: url, doc: imageDoc(url) } });
    const before = await f.workspace.captureBackup();
    await expect(f.workspace.request({ type: "update", id: page.id, revision: saved.revision,
      patch: { cover: missing, doc: imageDoc("blob:temporary") } })).rejects.toThrow();
    expect(await f.workspace.captureBackup()).toEqual(before);

    const owner = await f.workspace.request<Page>({ type: "create", kind: "database", parentId: null });
    const attachment = { id: "asset", name: "添付", type: "attachment" } as const;
    const preview = await f.workspace.request<PropertyPreviewResult>({
      type: "property:preview", databasePageId: owner.id, revision: 0, change: { kind: "add", property: attachment },
    });
    await f.workspace.request({ type: "property:commit", operation: preparePropertyOperation(preview.command!) });
    const row = await f.workspace.request<RecordProjection>({ type: "record:create", databasePageId: owner.id, title: "1", values: { asset: url } });
    await expect(f.workspace.request({ type: "record:patch", databasePageId: owner.id, pageId: row.pageId,
      revision: row.revision, patch: { values: { asset: missing } } })).rejects.toThrow("登録済み");
    expect((await f.load()).records).toContainEqual(row);
    expect(await f.workspace.request({ type: "versions", id: row.pageId })).toEqual([]);
  });

  it("keeps asset-like text literal while verifying real record attachments", async () => {
    const f = await fixture();
    const owner = await f.workspace.request<Page>({ type: "create", kind: "database", parentId: null, title: "Database" });
    for (const [revision, id, type] of [[0, "text", "text"], [1, "asset", "attachment"]] as const) {
      const preview = await f.workspace.request<PropertyPreviewResult>({ type: "property:preview", databasePageId: owner.id, revision,
        change: { kind: "add", property: { id, name: id, type } } });
      await f.workspace.request({ type: "property:commit", operation: preparePropertyOperation(preview.command!) });
    }
    const { url } = await f.files.attachFile(new File(["attachment"], "actual.txt"));
    const row = await f.workspace.request<RecordProjection>({ type: "record:create", databasePageId: owner.id, title: "1", values: { text: missing, asset: url } });
    const operation = { operationId: "typed-cells", sessionId: "record", seq: 1, pageId: row.pageId,
      databasePageId: owner.id, revision: row.revision, patch: {}, values: { text: "blob:literal" } };
    await expect(f.workspace.request({ type: "save:commit", operation })).resolves.toMatchObject({
      status: "applied", record: { values: { text: "blob:literal", asset: url } },
    });
    await expect(f.workspace.request({ type: "save:commit", operation: {
      ...operation, operationId: "wrong-asset", revision: row.revision + 1, seq: 2, values: { asset: missing },
    } })).resolves.toMatchObject({ status: "rejected" });
    await f.files.exportWorkspaceMarkdown();
    const entries = unzipSync(new Uint8Array(await f.port.download.mock.calls[0][1].arrayBuffer()));
    const markdown = strFromU8(entries[Object.keys(entries).find((key) => key.endsWith("-Database.md"))!]);
    expect(markdown).toContain('"text": "blob:literal"');
    expect(markdown).toContain('"asset": "../assets/1.txt"');
    await f.files.downloadBackup();
    const restored = await f.open(await restoreWebBackup(f.indexedDB, f.port.download.mock.calls[1][1]));
    await expect(restored.request({ type: "record:get", pageId: row.pageId })).resolves.toMatchObject({
      values: { text: "blob:literal", asset: url },
    });
  });

  it("exports a portable Markdown ZIP, sends Blob documents and delegates safe HTML/print", async () => {
    const f = await fixture();
    const { url } = await f.files.attachFile(png());
    const page = await f.create();
    await f.workspace.request({ type: "update", id: page.id, revision: 0, patch: { doc: imageDoc(url) } });
    await f.files.exportWorkspaceMarkdown();
    const [name, zip] = f.port.download.mock.calls[0];
    expect(name).toBe("Folio-Markdown.zip");
    const entries = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    const body = Object.keys(entries).find((key) => key.endsWith("-表題.md"))!;
    expect(strFromU8(entries[body])).toContain("../assets/1.png");
    expect(strFromU8(entries[body])).not.toContain("folio-asset:");
    expect(entries["assets/1.png"]).toEqual(new Uint8Array(await png().arrayBuffer()));

    await f.files.exportDocument({ name: "報告", format: "md", doc: imageDoc(url) });
    expect(f.port.download.mock.calls[1][0]).toBe("報告.zip");
    await f.files.exportDocument({ name: "報告", format: "json", content: "{}" });
    const json = f.port.download.mock.calls[2][1];
    expect(json.type).toBe("application/json");
    await expect(json.text()).resolves.toBe("{}");
    await f.files.exportDocument({ name: "報告", format: "html", content: "<script>ignore()</script>" });
    await expect(f.port.download.mock.calls[3][1].text()).resolves.toBe("<article>sanitized</article>");
    await f.files.exportDocument({ name: "報告", format: "pdf", content: "page" });
    expect(f.port.renderHtml).toHaveBeenCalledWith("page", expect.any(Function));
    expect(f.port.print).toHaveBeenCalledWith("<article>sanitized</article>");
    expect(() => f.files.openExternal("javascript:alert(1)")).toThrow();
    expect(() => f.files.openExternal("mailto:test@example.com")).toThrow();
    expect(isWebDocumentLink("mailto:test@example.com")).toBe(true);
    expect(isWebDocumentLink("javascript:alert(1)")).toBe(false);
    f.files.openExternal("https://example.com");
    expect(f.port.openExternal).toHaveBeenCalledWith("https://example.com");
  });

  it("bundles a Markdown attachment whose serialized label has escaped brackets", async () => {
    const f = await fixture();
    const { url, name } = await f.files.attachFile(new File(["fixture"], "file [1].txt"));
    const doc: Doc = { type: "doc", content: [{ type: "paragraph", content: [{
      type: "text", text: name, marks: [{ type: "link", attrs: { href: url } }],
    }] }] };
    await f.files.exportDocument({ name: "page", format: "md", doc });
    const [filename, content] = f.port.download.mock.calls[0];
    expect(filename).toBe("page.zip");
    const entries = unzipSync(new Uint8Array(await content.arrayBuffer()));
    expect(strFromU8(entries["page.md"])).toContain("(assets/1.txt)");
    expect(strFromU8(entries["assets/1.txt"])).toBe("fixture");
  });

  it("exports bracket-heavy code as text rather than scanning for apparent attachment links", async () => {
    const f = await fixture();
    const code = "[".repeat(100_000) + `[example](${missing})`;
    await f.files.exportDocument({ name: "code", format: "md", doc: { type: "doc", content: [
      { type: "codeBlock", content: [{ type: "text", text: code }] },
    ] } });
    const [filename, content] = f.port.download.mock.calls[0];
    expect(filename).toBe("code.md");
    await expect(content.text()).resolves.toContain(code);
  });
});

describe("Web full backup", () => {
  it("round-trips a long attachment name truncated at trailing dots or spaces", async () => {
    const f = await fixture();
    const stem = "a".repeat(179);
    const { url, name } = await f.files.attachFile(new File(["attachment"], stem + ". extra.txt"));
    expect(name).toBe(stem);
    await expect(f.files.attachmentInfo(url)).resolves.toEqual({ name });
    await f.files.downloadBackup();
    const restored = await f.open(await restoreWebBackup(f.indexedDB, f.port.download.mock.calls[0][1]));
    await expect(restored.resolveAsset(url)).resolves.toMatchObject({ name });
  });

  it("round-trips the committed snapshot including histories, receipts, UI state, drafts and assets", async () => {
    const f = await fixture();
    const page = await f.create();
    const { url } = await f.files.attachFile(png());
    const operation = {
      operationId: "save-1", sessionId: "session", seq: 1, revision: 0, pageId: page.id,
      databasePageId: null, patch: { cover: url, doc: imageDoc(url) },
    };
    const receipt = await f.workspace.request({ type: "save:commit", operation });
    expect(receipt).toMatchObject({ status: "applied" });
    const owner = await f.workspace.request<Page>({ type: "create", kind: "database", parentId: null });
    const record = await f.workspace.request<RecordProjection>({ type: "record:create", databasePageId: owner.id, title: "record", values: {} });
    await f.workspace.request({ type: "record:pageUpdate", pageId: record.pageId, databasePageId: owner.id,
      revision: 0, patch: { doc: textDoc("record body") } });
    await f.workspace.request({ type: "setting", key: "theme", value: "dark" });
    await f.workspace.writeUi("folio.open-tabs.v1", JSON.stringify([page.id]));
    await f.workspace.request({ type: "recovery:write", expectedGeneration: 0, snapshot: emptyCrashRecoverySnapshot() });
    await f.files.downloadBackup();
    const backup = f.port.download.mock.calls[0][1];
    const restored = await f.open(await restoreWebBackup(f.indexedDB, backup));
    const original = await f.workspace.captureBackup();
    const roundTrip = await restored.captureBackup();
    expect(roundTrip.rows).toEqual(original.rows);
    expect(roundTrip.rows.versions.length).toBeGreaterThan(0);
    expect(roundTrip.rows.receipts.length).toBeGreaterThan(0);
    expect(roundTrip.rows.members).toHaveLength(1);
    expect(roundTrip.rows.drafts).toHaveLength(1);
    expect(roundTrip.rows.ui).toHaveLength(1);
    expect(await restored.request({ type: "save:resolve", operation })).toEqual(receipt);
    await expect(restored.resolveAsset(url).then(({ blob }) => sha256(blob))).resolves.toBe(await sha256(png()));
  });

  it("rejects tampering, unknown version, missing blobs and transaction aborts without touching the source", async () => {
    const f = await fixture();
    const page = await f.create();
    const { url } = await f.files.attachFile(png());
    await f.workspace.request({ type: "update", id: page.id, revision: 0, patch: { cover: url } });
    const original = await f.workspace.captureBackup();
    const file = await encodeWebBackup(original);
    const parse = async () => JSON.parse(await file.text());
    const tampered = await parse();
    tampered.payload.rows.pages[0].title = "tampered!";
    await expect(decodeWebBackup(new Blob([JSON.stringify(tampered)]))).rejects.toThrow();
    const wrongVersion = await parse();
    wrongVersion.version++;
    await expect(decodeWebBackup(new Blob([JSON.stringify(wrongVersion)]))).rejects.toThrow();
    const missingAsset = await parse();
    missingAsset.payload.assets = [];
    missingAsset.payload.inventory.assets = 0;
    missingAsset.sha256 = await sha256(new Blob([JSON.stringify(missingAsset.payload)]));
    await expect(decodeWebBackup(new Blob([JSON.stringify(missingAsset)]))).rejects.toThrow();

    const add = IDBObjectStore.prototype.add;
    vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = add.apply(this, args);
      if (this.name === "assets") request.addEventListener("success", () => this.transaction.abort(), { once: true });
      return request;
    });
    await expect(restoreWebBackup(f.indexedDB, file)).rejects.toMatchObject({ name: "AbortError" });
    expect(await f.indexedDB.databases()).toEqual([{ name, version: WORKSPACE_DB_VERSION }]);
    expect(await f.workspace.captureBackup()).toEqual(original);
  });

  it("switches only a validated workspace, preserves the old selection on write failure, and can switch back", async () => {
    const indexedDB = new IDBFactory();
    const state = new Map<string, string>();
    const storage = { getItem: (key: string) => state.get(key) ?? null, setItem: vi.fn((key: string, value: string) => { state.set(key, value); }) };
    const reload = vi.fn();
    const port = filePort();
    const options = { indexedDB, locks, storage, filePort: port, reload, reportUiFailure: vi.fn() };
    const first = await createWebHost(options);
    closes.push(first.close);
    const page = (await first.host.writable.workspace.load()).pages[0];
    first.ui.setItem("folio.open-tabs.v1", JSON.stringify([page.id]));
    const files = first.host.webFiles!;
    await files.downloadBackup();
    const restored = await files.verifyAndRestore(new File([port.download.mock.calls[0][1]], "backup.json"));
    expect(readWebSelection(storage).current).not.toBe(restored);
    await expect(files.activateRestored("folio-web-restored-unverified")).rejects.toThrow();
    storage.setItem.mockImplementationOnce(() => { throw new DOMException("quota", "QuotaExceededError"); });
    await expect(files.activateRestored(restored)).rejects.toMatchObject({ name: "QuotaExceededError" });
    await expect(first.host.writable.workspace.load()).resolves.toBeDefined();
    expect(reload).not.toHaveBeenCalled();
    const original = readWebSelection(storage).current;
    await files.activateRestored(restored);
    expect(readWebSelection(storage)).toMatchObject({ current: restored, previous: original });
    expect(reload).toHaveBeenCalledTimes(1);
    const second = await createWebHost(options);
    closes.push(second.close);
    expect(second.ui.getItem("folio.open-tabs.v1")).toBe(JSON.stringify([page.id]));
    await second.host.webFiles!.activateRestored(original);
    expect(readWebSelection(storage)).toMatchObject({ current: original, previous: restored });
  });
});
