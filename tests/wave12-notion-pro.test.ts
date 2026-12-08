import { describe, expect, it } from "vitest";
import {
  buildTimelineModel,
  detectSmartTextMeta,
} from "../src/database/timeline-view";
import {
  addPageComment,
  countOpenComments,
  deletePageComment,
  replyToPageComment,
  toggleResolvePageComment,
} from "../src/renderer/page-comments";
import {
  buildSyncedBlockNode,
  deleteSyncedBlock,
  propagateSyncedBlockToDoc,
  upsertSyncedBlock,
} from "../src/renderer/synced-blocks";
import { requestSchema, type Doc, type Property, type RecordProjection } from "../src/shared/types";
import { validDocument } from "../src/shared/validation";

describe("Wave 12: Direct PDF export schema", () => {
  it("accepts pdf format in export requestSchema", () => {
    const parsed = requestSchema.safeParse({
      type: "export",
      name: "report",
      format: "pdf",
      content: "<html><body>Hello PDF</body></html>",
    });
    expect(parsed.success).toBe(true);
  });
});

describe("Wave 12: Timeline view & Smart cell detection", () => {
  const props: Property[] = [
    { id: "p_date", name: "期限", type: "date" },
    { id: "p_text", name: "メモ", type: "text" },
  ];
  const rows: RecordProjection[] = [
    {
      pageId: "r1",
      databasePageId: "db1",
      revision: 1,
      title: "仕様設計",
      icon: "📐",
      values: { p_date: "2026-12-10" },
      deletedAt: null,
    },
    {
      pageId: "r2",
      databasePageId: "db1",
      revision: 1,
      title: "リリース",
      icon: "🚀",
      values: { p_date: "2026-12-15" },
      deletedAt: null,
    },
    {
      pageId: "r3",
      databasePageId: "db1",
      revision: 1,
      title: "未定タスク",
      icon: "📄",
      values: {},
      deletedAt: null,
    },
  ];

  it("builds timeline bars sorted by date and separates undated rows", () => {
    const model = buildTimelineModel(rows, props, "p_date", new Date("2026-12-08T00:00:00Z"));
    expect(model.dateProperty?.id).toBe("p_date");
    expect(model.bars.map((b) => b.pageId)).toEqual(["r1", "r2"]);
    expect(model.undated.map((u) => u.pageId)).toEqual(["r3"]);
    expect(model.todayIndex).toBeGreaterThanOrEqual(0);
    expect(model.bars[1].dayOffset - model.bars[0].dayOffset).toBe(5);
  });

  it("keeps distant bars on their calendar date when the axis changes scale", () => {
    const distant = { ...rows[1], values: { p_date: "2027-04-17" } };
    const model = buildTimelineModel([rows[0], distant], props, "p_date", new Date("2026-12-08T00:00:00Z"));
    expect(model.days.length).toBeLessThanOrEqual(90);
    expect(model.daysPerTick).toBeGreaterThan(1);
    for (const bar of model.bars) {
      const tick = Math.floor(bar.dayOffset / model.daysPerTick);
      const day = new Date(model.days[tick]);
      day.setUTCDate(day.getUTCDate() + bar.dayOffset % model.daysPerTick);
      expect(day.toISOString().slice(0, 10)).toBe(bar.dateStr);
    }
  });

  it("detects URL, email, and comma-separated multi-select tokens", () => {
    expect(detectSmartTextMeta("https://example.com/docs")).toEqual({
      kind: "url",
      href: "https://example.com/docs",
    });
    expect(detectSmartTextMeta("dev@example.com")).toEqual({
      kind: "email",
      href: "mailto:dev@example.com",
    });
    expect(detectSmartTextMeta("UI, 優先度高, 確認中")).toEqual({
      kind: "multiselect",
      tokens: ["UI", "優先度高", "確認中"],
    });
    expect(detectSmartTextMeta("普通のテキスト")).toEqual({ kind: "text" });
  });
});

describe("Wave 12: Page comments & threads", () => {
  it("adds, replies, resolves, counts, and deletes comments", () => {
    let map = addPageComment({}, "p1", "見出しの文言を見直したい", "導入セクション", 1000);
    expect(countOpenComments(map, "p1")).toBe(1);
    const id = map.p1[0].id;
    expect(map.p1[0].quote).toBe("導入セクション");

    map = replyToPageComment(map, "p1", id, "了解、修正します", 2000);
    expect(map.p1[0].replies).toHaveLength(1);

    map = toggleResolvePageComment(map, "p1", id);
    expect(countOpenComments(map, "p1")).toBe(0);

    map = deletePageComment(map, "p1", id);
    expect(map.p1).toHaveLength(0);
  });
});

describe("Wave 12: Synced blocks & multi-column doc validation", () => {
  it("propagates synced block updates across documents and passes validDocument", () => {
    const created = upsertSyncedBlock([], {
      name: "共通注記",
      content: "初版メモ",
    }, 1000);
    const doc: Doc = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "本文" }] },
        buildSyncedBlockNode(created.saved),
      ],
    };
    expect(validDocument(doc)).toBe(true);

    const updated = upsertSyncedBlock(created.blocks, {
      id: created.saved.id,
      name: "共通注記",
      content: "更新後のメモ\n2行目",
    }, 2000);
    const propagated = propagateSyncedBlockToDoc(doc, updated.saved);
    expect(propagated.updated).toBe(true);
    expect(validDocument(propagated.doc)).toBe(true);
    expect(JSON.stringify(propagated.doc)).toContain("更新後のメモ");

    expect(deleteSyncedBlock(updated.blocks, created.saved.id)).toHaveLength(0);
  });

  it("updates just the marked callout inside another callout and retains its block identity", () => {
    const block = { id: "footer", name: "共通注記", content: "原文", updatedAt: 0 };
    const inner = buildSyncedBlockNode(block);
    inner.attrs = { ...inner.attrs, id: "linked-callout" };
    const outer: Doc = { type: "callout", attrs: { id: "outer", tone: "tip" }, content: [
      { type: "paragraph", content: [{ type: "text", text: "この説明を保持" }] }, inner,
    ] };
    const updated = propagateSyncedBlockToDoc(outer, { ...block, content: "改訂" });
    expect(updated.doc.attrs).toEqual(outer.attrs);
    expect(updated.doc.content?.[0]).toEqual(outer.content?.[0]);
    expect(updated.doc.content?.[1].attrs).toEqual(inner.attrs);
    expect(updated.doc.content?.[1].content?.[1].content?.[0].text).toBe("改訂");
  });

  it("validates /2col and /3col multi-column table nodes against documentSchema", () => {
    const twoColDoc: Doc = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "左カラム" }] }] },
                { type: "tableCell", content: [{ type: "paragraph", content: [{ type: "text", text: "右カラム" }] }] },
              ],
            },
          ],
        },
      ],
    };
    expect(validDocument(twoColDoc)).toBe(true);
  });
});
