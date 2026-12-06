import { describe, expect, it } from "vitest";
import type { Property, RecordProjection } from "../src/shared/types";
import { suggestFormulaPresets } from "../src/database/formula-presets";
import { evaluateFormula } from "../src/database/formula-engine";
import {
  filterRecordsByKeyword,
  toggleSelectAllRows,
  toggleSelectedRow,
} from "../src/database/quick-filters";

const props: Property[] = [
  { id: "p_price", name: "単価", type: "number" },
  { id: "p_qty", name: "数量", type: "number" },
  { id: "p_due", name: "期限", type: "date" },
  { id: "p_done", name: "完了", type: "checkbox" },
];

const rows: RecordProjection[] = [
  {
    pageId: "r1",
    databasePageId: "db1",
    title: "API 設計",
    icon: "📄",
    revision: 1,
    deletedAt: null,
    values: { p_price: 1000, p_qty: 3, p_due: "2026-12-31", p_done: true },
  },
  {
    pageId: "r2",
    databasePageId: "db1",
    title: "UI 実装",
    icon: "📄",
    revision: 1,
    deletedAt: null,
    values: { p_price: 500, p_qty: 2, p_due: "2026-12-10", p_done: false },
  },
];

describe("Wave 7: DB formula presets, quick keyword filter & bulk selection", () => {
  it("suggests contextual formula presets that evaluate cleanly", () => {
    const presets = suggestFormulaPresets(props);
    expect(presets.map((p) => p.id)).toContain("num-product");
    expect(presets.map((p) => p.id)).toContain("num-tax");
    expect(presets.map((p) => p.id)).toContain("date-remaining");
    expect(presets.map((p) => p.id)).toContain("check-status");

    const prod = presets.find((p) => p.id === "num-product")!;
    const evalRes = evaluateFormula(prod.expression, props, rows[0]);
    expect(evalRes).toEqual({ ok: true, value: 3000 });
  });

  it("filters database rows across title and property values", () => {
    expect(filterRecordsByKeyword(rows, props, "").length).toBe(2);
    expect(filterRecordsByKeyword(rows, props, "api").map((r) => r.pageId)).toEqual(["r1"]);
    expect(filterRecordsByKeyword(rows, props, "500 ui").map((r) => r.pageId)).toEqual(["r2"]);
    expect(filterRecordsByKeyword(rows, props, "完了").map((r) => r.pageId)).toEqual(["r1"]);
  });

  it("toggles individual and select-all row selections", () => {
    let sel = new Set<string>();
    sel = toggleSelectedRow(sel, "r1");
    expect([...sel]).toEqual(["r1"]);
    sel = toggleSelectAllRows(sel, ["r1", "r2"]);
    expect([...sel].sort()).toEqual(["r1", "r2"]);
    sel = toggleSelectAllRows(sel, ["r1", "r2"]);
    expect(sel.size).toBe(0);
  });
});
