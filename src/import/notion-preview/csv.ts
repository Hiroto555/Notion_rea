import type { PreviewIssue } from "./sources";

export interface CsvPreview {
  path: string;
  columns: { name: string; sourceType?: string }[];
  /** Positional text, never coerced or padded, even for unknown columns. */
  rows: string[][];
}

// The normal CSV importer skips all-empty records and accepts unclosed
// quotes. Here we need to distinguish an empty value from a damaged export.
function readRows(text: string) {
  const rows: string[][] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\r" || text[i] === "\n") {
      i++;
      continue;
    }
    const row: string[] = [];
    for (;;) {
      const start = i;
      if (text[i] === '"') {
        i++;
        while (i < text.length) {
          if (text[i] !== '"') i++;
          else if (text[i + 1] === '"') i += 2;
          else break;
        }
        if (i === text.length) return;
        row.push(text.slice(start + 1, i).replaceAll('""', '"'));
        i++;
      } else {
        while (i < text.length && !/[",\r\n]/.test(text[i])) i++;
        row.push(text.slice(start, i));
      }
      if (i === text.length) break;
      const separator = text[i++];
      if (separator === "\r" && text[i] === "\n") i++;
      if (separator === "\r" || separator === "\n") break;
      if (separator !== ",") return;
    }
    rows.push(row);
  }
  return rows;
}

const definitions = new Map<string, PreviewIssue["code"]>([
  ["formula", "formula-not-exported"],
  ["数式", "formula-not-exported"],
  ["relation", "relation-not-exported"],
  ["リレーション", "relation-not-exported"],
  ["rollup", "rollup-not-exported"],
  ["ロールアップ", "rollup-not-exported"],
]);

function headerType(name: string) {
  const annotation = name.match(/\[([^\[\]]+)\]$/)?.[1];
  if (annotation) return annotation;
  const suffix = name.match(/[(（]([^()（）]+)[)）]$/)?.[1];
  if (suffix && definitions.has(suffix.trim().toLowerCase())) return suffix;
  if (definitions.has(name.toLowerCase())) return name;
  if (
    /^(person|people|ユーザー|created by|作成者|last edited by|最終更新者|files & media|ファイル＆メディア)$/i.test(
      name,
    )
  )
    return name;
}

export function previewCsv(
  path: string,
  text: string,
  types: readonly (string | undefined)[] | undefined,
  issues: PreviewIssue[],
): CsvPreview | undefined {
  const records = readRows(text);
  if (!records?.length) {
    issues.push({ path, code: "invalid-csv" });
    return;
  }
  const [header, ...rows] = records;
  const names = new Set<string>();
  // A CSV can contain displayed results but not their live definitions.
  // Report the format limitation even when no header identifies the property.
  const limitations = new Set(definitions.values());
  const columns = header.map((name, index) => {
    const key = name.trim().normalize("NFC");
    const sourceType = types?.[index] ?? headerType(key);
    const type = sourceType?.trim().toLowerCase();
    const code = type && definitions.get(type);
    const column = index + 1;
    if (code) {
      issues.push({ path, code, column, value: name });
      limitations.delete(code);
    }
    if (!key || names.has(key) || (!code && type && !["text", "title"].includes(type))) {
      issues.push({ path, code: "unsupported-column", column, value: name });
    }
    names.add(key);
    return { name, sourceType };
  });
  for (const code of limitations) issues.push({ path, code });
  rows.forEach((row, index) => {
    if (row.length !== columns.length) issues.push({ path, code: "row-width", row: index + 2 });
  });
  return { path, columns, rows };
}
