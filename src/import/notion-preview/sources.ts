/** Entries of an already unpacked export. Paths are filenames, not URLs. */
export type NotionEntry =
  | { path: string; directory: true }
  | {
      path: string;
      directory?: false;
      content: string | Uint8Array;
      /** Uploaded files can have the same suffix as exported pages/databases. */
      attachment?: boolean;
      /** For legacy encodings such as shift_jis. A Unicode BOM takes precedence. */
      encoding?: string;
      /** Optional CSV property types by position, not by possibly duplicate name. */
      columnTypes?: readonly (string | undefined)[];
    };

type FileEntry = Extract<NotionEntry, { content: unknown }>;

export interface PreviewIssue {
  path: string;
  code:
    | "invalid-path"
    | "path-conflict"
    | "invalid-encoding"
    | "invalid-markdown"
    | "unsupported-html"
    | "invalid-reference"
    | "missing-target"
    | "missing-attachment"
    | "external-attachment"
    | "invalid-csv"
    | "row-width"
    | "unsupported-column"
    | "formula-not-exported"
    | "relation-not-exported"
    | "rollup-not-exported";
  /** One-based CSV coordinates, including the header. */
  row?: number;
  column?: number;
  value?: string;
}

function snapshot(entry: NotionEntry): NotionEntry {
  if (entry.directory) return { ...entry };
  const { content, columnTypes } = entry;
  return {
    ...entry,
    content: typeof content === "string" ? content : new Uint8Array(content),
    columnTypes: columnTypes?.slice(),
  };
}

export function indexExport(entries: readonly NotionEntry[], issues: PreviewIssue[]) {
  const sources = entries.map(snapshot);
  const folders = new Set<string>();
  const files = new Map<string, FileEntry>();
  const conflicts = new Set<string>();

  for (const entry of sources) {
    const path = entry.path.normalize("NFC").replaceAll("\\", "/");
    const parts = path.split("/");
    if (entry.directory && parts.at(-1) === "") parts.pop();
    if (
      !parts.length ||
      /^[a-z]:/i.test(path) ||
      parts.some((part) => !part || part === "." || part === ".." || part.includes("\0"))
    ) {
      issues.push({ path: entry.path, code: "invalid-path" });
      continue;
    }
    if (!entry.directory) {
      parts.pop();
      if (files.has(path)) conflicts.add(path);
      else files.set(path, entry);
    }
    let folder = "";
    for (const part of parts) {
      folder = folder ? folder + "/" + part : part;
      folders.add(folder);
    }
  }

  // Never choose a winner based on archive order. Keep every original in sources.
  for (const path of files.keys()) {
    if (conflicts.has(path) || folders.has(path)) {
      files.delete(path);
      issues.push({ path, code: "path-conflict" });
    }
  }
  return { sources, folders: [...folders], files };
}

export function decodeText({ content, encoding }: FileEntry): string {
  if (typeof content === "string") return content.replace(/^\uFEFF/, "");
  const [a, b, c] = content;
  if (a === 0xff && b === 0xfe) encoding = "utf-16le";
  if (a === 0xfe && b === 0xff) encoding = "utf-16be";
  if (a === 0xef && b === 0xbb && c === 0xbf) encoding = "utf-8";
  return new TextDecoder(encoding ?? "utf-8", { fatal: true }).decode(content);
}
