import { documentSchema } from "../../shared/editor-schema";
import type { Doc } from "../../shared/types";
import { validDocument } from "../../shared/validation";
import { current } from "./current";
import { author, project } from "./models";
import { fixture, workload, type Operation, type Scenario } from "./workload";

export const strategies = ["current", "full", "hybrid"] as const;

// The authored strings are unique probes. Observe where each actually landed
// in PM (including duplicates), independent of the model's acceptance decision.
function placements(document: Doc, operations: Operation[]) {
  const doc = documentSchema.nodeFromJSON(document);
  const spans: {
    id: string;
    blockId: string;
    offset: number;
    from: number;
    to: number;
  }[] = [];
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    for (const { id, edit } of operations) {
      if (edit.kind !== "insert" || !edit.run.text) continue;
      const text = edit.run.text;
      let index = node.text!.indexOf(text);
      while (index !== -1) {
        const from = pos + index;
        const start = doc.resolve(from);
        spans.push({
          id,
          blockId: start.parent.attrs.id,
          offset: start.parentOffset,
          from,
          to: from + text.length,
        });
        index = node.text!.indexOf(text, index + text.length);
      }
    }
  });
  return spans;
}

export function compare(scenario: Scenario, seed?: number, through?: number) {
  const trial = workload(scenario, seed, through);
  const initial = fixture();
  const log = author(trial.operations);
  const byId = new Map(log.map((delta) => [delta.op.id, delta]));
  function run(strategy: (typeof strategies)[number]) {
    return trial.deliveries.map((delivery) => {
      // Set union is idempotent, including when Undo arrives before its target.
      const received = new Map<string, (typeof log)[number]>();
      for (const id of delivery) {
        const delta = byId.get(id);
        if (!delta) throw new Error("Unknown delivery");
        received.set(id, delta);
      }
      const deltas = [...received.values()];
      const result =
        strategy === "current"
          ? current(
              initial,
              deltas.sort((a, b) => a.seq - b.seq).map((delta) => delta.op),
            )
          : project(initial, deltas, strategy);
      const accepted = deltas
        .filter(
          ({ op }) => !result.pending.some((p) => p.operation.id === op.id),
        )
        .map(({ op }) => op.id)
        .sort();
      return {
        ...result,
        accepted,
        valid: validDocument(result.document),
        placements: placements(result.document, trial.operations),
      };
    });
  }
  return {
    trial,
    original: initial.document,
    current: run("current"),
    full: run("full"),
    hybrid: run("hybrid"),
  };
}
