import type { Doc } from "../shared/types";

export interface OutlineHeading {
  index: number;
  level: 1 | 2 | 3;
  text: string;
}

function collectNodeText(node: Doc): string {
  const parts: string[] = [];
  if (typeof node.text === "string") parts.push(node.text);
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      parts.push(collectNodeText(child));
    }
  }
  return parts.join("");
}

export function extractDocumentOutline(doc: Doc | undefined): OutlineHeading[] {
  if (!doc) return [];
  const headings: OutlineHeading[] = [];

  const visit = (node: Doc) => {
    if (node.type === "heading") {
      const rawLevel = Number(node.attrs?.level ?? 1);
      const level: 1 | 2 | 3 = rawLevel === 2 ? 2 : rawLevel === 3 ? 3 : 1;
      const text = collectNodeText(node).trim();
      headings.push({
        index: headings.length,
        level,
        text: text || "無題の見出し",
      });
      return;
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) {
        visit(child);
      }
    }
  };

  visit(doc);
  return headings;
}
