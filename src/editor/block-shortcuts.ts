import type { Doc } from "../shared/types";
import { editBlocks } from "./blocks";

export type BlockShortcutAction =
  | "move-up"
  | "move-down"
  | "duplicate"
  | "delete";

export interface BlockShortcutResult {
  content: Doc[];
  nextIndex: number;
  changed: boolean;
}

export function resolveBlockShortcutEvent(event: {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}): BlockShortcutAction | null {
  const mod = event.metaKey || event.ctrlKey;
  if (event.altKey && !mod && !event.shiftKey) {
    if (event.key === "ArrowUp") return "move-up";
    if (event.key === "ArrowDown") return "move-down";
  }
  if (mod && event.shiftKey && !event.altKey) {
    const lower = event.key.toLowerCase();
    if (lower === "d") return "duplicate";
    if (event.key === "Backspace") return "delete";
  }
  return null;
}

export function applyBlockShortcut(
  content: Doc[],
  activeIndex: number,
  action: BlockShortcutAction,
): BlockShortcutResult {
  if (activeIndex < 0 || activeIndex >= content.length) {
    return { content, nextIndex: activeIndex, changed: false };
  }
  if (action === "move-up") {
    if (activeIndex === 0) return { content, nextIndex: 0, changed: false };
    return {
      content: editBlocks(content, [activeIndex], "move", activeIndex - 1),
      nextIndex: activeIndex - 1,
      changed: true,
    };
  }
  if (action === "move-down") {
    if (activeIndex >= content.length - 1) {
      return { content, nextIndex: activeIndex, changed: false };
    }
    return {
      content: editBlocks(content, [activeIndex], "move", activeIndex + 2),
      nextIndex: activeIndex + 1,
      changed: true,
    };
  }
  if (action === "duplicate") {
    return {
      content: editBlocks(content, [activeIndex], "duplicate"),
      nextIndex: activeIndex + 1,
      changed: true,
    };
  }
  const nextContent = editBlocks(content, [activeIndex], "delete");
  return {
    content: nextContent,
    nextIndex: Math.min(activeIndex, nextContent.length - 1),
    changed: true,
  };
}
