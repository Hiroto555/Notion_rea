import { describe, expect, it } from "vitest";
import { pushRecentPageId, resolveRecentPages } from "../src/renderer/recent-pages";

describe("recent-pages", () => {
  it("deduplicates, prepends latest page, and enforces max length", () => {
    let ids: string[] = [];
    for (const id of ["p1", "p2", "p3", "p2", "p4"]) {
      ids = pushRecentPageId(ids, id, 3);
    }
    expect(ids).toEqual(["p4", "p2", "p3"]);
  });

  it("filters out deleted or excluded pages when resolving", () => {
    const pages = [
      { id: "p1", title: "Alpha" },
      { id: "p3", title: "Gamma" },
    ];
    expect(resolveRecentPages(["p3", "deleted", "p1"], pages, "p3")).toEqual([
      { id: "p1", title: "Alpha" },
    ]);
  });
});
