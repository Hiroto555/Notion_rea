import { previewCsv, type CsvPreview } from "./csv";
import { previewMarkdown, resolveReferences, type PagePreview } from "./markdown";
import { decodeText, indexExport, type NotionEntry, type PreviewIssue } from "./sources";

export type { NotionEntry, PreviewIssue } from "./sources";

/**
 * Opt-in, in-memory dry run. No existing workspace, persistence or network.
 * Paths are relative to the empty root; sources retain even rejected entries.
 */
export function previewNotionImport(
  entries: readonly NotionEntry[],
  options: { enabled?: boolean } = {},
) {
  if (options.enabled !== true) return null;

  const issues: PreviewIssue[] = [];
  const { sources, folders, files } = indexExport(entries, issues);
  const pages: PagePreview[] = [];
  const databases: CsvPreview[] = [];
  const attachments: { path: string; content: string | Uint8Array }[] = [];

  for (const [path, file] of files) {
    const csv = /\.csv$/i.test(path);
    if (file.attachment || (!csv && !/\.(md|markdown)$/i.test(path))) {
      attachments.push({ path, content: file.content });
      continue;
    }
    let text: string;
    try {
      text = decodeText(file);
      // BOM-less UTF-16 ASCII can also pass a strict UTF-8 decoder.
      if (text.includes("\0")) throw new Error("Unexpected NUL in text");
    } catch {
      issues.push({ path, code: "invalid-encoding" });
      continue;
    }
    if (csv) {
      const database = previewCsv(path, text, file.columnTypes, issues);
      if (database) databases.push(database);
    } else {
      const page = previewMarkdown(path, text, issues);
      if (page) pages.push(page);
    }
  }

  // Resolve only staged targets, without recursively following page links.
  const targets = new Map<string, "page" | "database" | "attachment">();
  for (const page of pages) targets.set(page.path, "page");
  for (const db of databases) targets.set(db.path, "database");
  for (const file of attachments) targets.set(file.path, "attachment");
  const links = resolveReferences(pages, targets, issues);

  return {
    sources,
    workspace: { folders, pages, databases, attachments },
    counts: {
      folders: folders.length,
      pages: pages.length,
      links,
      tables: pages.reduce((sum, page) => sum + page.tables.length, 0),
      csvRows: databases.reduce((sum, db) => sum + db.rows.length, 0),
      attachments: attachments.length,
    },
    issues,
  };
}

export type NotionImportPreview = NonNullable<ReturnType<typeof previewNotionImport>>;
