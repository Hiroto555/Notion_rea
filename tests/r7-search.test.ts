import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { searchPages } from "../src/persistence/search-query";
import { SearchResults } from "../src/renderer/SearchPanel";
import { buildSnippet, searchRanges } from "../src/shared/search-snippet";
import { emptyDatabase, type Doc, type Page } from "../src/shared/types";

function textDoc(text: string): Doc {
  return {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: text ? [{ type: "text", text }] : [],
      },
    ],
  };
}

function page(overrides: Partial<Page> & Pick<Page, "id">): Page {
  return {
    parentId: null,
    title: "",
    icon: "📄",
    cover: "",
    position: 0,
    doc: textDoc(""),
    kind: "page",
    database: null,
    favorite: false,
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    deletedAt: null,
    ...overrides,
  };
}

describe("R7 ranked contextual search", () => {
  it("matches Greek final sigma across whole words and mixed graphemes", () => {
    const results = searchPages(
      [
        page({ id: "upper", title: "ΦΩΣ" }),
        page({ id: "lower", doc: textDoc("📓φως / ΦΩΣ") }),
      ],
      "φως",
    );
    expect(results.map((row) => row.searchMatch?.ranges)).toEqual([
      [{ start: 0, end: 3 }],
      [
        { start: 2, end: 5 },
        { start: 8, end: 11 },
      ],
    ]);
  });

  it.each([
    ["💻", "👩🏽‍💻", "💻用", 2],
    ["株", "㍿", "株主", 1],
    ["社", "㍿", "社会", 2],
  ] as const)(
    "ranks %s before partial grapheme matches",
    (query, partial, prefix, at) => {
      const results = searchPages(
        [
          page({ id: "partial", title: partial }),
          page({ id: "prefix", title: prefix }),
          page({ id: "exact", title: query }),
        ],
        query,
      );
      expect(results[0].title).toBe(query);
      expect(results[at].title).toBe(partial);
      expect(results[at].searchMatch?.ranges).toEqual([
        { start: 0, end: partial.length },
      ]);
    },
  );

  it.each(["ﾌｫﾘｵ", "フォリオ", "ふぉりお", "Ｆｏｌｉｏ"])(
    "ranks the same pages and renders original title, body and property spans for %s",
    (query) => {
      const pages = [
        page({
          id: "body",
          doc: textDoc("前".repeat(100) + "👩🏽‍💻ふぉりおﾌｫﾘｵ・Ｆｏｌｉｏ"),
        }),
        page({ id: "inside", title: "【フォリオ】Folio" }),
        page({ id: "prefix", title: "ﾌｫﾘｵ案" }),
        page({ id: "exact", title: "Ｆｏｌｉｏ" }),
        page({ id: "record", title: "レコード" }),
        page({ id: "deleted", title: "Folio", deletedAt: 1 }),
        page({
          id: "broken",
          documentError: "未対応",
          doc: textDoc("フォリオ"),
        }),
      ];
      const results = searchPages(
        pages,
        query,
        new Map([["record", "担当：ふぉりお"]]),
      );
      expect(results.map((result) => result.id)).toEqual([
        "exact",
        "prefix",
        "inside",
        "body",
        "record",
      ]);
      const markup = renderToStaticMarkup(
        createElement(SearchResults, {
          results,
          query,
          searchIndex: 0,
          onSelect: () => undefined,
        }),
      );
      expect(markup).toContain("<strong><mark>Ｆｏｌｉｏ</mark></strong>");
      expect(markup).toContain("<strong><mark>ﾌｫﾘｵ</mark>案</strong>");
      expect(markup).toContain("【<mark>フォリオ</mark>】<mark>Folio</mark>");
      expect(markup).toContain(
        "👩🏽‍💻<mark>ふぉりお</mark><mark>ﾌｫﾘｵ</mark>・<mark>Ｆｏｌｉｏ</mark>",
      );
      expect(markup).toContain("担当：<mark>ふぉりお</mark>");
      expect(pages.every((p) => !("searchMatch" in p))).toBe(true);
    },
  );

  it("maps literal punctuation, contractions and expanded symbols without matching synthetic ellipses", () => {
    const text = "前".repeat(100) + "ｶﾞ＋[１].*㍿・か\u3099+[1].*株式会社";
    const match = buildSnippet(text, "が+[1].*株式会社")!;
    expect(
      match.ranges.map(({ start, end }) => match.snippet.slice(start, end)),
    ).toEqual(["ｶﾞ＋[１].*㍿", "か\u3099+[1].*株式会社"]);
    const dots = buildSnippet("前".repeat(90) + "…" + "後".repeat(90), "…")!;
    expect(dots.ranges).toEqual([{ start: 31, end: 32 }]);
  });

  it("keeps clusters intact at both snippet edges and inside a highlight", () => {
    const text =
      "前".repeat(50) +
      "👨‍👩‍👧" +
      "左".repeat(28) +
      "👩🏽‍💻" +
      "右".repeat(51) +
      "🇯🇵" +
      "後".repeat(50);
    const match = buildSnippet(text, "💻")!;
    expect(match.snippet).toBe(
      "…" + "左".repeat(28) + "👩🏽‍💻" + "右".repeat(51) + "…",
    );
    expect(match.ranges).toEqual([{ start: 29, end: 36 }]);
  });

  it("shows a grapheme-safe unmarked preview for a blank input", () => {
    const query = "　 ";
    const results = searchPages(
      [page({ id: "empty", doc: textDoc("前".repeat(84) + "👩🏽‍💻") })],
      query,
    );
    const markup = renderToStaticMarkup(
      createElement(SearchResults, {
        results,
        query,
        searchIndex: 0,
        onSelect: () => undefined,
      }),
    );
    expect(markup).toContain('aria-label="すべてのページ"');
    expect(markup).toContain("<small>" + "前".repeat(84) + "</small>");
    expect(markup).not.toContain("<mark>");
  });

  it("ranks exact title, title prefix, other title, then newer body matches", () => {
    const body = page({
      id: "body",
      title: "Body result",
      doc: textDoc("a needle in the body"),
      updatedAt: 999,
    });
    const prefix = page({
      id: "prefix",
      title: "needle notes",
      updatedAt: 500,
    });
    const exact = page({ id: "exact", title: "needle", updatedAt: 1 });
    const other = page({
      id: "other",
      title: "The needle thing",
      updatedAt: 700,
    });

    const results = searchPages([body, prefix, exact, other], "needle");

    expect(results.map((result) => result.id)).toEqual([
      "exact",
      "prefix",
      "other",
      "body",
    ]);
    expect(results.map((result) => result.searchMatch?.kind)).toEqual([
      "title",
      "title",
      "title",
      "body",
    ]);
  });

  it("keeps equal ranks in the caller's original order", () => {
    const first = page({
      id: "first",
      title: "Same",
      doc: textDoc("needle"),
    });
    const second = page({
      id: "second",
      title: "Same",
      doc: textDoc("needle"),
    });

    expect(
      searchPages([first, second], "needle").map((result) => result.id),
    ).toEqual(["first", "second"]);
  });

  it("finds a one-character Japanese title substring", () => {
    const result = searchPages(
      [page({ id: "jp", title: "会議メモ", doc: textDoc("本日の議題") })],
      "議",
    )[0];

    expect(result.searchMatch?.kind).toBe("title");
    expect(result.searchMatch?.snippet).toBe("会議メモ");
    expect(result.searchMatch?.ranges).toEqual([{ start: 1, end: 2 }]);
  });

  it("builds a snippet around a match that appears late in the body", () => {
    const body =
      "前置き".repeat(120) + "秘密のキーワード" + "後書き".repeat(40);
    const result = searchPages(
      [page({ id: "late", title: "Late", doc: textDoc(body) })],
      "秘密のキーワード",
    )[0];
    const match = result.searchMatch;

    expect(match?.kind).toBe("body");
    expect(match?.snippet.startsWith("…")).toBe(true);
    expect(match?.snippet).toContain("秘密のキーワード");
    expect(
      match?.ranges.map((range) => match.snippet.slice(range.start, range.end)),
    ).toContain("秘密のキーワード");
  });

  it.each([70, 500])(
    "keeps a %i-character query fully visible and highlighted",
    (queryLength) => {
      const query = "長".repeat(queryLength);
      const text = "前置き".repeat(40) + query + "後書き".repeat(40);
      const built = buildSnippet(text, query);

      expect(built).not.toBeNull();
      const at = built!.snippet.indexOf(query);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(built!.ranges).toContainEqual({
        start: at,
        end: at + query.length,
      });
    },
  );

  it("searches normalized record values and marks them as property matches", () => {
    const record = page({ id: "record", title: "Record" });
    const values = new Map([["record", "未着手 重要な値"]]);
    const result = searchPages([record], "重要な値", values)[0];

    expect(result.searchMatch?.kind).toBe("property");
    expect(result.searchMatch?.label).toBe("プロパティ");
    expect(result.searchMatch?.snippet).toContain("重要な値");
  });

  it("searches legacy database row titles and values", () => {
    const database = {
      ...emptyDatabase(),
      rows: [
        {
          id: "legacy-row",
          title: "Legacy row",
          values: { status: "完了" },
        },
      ],
    };
    const legacy = page({
      id: "legacy",
      title: "Database",
      kind: "database",
      database,
    });

    const valueResult = searchPages([legacy], "完了")[0];
    expect(valueResult.searchMatch?.kind).toBe("property");
    expect(valueResult.searchMatch?.label).toBe("ステータス");
    expect(valueResult.searchMatch?.snippet).toContain("完了");

    const titleResult = searchPages([legacy], "Legacy row")[0];
    expect(titleResult.searchMatch?.kind).toBe("property");
    expect(titleResult.searchMatch?.label).toBe("レコード");
  });

  it("excludes deleted pages even when their titles match exactly", () => {
    const deleted = page({
      id: "deleted",
      title: "needle",
      deletedAt: 42,
    });
    const alive = page({
      id: "alive",
      title: "Other",
      doc: textDoc("needle"),
    });

    expect(
      searchPages([deleted, alive], "needle").map((result) => result.id),
    ).toEqual(["alive"]);
    expect(searchPages([deleted], "needle")).toEqual([]);
  });

  it("treats empty and whitespace-only queries as an unfiltered page list", () => {
    const first = page({ id: "first", title: "First" });
    const deleted = page({ id: "deleted", title: "Deleted", deletedAt: 1 });
    const second = page({ id: "second", title: "Second" });

    for (const query of ["", "   "]) {
      const results = searchPages([first, deleted, second], query);
      expect(results.map((result) => result.id)).toEqual(["first", "second"]);
      expect(results.every((result) => result.searchMatch === undefined)).toBe(
        true,
      );
    }
  });

  it("highlights every case-insensitive occurrence in the matched text", () => {
    const result = searchPages(
      [
        page({
          id: "case",
          title: "Case",
          doc: textDoc("First alpha then ALPHA and Alpha."),
        }),
      ],
      "alpha",
    )[0];
    const match = result.searchMatch;

    expect(match?.kind).toBe("body");
    expect(
      match?.ranges.map((range) => match.snippet.slice(range.start, range.end)),
    ).toEqual(["alpha", "ALPHA", "Alpha"]);
  });

  it("keeps highlight offsets stable for Japanese, ASCII and surrogate text", () => {
    expect(searchRanges("会議 ABC 議事録", "abc")).toEqual([
      { start: 3, end: 6 },
    ]);
    expect(searchRanges("😀ABC", "abc")).toEqual([{ start: 2, end: 5 }]);
  });

  it("always shows the unsupported-document notice alongside a match", () => {
    const result = searchPages(
      [
        page({
          id: "broken",
          title: "needle",
          documentError: "対応していない文書形式です",
        }),
      ],
      "needle",
    )[0];
    const markup = renderToStaticMarkup(
      createElement(SearchResults, {
        results: [result],
        query: "needle",
        searchIndex: 0,
        onSelect: () => undefined,
      }),
    );

    expect(result.searchMatch?.kind).toBe("title");
    expect(markup).toContain("未対応の文書（原本を保全）");
    expect(markup).toContain("タイトルに一致");
    expect(markup).toContain("<mark>needle</mark>");
  });

  it("renders highlights as escaped React text rather than HTML", () => {
    const result = searchPages(
      [page({ id: "safe", title: "<img src=x onerror=alert(1)> alpha" })],
      "alpha",
    )[0];
    const markup = renderToStaticMarkup(
      createElement(SearchResults, {
        results: [result],
        query: "alpha",
        searchIndex: 0,
        onSelect: () => undefined,
      }),
    );

    expect(markup).toContain("<mark>alpha</mark>");
    expect(markup).toContain("&lt;img");
    expect(markup).not.toContain("<img");
  });
});
