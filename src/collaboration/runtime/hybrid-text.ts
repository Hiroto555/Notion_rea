import type { Doc } from "../../shared/types";
import { canonical } from "./canonical";
import { demand } from "./contract";
import { COLLABORATIVE_TEXTBLOCKS } from "./textblocks";

type Atom = { id: string; value: Doc };
type Part = { root: string; start: string; atoms: Atom[] };
export type TextChange = {
  root: string;
  after: string;
  before: string | null;
  remove: string[];
  insert: Atom[];
  split?: string;
};

type Run = {
  id: string;
  clock: number;
  change: TextChange;
  active: boolean;
};

function blocks(document: Doc) {
  const result = new Map<string, Doc>();
  function visit(node: Doc) {
    if (COLLABORATIVE_TEXTBLOCKS.some((type) => type === node.type)) {
      result.set(String(node.attrs!.id), node);
    } else node.content?.forEach(visit);
  }
  visit(document);
  return result;
}

function atoms(prefix: string, nodes: Doc[]) {
  const result: Atom[] = [];
  for (const node of nodes) {
    if (node.type === "text") {
      for (const text of node.text!)
        result.push({ id: prefix + ":" + result.length, value: { ...node, text } });
    } else {
      demand(!node.content?.length, "UNSUPPORTED_INLINE");
      result.push({ id: prefix + ":" + result.length, value: node });
    }
  }
  return result;
}

const segmenter = new Intl.Segmenter("ja", { granularity: "grapheme" });
const unit = ({ value }: Atom) => value.text ?? "\uFFFC";

// PM positions are UTF-16. Check the complete string, including across mark boundaries.
function boundary(part: Part, offset: number) {
  const text = part.atoms.map(unit).join("");
  demand(Number.isSafeInteger(offset) && offset >= 0 && offset <= text.length, "INVALID_OFFSET");
  demand(
    offset === text.length || segmenter.segment(text).containing(offset)?.index === offset,
    "GRAPHEME_BOUNDARY",
  );
  let i = 0;
  while (offset > 0) offset -= unit(part.atoms[i++]).length;
  return i;
}

export function selection(view: TextView, blockId: string, from: number, to: number) {
  const part = view.parts.get(blockId);
  demand(part, "NOT_TEXTBLOCK");
  const start = boundary(part, from);
  const end = from === to ? start : boundary(part, to);
  demand(end >= start, "INVALID_RANGE");
  return { part, start, end };
}

export function authorChange(
  view: TextView,
  id: string,
  blockId: string,
  from: number,
  to: number,
  content: Doc[],
  split?: string,
): TextChange {
  const { part, start, end } = selection(view, blockId, from, to);
  demand(end > start || content.length || split, "INVALID_RANGE");
  return {
    root: part.root,
    after: part.atoms[start - 1]?.id ?? part.start,
    before: part.atoms[start]?.id ?? view.ends.get(blockId) ?? null,
    remove: part.atoms.slice(start, end).map((atom) => atom.id),
    insert: atoms(id, content),
    split,
  };
}

export function destination(view: TextView, change: TextChange) {
  const block = view.owner.get(change.after);
  demand(block && view.parts.has(block), "DELETED_TARGET");
  const right =
    change.before === null
      ? view.last.get(change.root)
      : (view.leftOf.get(change.before) ?? view.owner.get(change.before));
  demand(block === right && change.remove.every((id) => view.owner.get(id) === block), "SPLIT_BOUNDARY");
  if (change.split) {
    const part = view.parts.get(block)!;
    const i = change.after === part.start ? 0 : part.atoms.findIndex((atom) => atom.id === change.after) + 1;
    demand(
      (i > 0 || change.after === part.start) &&
        (part.atoms[i]?.id ?? view.ends.get(block) ?? null) === change.before,
      "STALE_SPLIT",
    );
    boundary(part, part.atoms.slice(0, i).map(unit).join("").length);
  }
  return block;
}

function render(part: Part, node: Doc) {
  const content: Doc[] = [];
  for (const { value } of part.atoms) {
    const previous = content.at(-1);
    if (
      value.type === "text" &&
      previous?.type === "text" &&
      (previous.marks === value.marks || canonical(previous.marks ?? []) === canonical(value.marks ?? []))
    ) {
      previous.text! += value.text!;
    } else content.push({ ...value });
  }
  if (content.length) node.content = content;
  else delete node.content;
}

