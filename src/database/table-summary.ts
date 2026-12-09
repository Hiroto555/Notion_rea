import type { Property, RecordProjection } from "../shared/types";
import { formatValue, recordTitle, recordValue } from "./database-ui";
import {
  evaluateFormula,
  formatFormulaResult,
  type FormulaColumnDef,
} from "./formula-engine";

export type ColumnAggregation =
  | "none"
  | "count"
  | "filled"
  | "empty"
  | "unique"
  | "sum"
  | "avg"
  | "min"
  | "max"
  | "checked"
  | "checked_percent";

export interface AggregationOption {
  value: ColumnAggregation;
  label: string;
}

const BASE_OPTIONS: readonly AggregationOption[] = [
  { value: "none", label: "集計なし" },
  { value: "count", label: "すべてカウント" },
  { value: "filled", label: "入力済み" },
  { value: "empty", label: "空欄" },
  { value: "unique", label: "ユニーク数" },
];

const NUMBER_OPTIONS: readonly AggregationOption[] = [
  ...BASE_OPTIONS,
  { value: "sum", label: "合計" },
  { value: "avg", label: "平均" },
  { value: "min", label: "最小" },
  { value: "max", label: "最大" },
];

const CHECKBOX_OPTIONS: readonly AggregationOption[] = [
  { value: "none", label: "集計なし" },
  { value: "count", label: "すべてカウント" },
  { value: "checked", label: "チェック済み" },
  { value: "checked_percent", label: "チェック率" },
];

export function aggregationOptionsFor(
  propertyType: Property["type"],
): readonly AggregationOption[] {
  if (propertyType === "number") return NUMBER_OPTIONS;
  if (propertyType === "checkbox") return CHECKBOX_OPTIONS;
  return BASE_OPTIONS;
}

function isFilledValue(value: unknown, type: Property["type"]): boolean {
  if (type === "checkbox") return value === true;
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  return Boolean(value);
}

function formatNumber(n: number): string {
  if (Number.isInteger(n)) return n.toLocaleString("ja-JP");
  return n.toLocaleString("ja-JP", { maximumFractionDigits: 2 });
}

export function computeColumnAggregation(
  rows: readonly RecordProjection[],
  property: Property,
  aggregation: ColumnAggregation,
): string {
  if (aggregation === "none") return "";
  if (aggregation === "count") return `${rows.length} 件`;

  const values = rows.map((row) => recordValue(row, property.id));

  if (aggregation === "filled") {
    const filled = values.filter((v) => isFilledValue(v, property.type)).length;
    return `${filled} 件`;
  }
  if (aggregation === "empty") {
    const empty = values.filter((v) => !isFilledValue(v, property.type)).length;
    return `${empty} 件`;
  }
  if (aggregation === "unique") {
    const unique = new Set(
      values
        .filter((v) => isFilledValue(v, property.type))
        .map((v) => String(v)),
    );
    return `${unique.size} 種`;
  }
  if (aggregation === "checked") {
    const checked = values.filter((v) => v === true).length;
    return `${checked} 件`;
  }
  if (aggregation === "checked_percent") {
    if (rows.length === 0) return "0%";
    const checked = values.filter((v) => v === true).length;
    return `${Math.round((checked / rows.length) * 100)}%`;
  }

  const numbers = values.filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  if (numbers.length === 0) return "—";

  if (aggregation === "sum") {
    const total = numbers.reduce((acc, n) => acc + n, 0);
    return formatNumber(total);
  }
  if (aggregation === "avg") {
    const total = numbers.reduce((acc, n) => acc + n, 0);
    return formatNumber(total / numbers.length);
  }
  if (aggregation === "min") {
    return formatNumber(Math.min(...numbers));
  }
  if (aggregation === "max") {
    return formatNumber(Math.max(...numbers));
  }
  return "";
}

function escapeCsvCell(raw: string): string {
  const needsQuote = /[",\r\n]/.test(raw);
  if (!needsQuote) return raw;
  return `"${raw.replace(/"/g, '""')}"`;
}

export function buildDatabaseCsv(
  properties: readonly Property[],
  rows: readonly RecordProjection[],
  formulaColumns: readonly FormulaColumnDef[] = [],
): string {
  const header = [
    "名前",
    ...properties.map((p) => p.name),
    ...formulaColumns.map((fc) => fc.name),
  ]
    .map(escapeCsvCell)
    .join(",");
  const lines = rows.map((record) => {
    const title = recordTitle(record);
    const cells = properties.map((property) =>
      property.type === "attachment" ? "" : formatValue(property, recordValue(record, property.id)),
    );
    const formulaCells = formulaColumns.map((fc) =>
      formatFormulaResult(evaluateFormula(fc.expression, properties, record)),
    );
    return [title, ...cells, ...formulaCells].map(escapeCsvCell).join(",");
  });
  return `\uFEFF${[header, ...lines].join("\r\n")}\r\n`;
}
