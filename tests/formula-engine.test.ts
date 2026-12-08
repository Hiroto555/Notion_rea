import { describe, expect, it } from "vitest";
import type { Property, RecordProjection } from "../src/shared/types";
import {
  evaluateFormula,
  formatFormulaResult,
} from "../src/database/formula-engine";

const properties: Property[] = [
  { id: "p_price", name: "単価", type: "number" },
  { id: "p_qty", name: "数量", type: "number" },
  { id: "p_done", name: "完了", type: "checkbox" },
  { id: "p_due", name: "期限", type: "date" },
  { id: "p_status", name: "状態", type: "select", options: ["進行中", "完了"] },
];

const record: RecordProjection = {
  pageId: "rec-1",
  databasePageId: "db-1",
  revision: 1,
  title: "Folio リリース",
  icon: "🚀",
  deletedAt: null,
  values: {
    p_price: 1200,
    p_qty: 3,
    p_done: true,
    p_due: "2026-12-20",
    p_status: "進行中",
  },
};

describe("database formula-engine", () => {
  it("evaluates arithmetic, prop() references, and parentheses", () => {
    const res = evaluateFormula('prop("単価") * prop("数量") * 1.1', properties, record);
    expect(res).toEqual({ ok: true, value: 3960.0000000000005 });
    expect(formatFormulaResult(res)).toBe("3,960");
  });

  it("evaluates if(), comparisons, logical operators, and string helpers", () => {
    expect(
      evaluateFormula(
        'if(prop("完了") && prop("単価") >= 1000, concat(prop("名前"), " [OK]"), "NG")',
        properties,
        record,
      ),
    ).toEqual({ ok: true, value: "Folio リリース [OK]" });

    expect(
      evaluateFormula('contains(prop("名前"), "Folio")', properties, record),
    ).toEqual({ ok: true, value: true });

    expect(
      evaluateFormula('round(prop("単価") / 7, 2)', properties, record),
    ).toEqual({ ok: true, value: 171.43 });
  });

  it("computes daysBetween and handles division by zero & syntax errors safely", () => {
    expect(
      evaluateFormula('daysBetween(prop("期限"), "2026-12-10")', properties, record),
    ).toEqual({ ok: true, value: 10 });

    expect(evaluateFormula("10 / 0", properties, record)).toEqual({
      ok: true,
      value: null,
    });

    const bad = evaluateFormula('unknownFn("x")', properties, record);
    expect(bad.ok).toBe(false);
    expect(formatFormulaResult(bad)).toContain("#ERR:");
  });
});