export type TextView = ReturnType<typeof projectText>;

// Another writer can turn yesterday's gap into the middle of a flag, kana
// or ZWJ sequence. Never split a currently visible cluster, even on Undo.
export function preserveClusters(before: TextView, after: TextView, root: string, undo: boolean) {
  for (const part of before.parts.values()) {
    if (part.root !== root) continue;
    const { atoms } = part;
    const text = atoms.map(unit).join("");
    let index = 0;
    for (const { segment } of segmenter.segment(text)) {
      const start = index;
      for (let length = 0; length < segment.length; index++) length += unit(atoms[index]).length;
      if (index === start + 1) continue;
      const first = atoms[start].id;
      const block = after.owner.get(first);
      const position = after.positions.get(first);
      for (let i = start + 1; i < index; i++) {
        const id = atoms[i].id;
        // Undo may retract the author's appended modifier, never leave it orphaned.
        if (undo && !after.positions.has(id)) continue;
        demand(
          position === undefined
            ? !after.positions.has(id)
            : after.owner.get(id) === block && after.positions.get(id) === position + i - start,
          "GRAPHEME_BOUNDARY",
        );
      }
    }
  }
}

// RGA: each run chains from a stable predecessor. Newer siblings precede
// the observed suffix; concurrent ties use the immutable origin, never arrival.
// Retracted runs still carry descendants. Only active deletes hide observed IDs.
export function projectText(seed: Doc, document: Doc, runs: Run[]) {
  const original = blocks(seed);
  const live = blocks(document);
  const roots = new Set([...original.keys(), ...live.keys()]);
  const children = new Map<string, Run[]>();
  const hidden = new Set<string>();
  for (const run of runs) {
    const { after, split, remove, root } = run.change;
    roots.add(root);
    if (split) roots.delete(split);
    const siblings = children.get(after) ?? [];
    siblings.push(run);
    children.set(after, siblings);
    if (run.active) for (const id of remove) hidden.add(id);
  }
  const owner = new Map<string, string>();
  const leftOf = new Map<string, string>();
  const ends = new Map<string, string>();
  const last = new Map<string, string>();
  const parts = new Map<string, Part>();
  const positions = new Map<string, number>();
  for (const root of roots) {
    let block = root;
    function begin(start: string): Part {
      owner.set(start, block);
      const part = { root, start, atoms: [] };
      if (live.has(block)) parts.set(block, part);
      return part;
    }
    let part = begin("#" + root);
    const seedAtoms = atoms(part.start, original.get(root)?.content ?? []);
    // Explicit stack: an ordinary long paragraph must not exhaust the JS stack.
    type Frame = { insert: Atom[]; index: number; active: boolean; marker?: Run };
    const stack: Frame[] = [{ insert: seedAtoms, index: 0, active: true }];
    function descend(id: string) {
      const siblings = children.get(id);
      if (!siblings) return;
      siblings.sort((a, b) => a.clock - b.clock || (a.id < b.id ? 1 : -1));
      for (const child of siblings)
        stack.push({
          insert: child.change.insert,
          index: 0,
          active: child.active,
          marker: child.change.split ? child : undefined,
        });
    }
    function append(atom: Atom, active: boolean) {
      owner.set(atom.id, block);
      if (active && !hidden.has(atom.id) && live.has(block)) {
        positions.set(atom.id, part.atoms.length);
        part.atoms.push(atom);
      }
    }
    descend(part.start);
    while (stack.length) {
      const frame = stack.at(-1)!;
      const { marker, active, insert } = frame;
      if (marker) {
        stack.pop();
        if (active) {
          ends.set(block, marker.id);
          leftOf.set(marker.id, block);
          block = marker.change.split!;
          part = begin(marker.id);
        } else owner.set(marker.id, block);
        descend(marker.id);
      } else if (frame.index < insert.length) {
        const atom = insert[frame.index++];
        append(atom, active);
        descend(atom.id);
      } else stack.pop();
    }
    last.set(root, block);
  }
  for (const [block, node] of live) {
    const part = parts.get(block);
    demand(part, "MISSING_TEXT_ROOT");
    render(part, node);
  }
  return { parts, owner, leftOf, ends, last, positions };
}
