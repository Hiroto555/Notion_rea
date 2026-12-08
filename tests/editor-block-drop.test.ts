import { describe, expect, it } from "vitest";
import {
  closeHistory,
  history,
  redo,
  undo,
  undoDepth,
} from "@tiptap/pm/history";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { documentSchema } from "../src/shared/editor-schema";
import type { Doc } from "../src/shared/types";
import { blockIdentityPlugin } from "../src/editor/block-identity";
import { richStructureGuardPlugin } from "../src/editor/rich-structure-guard";
import {
  blockDragScrollSpeed,
  blockDropPlanner,
  blockDropSide,
  blockDropTransaction,
} from "../src/editor/block-drop";

function paragraph(id: string): Doc {
  return {
    type: "paragraph",
    attrs: { id },
    content: [{ type: "text", text: id, marks: [{ type: "bold" }] }],
  };
}

function listItem(id: string, ...extra: Doc[]): Doc {
  return {
    type: "listItem",
    attrs: { id },
    content: [paragraph(`${id}-text`), ...extra],
  };
}

const list = (id: string, ...content: Doc[]): Doc => ({
  type: "bulletList",
  attrs: { id },
  content,
});
const ids = (node: PMNode) =>
  node.content.content.map((child) => child.attrs.id);
const init = (...content: Doc[]) =>
  EditorState.create({
    doc: documentSchema.nodeFromJSON({ type: "doc", content }),
    plugins: [history(), blockIdentityPlugin(), richStructureGuardPlugin()],
  });

