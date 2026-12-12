import { describe, expect, it } from "vitest";
import { compare, strategies } from "../src/collaboration/crdt-eval/compare";
import {
  defaultSeed,
  scenarios,
  workload,
} from "../src/collaboration/crdt-eval/workload";
import { locate, nodeText } from "../src/collaboration/runtime/document";
import { documentSchema } from "../src/shared/editor-schema";
import { TextSelection } from "@tiptap/pm/state";
import type { Doc } from "../src/shared/types";

function block(document: Doc, id: string) {
  return locate(document, id).node;
}

const remote = { type: "text", text: "相手🌱", marks: [{ type: "italic" }] };
const local = { type: "text", text: "自分", marks: [{ type: "underline" }] };
const ids = (document: Doc) => document.content!.map((node) => node.attrs!.id);

it("reproduces the seed, changes arbitration and replays both delivery orders", () => {
  expect(compare("mixed-undo")).toEqual(compare("mixed-undo", defaultSeed));
  expect(workload("row-column", 1).operations).toEqual(
    workload("row-column", defaultSeed).operations.reverse(),
  );
});

describe.each([defaultSeed, 1])("editor comparison, seed %i", (seed) => {
  it.each([
    "move-input",
    "row-column",
    "split-delay",
    "delete-delay",
    "cell-input",
  ] as const)(
    "%s: all three strategies accept the isolated first intent and produce the same edit",
    (scenario) => {
      const result = compare(scenario, seed, 1);
      const expected = result.current[0];
      expect(expected.accepted).toEqual([result.trial.operations[0].id]);
      expect(expected.document).not.toEqual(result.original);
      expect(expected.valid).toBe(true);
      expect(result.full[0]).toEqual(expected);
      expect(result.hybrid[0]).toEqual(expected);
    },
  );

  it.each(scenarios)(
    "%s: converges under duplicate and reverse delivery; acceptance is separate from validity",
    (scenario) => {
      const result = compare(scenario, seed);
      const { operations, deliveries } = result.trial;
      expect(deliveries[0]).not.toEqual(deliveries[1]);
      const expected = operations.map((op) => op.id).sort();
      for (const strategy of strategies) {
        const [a, b] = result[strategy];
        expect(a, strategy).toEqual(b);
        expect(a.accepted.length).toBeGreaterThan(0);
        expect(
          [...a.accepted, ...a.pending.map((p) => p.operation.id)].sort(),
        ).toEqual(expected);
        if (
          scenario !== "delete-delay" &&
          scenario !== "split-boundary" &&
          scenario !== "split-emoji"
        )
          expect(a.accepted, strategy).toEqual(expected);
        expect(a.valid, strategy).toBe(
          !(strategy === "full" && scenario === "row-column"),
        );
        expect(block(a.document, "other")).toEqual(
          block(result.original, "other"),
        );
        expect(block(a.document, "title")).toEqual(
          block(result.original, "title"),
        );
        if (a.valid) {
          const pm = documentSchema.nodeFromJSON(a.document);
          pm.check();
          expect({ ...pm.toJSON(), schemaVersion: 2 }).toEqual(a.document);
          for (const { from, to, blockId, id } of a.placements) {
            const range = TextSelection.create(pm, from, to);
            expect(range.$from.parent.attrs.id).toBe(blockId);
            expect(pm.slice(range.from, range.to).content.toJSON()).toEqual([
              id === "alice" ? local : remote,
            ]);
          }
        }
      }
    },
  );

  it("undoes own text before own move; only the cloned tree loses the peer on structural Undo", () => {
    const both = compare("mixed-undo", seed, 3);
    const once = compare("mixed-undo", seed, 4);
    const twice = compare("mixed-undo", seed);
    const before = block(both.original, "body").content!;
    for (const strategy of strategies) {
      const initialRuns = block(both[strategy][0].document, "body").content!;
      expect(initialRuns.slice(0, 2)).toEqual(
        expect.arrayContaining([local, remote]),
      );
      expect(initialRuns.slice(2)).toEqual(before);
      const first = once[strategy][0].document;
      expect(ids(first)).toEqual(["body", "title", "other", "grid"]);
      expect(block(first, "body").content).toEqual([remote, ...before]);
      const last = twice[strategy][0].document;
      expect(ids(last)).toEqual(ids(both.original));
      expect(block(last, "body").content).toEqual(
        strategy === "full" ? before : [remote, ...before],
      );
    }
  });

  it("moves the same ID and keeps concurrent marked input between the two link spans", () => {
    const result = compare("move-input", seed);
    const [bold, link, br, end] = block(result.original, "body").content!;
    expect(link.marks?.[0]).toMatchObject({
      type: "link",
      attrs: { href: "https://example.org/folio" },
    });
    for (const strategy of strategies) {
      const { document } = result[strategy][0];
      expect(ids(document)).toEqual(["body", "title", "other", "grid"]);
      expect(result[strategy][0].placements).toEqual(
        strategy === "full"
          ? []
          : [
              expect.objectContaining({
                id: "bob",
                blockId: "body",
                offset: 6,
              }),
            ],
      );
      expect(block(document, "body").content).toEqual(
        strategy === "full"
          ? [bold, link, br, end]
          : [
              bold,
              { ...link, text: "参" },
              remote,
              { ...link, text: "照先" },
              br,
              end,
            ],
      );
    }
  });

  it("checks the row/column intersection, cell identities and the existing cell bodies", () => {
    const result = compare("row-column", seed);
    const table = (doc: Doc) => block(doc, "grid");
    for (const strategy of strategies) {
      const rows = table(result[strategy][0].document).content!;
      expect(rows.map((row) => row.attrs!.id)).toEqual(["r1", "r2", "r3"]);
      expect(rows.map((row) => row.content!.length)).toEqual(
        strategy === "full" ? [3, 3, 2] : [3, 3, 3],
      );
      for (const [i, row] of table(result.original).content!.entries())
        expect(rows[i].content!.slice(0, 2)).toEqual(row.content);
      const cells = rows.flatMap((row) => row.content!);
      expect(new Set(cells.map((c) => c.attrs!.id)).size).toBe(cells.length);
    }
    expect(table(result.hybrid[0].document)).toEqual(
      table(result.current[0].document),
    );
  });

  it("routes a pre-split gap in the suffix past the emoji to the new ID, not the left end", () => {
    const result = compare("split-delay", seed);
    const [bold, link, br, end] = block(result.original, "body").content!;
    for (const strategy of strategies) {
      const { document } = result[strategy][0];
      expect(ids(document)).toEqual(["title", "body", "tail", "other", "grid"]);
      expect(result[strategy][0].placements).toMatchObject([
        {
          id: "bob",
          blockId: strategy === "hybrid" ? "tail" : "body",
          offset: 3,
        },
      ]);
      const left = { ...bold, text: "日本語" };
      const right = { ...bold, text: "🌸" };
      expect(block(document, "body").content).toEqual(
        strategy === "hybrid" ? [left] : [left, remote],
      );
      expect(block(document, "tail").content).toEqual(
        strategy === "hybrid"
          ? [
              right,
              { ...link, text: "参" },
              remote,
              { ...link, text: "照先" },
              br,
              end,
            ]
          : [right, link, br, end],
      );
    }
  });

  it("distinguishes the current UTF-16 split rejection from a successfully routed edit", () => {
    const result = compare("split-emoji", seed);
    expect(result.current[0].pending).toEqual([
      { operation: result.trial.operations[0], reason: "SPLIT_UNICODE" },
    ]);
    expect(result.current[0].accepted).toEqual(["bob"]);
    expect(result.hybrid[0].pending).toEqual([]);
    expect(nodeText(block(result.hybrid[0].document, "tail"))).toBe(
      "参相手🌱照先続き",
    );
    expect(nodeText(block(result.full[0].document, "body"))).toBe(
      "日本語🌸相手🌱",
    );
  });

  it("holds an ambiguous boundary with the original marked input rather than guessing a side", () => {
    const result = compare("split-boundary", seed);
    const [split, input] = result.trial.operations;
    expect(input.edit).toEqual({
      kind: "insert",
      blockId: "body",
      offset: 3,
      run: remote,
    });
    expect(result.hybrid[0].pending).toEqual([
      { operation: input, reason: "split-boundary" },
    ]);
    expect(result.hybrid[0].accepted).toEqual([split.id]);
    expect(nodeText(result.hybrid[0].document)).toBe(nodeText(result.original));
    for (const [replica] of [result.current, result.full])
      expect(nodeText(block(replica.document, "body"))).toBe("日本語相手🌱");
  });

  it("never resurrects a deleted block; retained raw input is distinct from a hidden tree edit", () => {
    const result = compare("delete-delay", seed);
    const input = result.trial.operations[1];
    expect(input).toMatchObject({
      actor: "bob",
      base: 0,
      edit: { blockId: "body", run: remote },
    });
    for (const strategy of strategies) {
      const replica = result[strategy][0];
      expect(replica.document.content).toEqual(
        result.original.content!.filter((n) => n.attrs!.id !== "body"),
      );
      expect(replica.accepted).toContain("d");
    }
    expect(result.current[0].pending).toEqual([
      { operation: input, reason: "NODE_MISSING" },
    ]);
    expect(result.hybrid[0].pending).toEqual([
      { operation: input, reason: "deleted" },
    ]);
    expect(result.full[0].accepted).toContain(input.id);
  });

  it("accepts both same-gap inserts once inside the right cell, preserving marks and neighbors", () => {
    const result = compare("cell-input", seed);
    for (const strategy of strategies) {
      const expected = structuredClone(result.original);
      const cell = block(expected, "r2b-p");
      const code = cell.content![0];
      const order =
        strategy === "current" && result.trial.operations[0].actor === "bob"
          ? [remote, local]
          : [local, remote];
      cell.content = [
        { ...code, text: "r" },
        ...order,
        { ...code, text: "2b" },
      ];
      expect(result[strategy][0].document).toEqual(expected);
    }
  });
});
