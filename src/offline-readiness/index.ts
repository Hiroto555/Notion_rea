export * from "./quota";

export type Fingerprint = Readonly<{ size: number; sha256: string }>;

/** One offline payload per page, including its settings or record values, not just the document. */
export type OfflinePage = Fingerprint & Readonly<{
  kind: "page" | "database" | "row";
  subpageIds: readonly string[];
  /** All members, including nested records, independent of the current DB view. */
  rowIds: readonly string[];
  relatedPageIds: readonly string[];
  /** File bytes referenced by this page, including covers, embedded files and record cells. */
  attachmentIds: readonly string[];
}>;

type Inventory = Readonly<{
  workspaceId: string;
  /** Authoritative allowlist, independent of which pages have been downloaded. */
  readablePageIds: ReadonlySet<string>;
  pages: ReadonlyMap<string, OfflinePage>;
  attachments: ReadonlyMap<string, Fingerprint>;
}>;

/** Computed from actual local bytes. Absent means not fetched, null means verification failed. */
type LocalChecks = Readonly<{
  workspaceId: string;
  pages: ReadonlyMap<string, Fingerprint | null>;
  attachments: ReadonlyMap<string, Fingerprint | null>;
}>;

export type ReadinessInput = Readonly<{
  enabled?: boolean;
  selection: { kind: "workspace" } | { kind: "project"; rootPageIds: readonly string[] };
  inventory: Inventory;
  local: LocalChecks;
}>;

const labels = { ready: "持ち出し準備完了", missing: "未取得あり", failed: "検証失敗" } as const;
type Target = { kind: "page" | "attachment"; id: string };
type Failure = Target & { reason: "manifest" | "unreadable" | "size" | "sha256" };

function validSize(size: number) {
  return Number.isSafeInteger(size) && size >= 0;
}

function validHash(hash: string) {
  return typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash);
}

/** Only traverse the expected graph: missing or corrupt local pages cannot hide dependencies. */
export function evaluateOfflineReadiness(input: ReadinessInput) {
  if (input.enabled !== true) return null;
  const { selection, inventory, local } = input;
  if (!inventory.workspaceId.trim() || inventory.workspaceId !== local.workspaceId)
    throw new Error("Invalid offline workspace");

  const pages = new Set<string>();
  const subpages = new Set<string>();
  const rows = new Set<string>();
  const related = new Set<string>();
  const attachments = new Set<string>();
  const missing: Target[] = [];
  const failures: Failure[] = [];
  let expectedBytes = 0;
  let missingBytes = 0;

  function check(target: Target, expected: Fingerprint | undefined, actual: Fingerprint | null | undefined) {
    if (!expected || !validSize(expected.size) || !validHash(expected.sha256)) {
      failures.push({ ...target, reason: "manifest" });
      return;
    }
    expectedBytes += expected.size;
    if (!Number.isSafeInteger(expectedBytes)) throw new RangeError("Offline size overflow");
    if (actual === undefined) {
      missing.push(target);
      missingBytes += expected.size;
    } else if (actual === null) {
      failures.push({ ...target, reason: "unreadable" });
    } else if (actual.size !== expected.size) {
      failures.push({ ...target, reason: "size" });
    } else if (actual.sha256 !== expected.sha256) {
      failures.push({ ...target, reason: "sha256" });
    }
  }

  function include(ids: Iterable<string>, category?: Set<string>) {
    for (const id of ids) {
      if (!inventory.readablePageIds.has(id)) continue;
      pages.add(id);
      category?.add(id);
    }
  }

  include(selection.kind === "workspace" ? inventory.readablePageIds : selection.rootPageIds);
  if (!pages.size) throw new Error("No readable offline targets");
  // Set iteration visits newly added IDs once, even for cyclic relations and deep trees.
  for (const id of pages) {
    const page = inventory.pages.get(id);
    check({ kind: "page", id }, page, local.pages.get(id));
    if (!page) continue;
    if (page.kind === "row") rows.add(id);
    include(page.subpageIds, subpages);
    include(page.rowIds, rows);
    include(page.relatedPageIds, related);
    for (const file of page.attachmentIds) attachments.add(file);
  }
  for (const id of attachments) {
    check({ kind: "attachment", id }, inventory.attachments.get(id), local.attachments.get(id));
  }

  const status = failures.length ? "failed" : missing.length ? "missing" : "ready";
  return {
    status, label: labels[status],
    // Categories can overlap: a related record is still one page and one payload.
    counts: {
      pages: pages.size, subpages: subpages.size, rows: rows.size,
      relatedPages: related.size, attachments: attachments.size,
    },
    expectedBytes: failures.some(failure => failure.reason === "manifest") ? null : expectedBytes,
    missingBytes, missing, failures,
  } as const;
}
