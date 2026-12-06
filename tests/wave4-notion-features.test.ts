import { describe, expect, it } from "vitest";
import { PAGE_COVER_PRESETS, resolveCoverPreset } from "../src/renderer/page-covers";
import { toggleLockedPageId } from "../src/renderer/page-locks";
import { applySearchFilters } from "../src/renderer/search-filter";

describe("page-covers, page-locks, and search-filter", () => {
  it("resolves valid cover presets and rejects unknown IDs", () => {
    expect(PAGE_COVER_PRESETS.length).toBeGreaterThanOrEqual(8);
    expect(resolveCoverPreset("aurora")?.label).toBe("オーロラ");
    expect(resolveCoverPreset("unknown")).toBeNull();
    expect(resolveCoverPreset(undefined)).toBeNull();
  });

  it("toggles locked page IDs immutably", () => {
    const initial = new Set<string>(["p1"]);
    const added = toggleLockedPageId(initial, "p2");
    expect(added.has("p1")).toBe(true);
    expect(added.has("p2")).toBe(true);
    expect(initial.has("p2")).toBe(false);

    const removed = toggleLockedPageId(added, "p1");
    expect(removed.has("p1")).toBe(false);
    expect(removed.has("p2")).toBe(true);
  });

  it("filters search items by kind/favorite and sorts by updatedAt", () => {
    const items = [
      { id: "p1", kind: "page" as const, favorite: false, updatedAt: 100 },
      { id: "d1", kind: "database" as const, favorite: true, updatedAt: 300 },
      { id: "p2", kind: "page" as const, favorite: true, updatedAt: 200 },
    ];
    expect(applySearchFilters(items, "all", "relevance").map((i) => i.id)).toEqual([
      "p1",
      "d1",
      "p2",
    ]);
    expect(applySearchFilters(items, "all", "updated").map((i) => i.id)).toEqual([
      "d1",
      "p2",
      "p1",
    ]);
    expect(applySearchFilters(items, "database", "relevance").map((i) => i.id)).toEqual([
      "d1",
    ]);
    expect(applySearchFilters(items, "page", "relevance").map((i) => i.id)).toEqual([
      "p1",
      "p2",
    ]);
    expect(applySearchFilters(items, "favorite", "updated").map((i) => i.id)).toEqual([
      "d1",
      "p2",
    ]);
  });
});
