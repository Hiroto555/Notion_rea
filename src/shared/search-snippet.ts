import {
  compileJapaneseSearch,
  segmentSearchText,
} from "../search/japanese-search";
import type { Page } from "./types";

/**
 * Transient search metadata. It is attached to search results only and is never
 * persisted as part of a Page, so the Page schema stays unchanged.
 */
export type SearchMatchKind = "title" | "body" | "property";

export type SearchRange = Readonly<{ start: number; end: number }>;

export type SearchMatch = Readonly<{
  kind: SearchMatchKind;
  /** Title, or a window of text around the matched body/property value. */
  snippet: string;
  /** Ranges are relative to `snippet` and are safe to render as React text. */
  ranges: readonly SearchRange[];
  /** Optional property/row label for property matches. */
  label?: string;
}>;

/** A Page-shaped result with optional transient metadata. */
export type SearchResultPage = Page & { readonly searchMatch?: SearchMatch };

const SNIPPET_LENGTH = 90;
const SNIPPET_LEAD = 30;

type Query = string | ReturnType<typeof compileJapaneseSearch>;

function matcher(query: Query) {
  return typeof query === "string" ? compileJapaneseSearch(query) : query;
}

export function searchRanges(text: string, query: Query): SearchRange[] {
  return matcher(query)(text)?.ranges ?? [];
}

export function containsSearchTerm(text: string, query: Query): boolean {
  return matcher(query)(text, 1) !== null;
}

/**
 * Build a readable window around the first actual match. A late match therefore
 * still shows the matching text instead of only the start of the document.
 *
 * `maxLength` is the normal window size. The window grows when the matched
 * query is longer than it so that the complete match stays visible and
 * highlightable, even for queries up to the 500-character input limit.
 */
export function buildSnippet(
  text: string,
  query: Query,
  maxLength = SNIPPET_LENGTH,
): { snippet: string; ranges: SearchRange[] } | null {
  const result = matcher(query)(text, maxLength);
  if (!result) return null;
  const { ranges } = result;
  const match = ranges[0];

  const matchLength = Math.max(1, match.end - match.start);
  const length = Math.max(1, maxLength, matchLength);
  const lead = Math.max(0, Math.min(SNIPPET_LEAD, length - matchLength));
  let start = Math.max(0, match.start - lead);
  let end = Math.min(text.length, start + length);
  if (end - start < length) start = Math.max(0, end - length);

  if (start === 0 && end === text.length) return { snippet: text, ranges };

  // Clip context at the same grapheme boundaries as the original match.
  const segments = segmentSearchText(text);
  const first = segments.containing(start);
  if (first && first.index < start) start = first.index + first.segment.length;
  end = segments.containing(end)?.index ?? end;

  const prefix = start > 0 ? "…" : "";
  const shift = prefix.length - start;
  return {
    snippet: prefix + text.slice(start, end) + (end < text.length ? "…" : ""),
    ranges: ranges
      .filter((range) => range.end <= end)
      .map((range) => ({ start: range.start + shift, end: range.end + shift })),
  };
}

/** A title match keeps the full title so the result row can highlight it. */
export function buildTitleMatch(
  title: string,
  query: Query,
): SearchMatch | null {
  const ranges = searchRanges(title, query);
  return ranges.length ? { kind: "title", snippet: title, ranges } : null;
}
