import { describe, expect, it } from "vitest";
import type { Property } from "../src/shared/types";
import { mapCsvToRecords, parseCsvTable, toRecordPatch } from "../src/database/csv-import";

const properties: Property[] = [
  { id: "p_num", name: "金額", type: "number" },
  { id: "p_chk", name: "完了", type: "checkbox" },
  { id: "p_sel", name: "状態", type: "select", options: ["進行中", "完了"] },
  { id: "p_date", name: "期限", type: "date" },
];

describe("database csv-import", () => {
  it("parses UTF-8 BOM, quoted commas, escaped quotes, and embedded newlines", () => {
    const csv = '\uFEFF名前,金額,完了,状態,期限\r\n"設計, レビュー","1,200",☑,完了,2026-12-15\r\n"実装 ""A""\n詳細",2500,false,進行中,2026-12-20\r\n';
    const table = parseCsvTable(csv);
    expect(table).toHaveLength(3);
    expect(table[1][0]).toBe("設計, レビュー");
    expect(table[2][0]).toBe('実装 "A"\n詳細');
  });

  it("maps columns to matching properties with type coercion", () => {
    const csv = '名前,金額,完了,状態,期限\n"タスクA","1,500",true,進行中,2026-12-31\n"タスクB",abc,☐,不正な選択肢,not-a-date\n';
    const records = mapCsvToRecords(csv, properties);
    expect(records).toHaveLength(2);
    expect(toRecordPatch(records[0])).toEqual({
      title: "タスクA",
      values: {
        p_num: 1500,
        p_chk: true,
        p_sel: "進行中",
        p_date: "2026-12-31",
      },
    });
    expect(toRecordPatch(records[1])).toEqual({
      title: "タスクB",
      values: {
        p_chk: false,
      },
    });
  });
});
