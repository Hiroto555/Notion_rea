import { describe, expect, it } from "vitest";
import {
  collectExpandableParentIds,
  filterSidebarTree,
  type SidebarFilterablePage,
} from "../src/renderer/sidebar-filter";

const sampleTree: SidebarFilterablePage[] = [
  { id: "root-1", parentId: null, title: "プロジェクト" },
  { id: "child-1", parentId: "root-1", title: "設計書" },
  { id: "leaf-1", parentId: "child-1", title: "API 仕様" },
  { id: "root-2", parentId: null, title: "議事録" },
  { id: "leaf-2", parentId: "root-2", title: "定例ミーティング" },
];

describe("Wave 5: sidebar tree filter & expand helpers", () => {
  it("returns all pages when query is empty", () => {
    const res = filterSidebarTree(sampleTree, "   ");
    expect(res.active).toBe(false);
    expect(res.visibleIds.size).toBe(5);
    expect(res.matchedIds.size).toBe(0);
    expect(res.autoExpandIds.size).toBe(0);
  });

  it("preserves ancestor chains and auto-expands parents for deeply nested matches", () => {
    const res = filterSidebarTree(sampleTree, "api");
    expect(res.active).toBe(true);
    expect([...res.matchedIds]).toEqual(["leaf-1"]);
    expect([...res.visibleIds].sort()).toEqual(["child-1", "leaf-1", "root-1"]);
    expect([...res.autoExpandIds].sort()).toEqual(["child-1", "root-1"]);
  });

  it("handles cyclic parentId defensively without infinite loop", () => {
    const cyclic: SidebarFilterablePage[] = [
      { id: "a", parentId: "b", title: "Alpha" },
      { id: "b", parentId: "a", title: "Beta" },
    ];
    const res = filterSidebarTree(cyclic, "alpha");
    expect(res.matchedIds.has("a")).toBe(true);
    expect(res.visibleIds.has("b")).toBe(true);
  });

  it("collects only parent IDs that have children", () => {
    const parents = collectExpandableParentIds(sampleTree);
    expect([...parents].sort()).toEqual(["child-1", "root-1", "root-2"]);
  });
});
