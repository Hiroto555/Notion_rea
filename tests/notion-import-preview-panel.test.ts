import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FILE_MAX_BYTES } from "../src/shared/limits";
import {
  NotionImportPreviewButton,
  NotionImportReport,
  previewNotionFiles,
  previewWithAttachment,
} from "../src/renderer/NotionImportPreviewPanel";

function exported(path: string, content: BlobPart) {
  const file = new File([content], path.split("/").at(-1)!);
  return Object.defineProperty(file, "webkitRelativePath", { value: "Export/" + path });
}

describe("Notion import preview UI", () => {
  it("is opt-in and starts each selection at the export root", async () => {
    const closed = renderToStaticMarkup(createElement(NotionImportPreviewButton));
    expect(closed).toContain("Notion を試し取り込み");
    expect(closed).not.toContain("<input");
    const preview = (await previewNotionFiles([
      exported("親.md", "# 親\n\n| 表 |\n| --- |\n| [子](親/子.md) |\n"),
      exported("親/子.md", "[一覧](../一覧.csv) ![図](図.png) ![不足](なし.png)"),
      exported("親/図.png", Uint8Array.of(255, 0, 3)),
      exported("一覧.csv", "名前,名前,\nA,001,未対応\nB,false,=SUM(A1)\nC,余白 "),
    ]))!;
    expect(preview.workspace.databases[0].rows).toEqual([
      ["A", "001", "未対応"],
      ["B", "false", "=SUM(A1)"],
      ["C", "余白 "],
    ]);
    expect(preview.workspace.attachments[0]).toEqual({
      path: "親/図.png",
      content: Uint8Array.of(255, 0, 3),
    });
    const html = renderToStaticMarkup(createElement(NotionImportReport, { preview }));
    const text = html.replace(/<[^>]+>/g, "");
    expect(text).toContain("フォルダ1ページ2リンク2表1CSV 行3添付1");
    expect(text).toContain("未再現項目（7 件）");
    for (const label of ["数式", "リレーション", "ロールアップ"]) expect(text).toContain(label);
    expect(text).toContain("欠損添付親/子.md 「なし.png」");
    expect(text).toContain("未対応列一覧.csv ・ 2 列目 「名前」");
    expect(text).toContain("未対応列一覧.csv ・ 3 列目 「」");
    expect(text).toContain("一覧.csv ・ 4 行目");

    const next = (await previewNotionFiles([new File(["# 別"], "別.MARKDOWN")]))!;
    expect(next.counts).toEqual({
      folders: 0,
      pages: 1,
      links: 0,
      tables: 0,
      csvRows: 0,
      attachments: 0,
    });
    expect(renderToStaticMarkup(createElement(NotionImportReport, { preview: next }))).toContain(
      "未再現項目はありません",
    );
  });

  it("can treat uploaded Markdown and CSV as attachments without guessing or losing bytes", async () => {
    const initial = (await previewNotionFiles([
      exported("親.md", "[資料](資料.csv) [説明](説明.md)"),
      exported("資料.csv", Uint8Array.of(255)),
      exported("説明.md", "![図](添付内.png)"),
    ]))!;
    expect(initial.counts).toMatchObject({ attachments: 0, links: 1, pages: 2 });
    const csv = previewWithAttachment(initial, initial.sources[1], true)!;
    const both = previewWithAttachment(csv, csv.sources[2], true)!;
    expect(both.counts).toMatchObject({ attachments: 2, links: 2, pages: 1, csvRows: 0 });
    expect(both.issues).toEqual([]);
    expect(both.workspace.attachments[0].content).toEqual(Uint8Array.of(255));
    const reverted = previewWithAttachment(both, both.sources[2], false)!;
    expect(reverted.workspace).toEqual(csv.workspace);
    expect(reverted.issues).toEqual(csv.issues);
  });

  it("keeps original bytes even for rejected files and never renders untrusted markup", async () => {
    const files = [
      new File([Uint8Array.of(255)], "不明.md"),
      new File(['a\n"未完了'], "壊れ.csv"),
      new File(["<img src='https://example.org'>"], "<原本>.md"),
      new File(["one"], "同名.md"),
      new File(["two"], "同名.md"),
      new File(['{"未知":false}'], "backup.json"),
      new File([Buffer.from("\uFEFF名前\n値", "utf16le")], "日本.CSV"),
    ];
    const preview = (await previewNotionFiles(files))!;
    expect(preview.sources).toMatchObject(
      await Promise.all(
        files.map(async (file) => ({
          path: file.name,
          content: new Uint8Array(await file.arrayBuffer()),
        })),
      ),
    );
    expect(preview.workspace.databases[0].rows).toEqual([["値"]]);
    expect(preview.workspace.attachments.map((file) => file.path)).toEqual(["backup.json"]);
    const html = renderToStaticMarkup(createElement(NotionImportReport, { preview }));
    expect(html).toContain("読み取れない文字コード");
    expect(html).toContain("CSV の形式エラー");
    expect(html).toContain("パスの重複・競合");
    expect(html).toContain("&lt;原本&gt;.md");
    expect(html).toContain("&lt;img");
    expect(html).not.toContain("<img");
  });

  it("never reports partial success for read errors, cancellation or an oversize selection", async () => {
    await expect(previewNotionFiles([new File([], "Export.ZIP")])).rejects.toThrow("ZIP を展開");
    const file = new File(["# OK"], "OK.md");
    const bad = new File([], "失敗.md");
    const read = vi.spyOn(bad, "arrayBuffer").mockRejectedValue(new Error("read error"));
    await expect(previewNotionFiles([file, bad])).rejects.toThrow("失敗.md");
    read.mockClear();
    const abort = new AbortController();
    const pending = previewNotionFiles([file, bad], abort.signal);
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    Object.defineProperty(bad, "size", { value: FILE_MAX_BYTES });
    await expect(previewNotionFiles([bad, file])).rejects.toThrow("MB");
    expect(read).not.toHaveBeenCalled();
  });
});
