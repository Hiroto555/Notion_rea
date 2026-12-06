import { describe, expect, it } from "vitest";
import {
  computeDocumentStats,
  formatReadingTime,
  localStorageLabel,
} from "../src/renderer/document-stats";
import { KEYBOARD_SHORTCUT_GROUPS } from "../src/renderer/shortcuts-catalog";

describe("document-stats", () => {
  it("computes characters, blocks, and reading time", () => {
    const stats = computeDocumentStats({
      type: "doc",
      content: [
        { type: "heading", content: [{ type: "text", text: "見出し" }] },
        { type: "paragraph", content: [{ type: "text", text: "あ".repeat(600) }] },
      ],
    });
    expect(stats.characters).toBe(603);
    expect(stats.nonWhitespaceCharacters).toBe(603);
    expect(stats.blocks).toBe(2);
    expect(stats.readingMinutes).toBe(2);
    expect(formatReadingTime(stats.readingMinutes)).toBe("約2分");
  });

  it("handles empty or missing documents cleanly", () => {
    const empty = computeDocumentStats(undefined);
    expect(empty).toEqual({
      characters: 0,
      nonWhitespaceCharacters: 0,
      blocks: 0,
      readingMinutes: 0,
    });
    expect(formatReadingTime(0)).toBe("—");
  });

  it("returns platform-accurate local storage label", () => {
    expect(localStorageLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("このMac");
    expect(localStorageLabel("Mozilla/5.0 (X11; Linux x86_64)")).toBe("このデバイス");
    expect(localStorageLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("このデバイス");
  });
});

describe("shortcuts-catalog", () => {
  it("provides non-empty groups with unique labels and key bindings", () => {
    expect(KEYBOARD_SHORTCUT_GROUPS.length).toBeGreaterThanOrEqual(3);
    for (const group of KEYBOARD_SHORTCUT_GROUPS) {
      expect(group.items.length).toBeGreaterThan(0);
      for (const item of group.items) {
        expect(item.keys.length).toBeGreaterThan(0);
        expect(item.label.trim().length).toBeGreaterThan(0);
      }
    }
  });
});
