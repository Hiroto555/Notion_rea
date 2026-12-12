import { createHash } from "node:crypto";
import type { Doc } from "../../shared/types";
import type { Insert, Structure } from "../crdt-eval/workload";
import { applyBlock } from "./block-commands";
import { canonical } from "./canonical";
import { clone, demand, identifier, type DocumentState, type TableCommand } from "./contract";
import { checkedState, initialState, locate } from "./document";
import { authorChange, destination, preserveClusters, projectText, type TextChange } from "./hybrid-text";
import { applyTable, seedTables } from "./table-commands";

type Structural = Structure | Extract<TableCommand, { kind: "table.row.delete" | "table.column.delete" }>;
export type PageEdit =
  | Structural
  | Insert
  | {
      kind: "replace";
      blockId: string;
      from: number;
      to: number;
      text: string;
    };
export type Request = PageEdit | { kind: "undo" | "redo" };
type Origin = { id: string; actor: string; clock: number };
type Action = Origin & {
  active: boolean;
  change?: TextChange;
  structure?: Structural;
  deletion?: string;
};
export type Intent = { request: Request } & (
  { action: Action } | { actor: string; target: string; direction: "undo" | "redo" }
);

function project(seed: DocumentState, frame: DocumentState, actions: Action[]) {
  const state = clone(frame);
  const view = projectText(
    seed.document,
    state.document,
    actions.flatMap((action) => (action.change ? [{ ...action, change: action.change }] : [])),
  );
  return { frame, view, state: checkedState(state) };
}

export function initialPage(document: Doc, pageId: string) {
  const seed = seedTables(initialState(document), pageId);
  return {
    pageId,
    seed,
    revision: 0,
    actions: [] as Action[],
    redo: new Map<string, string[]>(),
    reserved: new Set<string>(),
    ...project(seed, seed, []),
  };
}
export type Page = ReturnType<typeof initialPage>;

// A late delete (including Redo) must not remove another writer's replacement.
function deletionWitness(page: Page, edit: Structural) {
  if (edit.kind !== "block.delete" && edit.kind !== "table.row.delete" && edit.kind !== "table.column.delete")
    return;
  const { document, tables } = page.state;
  let nodes: Doc[];
  if (edit.kind === "table.column.delete") {
    const column = tables.find((table) => table.tableId === edit.tableId)?.columnIds.indexOf(edit.columnId);
    demand(column !== undefined && column >= 0, "COLUMN_MISSING");
    nodes = locate(document, edit.tableId).node.content!.map((row) => row.content![column]);
  } else nodes = [locate(document, edit.kind === "block.delete" ? edit.blockId : edit.rowId).node];
  // Keep per-character IDs outside the document's JSON node budget.
  const witness = createHash("sha256").update(canonical(nodes));
  function visit(node: Doc) {
    const part = page.view.parts.get(String(node.attrs?.id));
    if (part) for (const atom of part.atoms) witness.update("\0").update(atom.id);
    else node.content?.forEach(visit);
  }
  nodes.forEach(visit);
  return witness.digest("hex");
}

function historyTarget(page: Page, actor: string, direction: "undo" | "redo") {
  if (direction === "redo") return page.redo.get(actor)?.at(-1);
  for (let i = page.actions.length - 1; i >= 0; i--) {
    const action = page.actions[i];
    if (action.active && action.actor === actor) return action.id;
  }
}

export function prepare(page: Page, origin: Origin, request: Request): Intent {
  canonical(request, 2_000_000);
  request = clone(request);
  const { id, actor } = origin;
  const action: Action = { ...origin, active: true };
  switch (request.kind) {
    case "undo":
    case "redo": {
      const target = historyTarget(page, actor, request.kind);
      demand(target, "EMPTY_HISTORY");
      return { request, actor, target, direction: request.kind };
    }
    case "insert": {
      const { blockId, offset, run } = request;
      demand(run.type === "text" && typeof run.text === "string" && run.text.length > 0, "INVALID_RUN");
      const normalized = initialState({
        type: "doc",
        content: [{ type: "paragraph", attrs: { id: "run" }, content: [run] }],
      }).document.content![0].content!;
      action.change = authorChange(page.view, id, blockId, offset, offset, normalized);
      break;
    }
    case "replace": {
      const { blockId, from, to, text } = request;
      demand(typeof text === "string", "INVALID_RUN");
      action.change = authorChange(page.view, id, blockId, from, to, text ? [{ type: "text", text }] : []);
      break;
    }
    case "block.split":
      action.change = authorChange(
        page.view,
        id,
        request.blockId,
        request.offset,
        request.offset,
        [],
        identifier(request.newId),
      );
      action.structure = request;
      break;
    case "block.move":
    case "block.delete":
    case "table.row.insert":
    case "table.column.insert":
    case "table.row.delete":
    case "table.column.delete":
      action.structure = request;
      action.deletion = deletionWitness(page, request);
      break;
    default:
      throw new Error("UNSUPPORTED_EDIT");
  }
  return { request, action };
}

