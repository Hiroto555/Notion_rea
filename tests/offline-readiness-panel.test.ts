import { IDBDatabase, IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { type OfflinePage } from "../src/offline-readiness";
import { prepareAsset } from "../src/platform/web/attachments";
import { idbRequest, openDatabase, transact } from "../src/platform/web/indexeddb";
import { newPage } from "../src/platform/web/ordinary-pages";
import {
  checkOfflineReadiness, OfflineReadinessPanel, selectedWorkspace, workspaceResult, type OfflineReport,
} from "../src/renderer/OfflineReadinessPanel";
import { WebPwaStatus } from "../src/renderer/WebPwaStatus";
import { emptyDatabase } from "../src/shared/types";
import { metadataKey } from "../src/shared/workspace-metadata";

const workspaceId = "folio-web";
const check = () => checkOfflineReadiness(workspaceId, new AbortController().signal);
const render = (report: OfflineReport | null, shellReady = true) =>
  renderToStaticMarkup(createElement(OfflineReadinessPanel, { report, shellReady, retry() {} }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function fixture() {
  const factory = new IDBFactory();
  const getItem = vi.fn((): string | null => null);
  const estimate = vi.fn(async (): Promise<StorageEstimate> => ({ usage: 10, quota: 100 }));
  vi.stubGlobal("window", { localStorage: { getItem } });
  vi.stubGlobal("indexedDB", factory);
  vi.stubGlobal("navigator", { storage: { estimate } });
  const db = await openDatabase(factory, workspaceId, true);
  onTestFinished(() => db.close());
  const file = await prepareAsset(new File(["abc"], "資料.txt"));
  const photo = await prepareAsset(new File([Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)], "画像.png"));
  const deniedFile = crypto.randomUUID();
  const database = emptyDatabase();
  database.properties.push({ type: "attachment", id: "file", name: "資料" });
  await transact(db, ["pages", "databases", "members", "assets", "settings"], "readwrite", async tx => {
    const pages = tx.objectStore("pages");
    await idbRequest(pages.clear());
    const root = newPage(null, 1);
    root.cover = "folio-asset://" + photo.id;
    root.doc = { type: "doc", content: [{ type: "paragraph", content: [
      { type: "text", text: "リンク", marks: [{ type: "link", attrs: { href: "folio-page://db" } }] },
    ] }] };
    await idbRequest(pages.add(root));
    await idbRequest(pages.add({ ...newPage(root.id, 1), id: "db", kind: "database", database }));
    await idbRequest(tx.objectStore("databases").add({ pageId: "db" }));
    for (const id of ["row", "child"]) {
      await idbRequest(pages.add({ ...newPage(null, 2), id }));
      await idbRequest(tx.objectStore("members").add({
        pageId: id, databasePageId: "db", position: id === "row" ? 1 : 2,
        parentRecordId: id === "row" ? null : "row", values: { file: "folio-asset://" + file.id },
      }));
    }
    await idbRequest(pages.add({ ...newPage(null, 3), id: "deleted", deletedAt: 1, cover: "folio-asset://" + deniedFile }));
    await idbRequest(tx.objectStore("settings").put({ key: metadataKey, value: JSON.stringify({
      revision: 1, data: { pageMetadata: [], syncedBlocks: [], databases: [
        { pageId: "db", formulas: [], relations: { relations: [{ id: "rel", name: "関連" }], rollups: [],
          links: { rel: { child: [root.id, "deleted"] } } } },
      ] },
    }) }));
    for (const asset of [file, photo]) await idbRequest(tx.objectStore("assets").add(asset));
  });
  return { db, file, photo, deniedFile, estimate, getItem, factory };
}

describe("WebPwaStatus", () => {
  it.each([
    ["preparing", "オフラインの準備中"],
    ["unavailable", "対応ブラウザ"],
    ["prepared", "開き直すとオフライン"],
    ["update", "再起動して更新する手順"],
    ["ready", "持ち出し準備を確認"],
  ] as const)("keeps the %s notice and starts collapsed without scanning", (state, notice) => {
    const open = vi.fn(), estimate = vi.fn();
    vi.stubGlobal("indexedDB", { open });
    vi.stubGlobal("navigator", { storage: { estimate } });
    const html = renderToStaticMarkup(createElement(WebPwaStatus, { state }));
    expect(html).toContain(notice);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("持ち出し準備を確認");
    expect(html).not.toContain("持ち出し準備完了");
    expect(open).not.toHaveBeenCalled();
    expect(estimate).not.toHaveBeenCalled();
  });

  it("distinguishes pending, shell readiness and a verified, read-only workspace", async () => {
    const { deniedFile } = await fixture();
    const transactions = vi.spyOn(IDBDatabase.prototype, "transaction");
    const reads = vi.spyOn(IDBObjectStore.prototype, "get");
    const pending = render(null);
    expect(pending).toContain("検証中");
    expect(pending).not.toContain("再検証");
    const report = await check();
    const html = render(report);
    for (const text of ["持ち出し準備完了", "全ページ 4 件", "サブページ 1 件", "DB 1 件",
      "関連先 2 件", "DB 行 2 件", "添付 2 件", "再検証"]) expect(html).toContain(text);
    expect(html).not.toContain("未取得一覧");
    expect(render(report, false)).not.toContain("持ち出し準備完了");
    expect(reads).not.toHaveBeenCalledWith(deniedFile);
    expect(transactions.mock.calls.every(([, mode]) => mode === "readonly")).toBe(true);
  });

  it("shows an empty state, not verification failure, after trashing the last live page", async () => {
    const { db, estimate } = await fixture();
    await transact(db, ["pages"], "readwrite", async tx => {
      const pages = tx.objectStore("pages");
      for (const page of await idbRequest(pages.getAll()))
        await idbRequest(pages.put({ ...page, deletedAt: 1 }));
    });
    estimate.mockResolvedValue({ usage: 90, quota: 100 });
    const html = render(await check());
    expect(html).toContain("検証対象のページがありません");
    expect(html).not.toMatch(/検証失敗|持ち出し準備完了/);
    expect(html).toContain("90%以上");
    expect(html).toContain("再検証");
  });

  it("refreshes missing, mixed corruption, and repaired results without losing either list", async () => {
    const { db, file, photo } = await fixture();
    await transact(db, ["assets"], "readwrite", tx => idbRequest(tx.objectStore("assets").delete(photo.id)));
    const missing = render(await check());
    expect(missing).toContain("未取得あり");
    expect(missing).toContain("添付：" + photo.id);
    expect(missing).not.toContain("検証失敗");
    await transact(db, ["assets"], "readwrite", tx => idbRequest(tx.objectStore("assets").put({
      ...file, blob: new Blob(["abd"], { type: file.mime }),
    })));
    const failed = render(await check());
    expect(failed).toContain("<strong>検証失敗</strong>");
    expect(failed).toContain("検証失敗一覧（1 件）");
    expect(failed).toContain("添付：" + file.id);
    expect(failed).toContain("未取得一覧（1 件）");
    expect(failed).toContain("添付：" + photo.id);
    await transact(db, ["assets"], "readwrite", async tx => {
      for (const asset of [file, photo]) await idbRequest(tx.objectStore("assets").put(asset));
    });
    expect(render(await check())).toContain("持ち出し準備完了");
  });

  it("does not inspect or list a denied relation, its descendants or its files", () => {
    const page: OfflinePage = { kind: "page", size: 1, sha256: "a".repeat(64),
      relatedPageIds: ["private"], rowIds: [], subpageIds: [], attachmentIds: [] };
    const pages = new Map([["allowed", page], ["private", { ...page, subpageIds: ["hidden"], attachmentIds: ["secret"] }]]);
    const read = vi.spyOn(pages, "get");
    const result = workspaceResult({
      enabled: true, selection: { kind: "workspace" },
      inventory: { workspaceId, readablePageIds: new Set(["allowed"]), pages, attachments: new Map() },
      local: { workspaceId, pages: new Map(), attachments: new Map() },
    })!;
    const html = render({ result: { ...result, rows: 0, databases: 0 }, quota: null });
    expect(html).toContain("ページ：allowed");
    expect(html).not.toMatch(/private|hidden|secret/);
    expect(read).not.toHaveBeenCalledWith("private");
  });

  it.each([69, 70, 89, 90, 100])("warns at 70 and holds only new large transfers at 90 (%i%%)", async usage => {
    const { estimate } = await fixture();
    estimate.mockResolvedValue({ usage, quota: 100 });
    const html = render(await check());
    expect(html.includes("容量警告")).toBe(usage >= 70);
    expect(html.includes("70%以上")).toBe(usage >= 70 && usage < 90);
    expect(html.includes("90%以上")).toBe(usage >= 90);
    expect(html.includes("新規の大容量転送は保留")).toBe(usage >= 90);
    expect(html).toContain("別媒体に退避");
    expect(html).toContain("持ち出し準備完了");
  });

  it("keeps quota and verification failures independent, and never opens a different workspace", async () => {
    const { estimate, factory, getItem } = await fixture();
    estimate.mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce({ usage: -1, quota: 100 });
    for (let attempt = 0; attempt < 2; attempt++) {
      const html = render(await check());
      expect(html).toContain("持ち出し準備完了");
      expect(html).toContain("保存容量を確認できません");
      expect(html).not.toContain("private");
    }
    const open = vi.spyOn(factory, "open");
    estimate.mockResolvedValue({ usage: 90, quota: 100 });
    getItem.mockReturnValue(JSON.stringify({ current: "folio-web-restored-" + crypto.randomUUID() }));
    const changed = render(await check());
    expect(changed).toContain("検証失敗");
    expect(changed).toContain("90%以上");
    getItem.mockReturnValue("bad selection");
    expect(selectedWorkspace()).toBeNull();
    expect(render(await check())).toContain("検証失敗");
    expect(open).not.toHaveBeenCalled();
  });
});
