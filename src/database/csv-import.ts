import type { FilterValue, Property, RecordPatch } from "../shared/types";

export interface ParsedCsvRecord {
  title: string;
  values: Record<string, FilterValue>;
}

/**
 * Full RFC 4180 CSV parser supporting UTF-8 BOM, quoted fields, escaped quotes,
 * embedded commas, and embedded CRLF/LF newlines.
 */
export function parseCsvTable(raw: string): string[][] {
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      cell += ch;
      i++;
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === ",") {
      row.push(cell);
      cell = "";
      i++;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((c) => c.trim().length > 0)) rows.push(row);
      row = [];
      cell = "";
      i++;
      continue;
    }
    cell += ch;
    i++;
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((c) => c.trim().length > 0)) rows.push(row);
  }

  return rows;
}

function coercePropertyValue(
  property: Property,
  raw: string,
): string | number | boolean | null {
  const trimmed = raw.trim();
  if (property.type === "checkbox") {
    const lower = trimmed.toLowerCase();
    return (
      lower === "true" ||
      lower === "1" ||
      lower === "yes" ||
      lower === "y" ||
      trimmed === "☑" ||
      trimmed === "済" ||
      trimmed === "完了"
    );
  }
  if (!trimmed) return null;
  if (property.type === "number") {
    const normalized = trimmed.replace(/,/g, "");
    const num = Number(normalized);
    return Number.isFinite(num) ? num : null;
  }
  if (property.type === "date") {
    return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : null;
  }
  if (property.type === "select") {
    if (!property.options?.length || property.options.includes(trimmed)) {
      return trimmed;
    }
    return null;
  }
  return trimmed;
}

const TITLE_HEADER_NAMES = new Set(["名前", "タイトル", "title", "name"]);

export function mapCsvToRecords(
  rawCsv: string,
  properties: readonly Property[],
  maxRows = 500,
): ParsedCsvRecord[] {
  const table = parseCsvTable(rawCsv);
  if (table.length < 2) return [];

  const headers = table[0].map((h) => h.trim());
  const titleIndex = headers.findIndex((h) =>
    TITLE_HEADER_NAMES.has(h.toLowerCase()) || TITLE_HEADER_NAMES.has(h),
  );
  const resolvedTitleIndex = titleIndex >= 0 ? titleIndex : 0;

  const propByColumn = new Map<number, Property>();
  for (let col = 0; col < headers.length; col++) {
    if (col === resolvedTitleIndex) continue;
    const header = headers[col];
    const match = properties.find(
      (p) => p.name === header || p.name.toLowerCase() === header.toLowerCase(),
    );
    if (match && match.type !== "attachment") propByColumn.set(col, match);
  }

  const records: ParsedCsvRecord[] = [];
  for (let r = 1; r < table.length && records.length < maxRows; r++) {
    const cells = table[r];
    const title = (cells[resolvedTitleIndex] ?? "").trim().slice(0, 500) || "無題";
    const values: Record<string, FilterValue> = {};
    for (const [col, prop] of propByColumn.entries()) {
      const coerced = coercePropertyValue(prop, cells[col] ?? "");
      if (coerced !== null) values[prop.id] = coerced;
    }
    records.push({ title, values });
  }
  return records;
}

export function toRecordPatch(parsed: ParsedCsvRecord): RecordPatch {
  return {
    title: parsed.title,
    ...(Object.keys(parsed.values).length > 0 ? { values: parsed.values } : {}),
  };
}

export function toCreateRecordInput(parsed: ParsedCsvRecord): {
  title: string;
  values: Record<string, FilterValue>;
} {
  return {
    title: parsed.title,
    values: { ...parsed.values },
  };
}