function createdId(edit?: Structural) {
  switch (edit?.kind) {
    case "block.split":
      return edit.newId;
    case "table.row.insert":
      return edit.rowId;
    case "table.column.insert":
      return edit.columnId;
  }
}

function structure(frame: DocumentState, edit: Structural, pageId: string) {
  // The frame owns topology only. The RGA marker partitions the actual rich text.
  if ("tableId" in edit) return applyTable(frame, edit, pageId).state;
  return applyBlock(frame, edit.kind === "block.split" ? { ...edit, offset: 0 } : edit, pageId).state;
}

// The host appends to one page synchronously. Never publish a partial rebase.
export function applyIntent(page: Page, intent: Intent): Page {
  const redo = new Map(page.redo);
  const actions = [...page.actions];
  let reserved = page.reserved;
  let frame = page.frame;
  let action: Action;
  let target: string | undefined;
  if ("action" in intent) {
    action = intent.action;
    if (action.change) target = destination(page.view, action.change);
    if (action.structure) {
      const created = createdId(action.structure);
      if (created) demand(!reserved.has(created), "RESERVED_ID");
      if (action.structure.kind === "block.split") {
        action = { ...action, structure: { ...action.structure, blockId: target! } };
      }
      frame = structure(frame, action.structure!, page.pageId);
    }
    actions.push(action);
    redo.delete(action.actor);
  } else {
    const { actor, direction } = intent;
    demand(historyTarget(page, actor, direction) === intent.target, "STALE_HISTORY");
    const index = actions.findIndex((a) => a.id === intent.target);
    action = actions[index] = { ...actions[index], active: direction === "redo" };
    const stack = redo.get(actor) ?? [];
    redo.set(actor, action.active ? stack.slice(0, -1) : [...stack, intent.target]);
    // Replay in original server order, not as a new move over a peer's later move.
    if (action.structure) {
      frame = page.seed;
      for (const item of actions)
        if (item.active && item.structure) frame = structure(frame, item.structure, page.pageId);
      if (action.structure.kind === "block.move") {
        // Moving cannot change the scope of a later deletion, even for non-text nodes.
        const removed = new Set(page.frame.tombstones);
        demand(
          frame.tombstones.length === removed.size && frame.tombstones.every((id) => removed.has(id)),
          "DEPENDENT_EDIT",
        );
      }
    }
  }
  const next = project(page.seed, frame, actions);
  if (action.structure && action.active) {
    // Stale replicas can still address generated cell paragraphs after Undo.
    reserved = new Set(reserved);
    const created = createdId(action.structure);
    if (created) reserved.add(created);
    for (const id of next.view.parts.keys()) reserved.add(id);
  }
  if (action.active && action.deletion !== undefined) {
    demand(action.deletion === deletionWitness(page, action.structure!), "STALE_DELETE");
  } else {
    const removed = new Set(action.active ? action.change?.remove : action.change?.insert.map((a) => a.id));
    for (const id of page.view.positions.keys())
      demand(next.view.positions.has(id) || removed.has(id), "DEPENDENT_EDIT");
  }
  if (action.change) preserveClusters(page.view, next.view, action.change.root, !action.active);
  if (action.active && action.change) {
    for (const atom of action.change.insert) {
      const block = next.view.owner.get(atom.id);
      demand(block && next.view.parts.has(block), "DELETED_TARGET");
      if (target) demand(next.view.owner.get(atom.id) === target, "SPLIT_BOUNDARY");
    }
  }
  return { ...page, ...next, actions, redo, reserved, revision: page.revision + 1 };
}
