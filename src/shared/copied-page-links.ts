import type { Doc } from "./types";

/** Blocks are scoped to a document. Only links targeting copied identities are
 * rewritten; links outside the copy remain unchanged. */
export function rewriteCopiedPageLinks(doc: Doc, ids: ReadonlyMap<string, string>): Doc {
  const copy = structuredClone(doc),
    stack = [copy];
  while (stack.length) {
    const node = stack.pop()!;
    for (const mark of node.marks ?? []) {
      const href =
        mark.type === "link" && typeof mark.attrs?.href === "string"
          ? mark.attrs.href
          : null;
      if (!href?.startsWith("folio-page://")) continue;
      const mapped = ids.get(href.slice("folio-page://".length));
      if (mapped)
        mark.attrs = { ...mark.attrs, href: `folio-page://${mapped}` };
    }
    stack.push(...(node.content ?? []));
  }
  return copy;
}
