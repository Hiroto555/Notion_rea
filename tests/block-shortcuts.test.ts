import { describe, expect, it } from "vitest";
import type { Doc } from "../src/shared/types";
import {
  applyBlockShortcut,
  resolveBlockShortcutEvent,
} from "../src/editor/block-shortcuts";

const sample: Doc[] = [
  { type: "paragraph", attrs: { id: "b1" }, content: [{ type: "text", text: "First" }] },
  { type: "paragraph", attrs: { id: "b2" }, content: [{ type: "text", text: "Second" }] },
  { type: "paragraph", attrs: { id: "b3" }, content: [{ type: "text", text: "Third" }] },
];

describe("editor block-shortcuts", () => {
  it("recognizes Alt+ArrowUp/Down, Mod+Shift+D, and Mod+Shift+Backspace", () => {
    expect(
      resolveBlockShortcutEvent({ key: "ArrowUp", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false }),
    ).toBe("move-up");
    expect(
      resolveBlockShortcutEvent({ key: "ArrowDown", altKey: true, ctrlKey: false, metaKey: false, shiftKey: false }),
    ).toBe("move-down");
    expect(
      resolveBlockShortcutEvent({ key: "d", altKey: false, ctrlKey: false, metaKey: true, shiftKey: true }),
    ).toBe("duplicate");
    expect(
      resolveBlockShortcutEvent({ key: "Backspace", altKey: false, ctrlKey: true, metaKey: false, shiftKey: true }),
    ).toBe("delete");
    expect(
      resolveBlockShortcutEvent({ key: "d", altKey: false, ctrlKey: false, metaKey: true, shiftKey: false }),
    ).toBeNull();
  });

  it("moves, duplicates with fresh IDs, and deletes top-level blocks safely", () => {
    const up = applyBlockShortcut(sample, 1, "move-up");
    expect(up.changed).toBe(true);
    expect(up.nextIndex).toBe(0);
    expect(up.content.map((n) => n.attrs?.id)).toEqual(["b2", "b1", "b3"]);

    const down = applyBlockShortcut(sample, 1, "move-down");
    expect(down.changed).toBe(true);
    expect(down.nextIndex).toBe(2);
    expect(down.content.map((n) => n.attrs?.id)).toEqual(["b1", "b3", "b2"]);

    const dup = applyBlockShortcut(sample, 0, "duplicate");
    expect(dup.changed).toBe(true);
    expect(dup.nextIndex).toBe(1);
    expect(dup.content).toHaveLength(4);
    expect(dup.content[1].attrs?.id).not.toBe("b1");

    const del = applyBlockShortcut(sample, 2, "delete");
    expect(del.changed).toBe(true);
    expect(del.nextIndex).toBe(1);
    expect(del.content.map((n) => n.attrs?.id)).toEqual(["b1", "b2"]);
  });
});
