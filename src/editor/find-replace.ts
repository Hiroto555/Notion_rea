import type { Editor } from "@tiptap/core";
import { findText } from "./text-search";

export interface ReplaceResult {
  replaced: number;
  remaining: number;
}

/**
 * Replace a single match at `matchIndex` in the active TipTap/ProseMirror editor.
 * Returns the number of replacements made (0 or 1) and remaining matches.
 */
export function replaceOneInEditor(
  editor: Editor | null,
  query: string,
  replacement: string,
  matchIndex: number,
): ReplaceResult {
  if (!editor || !query || !editor.isEditable) {
    return { replaced: 0, remaining: 0 };
  }
  const matches = findText(editor.state.doc, query);
  if (!matches.length) return { replaced: 0, remaining: 0 };
  const idx =
    matchIndex >= 0 && matchIndex < matches.length ? matchIndex : 0;
  const target = matches[idx];
  const tr = editor.state.tr.insertText(replacement, target.from, target.to);
  editor.view.dispatch(tr);
  const after = findText(editor.state.doc, query).length;
  return { replaced: 1, remaining: after };
}

/**
 * Replace every occurrence of `query` with `replacement` in a single atomic
 * ProseMirror transaction (reverse order so positions stay valid and Cmd+Z
 * undoes the entire batch in one step).
 */
export function replaceAllInEditor(
  editor: Editor | null,
  query: string,
  replacement: string,
): ReplaceResult {
  if (!editor || !query || !editor.isEditable) {
    return { replaced: 0, remaining: 0 };
  }
  const matches = findText(editor.state.doc, query);
  if (!matches.length) return { replaced: 0, remaining: 0 };
  const tr = editor.state.tr;
  for (let i = matches.length - 1; i >= 0; i -= 1) {
    const match = matches[i];
    tr.insertText(replacement, match.from, match.to);
  }
  editor.view.dispatch(tr);
  const after = findText(editor.state.doc, query).length;
  return { replaced: matches.length, remaining: after };
}
