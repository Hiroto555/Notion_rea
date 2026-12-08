import { describe, expect, it } from "vitest";
import type { Property, RecordProjection } from "../src/shared/types";
import {
  aggregationOptionsFor,
  buildDatabaseCsv,
  computeColumnAggregation,
} from "../src/database/table-summary";

const numberProp: Property = { id: "p_num", name: "金額", type: "number" };
const checkProp: Property = { id: "p_chk", name: "完了", type: "checkbox" };
const selectProp: Property = {
  id: "p_sel",
  name: "状態",
  type: "select",
  options: ["進行中", "完了"],
};

function makeRecord(
  id: string,
  title: string,
  values: Record<string, string | number | boolean>,
): RecordProjection {
  return {
    pageId: id,
    databasePageId: "db-1",
    revision: 1,
    title,
    icon: "📄",
    deletedAt: null,
    values,
  };
}

const sampleRows: RecordProjection[] = [
  makeRecord("r1", "設計, レビュー", { p_num: 1000, p_chk: true, p_sel: "完了" }),
  makeRecord("r2", '実装 "A"', { p_num: 2500, p_chk: false, p_sel: "進行中" }),
  makeRecord("r3", "リリース", { p_chk: true, p_sel: "進行中" }),
];

describe("database table-summary", () => {
  it("exposes appropriate aggregation options per property type", () => {
    expect(aggregationOptionsFor("number").map((o) => o.value)).toContain("sum");
    expect(aggregationOptionsFor("number").map((o) => o.value)).toContain("avg");
    expect(aggregationOptionsFor("checkbox").map((o) => o.value)).toContain("checked_percent");
    expect(aggregationOptionsFor("text").map((o) => o.value)).not.toContain("sum");
  });

  it("computes numeric, checkbox, and general column aggregations", () => {
    expect(computeColumnAggregation(sampleRows, numberProp, "none")).toBe("");
    expect(computeColumnAggregation(sampleRows, numberProp, "count")).toBe("3 件");
    expect(computeColumnAggregation(sampleRows, numberProp, "filled")).toBe("2 件");
    expect(computeColumnAggregation(sampleRows, numberProp, "empty")).toBe("1 件");
    expect(computeColumnAggregation(sampleRows, numberProp, "sum")).toBe("3,500");
    expect(computeColumnAggregation(sampleRows, numberProp, "avg")).toBe("1,750");
    expect(computeColumnAggregation(sampleRows, numberProp, "min")).toBe("1,000");
    expect(computeColumnAggregation(sampleRows, numberProp, "max")).toBe("2,500");
    expect(computeColumnAggregation(sampleRows, checkProp, "checked")).toBe("2 件");
    expect(computeColumnAggregation(sampleRows, checkProp, "checked_percent")).toBe("67%");
    expect(computeColumnAggregation(sampleRows, selectProp, "unique")).toBe("2 種");
  });

  it("exports UTF-8 BOM CSV with RFC 4180 escaping", () => {
    const csv = buildDatabaseCsv([numberProp, checkProp, selectProp], sampleRows);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    const lines = csv.slice(1).trim().split("\r\n");
    expect(lines[0]).toBe("名前,金額,完了,状態");
    expect(lines[1]).toBe('"設計, レビュー",1000,☑,完了');
    expect(lines[2]).toBe('"実装 ""A""",2500,☐,進行中');
    expect(lines[3]).toBe("リリース,,☑,進行中");

    const csvWithFormula = buildDatabaseCsv(
      [numberProp, checkProp, selectProp],
      sampleRows,
      [{ id: "fx1", name: "税込", expression: 'round(prop("金額") * 1.1)' }],
    );
    const fLines = csvWithFormula.slice(1).trim().split("\r\n");
    expect(fLines[0]).toBe("名前,金額,完了,状態,税込");
    expect(fLines[1]).toBe('"設計, レビュー",1000,☑,完了,"1,100"');
  });
});
