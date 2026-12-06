import { describe, expect, it } from "vitest";
import type { Page } from "../src/shared/types";
import {
  addTagToPage,
  countTagUsage,
  normalizeTag,
  removeTagFromPage,
} from "../src/renderer/page-tags";
import {
  computeWorkspaceInsights,
  findUnlinkedMentions,
} from "../src/renderer/workspace-insights";

function makePage(overrides: Partial<Page> & { id: string; title: string }): Page {
  return {
    parentId: null,
    icon: "📄",
    cover: "",
    kind: "page",
    doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "" }] }] },
    database: null,
    favorite: false,
    position: 0,
    createdAt: 100,
    updatedAt: 100,
    deletedAt: null,
    revision: 1,
    ...overrides,
  };
}

describe("Wave 8: page tags, workspace insights & unlinked mentions", () => {
  it("normalizes, adds, removes, and counts tags cleanly", () => {
    expect(normalizeTag("  #Design System  ")).toBe("Design-System");
    let tags = addTagToPage({}, "p1", "#spec");
    tags = addTagToPage(tags, "p1", "SPEC"); // dedup case-insensitive
    tags = addTagToPage(tags, "p2", "spec");
    expect(tags.p1).toEqual(["spec"]);
    expect(countTagUsage(tags, new Set(["p1", "p2"]))).toEqual([
      { tag: "spec", count: 2 },
    ]);
    tags = removeTagFromPage(tags, "p1", "spec");
    expect(tags.p1).toBeUndefined();
  });

  it("computes workspace insights and finds unlinked mentions", () => {
    const target = makePage({ id: "p1", title: "設計書", favorite: true, updatedAt: 200 });
    const other = makePage({
      id: "p2",
      title: "実装メモ",
      updatedAt: 300,
      doc: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: "詳細は設計書を参照して進めること。" }],
          },
        ],
      },
    });
    const db = makePage({ id: "db1", title: "タスク", kind: "database", updatedAt: 150 });
    const trashed = makePage({ id: "p3", title: "削除済み", deletedAt: 500 });

    const insights = computeWorkspaceInsights(
      [target, other, db, trashed],
      new Set(["p1"]),
      { p1: ["docs"], p2: ["docs", "dev"] },
    );
    expect(insights.pageCount).toBe(2);
    expect(insights.databaseCount).toBe(1);
    expect(insights.favoriteCount).toBe(1);
    expect(insights.lockedCount).toBe(1);
    expect(insights.trashedCount).toBe(1);
    expect(insights.topTags[0]).toEqual({ tag: "docs", count: 2 });
    expect(insights.recentlyUpdated[0].id).toBe("p2");

    const mentions = findUnlinkedMentions(target, [target, other, db, trashed]);
    expect(mentions).toHaveLength(1);
    expect(mentions[0].pageId).toBe("p2");
    expect(mentions[0].snippet).toContain("設計書");

    // Already linked pages are excluded
    expect(findUnlinkedMentions(target, [target, other], new Set(["p2"]))).toHaveLength(0);
  });
});
