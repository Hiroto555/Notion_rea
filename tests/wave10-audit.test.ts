import { describe, expect, it } from "vitest";
import { KEYBOARD_SHORTCUT_GROUPS } from "../src/renderer/shortcuts-catalog";
import { PAGE_TEMPLATES } from "../src/renderer/page-templates";
import { PAGE_COVER_PRESETS } from "../src/renderer/page-covers";

describe("Wave 10: Notion-clone feature completeness & catalog audit", () => {
  it("documents updated slash commands and find/replace in shortcuts catalog", () => {
    const allKeys = KEYBOARD_SHORTCUT_GROUPS.flatMap((g) =>
      g.items.flatMap((i) => i.keys),
    );
    expect(allKeys).toContain("/toc");
    expect(allKeys).toContain("/today");
    expect(allKeys).toContain("/meeting");
    expect(allKeys).toContain("⌥");
  });

  it("ships complete page template gallery and cover presets", () => {
    expect(PAGE_TEMPLATES.length).toBeGreaterThanOrEqual(6);
    expect(PAGE_COVER_PRESETS.length).toBeGreaterThanOrEqual(8);
  });
});
