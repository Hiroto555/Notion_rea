import { describe, expect, it } from "vitest";
import { previewNotionImport, type NotionEntry } from "../src/import/notion-preview";

function preview(...entries: NotionEntry[]) {
  return previewNotionImport(entries, { enabled: true })!;
}

describe("Notion export dry run", () => {
  it("is off by default and builds a fresh empty root on every opt-in", () => {
    const entries = [{ path: "空/", directory: true }] as const;
    expect(previewNotionImport(entries)).toBeNull();
    expect(previewNotionImport(entries, { enabled: false })).toBeNull();
    expect(preview(...entries).workspace.folders).toEqual(["空"]);
    expect(preview()).toMatchObject({
      counts: { folders: 0, pages: 0, links: 0, tables: 0, csvRows: 0, attachments: 0 },
      issues: [],
      sources: [],
    });
  });

  it("stages Notion hierarchy, GFM tables, headings, image references and CSV without following cycles", () => {
    const root = "親 " + "a".repeat(32);
    const subpage = "子 " + "b".repeat(32);
    const child = root + "/" + subpage + ".md";
    const page = root + ".md";
    const content = [
      "# 日本語の親",
      "",
      "## 資料",
      "",
      "| 見出し | 値 |",
      "| --- | --- |",
      "| a\\|b | [子](" + encodeURI(child) + "#節) |",
      "",
      "[一覧](表.csv) [Web](https://example.org) [資料](資料.pdf)",
      "",
      "![図][img]",
      "",
      "[img]: <画像/テスト 1.png>",
    ].join("\r\n");
    const result = preview(
      { path: page, content },
      { path: child, content: "[親](../" + encodeURIComponent(page) + ") [自分](#節)" },
      { path: "表.csv", content: "名前,状態\n案件,未完了\n企画,完了\n" },
      { path: "資料.pdf", content: Uint8Array.of(1, 2) },
      { path: "画像/テスト 1.png", content: Uint8Array.of(3) },
      { path: "画像/未参照.jpg", content: Uint8Array.of(4) },
    );
    expect(result.counts).toEqual({
      folders: 2,
      pages: 2,
      links: 6,
      tables: 1,
      csvRows: 2,
      attachments: 3,
    });
    expect(result.workspace.folders).toEqual([root, "画像"]);
    const [parent, nested] = result.workspace.pages;
    expect(parent.title).toBe("日本語の親");
    expect(parent.markdown).toBe(content);
    expect(parent.headings).toEqual([
      { level: 1, text: "日本語の親" },
      { level: 2, text: "資料" },
    ]);
    expect(parent.tables[0].header).toEqual(["見出し", "値"]);
    expect(parent.tables[0].rows[0][0]).toBe("a|b");
    expect(parent.references.map((ref) => ref.target)).toEqual([
      { kind: "page", path: child },
      { kind: "database", path: "表.csv" },
      { kind: "external" },
      { kind: "attachment", path: "資料.pdf" },
      { kind: "attachment", path: "画像/テスト 1.png" },
    ]);
    expect(nested.title).toBe("子");
    expect(nested.references.map((ref) => ref.target)).toEqual([
      { kind: "page", path: page },
      { kind: "page", path: child },
    ]);
    expect(result.issues.map((issue) => issue.code)).toEqual([
      "formula-not-exported",
      "relation-not-exported",
      "rollup-not-exported",
    ]);
  });

  it("keeps uploaded CSV and Markdown attachments opaque even when linked", () => {
    const result = preview(
      { path: "ページ.md", content: "[元データ](元.csv) [説明](説明.md)" },
      { path: "元.csv", content: Uint8Array.of(255), attachment: true },
      { path: "説明.md", content: "[別](別.md)", attachment: true },
    );
    expect(result.issues).toEqual([]);
    expect(result.counts).toMatchObject({ pages: 1, attachments: 2, links: 2, csvRows: 0 });
    expect(result.workspace.pages[0].references.map((ref) => ref.target)).toEqual([
      { kind: "attachment", path: "元.csv" },
      { kind: "attachment", path: "説明.md" },
    ]);
  });

  it("does not count missing, malformed or external images, HTML or code examples as reproduced", () => {
    const path = "階層/メモ.md";
    const content = [
      "![図](欠損.png) [PDF](no.pdf) [別](no.md)",
      "![外](https://example.org/x.jpg) ![誤](メモ.md)",
      "[外](%2e%2e/%2e%2e/out.md) [壊](%XY) [URI](file:///example)",
      "",
      "<div>raw</div>",
      "",
      "~~~",
      "# 見出しではない",
      "[code](no.md)",
      "~~~",
      "",
      "\x60![code](missing.png)\x60",
    ].join("\n");
    const result = preview({ path, content });
    expect(result.counts).toMatchObject({ links: 0, attachments: 0 });
    expect(result.workspace.pages[0].headings).toEqual([]);
    expect(result.workspace.pages[0].references).toHaveLength(8);
    expect(result.issues.map((issue) => issue.code)).toEqual([
      "unsupported-html",
      "missing-attachment",
      "missing-attachment",
      "missing-target",
      "external-attachment",
      "missing-attachment",
      "invalid-reference",
      "invalid-reference",
      "invalid-reference",
    ]);
    expect(result.issues[1]).toEqual({ path, code: "missing-attachment", value: "欠損.png" });
    expect(result.sources).toMatchObject([{ path, content }]);
  });

  it("normalizes Windows separators and decomposed filenames, decoding only the URL once", () => {
    const name = "データ #100%+%20.png";
    const href = encodeURIComponent(name);
    const original = Buffer.from([0, 255, 3]);
    const entries = [
      { path: "親\\メモ.MD", content: "![添付](./" + href + "?x=1#表示) ![再掲](" + href + ")" },
      { path: "親\\" + name.normalize("NFD"), content: original },
    ];
    const result = preview(...entries);
    expect(result.issues).toEqual([]);
    expect(result.counts.attachments).toBe(1);
    expect(result.workspace.pages[0].references.map((ref) => ref.target?.kind)).toEqual([
      "attachment",
      "attachment",
    ]);
    expect(result.sources[1].path).toBe(entries[1].path);
    original.fill(42);
    expect(result.workspace.attachments[0]).toEqual({
      path: "親/" + name,
      content: Uint8Array.of(0, 255, 3),
    });
  });

  it("retains rejected paths and ambiguous originals without overwriting or linking them", () => {
    const result = preview(
      { path: "/abs", content: "x" },
      { path: "..\\file", content: "x" },
      { path: "C:\\file", content: "x" },
      { path: "a//b", content: "x" },
      { path: "ガ.md", content: "1" },
      { path: "カ\u3099.md", content: "2" },
      { path: "資料", content: "3" },
      { path: "資料/a.md", content: "[参照](../ガ.md)" },
    );
    expect(result.workspace.folders).toEqual(["資料"]);
    expect(result.counts).toMatchObject({ pages: 1, attachments: 0, links: 0 });
    expect(result.sources).toHaveLength(8);
    expect(result.issues.map((issue) => issue.code)).toEqual([
      "invalid-path",
      "invalid-path",
      "invalid-path",
      "invalid-path",
      "path-conflict",
      "path-conflict",
      "missing-target",
    ]);
  });

  it("accepts Unicode BOMs and explicit Shift JIS, keeping undecodable bytes out of counts", () => {
    const broken = Uint8Array.of(0xe3, 0x81);
    const result = preview(
      { path: "日本.MARKDOWN", content: new TextEncoder().encode("\uFEFF# 日本") },
      { path: "一覧.CSV", content: Buffer.from("\uFEFF名前\r\n値", "utf16le") },
      { path: "別.md", content: Buffer.from("\uFEFF# 文字", "utf16le").swap16() },
      {
        path: "古い.md",
        content: Uint8Array.of(35, 32, 0x93, 0xfa, 0x96, 0x7b),
        encoding: "shift_jis",
      },
      { path: "壊れた.md", content: broken },
      { path: "不明.csv", content: Uint8Array.of(1), encoding: "unknown" },
      { path: "参照.md", content: "[壊](壊れた.md)" },
    );
    expect(result.counts).toMatchObject({ pages: 4, csvRows: 1, links: 0 });
    expect(result.workspace.pages.map((page) => page.title)).toEqual([
      "日本",
      "文字",
      "日本",
      "参照",
    ]);
    expect(result.workspace.databases[0].rows).toEqual([["値"]]);
    expect(
      result.issues.filter((issue) => issue.code === "invalid-encoding").map((issue) => issue.path),
    ).toEqual(["壊れた.md", "不明.csv"]);
    broken.fill(0);
    expect(result.sources[4]).toMatchObject({ content: Uint8Array.of(0xe3, 0x81) });
  });

  it("requires an encoding for BOM-less UTF-16, and lets a BOM override the hint", () => {
    const bytes = Buffer.from("# ASCII", "utf16le");
    const result = preview(
      { path: "bad.md", content: bytes },
      { path: "ok.md", content: bytes, encoding: "utf-16le" },
      { path: "bom.md", content: Buffer.from("\uFEFF# 漢字"), encoding: "shift_jis" },
    );
    expect(result.issues).toEqual([{ path: "bad.md", code: "invalid-encoding" }]);
    expect(result.workspace.pages.map((page) => page.title)).toEqual(["ASCII", "漢字"]);
  });

  it("counts empty single-field records without inventing a row after the final newline", () => {
    const result = preview({ path: "列.csv", content: '名前\r\n\r\n値\n\n""\r' });
    expect(result.workspace.databases[0].rows).toEqual([[""], ["値"], [""], [""]]);
    expect(result.counts.csvRows).toBe(4);
  });

  it("does not infer missing definitions or unsupported types from ordinary column names", () => {
    const result = preview({
      path: "値.csv",
      content: "Relation,数式,合計 (Formula),値 [円],People\nA,B,C,D,E",
    });
    expect(result.issues).toEqual([
      { path: "値.csv", code: "formula-not-exported" },
      { path: "値.csv", code: "relation-not-exported" },
      { path: "値.csv", code: "rollup-not-exported" },
    ]);
    expect(result.workspace.databases[0].columns.every((col) => !col.sourceType)).toBe(true);
  });

  it("preserves CSV values and positions even for duplicate, blank, unknown and live properties", () => {
    const content =
      "\uFEFF名前,合計 (Formula),関連,集計（ロールアップ）,名前,,値 [未知],担当\r\n" +
      '"A, ""例""",0012,"A, B",=SUM(A1), 同名 ,false,"複数\r\n行",鈴木\r\n' +
      "短い,不明\r\n長い,,,,,,,,余分\r\n,,,,,,,\r\n";
    const result = preview({
      path: "表.csv",
      content,
      columnTypes: [
        "title",
        "formula",
        "relation",
        "ロールアップ",
        undefined,
        undefined,
        "未知",
        "people",
      ],
    });
    expect(result.counts.csvRows).toBe(4);
    const db = result.workspace.databases[0];
    expect(db.columns[6]).toEqual({ name: "値 [未知]", sourceType: "未知" });
    expect(db.rows).toEqual([
      ['A, "例"', "0012", "A, B", "=SUM(A1)", " 同名 ", "false", "複数\r\n行", "鈴木"],
      ["短い", "不明"],
      ["長い", "", "", "", "", "", "", "", "余分"],
      Array(8).fill(""),
    ]);
    expect(result.issues.map(({ code, column, row }) => [code, column ?? row])).toEqual([
      ["formula-not-exported", 2],
      ["relation-not-exported", 3],
      ["rollup-not-exported", 4],
      ["unsupported-column", 5],
      ["unsupported-column", 6],
      ["unsupported-column", 7],
      ["unsupported-column", 8],
      ["row-width", 3],
      ["row-width", 4],
    ]);
  });

  it.each(["", 'A,B\n"unclosed', 'A\n"end"extra', 'A\nraw"quote'])(
    "retains malformed CSV %j without staging invented rows",
    (content) => {
      const result = preview({ path: "a.csv", content }, { path: "b.csv", content: '列\n""\n' });
      expect(result.issues[0]).toEqual({ path: "a.csv", code: "invalid-csv" });
      expect(result.sources[0]).toMatchObject({ content });
      expect(result.workspace.databases).toHaveLength(1);
      expect(result.workspace.databases[0].rows).toEqual([[""]]);
    },
  );
});
