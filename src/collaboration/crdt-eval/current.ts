import {
  CollaborationError,
  type DocumentState,
  type EditorAtomic,
  type Receipt,
} from "../runtime/contract";
import { locate } from "../runtime/document";
import { applyEditorBatch } from "../runtime/editor-batch";
import { LocalHistory } from "../runtime/local-history";
import {
  incarnation,
  insertRun,
  type Operation,
  type Projection,
} from "./workload";

// Only the in-memory editor semantics are under test; no transport or storage.
function receipt(op: Operation, seq: number): Receipt {
  return {
    v: 1,
    status: "SERVER_ACCEPTED",
    writerId: op.actor,
    intentId: op.id,
    intentHash: op.id,
    attemptId: op.id,
    attemptHash: op.id,
    scope: {
      orgId: "org",
      workspaceId: "space",
      documentId: "doc",
      incarnationId: incarnation,
    },
    cut: { epoch: "eval", seq, hash: String(seq) },
    resultHash: String(seq),
    code: null,
  };
}

export function current(
  initial: DocumentState,
  ordered: Operation[],
): Projection {
  const versions = [initial];
  const histories = {
    alice: new LocalHistory(incarnation),
    bob: new LocalHistory(incarnation),
  };
  const pending: Projection["pending"] = [];
  for (const op of ordered) {
    const state = versions.at(-1)!;
    const history = histories[op.actor];
    const { edit } = op;
    let basis = versions[op.base];
    let atom: EditorAtomic;
    if (edit.kind === "undo") {
      const { base, command } = history.undo(state, [], () => {
        throw new Error("Unexpected allocation");
      });
      if (command.kind !== "block.move" && command.kind !== "inline")
        throw new Error("Unexpected Undo command");
      basis = versions[base.seq];
      atom = command;
    } else if (edit.kind === "insert") {
      const block = locate(basis.document, edit.blockId).node;
      atom = {
        kind: "inline",
        blockId: edit.blockId,
        before: block.content ?? [],
        after: insertRun(block, edit.offset, edit.run),
      };
    } else {
      atom = edit;
    }
    try {
      const next = applyEditorBatch(basis, state, [atom], incarnation);
      const ack = receipt(op, versions.length);
      if (edit.kind === "undo") history.confirm(ack, next);
      else
        history.record(
          state,
          atom,
          { state: next, appliedText: null },
          ack.cut,
          ack,
        );
      versions.push(next);
    } catch (error) {
      if (!(error instanceof CollaborationError)) throw error;
      if (edit.kind === "undo") history.reject();
      pending.push({ operation: op, reason: error.code });
      versions.push(state);
    }
  }
  return { document: versions.at(-1)!.document, pending };
}
