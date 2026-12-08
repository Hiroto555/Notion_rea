import { describe, expect, it } from "vitest";
import {
  DEFAULT_READING_PREFERENCES,
  isPageFontStyle,
  parseReadingPreferences,
} from "../src/renderer/reading-preferences";

describe("reading-preferences", () => {
  it("validates font styles and falls back safely on invalid JSON", () => {
    expect(isPageFontStyle("sans")).toBe(true);
    expect(isPageFontStyle("serif")).toBe(true);
    expect(isPageFontStyle("mono")).toBe(true);
    expect(isPageFontStyle("comic")).toBe(false);

    expect(parseReadingPreferences(null)).toEqual(DEFAULT_READING_PREFERENCES);
    expect(parseReadingPreferences("{broken")).toEqual(DEFAULT_READING_PREFERENCES);
    expect(
      parseReadingPreferences(JSON.stringify({ font: "invalid", smallText: "yes", focusMode: 1 })),
    ).toEqual(DEFAULT_READING_PREFERENCES);
  });

  it("parses valid reading preferences", () => {
    expect(
      parseReadingPreferences(
        JSON.stringify({ font: "serif", smallText: true, focusMode: true }),
      ),
    ).toEqual({
      font: "serif",
      smallText: true,
      focusMode: true,
    });
  });
});
