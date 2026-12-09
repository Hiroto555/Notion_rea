import { closeHistory } from "@tiptap/pm/history";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { Selection, type EditorState } from "@tiptap/pm/state";
import { validDocument } from "../shared/validation";
import { nestedHandleEligible } from "./block-affordance";

export type BlockDropTarget =
  { id: string; side: "before" | "after" } | { side: "end" };

type Location = { node: PMNode; parent: PMNode; index: number; pos: number };
type Move = { next: PMNode; firstId: string };

export function blockDropSide(y: number, top: number, bottom: number) {
  return y < (top + bottom) / 2 ? "before" : "after";
}

export function blockDragScrollSpeed(y: number, top: number, bottom: number) {
  if (y < top || y >= bottom) return 0;
  const edge = Math.min(64, (bottom - top) / 3);
  return (
    ((Math.max(0, edge - (bottom - y)) - Math.max(0, edge - (y - top))) /
      edge) *
    720
  );
}

export function blockDropPlanner(doc: PMNode) {
  const locations = new Map<string, Location | null>();
  doc.descendants((node, pos, parent, index) => {
    const id = node.attrs.id;
    if (parent && typeof id === "string" && id) {
      locations.set(
        id,
        locations.has(id) ? null : { node, parent, index, pos },
      );
    }
  });
  const eligible = ({ node, parent, index }: Location) =>
    parent === doc || nestedHandleEligible(node, parent, index);

  return (
    ids: readonly string[],
    target: BlockDropTarget,
  ): Move | "unchanged" | null => {
    if (!ids.length || new Set(ids).size !== ids.length) return null;
    const sources: Location[] = [];
    for (const id of ids) {
      const loc = locations.get(id);
      if (!loc) return null;
      sources.push(loc);
    }
    sources.sort((a, b) => a.index - b.index);
    const first = sources[0];
    if (
      !eligible(first) ||
      !eligible(sources[sources.length - 1]) ||
      sources.some(
        (loc, i) =>
          loc.parent !== first.parent || loc.index !== first.index + i,
      )
    )
      return null;

    let parent = doc;
    let at = doc.childCount;
    let destination: Location | null = null;
    if (target.side !== "end") {
      destination = locations.get(target.id) ?? null;
      if (!destination || !eligible(destination)) return null;
      parent = destination.parent;
      at = destination.index + (target.side === "after" ? 1 : 0);
      const point = destination.pos;
      if (
        sources.some(
          ({ node, pos }) => point > pos && point < pos + node.nodeSize,
        )
      )
        return null;
    }
    if ((first.parent === doc) !== (parent === doc)) return null;
    if (sources.length > 1 && first.parent !== parent) return null;
    if (
      first.parent === parent &&
      at >= first.index &&
      at <= first.index + sources.length
    )
      return "unchanged";

    // Rewrite both parents together, including when one contains the other.
    // Do not use a fitting replace that could split or insert extra blocks.
    const ancestors = new Set([doc]);
    function addAncestors(pos: number) {
      const $pos = doc.resolve(pos);
      for (let depth = 1; depth <= $pos.depth; depth++)
        ancestors.add($pos.node(depth));
    }
    addAncestors(first.pos);
    if (destination) addAncestors(destination.pos);
    function rewrite(node: PMNode): PMNode | null {
      if (!ancestors.has(node)) return node;
      const children: PMNode[] = [];
      for (let i = 0; i <= node.childCount; i++) {
        if (node === parent && i === at)
          for (const source of sources) children.push(source.node);
        if (i === node.childCount) break;
        if (
          node === first.parent &&
          i >= first.index &&
          i < first.index + sources.length
        )
          continue;
        const child = rewrite(node.child(i));
        if (!child) return null;
        children.push(child);
      }
      const content = Fragment.fromArray(children);
      return node.type.validContent(content) ? node.copy(content) : null;
    }
    const next = rewrite(doc);
    return next ? { next, firstId: first.node.attrs.id } : null;
  };
}

export function blockDropTransaction(
  state: EditorState,
  ids: readonly string[],
  target: BlockDropTarget,
) {
  const move = blockDropPlanner(state.doc)(ids, target);
  if (!move || move === "unchanged" || !validDocument(move.next.toJSON()))
    return null;
  let from = 0;
  let to = state.doc.content.size;
  let before = state.doc;
  let after = move.next;
  // Trim unchanged siblings and descend when only one retained container
  // changed. This keeps unrelated positions and node views mapped in place.
  for (;;) {
    let start = 0;
    let end = before.childCount;
    let nextEnd = after.childCount;
    while (
      start < end &&
      start < nextEnd &&
      before.child(start) === after.child(start)
    ) {
      from += before.child(start++).nodeSize;
    }
    while (
      end > start &&
      nextEnd > start &&
      before.child(end - 1) === after.child(nextEnd - 1)
    ) {
      to -= before.child(--end).nodeSize;
      nextEnd--;
    }
    const left = before.maybeChild(start);
    const right = after.maybeChild(start);
    if (
      end - start === 1 &&
      nextEnd - start === 1 &&
      left &&
      right &&
      !left.isLeaf &&
      left.attrs.id === right.attrs.id &&
      left.sameMarkup(right)
    ) {
      before = left;
      after = right;
      from++;
      to--;
      continue;
    }
    const tr = closeHistory(state.tr).replaceWith(
      from,
      to,
      after.content.content.slice(start, nextEnd),
    );
    let cursor = from;
    tr.doc.descendants((node, pos) => {
      if (node.attrs.id === move.firstId) cursor = pos + (node.isLeaf ? 0 : 1);
    });
    return tr.setSelection(Selection.near(tr.doc.resolve(cursor)));
  }
}
