import { describe, expect, it } from "vitest";
import { getSchema, type Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState } from "@tiptap/pm/state";
import {
  replaceAllInEditor,
  replaceOneInEditor,
} from "../src/editor/find-replace";
import {
  computeWritingGoalProgress,
  loadWritingGoals,
  saveWritingGoals,
} from "../src/renderer/writing-goals";

function createHeadlessEditor(text: string, editable = true): Editor {
  const schema = getSchema([StarterKit]);
  const doc = schema.node("doc", null, [
    schema.node("paragraph", null, text ? [schema.text(text)] : []),
  ]);
  let state = EditorState.create({ schema, doc });
  const fake = {
    get state() {
      return state;
    },
    isEditable: editable,
    view: {
      dispatch(tr: typeof state.tr) {
        state = state.apply(tr);
      },
    },
    getText() {
      return state.doc.textContent;
    },
  };
  return fake as unknown as Editor;
}

describe("Wave 6: in-page find & replace + writing goals", () => {
  it("replaces a single match and all matches cleanly via ProseMirror transactions", () => {
    const editor = createHeadlessEditor(
      "Folio is fast. Folio is local-first. folio rocks.",
    );

    const one = replaceOneInEditor(editor, "Folio", "NotionClone", 1);
    expect(one.replaced).toBe(1);
    expect(editor.getText()).toContain(
      "Folio is fast. NotionClone is local-first.",
    );

    const all = replaceAllInEditor(editor, "folio", "WorkspaceApp");
    expect(all.replaced).toBe(2);
    expect(all.remaining).toBe(0);
    expect(editor.getText()).toBe(
      "WorkspaceApp is fast. NotionClone is local-first. WorkspaceApp rocks.",
    );
  });

  it("refuses replacement when editor is read-only (locked page)", () => {
    const editor = createHeadlessEditor("Locked text stays locked.", false);
    const res = replaceAllInEditor(editor, "Locked", "Changed");
    expect(res.replaced).toBe(0);
    expect(editor.getText()).toBe("Locked text stays locked.");
  });

  it("computes writing goal progress accurately", () => {
    expect(computeWritingGoalProgress(250, 1000)).toEqual({
      target: 1000,
      current: 250,
      percent: 25,
      remaining: 750,
      completed: false,
    });
    expect(computeWritingGoalProgress(1200, 1000)).toEqual({
      target: 1000,
      current: 1200,
      percent: 100,
      remaining: 0,
      completed: true,
    });
  });

  it("loads and saves writing goals safely when localStorage is absent", () => {
    expect(loadWritingGoals()).toEqual({});
    expect(() => saveWritingGoals({ p1: 1500 })).not.toThrow();
  });
});
