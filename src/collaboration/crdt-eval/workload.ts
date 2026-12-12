import { Fragment } from "@tiptap/pm/model";
import { documentSchema } from "../../shared/editor-schema";
import type { Doc } from "../../shared/types";
import type { EditorAtomic } from "../runtime/contract";
import { initialState } from "../runtime/document";
import { seedTables } from "../runtime/table-commands";

export const incarnation = "evaluation";
export const defaultSeed = 0x4f0110;
export const scenarios = [
  "mixed-undo",
  "move-input",
  "row-column",
  "split-delay",
  "delete-delay",
  "split-boundary",
  "split-emoji",
  "cell-input",
] as const;
export type Scenario = (typeof scenarios)[number];

export type Structure = Extract<
  EditorAtomic,
  {
    kind:
      | "block.move"
      | "block.split"
      | "block.delete"
      | "table.row.insert"
      | "table.column.insert";
  }
>;
export type Insert = {
  kind: "insert";
  blockId: string;
  offset: number;
  run: Doc;
};
export type Operation = {
  id: string;
  actor: "alice" | "bob";
  // Number of prior intents visible to the author, not delivery time.
  base: number;
  edit: Structure | Insert | { kind: "undo" };
};

function paragraph(id: string, ...content: Doc[]): Doc {
  return { type: "paragraph", attrs: { id }, content };
}

function text(value: string, mark: string): Doc {
  return { type: "text", text: value, marks: [{ type: mark }] };
}

const afterEmoji = "日本語🌸".length;

export function fixture() {
  const table: Doc = {
    type: "table",
    attrs: { id: "grid" },
    content: ["r1", "r2"].map((row) => ({
      type: "tableRow",
      attrs: { id: row },
      content: ["a", "b"].map((column) => ({
        type: row === "r1" ? "tableHeader" : "tableCell",
        attrs: { id: row + column },
        content: [paragraph(row + column + "-p", text(row + column, "code"))],
      })),
    })),
  };
  const document: Doc = {
    type: "doc",
    schemaVersion: 2,
    content: [
      {
        type: "heading",
        attrs: { id: "title", level: 2 },
        content: [text("共同編集", "underline")],
      },
      paragraph(
        "body",
        text("日本語🌸", "bold"),
        {
          type: "text",
          text: "参照先",
          marks: [
            { type: "link", attrs: { href: "https://example.org/folio" } },
          ],
        },
        { type: "hardBreak" },
        text("続き", "italic"),
      ),
      paragraph("other", text("別段落", "strike")),
      table,
    ],
  };
  return seedTables(initialState(document), incarnation);
}

// PM offsets count UTF-16 units and inline leaf nodes, not Unicode code points.
export function insertRun(block: Doc, offset: number, run: Doc): Doc[] {
  const { content } = documentSchema.nodeFromJSON(block);
  const value = documentSchema.nodeFromJSON(run);
  return content
    .cut(0, offset)
    .append(Fragment.from(value))
    .append(content.cut(offset))
    .toJSON();
}

export function workload(
  scenario: Scenario,
  seed = defaultSeed,
  through?: number,
) {
  let state = seed >>> 0;
  function shuffle<T>(values: T[]) {
    const copy = [...values];
    for (let i = copy.length - 1; i > 0; i--) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const j = Math.floor((state / 2 ** 32) * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }
  const move: Operation = {
    id: "m",
    actor: "alice",
    base: 0,
    edit: {
      kind: "block.move",
      blockId: "body",
      parentId: null,
      beforeId: "title",
    },
  };
  function input(
    actor: Operation["actor"],
    base: number,
    offset: number,
    blockId = "body",
  ): Operation {
    const run =
      actor === "alice" ? text("自分", "underline") : text("相手🌱", "italic");
    return {
      id: actor,
      actor,
      base,
      edit: { kind: "insert", blockId, offset, run },
    };
  }
  function intents(): Operation[] {
    switch (scenario) {
      case "mixed-undo":
        return [
          move,
          ...shuffle([input("alice", 1, 0), input("bob", 1, 0)]),
          { id: "u1", actor: "alice", base: 3, edit: { kind: "undo" } },
          { id: "u2", actor: "alice", base: 4, edit: { kind: "undo" } },
        ];
      case "move-input":
        return shuffle([move, input("bob", 0, afterEmoji + 1)]);
      case "row-column":
        return shuffle<Operation>([
          {
            id: "row",
            actor: "alice",
            base: 0,
            edit: {
              kind: "table.row.insert",
              tableId: "grid",
              rowId: "r3",
              beforeId: null,
            },
          },
          {
            id: "col",
            actor: "bob",
            base: 0,
            edit: {
              kind: "table.column.insert",
              tableId: "grid",
              columnId: "c3",
              beforeId: null,
            },
          },
        ]);
      case "split-delay":
      case "split-emoji":
      case "split-boundary": {
        const splitAt =
          scenario === "split-emoji" ? afterEmoji : "日本語".length;
        return [
          {
            id: "s",
            actor: "alice",
            base: 0,
            edit: {
              kind: "block.split",
              blockId: "body",
              newId: "tail",
              offset: splitAt,
            },
          },
          input(
            "bob",
            0,
            scenario === "split-boundary" ? splitAt : afterEmoji + 1,
          ),
        ];
      }
      case "delete-delay":
        return [
          {
            id: "d",
            actor: "alice",
            base: 0,
            edit: { kind: "block.delete", blockId: "body" },
          },
          input("bob", 0, afterEmoji + 1),
        ];
      case "cell-input":
        return shuffle([
          input("alice", 0, 1, "r2b-p"),
          input("bob", 0, 1, "r2b-p"),
        ]);
    }
  }
  const operations = intents().slice(0, through);
  const ids = operations.map((op) => op.id);
  if (new Set(ids).size !== ids.length) throw new Error("Duplicate intent ID");
  const order = shuffle(ids);
  const delivery = [...order, ...order];
  return {
    scenario,
    seed,
    operations,
    deliveries: [delivery, [...delivery].reverse()],
  };
}
export type Projection = {
  document: Doc;
  pending: { operation: Operation; reason: string }[];
};
