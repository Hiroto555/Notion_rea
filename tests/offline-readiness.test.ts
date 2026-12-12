import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  evaluateOfflineReadiness, evaluateQuota, supabaseFreeLimits,
  type Fingerprint, type OfflinePage, type QuotaInput, type QuotaMeter, type ReadinessInput,
} from "../src/offline-readiness";
import { sha256 } from "../src/platform/web/attachments";

function fingerprint(text: string): Fingerprint {
  return { size: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
}

function page(text: string, links: Partial<OfflinePage> = {}): OfflinePage {
  return {
    ...fingerprint(text), kind: "page", subpageIds: [], rowIds: [], relatedPageIds: [], attachmentIds: [],
    ...links,
  };
}

function fixture() {
  const pages = new Map<string, OfflinePage>([
    ["root", page("案件", { subpageIds: ["db", "private"], attachmentIds: ["photo"] })],
    ["db", page("見積", { kind: "database", rowIds: ["a", "b", "private"] })],
    ["a", page("明細1", { kind: "row", relatedPageIds: ["b", "client", "private"] })],
    ["b", page("明細2", { kind: "row", attachmentIds: ["invoice", "photo"] })],
    ["client", page("得意先", { relatedPageIds: ["root"], subpageIds: ["contact"] })],
    ["contact", page("担当者", { attachmentIds: ["photo"] })],
    ["other", page("別案件", { attachmentIds: ["other"] })],
    ["private", page("非公開", { subpageIds: ["other"], attachmentIds: ["secret"] })],
  ]);
  const attachments = new Map([
    ["photo", fingerprint("画像")], ["invoice", fingerprint("請求書")],
    ["other", fingerprint("")], ["secret", fingerprint("非公開資料")],
  ]);
  const workspaceId = "personal";
  const readablePageIds = new Set(["root", "db", "a", "b", "client", "contact", "other"]);
  const inventory = { workspaceId, readablePageIds, pages, attachments };
  const local = {
    workspaceId,
    pages: new Map<string, Fingerprint | null>(pages),
    attachments: new Map<string, Fingerprint | null>(attachments),
  };
  return {
    enabled: true, inventory, local,
    selection: { kind: "project", rootPageIds: ["root", "root", "private"] },
  } satisfies ReadinessInput;
}

describe("offline readiness", () => {
  it("is off unless explicitly enabled, without opening an inventory", () => {
    const input = fixture();
    const read = vi.spyOn(input.inventory.pages, "get");
    for (const enabled of [false, undefined]) {
      expect(evaluateOfflineReadiness({ ...input, enabled })).toBeNull();
      expect(evaluateQuota({ ...quota(90), enabled, meters: [] })).toBeNull();
    }
    expect(read).not.toHaveBeenCalled();
  });

  it("includes all rows and transitive related subtrees once, despite overlap and cycles", async () => {
    const input = fixture();
    const blob = new Blob(["請求書"]);
    input.local.attachments.set("invoice", { size: blob.size, sha256: await sha256(blob) });
    const expectedBytes = Buffer.byteLength("案件見積明細1明細2得意先担当者画像請求書");
    expect(evaluateOfflineReadiness(input)).toEqual({
      status: "ready", label: "持ち出し準備完了",
      counts: { pages: 6, rows: 2, subpages: 2, relatedPages: 3, attachments: 2 },
      expectedBytes, missingBytes: 0, missing: [], failures: [],
    });
  });

  it("selects disconnected pages for a workspace, and handles a zero-byte file by identity", () => {
    const input = fixture();
    input.local.attachments.delete("other");
    expect(evaluateOfflineReadiness(input)?.status).toBe("ready");
    const all = { ...input, selection: { kind: "workspace" } } as const;
    expect(evaluateOfflineReadiness(all)).toMatchObject({
      status: "missing", label: "未取得あり", counts: { pages: 7, attachments: 3 },
      missing: [{ kind: "attachment", id: "other" }], missingBytes: 0,
    });
    input.local.attachments.set("other", fingerprint(""));
    expect(evaluateOfflineReadiness(all)?.status).toBe("ready");
  });

  it("never looks up denied roots, subpages, rows, relations or their files, even after revocation", () => {
    const input = fixture();
    input.inventory.readablePageIds.delete("client");
    input.inventory.readablePageIds.delete("contact");
    const reads = [input.inventory, input.local].map(source => ({
      pages: vi.spyOn(source.pages, "get"), attachments: vi.spyOn(source.attachments, "get"),
    }));
    for (const selection of [input.selection, { kind: "workspace" } as const]) {
      const result = evaluateOfflineReadiness({ ...input, selection });
      expect(result?.counts.pages).toBe(selection.kind === "workspace" ? 5 : 4);
      expect(result?.counts.relatedPages).toBe(1);
      for (const read of reads) {
        expect(read.pages).not.toHaveBeenCalledWith("private");
        expect(read.pages).not.toHaveBeenCalledWith("client");
        expect(read.pages).not.toHaveBeenCalledWith("contact");
        expect(read.attachments).not.toHaveBeenCalledWith("secret");
      }
    }
  });

  it("finds missing descendants even when the selected root, database and row are not local", () => {
    const input = fixture();
    for (const id of ["root", "db", "a", "b", "contact"]) input.local.pages.delete(id);
    input.local.attachments.delete("photo");
    expect(evaluateOfflineReadiness(input)).toMatchObject({
      status: "missing", missingBytes: Buffer.byteLength("案件見積明細1明細2担当者画像"),
      missing: [
        ...["root", "db", "a", "b", "contact"].map(id => ({ kind: "page", id })),
        { kind: "attachment", id: "photo" },
      ], failures: [],
    });
  });

  it("prioritizes failed checks without losing the missing list, and rechecks repaired bytes", () => {
    const input = fixture();
    input.local.pages.set("a", fingerprint("明細9"));
    input.local.pages.set("b", null);
    input.local.pages.delete("contact");
    input.local.attachments.set("invoice", fingerprint("注文書"));
    input.local.attachments.set("photo", { ...fingerprint("画像"), size: 1 });
    expect(evaluateOfflineReadiness(input)).toMatchObject({
      status: "failed", label: "検証失敗", missing: [{ kind: "page", id: "contact" }],
      failures: [
        { kind: "page", id: "a", reason: "sha256" },
        { kind: "page", id: "b", reason: "unreadable" },
        { kind: "attachment", id: "photo", reason: "size" },
        { kind: "attachment", id: "invoice", reason: "sha256" },
      ],
    });
    expect(evaluateOfflineReadiness({ ...input, local: fixture().local })?.status).toBe("ready");
  });

  it("fails closed on absent expected entries and matching but malformed fingerprints", () => {
    const input = fixture();
    input.inventory.pages.delete("contact");
    input.inventory.attachments.delete("invoice");
    const invalid = { size: 1, sha256: "x".repeat(64) };
    input.inventory.attachments.set("photo", invalid);
    input.local.attachments.set("photo", invalid);
    input.inventory.pages.set("a", page("明細1", { size: -1, relatedPageIds: ["client"] }));
    expect(evaluateOfflineReadiness(input)).toMatchObject({
      status: "failed", expectedBytes: null,
      failures: ["a", "contact", "photo", "invoice"].map(id => ({ id, reason: "manifest" })),
    });
  });

  it("does not certify an empty selection, mismatched workspace or unsafe byte total", () => {
    const input = fixture();
    for (const rootPageIds of [[], ["private"]]) {
      expect(() => evaluateOfflineReadiness({ ...input, selection: { kind: "project", rootPageIds } }))
        .toThrow("No readable");
    }
    expect(() => evaluateOfflineReadiness({ ...input, local: { ...input.local, workspaceId: "elsewhere" } }))
      .toThrow("workspace");
    input.inventory.attachments.set("invoice", { size: Number.MAX_SAFE_INTEGER, sha256: fingerprint("").sha256 });
    expect(() => evaluateOfflineReadiness(input)).toThrow("overflow");
  });

  it("handles a deep hierarchy without recursive calls", () => {
    const input = fixture();
    const item = page("子");
    for (let i = 1; i <= 12_000; i++) {
      const id = String(i);
      input.inventory.readablePageIds.add(id);
      input.inventory.pages.set(id, { ...item, subpageIds: [String(i - 1)] });
      input.local.pages.set(id, item);
    }
    input.selection.rootPageIds = ["12000"];
    expect(evaluateOfflineReadiness(input)).toMatchObject({ status: "ready", counts: { pages: 12_000 } });
  });
});

function quota(usedBytes: number, limitBytes = 100): QuotaInput {
  return {
    enabled: true, transfer: "new-large", hasVerifiedExternalBackup: true,
    meters: [{ kind: "browser", usedBytes, limitBytes }],
  };
}

describe("offline quota guard", () => {
  it.each([
    ["database", 500_000_000], ["storage", 1_000_000_000], ["transfer", 5_000_000_000],
  ] as const)("checks the exact decimal Free %s boundaries", (kind, limitBytes) => {
    expect(supabaseFreeLimits[kind]).toBe(limitBytes);
    const check = (usedBytes: number) => evaluateQuota({
      ...quota(0), meters: [{ kind, usedBytes, limitBytes }],
    });
    expect(check(limitBytes / 10 * 7 - 1)).toMatchObject({ warning: false, holdTransfer: false });
    expect(check(limitBytes / 10 * 7)).toMatchObject({ warning: true, holdTransfer: false });
    expect(check(limitBytes / 10 * 9 - 1)?.holdTransfer).toBe(false);
    expect(check(limitBytes / 10 * 9)).toMatchObject({ warning: true, holdTransfer: true });
    expect(check(limitBytes + 1)?.holdTransfer).toBe(true);
  });

  it("uses projected usage for each applicable budget without pooling them", () => {
    const meters: QuotaMeter[] = [
      { kind: "database", limitBytes: supabaseFreeLimits.database, usedBytes: 1 },
      { kind: "storage", limitBytes: 100, usedBytes: 69, additionalBytes: 1 },
      { kind: "transfer", limitBytes: 100, usedBytes: 89, additionalBytes: 1 },
      { kind: "browser", limitBytes: 13, usedBytes: 9 },
    ];
    expect(evaluateQuota({ ...quota(0), meters })).toEqual({
      warning: true, holdTransfer: true, recommendExternalBackup: true,
      meters: [
        { kind: "database", warning: false, holdNewLargeTransfer: false },
        { kind: "storage", warning: true, holdNewLargeTransfer: false },
        { kind: "transfer", warning: true, holdNewLargeTransfer: true },
        { kind: "browser", warning: false, holdNewLargeTransfer: false },
      ],
    });
  });

  it.each(["new-small", "resume", "none"] as const)("does not hold %s at 90%%", transfer => {
    expect(evaluateQuota({ ...quota(90), transfer })).toMatchObject({ warning: true, holdTransfer: false });
  });

  it("recommends separate media under pressure or without a verified independent copy", () => {
    expect(evaluateQuota(quota(69))?.recommendExternalBackup).toBe(false);
    expect(evaluateQuota(quota(70))?.recommendExternalBackup).toBe(true);
    for (const hasVerifiedExternalBackup of [undefined, false]) {
      expect(evaluateQuota({ ...quota(0), hasVerifiedExternalBackup })?.recommendExternalBackup).toBe(true);
    }
  });

  it("does not round fractional browser thresholds or overflow when projecting large budgets", () => {
    expect(evaluateQuota(quota(0, 0))?.holdTransfer).toBe(true);
    expect(evaluateQuota(quota(11, 13))?.holdTransfer).toBe(false);
    expect(evaluateQuota(quota(12, 13))?.holdTransfer).toBe(true);
    const max = Number.MAX_SAFE_INTEGER;
    expect(evaluateQuota(quota(8_106_479_329_266_891, max))?.holdTransfer).toBe(false);
    expect(evaluateQuota(quota(8_106_479_329_266_892, max))?.holdTransfer).toBe(true);
    expect(evaluateQuota({ ...quota(0), meters: [
      { kind: "browser", usedBytes: max, limitBytes: max, additionalBytes: 1 },
    ] })?.holdTransfer).toBe(true);
  });

  it("rejects missing, duplicate and invalid measurements rather than treating them as safe", () => {
    const input = quota(0);
    for (const meters of [[], [...input.meters, ...input.meters]]) {
      expect(() => evaluateQuota({ ...input, meters })).toThrow("meter");
    }
    for (const value of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      for (const key of ["limitBytes", "usedBytes", "additionalBytes"]) {
        expect(() => evaluateQuota({ ...input, meters: [{ ...input.meters[0], [key]: value }] }))
          .toThrow(RangeError);
      }
    }
  });
});
