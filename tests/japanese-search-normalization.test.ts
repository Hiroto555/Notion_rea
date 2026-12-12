import { describe, expect, it } from "vitest";
import {
  createJapaneseSearchIndex,
  type JapaneseSearchHit,
  type JapaneseSearchSource,
} from "../src/search/japanese-search";

function highlights({ text, ranges }: JapaneseSearchHit): string[] {
  return ranges.map(({ start, end }) => text.slice(start, end));
}

function page(text: string) {
  return createJapaneseSearchIndex([{ kind: "page", id: "p", text }]);
}

const spellings = ["ﾌｫﾘｵ", "フォリオ", "ふぉりお", "Ｆｏｌｉｏ", "fOLIo"];

describe("Japanese search index", () => {
  it("finds the same projects, pages and row fields without rewriting their text", () => {
    const sources: JapaneseSearchSource[] = [
      { kind: "project", id: "a", text: "案件：ﾌｫﾘｵ" },
      { kind: "page", id: "b", field: "title", text: "フォリオの仕様" },
      { kind: "page", id: "b", field: "body", text: "📎ふぉりお" },
      { kind: "row", id: "c", field: "顧客", text: "【Ｆｏｌｉｏ】" },
      { kind: "row", id: "d", field: "備考", text: "fOLIo" },
      { kind: "row", id: "e", field: "備考", text: "フオリオ" },
    ];
    const index = createJapaneseSearchIndex(sources);
    for (const query of spellings) {
      const hits = index.search(query);
      expect(hits.map(({ ranges, ...source }) => source)).toEqual(
        sources.slice(0, 5),
      );
      expect(hits.flatMap(highlights)).toEqual(spellings);
    }
  });

  it("matches mixed aliases in literal phrases, preserving partial and adjacent hits", () => {
    const index = page(
      "Ｆｏｌｉｏﾌｫﾘｵ＋A.*[１] / ふぉりおFolio+A.*[1] / Folio+Axx1",
    );
    const phrase = "Folioふぉりお+a.*[1]";
    const matches = ["Ｆｏｌｉｏﾌｫﾘｵ＋A.*[１]", "ふぉりおFolio+A.*[1]"];
    expect(index.search(phrase).flatMap(highlights)).toEqual(matches);
    expect(index.search(" / folioフォリオ").flatMap(highlights)).toEqual([
      "/ ふぉりおFolio",
    ]);
    expect(index.search("リオ").flatMap(highlights)).toEqual(["ﾘｵ", "りお"]);
    expect(index.search("ＦＯＬ").flatMap(highlights)).toEqual([
      "Ｆｏｌ",
      "Fol",
      "Fol",
    ]);
    expect(index.search("folio").flatMap(highlights)).toEqual([
      "Ｆｏｌｉｏ",
      "ﾌｫﾘｵ",
      "ふぉりお",
      "Folio",
      "Folio",
    ]);
  });

  it.each([
    ["ガ", "ｶﾞ", "か\u3099", "カ゛", "が"],
    ["パ", "ﾊﾟ", "は\u309a", "ハ゜", "ぱ"],
    ["ヴ", "ｳﾞ", "う\u3099", "う゛", "ゔ"],
    ["ヷ", "ﾜﾞ", "わ\u3099", "ワ゛"],
  ])(
    "maps each representation of %s back to the complete original syllable",
    (...forms) => {
      const index = page(["は", ...forms, "バ", "か"].join("・"));
      for (const query of forms) {
        expect(index.search(query).flatMap(highlights)).toEqual(forms);
      }
    },
  );

  it("keeps UTF-16 boundaries through expansions, contractions and emoji clusters", () => {
    const index = page("ｶﾞ👩🏽‍💻Cafe\u0301㍿İﬃ㌔：🇯🇵後");
    expect(index.search("が")[0].ranges).toEqual([{ start: 0, end: 2 }]);
    expect(index.search("💻")[0].ranges).toEqual([{ start: 2, end: 9 }]);
    expect(index.search("CAFÉ株").flatMap(highlights)).toEqual([
      "Cafe\u0301㍿",
    ]);
    expect(index.search("会社").flatMap(highlights)).toEqual(["㍿"]);
    expect(index.search("i").flatMap(highlights)).toEqual(["İ", "ﬃ"]);
    expect(index.search("f").flatMap(highlights)).toEqual(["f", "ﬃ"]);
    expect(index.search("ろ:🇯🇵後").flatMap(highlights)).toEqual(["㌔：🇯🇵後"]);
    expect(index.search("後")[0].ranges).toEqual([{ start: 23, end: 24 }]);
  });

  it("finds late and repeated matches in a long document", () => {
    const prefix = "前文".repeat(50_000) + "ﾊﾟ㌔📖";
    const index = page(prefix + "か\u3099く\nガク");
    const start = prefix.length;
    expect(index.search("ｶﾞｸ")[0].ranges).toEqual([
      { start, end: start + 3 },
      { start: start + 4, end: start + 6 },
    ]);
  });

  it("isolates snapshots and fields and ignores blank queries", () => {
    const source: JapaneseSearchSource = {
      kind: "row",
      id: "1",
      field: "a",
      text: "ＦＯ",
    };
    const fields = [{ ...source }, { ...source, field: "b", text: "lio" }];
    const index = createJapaneseSearchIndex(fields);
    fields[0].text = "変更";
    expect(index.search("")).toEqual([]);
    expect(index.search(" \t　")).toEqual([]);
    expect(index.search("Folio")).toEqual([]);
    expect(index.search("　fo ")[0]).toEqual({
      ...source,
      ranges: [{ start: 0, end: 2 }],
    });
    expect(createJapaneseSearchIndex(fields).search("fo")).toEqual([]);
  });

  it("benchmarks repeated queries over 10,000 pre-indexed fields", () => {
    const sources = Array.from(
      { length: 10_000 },
      (_, i): JapaneseSearchSource => ({
        kind: "row",
        id: String(i),
        text: `案件${i}・${i % 100 ? "他社" : spellings[(i / 100) % spellings.length]}・見積ﾃﾞｰﾀ更新`,
      }),
    );
    const start = performance.now();
    const index = createJapaneseSearchIndex(sources);
    const buildMs = performance.now() - start;
    const samples: number[] = [];
    for (let i = 0; i < 20; i++) {
      const query = spellings[i % spellings.length];
      const before = performance.now();
      const hits = index.search(query);
      samples.push(performance.now() - before);
      expect(hits).toHaveLength(100);
      expect(hits.at(-1)?.id).toBe("9900");
      expect(highlights(hits[0])).toEqual([spellings[0]]);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
    console.info(
      `10,000 fields: build ${buildMs.toFixed(1)} ms, search p95 ${p95.toFixed(2)} ms`,
    );
    expect(p95).toBeLessThan(100);
  });
});
