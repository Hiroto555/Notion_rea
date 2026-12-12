import type { Doc } from "../../shared/types";
import { clone, type DocumentState } from "../runtime/contract";
import { locate } from "../runtime/document";
import { applyBlock } from "../runtime/block-commands";
import { applyTable } from "../runtime/table-commands";
import {
  incarnation,
  insertRun,
  type Operation,
  type Projection,
  type Structure,
} from "./workload";

type Delta = {
  op: Operation;
  seq: number;
  // Undo references the origin's last intention, never the last message received.
  retract?: string;
  // A cloned tree element has a different identity even with the same editor ID.
  movedBy?: string;
};

export function author(operations: Operation[]): Delta[] {
  const history = { alice: [] as string[], bob: [] as string[] };
  return operations.map((op, index) => {
    const delta: Delta = { op, seq: index + 1 };
    const stack = history[op.actor];
    const edit = op.edit;
    if (edit.kind === "undo") {
      delta.retract = stack.pop();
      if (!delta.retract) throw new Error("Empty origin history");
    } else {
      stack.push(op.id);
      if (edit.kind === "insert") {
        delta.movedBy = operations
          .slice(0, op.base)
          .reverse()
          .find(
            (previous) =>
              previous.edit.kind === "block.move" &&
              previous.edit.blockId === edit.blockId,
          )?.id;
      }
    }
    return delta;
  });
}

// One concurrent insertion wave per fragment. Positions name gaps in its
// immutable seed; run ID orders siblings. Render right to left so no offset
// ever needs rebasing against another delivery.
type Run = { id: string; target: Doc; offset: number; run: Doc };
function mergeRuns(runs: Run[]) {
  runs.sort(
    (a, b) => b.offset - a.offset || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
  );
  for (const { target, offset, run } of runs)
    target.content = insertRun(target, offset, run);
}

type StructuralDelta = Delta & { op: Operation & { edit: Structure } };
function applyStructure(state: DocumentState, edit: Structure) {
  return (
    "tableId" in edit
      ? applyTable(state, edit, incarnation)
      : applyBlock(state, edit, incarnation)
  ).state;
}
function isStructure(delta: Delta): delta is StructuralDelta {
  const kind = delta.op.edit.kind;
  return kind !== "insert" && kind !== "undo";
}

// Single-tree model: structural edits are independent splices of the elements
// visible to their author. All structural intents in this profile share base 0.
function tree(
  initial: DocumentState,
  changes: StructuralDelta[],
  active: Delta[],
): Projection {
  const document = clone(initial.document);
  const copies = new Map<string, Doc>();
  const cuts = new Map<string, number>();
  const runs: Run[] = [];
  for (const { op } of changes) {
    const edit = op.edit;
    if (op.base !== 0) throw new Error("Expected concurrent tree edits");
    const local = applyStructure(initial, edit).document;
    switch (edit.kind) {
      case "block.move": {
        const copy = locate(local, edit.blockId).node;
        copies.set(op.id, copy);
        break;
      }
      case "block.split": {
        const left = locate(document, edit.blockId);
        cuts.set(edit.blockId, edit.offset);
        left.node.content = locate(local, edit.blockId).node.content;
        left.parent.content!.splice(
          left.index + 1,
          0,
          locate(local, edit.newId).node,
        );
        break;
      }
      case "table.row.insert":
        locate(document, edit.tableId).node.content!.push(
          locate(local, edit.rowId).node,
        );
        break;
      case "table.column.insert":
        for (const row of locate(local, edit.tableId).node.content!) {
          locate(document, String(row.attrs!.id)).node.content!.push(
            row.content!.at(-1)!,
          );
        }
        break;
      case "block.delete":
        break;
    }
  }
  for (const { op, movedBy } of active) {
    const edit = op.edit;
    if (edit.kind !== "insert") continue;
    const target = movedBy
      ? copies.get(movedBy)
      : locate(document, edit.blockId).node;
    if (!target) continue; // retracted copy
    // Deleted suffix anchors still belong to the old element, not its copy.
    const offset = Math.min(edit.offset, cuts.get(edit.blockId) ?? edit.offset);
    runs.push({ id: op.id, target, offset, run: edit.run });
  }
  mergeRuns(runs);
  for (const { op } of changes) {
    const edit = op.edit;
    if (edit.kind !== "block.move" && edit.kind !== "block.delete") continue;
    const { parent, index } = locate(document, edit.blockId);
    const siblings = parent.content!;
    siblings.splice(index, 1);
    if (edit.kind === "block.move") {
      const at =
        edit.beforeId === null
          ? siblings.length
          : locate(document, edit.beforeId).index;
      siblings.splice(at, 0, copies.get(op.id)!);
    }
  }
  return { document, pending: [] };
}

function hybrid(
  initial: DocumentState,
  changes: StructuralDelta[],
  active: Delta[],
): Projection {
  let skeleton = initial;
  for (const { op } of changes.sort((a, b) => a.seq - b.seq)) {
    skeleton = applyStructure(skeleton, op.edit);
  }
  const document = clone(skeleton.document);
  const pending: Projection["pending"] = [];
  const runs: Run[] = [];
  for (const { op } of active) {
    if (op.edit.kind !== "insert") continue;
    let { blockId, offset, run } = op.edit;
    if (skeleton.tombstones.includes(blockId)) {
      pending.push({ operation: op, reason: "deleted" });
      continue;
    }
    let ambiguous = false;
    for (const { op: change, seq } of changes) {
      const edit = change.edit;
      if (
        seq <= op.base ||
        edit.kind !== "block.split" ||
        edit.blockId !== blockId
      )
        continue;
      if (offset === edit.offset) {
        ambiguous = true;
        break;
      }
      if (offset > edit.offset) {
        blockId = edit.newId;
        offset -= edit.offset;
      }
    }
    if (ambiguous) pending.push({ operation: op, reason: "split-boundary" });
    else
      runs.push({
        id: op.id,
        target: locate(document, blockId).node,
        offset,
        run,
      });
  }
  mergeRuns(runs);
  return { document, pending };
}

export function project(
  initial: DocumentState,
  received: Delta[],
  strategy: "full" | "hybrid",
) {
  const undone = new Set(received.map((delta) => delta.retract));
  const active = received.filter(
    (delta) => !delta.retract && !undone.has(delta.op.id),
  );
  const changes = active.filter(isStructure);
  return strategy === "full"
    ? tree(initial, changes, active)
    : hybrid(initial, changes, active);
}
