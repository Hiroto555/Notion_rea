import { describe, expect, it } from "vitest";
import {
  adjacentPageTab,
  reorderPageTabs,
  tabAtIndex,
} from "../src/renderer/page-tabs";
import {
  computeRollupValue,
  emptyRelationConfig,
  getLinkedIds,
  linkRelationRecord,
  unlinkRelationRecord,
  type RelatedItem,
  type RollupColumnDef,
} from "../src/database/relation-rollup";
import { KEYBOARD_SHORTCUT_GROUPS } from "../src/renderer/shortcuts-catalog";

describe("Wave 11: tab ergonomics", () => {
  it("reorders tabs accurately and ignores unknown ids", () => {
    expect(reorderPageTabs(["a", "b", "c", "d"], "c", "a")).toEqual([
      "c",
      "a",
      "b",
      "d",
    ]);
    expect(reorderPageTabs(["a", "b", "c"], "a", "c")).toEqual(["b", "c", "a"]);
    expect(reorderPageTabs(["a", "b"], "missing", "a")).toEqual(["a", "b"]);
  });

  it("cycles adjacent tabs with wrap-around", () => {
    expect(adjacentPageTab(["a", "b", "c"], "a", -1)).toBe("c");
    expect(adjacentPageTab(["a", "b", "c"], "c", 1)).toBe("a");
    expect(adjacentPageTab(["a", "b", "c"], "b", 1)).toBe("c");
    expect(adjacentPageTab(["a"], "a", 1)).toBeNull();
  });

  it("resolves 1-based tab index safely", () => {
    expect(tabAtIndex(["a", "b", "c"], 1)).toBe("a");
    expect(tabAtIndex(["a", "b", "c"], 3)).toBe("c");
    expect(tabAtIndex(["a", "b", "c"], 4)).toBeNull();
    expect(tabAtIndex(["a", "b", "c"], 0)).toBeNull();
  });

  it("documents tab shortcuts in KEYBOARD_SHORTCUT_GROUPS", () => {
    const allKeys = KEYBOARD_SHORTCUT_GROUPS.flatMap((g) =>
      g.items.map((item) => item.keys.join("+")),
    );
    expect(allKeys).toContain("⌘+W");
    expect(allKeys).toContain("⌘+1〜9");
  });
});

describe("Wave 11: DB relation & rollup engine", () => {
  it("links and unlinks related records without duplicates", () => {
    let cfg = emptyRelationConfig();
    cfg = linkRelationRecord(cfg, "rel_1", "row_a", "row_b");
    cfg = linkRelationRecord(cfg, "rel_1", "row_a", "row_b");
    cfg = linkRelationRecord(cfg, "rel_1", "row_a", "row_c");
    expect(getLinkedIds(cfg.links, "rel_1", "row_a")).toEqual(["row_b", "row_c"]);

    cfg = unlinkRelationRecord(cfg, "rel_1", "row_a", "row_b");
    expect(getLinkedIds(cfg.links, "rel_1", "row_a")).toEqual(["row_c"]);
  });

  it("computes count, sum, avg, min, max, percent_checked, count_unique, and show_original rollups", () => {
    const items: RelatedItem[] = [
      { id: "r1", title: "設計", values: { cost: 100, done: true, tag: "A" } },
      { id: "r2", title: "実装", values: { cost: 250, done: false, tag: "B" } },
      { id: "r3", title: "検証", values: { cost: 50, done: true, tag: "A" } },
    ];
    const mk = (
      propertyKey: string,
      aggregation: RollupColumnDef["aggregation"],
    ): RollupColumnDef => ({
      id: "ru_1",
      name: "test",
      relationColumnId: "rel_1",
      propertyKey,
      aggregation,
    });

    expect(computeRollupValue(mk("title", "count"), items)).toBe("3");
    expect(computeRollupValue(mk("tag", "count_unique"), items)).toBe("2");
    expect(computeRollupValue(mk("cost", "sum"), items)).toBe("400");
    expect(computeRollupValue(mk("cost", "avg"), items)).toBe("133.33");
    expect(computeRollupValue(mk("cost", "min"), items)).toBe("50");
    expect(computeRollupValue(mk("cost", "max"), items)).toBe("250");
    expect(computeRollupValue(mk("done", "percent_checked"), items)).toBe("67%");
    expect(computeRollupValue(mk("title", "show_original"), items)).toBe(
      "設計, 実装, 検証",
    );
    expect(computeRollupValue(mk("done", "percent_checked"), [])).toBe("0%");
    expect(computeRollupValue(mk("cost", "sum"), [])).toBe("—");
  });
});
