import type { Doc, Page } from "../shared/types";

const WEEKDAYS_JA = ["日", "月", "火", "水", "木", "金", "土"] as const;

export function dailyNoteTitle(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const w = WEEKDAYS_JA[date.getDay()];
  return `${y}-${m}-${d} (${w})`;
}

export function findDailyNote(
  pages: readonly Page[],
  date = new Date(),
): Page | undefined {
  const title = dailyNoteTitle(date);
  return pages.find((p) => !p.deletedAt && p.title.trim() === title);
}

export function buildDailyNoteDoc(date = new Date()): Doc {
  const title = dailyNoteTitle(date);
  return {
    type: "doc",
    content: [
      {
        type: "callout",
        attrs: { tone: "note" },
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: `${title} のデイリーノート` }],
          },
        ],
      },
      {
        type: "heading",
        attrs: { level: 2 },
        content: [{ type: "text", text: "今日の最優先 (Top 3)" }],
      },
      {
        type: "taskList",
        content: [
          {
            type: "taskItem",
            attrs: { checked: false },
            content: [{ type: "paragraph", content: [{ type: "text", text: "1. " }] }],
          },
          {
            type: "taskItem",
            attrs: { checked: false },
            content: [{ type: "paragraph", content: [{ type: "text", text: "2. " }] }],
          },
          {
            type: "taskItem",
            attrs: { checked: false },
            content: [{ type: "paragraph", content: [{ type: "text", text: "3. " }] }],
          },
        ],
      },
      {
        type: "heading",
        attrs: { level: 2 },
        content: [{ type: "text", text: "メモ・ログ" }],
      },
      { type: "paragraph" },
      {
        type: "heading",
        attrs: { level: 2 },
        content: [{ type: "text", text: "振り返り" }],
      },
      {
        type: "bulletList",
        content: [
          {
            type: "listItem",
            content: [{ type: "paragraph", content: [{ type: "text", text: "よかったこと: " }] }],
          },
          {
            type: "listItem",
            content: [{ type: "paragraph", content: [{ type: "text", text: "明日やること: " }] }],
          },
        ],
      },
    ],
  };
}
