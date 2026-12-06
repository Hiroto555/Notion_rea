import { describe, expect, it } from "vitest";
import type { Page } from "../src/shared/types";
import {
  buildDailyNoteDoc,
  dailyNoteTitle,
  findDailyNote,
} from "../src/renderer/daily-notes";
import {
  closePageTab,
  openPageTab,
  prunePageTabs,
} from "../src/renderer/page-tabs";
import { buildPrintReadyHtml } from "../src/renderer/page-export-html";

describe("Wave 9: daily notes, page tabs & print-ready HTML export", () => {
  it("formats daily note titles, detects existing notes, and builds structured docs", () => {
    const d = new Date(2026, 11, 6); // 2026-12-06 (Sunday)
    expect(dailyNoteTitle(d)).toBe("2026-12-06 (日)");
    const doc = buildDailyNoteDoc(d);
    expect(doc.content?.length).toBeGreaterThan(4);

    const existing: Page = {
      id: "daily-1",
      parentId: null,
      title: "2026-12-06 (日)",
      icon: "📅",
      cover: "",
      kind: "page",
      doc,
      database: null,
      favorite: false,
      position: 0,
      createdAt: 1,
      updatedAt: 1,
      deletedAt: null,
      revision: 1,
    };
    expect(findDailyNote([existing], d)?.id).toBe("daily-1");
  });

  it("opens, caps, closes, and prunes page tabs cleanly", () => {
    let tabs = openPageTab([], "p1", 3);
    tabs = openPageTab(tabs, "p2", 3);
    tabs = openPageTab(tabs, "p3", 3);
    tabs = openPageTab(tabs, "p4", 3);
    expect(tabs).toEqual(["p2", "p3", "p4"]);

    const closed = closePageTab(tabs, "p3", "p3");
    expect(closed.tabs).toEqual(["p2", "p4"]);
    expect(closed.nextActiveId).toBe("p4");

    expect(prunePageTabs(["p2", "p4"], new Set(["p4"]))).toEqual(["p4"]);
  });

  it("builds print-ready HTML with escaped title and print CSS", () => {
    const html = buildPrintReadyHtml('<script>x</script>仕様', "<p>本文</p>");
    expect(html).toContain("&lt;script&gt;x&lt;/script&gt;仕様");
    expect(html).toContain("@media print");
    expect(html).toContain("<article><p>本文</p></article>");
  });
});