describe("editor grip drop", () => {
  it("chooses an insertion edge from the body midpoint and scrolls only near viewport edges", () => {
    expect(blockDropSide(119, 100, 140)).toBe("before");
    expect(blockDropSide(120, 100, 140)).toBe("after");
    expect(blockDropSide(380, 40, 400)).toBe("after");
    const speed = (y: number) => blockDragScrollSpeed(y, 100, 500);
    expect(speed(99)).toBe(0);
    expect(speed(100)).toBeLessThan(speed(150));
    expect(speed(300)).toBe(0);
    expect(speed(499)).toBeGreaterThan(speed(450));
    expect(speed(500)).toBe(0);
    expect(blockDragScrollSpeed(115, 100, 130)).toBe(0);
  });

  it("moves after a target or to the end, preserving document order and content", () => {
    const state = init(...["a", "b", "c", "d", "e"].map(paragraph));
    const after = blockDropTransaction(state, ["c", "b"], {
      id: "d",
      side: "after",
    })!;
    expect(ids(after.doc)).toEqual(["a", "d", "b", "c", "e"]);
    expect(after.doc.child(2)).toBe(state.doc.child(1));
    expect(after.doc.child(3)).toBe(state.doc.child(2));
    expect(after.doc.firstChild).toBe(state.doc.firstChild);
    expect(after.doc.lastChild).toBe(state.doc.lastChild);
    const end = blockDropTransaction(state.apply(after), ["a"], {
      side: "end",
    })!;
    expect(ids(end.doc)).toEqual(["d", "b", "c", "e", "a"]);
    expect(ids(state.doc)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("moves a nested group in one undoable operation without affecting surrounding blocks", () => {
    let state = init(
      paragraph("start"),
      list("list", listItem("one"), listItem("two"), listItem("three")),
      paragraph("end"),
    );
    state = state.apply(state.tr.insertText("Prior ", 1));
    const before = state.doc;
    const drop = blockDropTransaction(state, ["one", "two"], {
      id: "three",
      side: "after",
    })!;
    expect(drop.steps).toHaveLength(1);
    state = state.apply(drop);
    const moved = state.doc;
    expect(ids(moved.child(1))).toEqual(["three", "one", "two"]);
    expect(moved.child(1).child(1)).toBe(before.child(1).child(0));
    expect(moved.child(1).child(2)).toBe(before.child(1).child(1));
    expect(moved.firstChild).toBe(before.firstChild);
    expect(moved.lastChild).toBe(before.lastChild);
    expect(undoDepth(state)).toBe(2);
    expect(
      blockDropTransaction(state, ["one", "two"], {
        id: "two",
        side: "before",
      }),
    ).toBeNull();
    const dispatch = (tr: Parameters<EditorState["apply"]>[0]) => {
      state = state.apply(tr);
    };
    expect(undo(state, dispatch)).toBe(true);
    expect(state.doc.eq(before)).toBe(true);
    expect(redo(state, dispatch)).toBe(true);
    expect(state.doc.eq(moved)).toBe(true);
    state = state.apply(closeHistory(state.tr));
    state = state.apply(state.tr.insertText("Next "));
    expect(undoDepth(state)).toBe(3);
    expect(undo(state, dispatch)).toBe(true);
    expect(state.doc.eq(moved)).toBe(true);
  });

  it("allows a single nested move between compatible parents, including beside its former ancestor", () => {
    const original = init(
      list(
        "left",
        listItem("one", list("inner", listItem("deep"), listItem("stays"))),
        listItem("two"),
      ),
      list("right", listItem("three")),
    );
    const between = blockDropTransaction(original, ["two"], {
      id: "three",
      side: "before",
    })!;
    expect(ids(between.doc.child(0))).toEqual(["one"]);
    expect(ids(between.doc.child(1))).toEqual(["two", "three"]);
    expect(between.doc.child(1).firstChild).toBe(
      original.doc.child(0).lastChild,
    );
    const outside = blockDropTransaction(original, ["deep"], {
      id: "one",
      side: "after",
    })!;
    expect(ids(outside.doc.child(0))).toEqual(["one", "deep", "two"]);
    expect(ids(outside.doc.child(0).firstChild!.lastChild!)).toEqual(["stays"]);
  });

  it("resolves the IDs in the drop-time document, rejecting missing or split selections", () => {
    const current = init(...["new", "d", "b", "c", "e"].map(paragraph));
    const result = blockDropTransaction(current, ["b", "c"], {
      id: "d",
      side: "before",
    })!;
    expect(ids(result.doc)).toEqual(["new", "b", "c", "d", "e"]);
    for (const selection of [
      ["missing", "b"],
      ["b", "e"],
      ["b", "b"],
    ])
      expect(
        blockDropTransaction(current, selection, { id: "d", side: "before" }),
      ).toBeNull();
    expect(
      blockDropTransaction(current, ["b"], { id: "missing", side: "before" }),
    ).toBeNull();
    expect(
      blockDropPlanner(current.doc)(["b", "c"], { id: "d", side: "after" }),
    ).toBe("unchanged");
    expect(blockDropTransaction(current, ["e"], { side: "end" })).toBeNull();
    expect(undoDepth(current)).toBe(0);
  });

  it("carries gripless blocks between the selected sibling endpoints", () => {
    const inner = list("inner", listItem("child"));
    const state = init(
      list(
        "outer",
        listItem(
          "outer-item",
          paragraph("a"),
          inner,
          paragraph("b"),
          paragraph("c"),
        ),
      ),
    );
    const tr = blockDropTransaction(state, ["a", "inner", "b"], {
      id: "c",
      side: "after",
    })!;
    expect(ids(tr.doc.firstChild!.firstChild!)).toEqual([
      "outer-item-text",
      "c",
      "a",
      "inner",
      "b",
    ]);
    expect(tr.doc.firstChild!.firstChild!.child(3)).toBe(
      state.doc.firstChild!.firstChild!.child(2),
    );
  });

  it("rejects descendants, cross-parent groups, table internals and schema-invalid moves", () => {
    const state = init(
      list(
        "left",
        listItem("one", list("inner", listItem("deep"))),
        listItem("two"),
      ),
      list("right", listItem("lonely")),
      {
        type: "table",
        attrs: { id: "table" },
        content: [
          {
            type: "tableRow",
            attrs: { id: "row" },
            content: [
              {
                type: "tableCell",
                attrs: { id: "cell" },
                content: [paragraph("cell-body")],
              },
            ],
          },
        ],
      },
      {
        type: "blockquote",
        attrs: { id: "quote" },
        content: [paragraph("quote-a"), paragraph("quote-b")],
      },
    );
    const plan = blockDropPlanner(state.doc);
    expect(plan(["one"], { id: "deep", side: "before" })).toBeNull();
    expect(plan(["one", "two"], { id: "lonely", side: "after" })).toBeNull();
    expect(plan(["lonely"], { id: "two", side: "before" })).toBeNull();
    expect(plan(["one"], { id: "quote-a", side: "before" })).toBeNull();
    expect(plan(["quote-a"], { id: "cell-body", side: "after" })).toBeNull();
    expect(plan(["row"], { id: "quote-a", side: "before" })).toBeNull();
    expect(plan(["quote-a"], { side: "end" })).toBeNull();
    expect(undoDepth(state)).toBe(0);
  });
});
