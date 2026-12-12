import { MarkdownManager } from "@tiptap/markdown";
import type { PreviewIssue } from "./sources";

type Target = "page" | "database" | "attachment";

interface Reference {
  image: boolean;
  label: string;
  href: string;
  target?: { kind: Target; path: string } | { kind: "external" };
}

export interface PagePreview {
  path: string;
  title: string;
  markdown: string;
  headings: { level: number; text: string }[];
  tables: { header: string[]; rows: string[][] }[];
  references: Reference[];
}

function cellTexts(cells: { text: string }[]) {
  return cells.map((cell) => cell.text);
}

export function previewMarkdown(path: string, markdown: string, issues: PreviewIssue[]) {
  const headings: PagePreview["headings"] = [];
  const tables: PagePreview["tables"] = [];
  const references: Reference[] = [];
  const parser = new MarkdownManager().instance;
  try {
    const tokens = new parser.Lexer({ gfm: true }).lex(markdown);
    parser.walkTokens(tokens, (token) => {
      switch (token.type) {
        case "heading":
          headings.push({ level: token.depth, text: token.text });
          break;
        case "table":
          tables.push({
            header: cellTexts(token.header),
            rows: token.rows.map(cellTexts),
          });
          break;
        case "image":
        case "link":
          references.push({ image: token.type === "image", label: token.text, href: token.href });
          break;
        case "html":
          issues.push({ path, code: "unsupported-html", value: token.raw });
      }
    });
  } catch {
    issues.push({ path, code: "invalid-markdown" });
    return;
  }
  const name = path.slice(path.lastIndexOf("/") + 1).replace(/\.(md|markdown)$/i, "");
  const title =
    headings.find((heading) => heading.level === 1)?.text || name.replace(/ [0-9a-f]{32}$/i, "");
  return { path, title, markdown, headings, tables, references };
}

function relativePath(source: string, href: string) {
  if (href.startsWith("#")) return source;
  let local: string;
  try {
    local = decodeURIComponent(href.split(/[?#]/, 1)[0]).normalize("NFC");
  } catch {
    return;
  }
  if (!local || /^(\/|[a-z][\w+.-]*:)|[\\\0]/i.test(local)) return;
  const parts = source.split("/");
  parts.pop();
  for (const part of local.split("/")) {
    if (part === "..") {
      if (!parts.pop()) return;
    } else if (part && part !== ".") {
      parts.push(part);
    }
  }
  return parts.join("/");
}

/** Count reproduced Markdown links, not image occurrences or unresolved URLs. */
export function resolveReferences(
  pages: PagePreview[],
  targets: ReadonlyMap<string, Target>,
  issues: PreviewIssue[],
) {
  let links = 0;
  for (const { path, references } of pages) {
    for (const ref of references) {
      const value = ref.href;
      if (/^(https?:\/\/|mailto:)/i.test(value)) {
        if (!URL.canParse(value)) {
          issues.push({ path, code: "invalid-reference", value });
        } else if (ref.image) {
          issues.push({ path, code: "external-attachment", value });
        } else {
          ref.target = { kind: "external" };
          links++;
        }
        continue;
      }
      const target = relativePath(path, value);
      if (!target) {
        issues.push({ path, code: "invalid-reference", value });
        continue;
      }
      const kind = targets.get(target);
      if (!kind || (ref.image && kind !== "attachment")) {
        const attachment =
          ref.image || (/\.[^/.]+$/.test(target) && !/\.(md|markdown|csv)$/i.test(target));
        issues.push({ path, code: attachment ? "missing-attachment" : "missing-target", value });
        continue;
      }
      ref.target = { kind, path: target };
      if (!ref.image) links++;
    }
  }
  return links;
}
