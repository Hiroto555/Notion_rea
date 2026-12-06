import { describe, expect, it } from "vitest";
import { extractDocumentOutline } from "../src/renderer/document-outline";

describe("extractDocumentOutline", () => {
  it("returns empty array for undefined or headingless documents", () => {
    expect(extractDocumentOutline(undefined)).toEqual([]);
    expect(
      extractDocumentOutline({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "本文" }] }],
      }),
    ).toEqual([]);
  });

  it("extracts headings in document order including nested containers", () => {
    const outline = extractDocumentOutline({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "概要" }] },
        {
          type: "callout",
          content: [
            { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "重要ポイント" }] },
          ],
        },
        { type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "詳細" }] },
        { type: "heading", attrs: { level: 2 }, content: [] },
      ],
    });

    expect(outline).toEqual([
      { index: 0, level: 1, text: "概要" },
      { index: 1, level: 2, text: "重要ポイント" },
      { index: 2, level: 3, text: "詳細" },
      { index: 3, level: 2, text: "無題の見出し" },
    ]);
  });
});
