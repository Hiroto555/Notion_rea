import type { SearchRange } from "../shared/search-snippet";

/** Index one visible field at a time; matches never cross field boundaries. */
export type JapaneseSearchSource = Readonly<{
  kind: "project" | "page" | "row";
  id: string;
  field?: string;
  text: string;
}>;

export type JapaneseSearchHit = JapaneseSearchSource & {
  /** Half-open UTF-16 offsets into the original text, in reading order. */
  readonly ranges: readonly SearchRange[];
};

const graphemes = new Intl.Segmenter("ja", { granularity: "grapheme" });

function fold(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/ς/g, "σ")
    .replace(/[ぁ-ゖゝゞ]/g, (kana) =>
      String.fromCharCode(kana.charCodeAt(0) + 0x60),
    )
    .normalize("NFC");
}

type OffsetChange = SearchRange & { keyStart: number; keyEnd: number };

export function segmentSearchText(text: string) {
  // Spacing voice marks otherwise become a space plus a combining mark in NFKC.
  // Replacing them before segmentation preserves the original UTF-16 offsets.
  const joined = text.replace(
    /([ぁ-ゖァ-ヺｦ-ﾝゝヽ])([゛゜])/g,
    (_, base, mark) => base + (mark === "゛" ? "\u3099" : "\u309a"),
  );
  return graphemes.segment(joined);
}

function indexText(text: string) {
  const changes: OffsetChange[] = [];
  let key = "";
  let cursor = 0;
  let segments: Intl.Segments | undefined;
  // Batch ordinary one-to-one runs. Look up the entire cluster around
  // exceptions, including any preceding base joined to a combining mark.
  const exceptions = /[^\x20-\x7e\n\tぁ-ゖァ-ヺー一-鿿、。　！-～ｦ-ﾝ]/gu;
  for (const exception of text.matchAll(exceptions)) {
    if (exception.index < cursor) continue;
    segments ??= segmentSearchText(text);
    const { segment, index } = segments.containing(exception.index)!;
    if (cursor < index) key += fold(text.slice(cursor, index));
    const folded = fold(segment);
    // Single-unit runs need no map. Even equal-length emoji must stay whole.
    if (segment.length !== 1 || folded.length !== 1) {
      changes.push({
        keyStart: key.length,
        keyEnd: key.length + folded.length,
        start: index,
        end: index + segment.length,
      });
    }
    key += folded;
    cursor = index + segment.length;
  }
  if (cursor < text.length) key += fold(text.slice(cursor));
  return { key, changes };
}

// Script conversion alone cannot infer a brand's reading. Match complete aliases
// within phrases without replacing the indexed spelling (so "リオ" still works).
const productNames = ["folio", "フォリオ"];
const productPattern = new RegExp(productNames.join("|"), "gu");

function* occurrences(
  key: string,
  parts: readonly string[],
): Generator<SearchRange> {
  const prefix = parts[0];
  const leadingNames = prefix ? null : key.matchAll(productPattern);
  let from = 0;
  candidates: while (from < key.length) {
    const start = leadingNames
      ? leadingNames.next().value?.index
      : key.indexOf(prefix, from);
    if (start === undefined || start < 0) return;
    if (start < from) continue;
    let end = start + prefix.length;
    for (let i = 1; i < parts.length; i++) {
      const name = productNames.find((alias) => key.startsWith(alias, end));
      if (!name || !key.startsWith(parts[i], end + name.length)) {
        from = start + 1;
        continue candidates;
      }
      end += name.length + parts[i].length;
    }
    yield { start, end };
    from = end;
  }
}

function matchIndexed(
  { key, changes }: ReturnType<typeof indexText>,
  parts: readonly string[],
  windowSize = Infinity,
) {
  // Matches arrive in order, so advance through the sparse map only once.
  let next = 0;
  let shift = 0;
  function offset(unit: number, last: boolean): number {
    while (next < changes.length && changes[next].keyEnd <= unit) {
      const change = changes[next++];
      shift = change.end - change.keyEnd;
    }
    const change = changes[next];
    if (change && unit >= change.keyStart)
      return last ? change.end : change.start;
    return unit + shift + (last ? 1 : 0);
  }

  const ranges: SearchRange[] = [];
  let rank: number | undefined;
  for (const match of occurrences(key, parts)) {
    // Rank before widening highlights to complete source graphemes.
    rank ??= match.start > 0 ? 2 : match.end === key.length ? 0 : 1;
    const start = offset(match.start, false);
    if (ranges.length && start >= ranges[0].start + windowSize) break;
    const end = offset(match.end - 1, true);
    const previous = ranges.at(-1);
    // Several normalized hits can belong to the same expanded grapheme.
    if (previous && start < previous.end) {
      ranges[ranges.length - 1] = { start: previous.start, end };
    } else {
      ranges.push({ start, end });
    }
  }
  return rank === undefined ? null : { rank, ranges };
}

function queryParts(query: string) {
  const term = indexText(query.trim()).key;
  return term ? term.split(productPattern) : null;
}

/** Compile once for a ranked scan that can skip lower-priority fields. */
export function compileJapaneseSearch(query: string) {
  const parts = queryParts(query);
  return (text: string, windowSize?: number) =>
    parts && text ? matchIndexed(indexText(text), parts, windowSize) : null;
}

/** A read-only snapshot of caller-authorized fields. Rebuild after edits or access changes. */
export function createJapaneseSearchIndex(
  sources: readonly JapaneseSearchSource[],
) {
  const entries = sources.map((source) => ({
    source: { ...source },
    indexed: indexText(source.text),
  }));
  return {
    search(query: string): JapaneseSearchHit[] {
      const parts = queryParts(query);
      if (!parts) return [];
      const hits: JapaneseSearchHit[] = [];
      for (const { source, indexed } of entries) {
        const match = matchIndexed(indexed, parts);
        if (match) hits.push({ ...source, ranges: match.ranges });
      }
      return hits;
    },
  };
}
