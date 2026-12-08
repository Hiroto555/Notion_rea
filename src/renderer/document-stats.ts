import type { Doc } from "../shared/types";

export interface DocumentStats {
  characters: number;
  nonWhitespaceCharacters: number;
  blocks: number;
  readingMinutes: number;
}

function collectText(node: Doc | undefined): string {
  if (!node) return "";
  if (node.text) return node.text;
  if (node.type === "hardBreak") return "\n";
  return (node.content ?? []).map(collectText).join("");
}

export function computeDocumentStats(doc: Doc | undefined): DocumentStats {
  if (!doc) {
    return {
      characters: 0,
      nonWhitespaceCharacters: 0,
      blocks: 0,
      readingMinutes: 0,
    };
  }
  const text = collectText(doc);
  const characters = text.length;
  const nonWhitespaceCharacters = text.replace(/\s+/g, "").length;
  const blocks = Array.isArray(doc.content) ? doc.content.length : 0;
  const readingMinutes =
    nonWhitespaceCharacters === 0
      ? 0
      : Math.max(1, Math.ceil(nonWhitespaceCharacters / 500));
  return {
    characters,
    nonWhitespaceCharacters,
    blocks,
    readingMinutes,
  };
}

export function formatReadingTime(minutes: number): string {
  if (minutes <= 0) return "—";
  return `約${minutes}分`;
}

export function localStorageLabel(userAgent = typeof navigator !== "undefined" ? navigator.userAgent : ""): string {
  return /macintosh|mac os x/i.test(userAgent) ? "このMac" : "このデバイス";
}
