import { blankDoc, isDocument, type Doc, type Page, type PagePatch } from "../../shared/types";

export class PageInputError extends Error {}

export function assertOrdinary(page: Page | undefined): asserts page is Page {
  if (!page) throw new PageInputError("ページが見つかりません。");
  if (page.kind !== "page" || page.database !== null || page.documentError ||
      (page.schemaVersion !== undefined && page.schemaVersion !== 1) ||
      !Number.isSafeInteger(page.revision) || page.revision < 0 ||
      !Number.isFinite(page.position) || !isDocument(page.doc))
    throw new PageInputError("未対応または不正なページです。原本を保持しています。");
}

export function assertLive(page: Page | undefined): asserts page is Page {
  assertOrdinary(page);
  if (page.deletedAt !== null) throw new PageInputError("削除済みのページです。");
}

export function assertRevision(page: Page, expected?: number): void {
  if (expected !== undefined && page.revision !== expected)
    throw new PageInputError("ページの版が変わりました。入力を保持しています。");
}

export function nextRevision(page: Page): number {
  const revision = page.revision + 1;
  if (!Number.isSafeInteger(revision)) throw new PageInputError("ページの版を更新できません。");
  return revision;
}

export function newPage(parentId: string | null, position: number, title = "無題", doc = blankDoc()): Page {
  const now = Date.now();
  return {
    id: crypto.randomUUID(), schemaVersion: 1, parentId, position, title, doc,
    kind: "page", database: null, icon: "📄", cover: "", favorite: false,
    createdAt: now, updatedAt: now, revision: 0, deletedAt: null,
  };
}

function siblingPosition(lower?: number, upper?: number): number {
  const position = lower === undefined ? (upper === undefined ? 0 : upper - 1) :
    upper === undefined ? lower + 1 : lower / 2 + upper / 2;
  if (!Number.isFinite(position) || Math.abs(position) > Number.MAX_SAFE_INTEGER ||
      (lower !== undefined && position <= lower) || (upper !== undefined && position >= upper))
    throw new PageInputError("ページの並び順に空きがありません。原本を保持しています。");
  return position;
}

// Attachment storage arrives separately. Do not persist a reference that this
// workspace cannot resolve, or a temporary Blob URL as page content.
export function assertNoLocalAssets(doc?: Doc, cover?: string): void {
  const check = (value: unknown) => {
    if (typeof value === "string" && /^(?:folio-asset|blob):/i.test(value.trim()))
      throw new PageInputError("Web の添付は未対応です。入力を保持しています。");
  };
  check(cover);
  const pending = doc ? [doc] : [];
  while (pending.length) {
    const node = pending.pop()!;
    for (const value of Object.values(node.attrs ?? {})) check(value);
    for (const mark of node.marks ?? []) {
      for (const value of Object.values(mark.attrs ?? {})) check(value);
    }
    for (const child of node.content ?? []) pending.push(child);
  }
}

export function editedPage(page: Page | undefined, revision: number, patch: PagePatch): Page {
  assertLive(page);
  assertRevision(page, revision);
  if (patch.database !== undefined) throw new PageInputError("Web のデータベースは未対応です。");
  const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  assertNoLocalAssets(patch.doc, patch.cover);
  return { ...page, ...defined, revision: nextRevision(page), updatedAt: Date.now() };
}

export class PageTree {
  readonly byId: Map<string, Page>;
  private readonly children = new Map<string | null, Page[]>();

  constructor(readonly pages: Page[]) {
    this.byId = new Map(pages.map((page) => [page.id, page]));
    for (const page of pages) {
      const group = this.children.get(page.parentId);
      if (group) group.push(page);
      else this.children.set(page.parentId, [page]);
    }
  }

  private siblings(parentId: string | null, except?: string): Page[] {
    const siblings = (this.children.get(parentId) ?? []).filter((page) => page.id !== except);
    for (const [index, page] of siblings.entries()) {
      if (!Number.isFinite(page.position) || page.documentError ||
          (index > 0 && siblings[index - 1].position >= page.position))
        throw new PageInputError("ページの安全な並び順を確認できません。原本を保持しています。");
    }
    return siblings;
  }

  private subtree(root: Page): Page[] {
    const visited = new Set<string>();
    const pending = [root], pages: Page[] = [];
    while (pending.length) {
      const page = pending.pop()!;
      assertOrdinary(page);
      if (visited.has(page.id)) throw new PageInputError("ページの親子関係に循環があります。");
      visited.add(page.id);
      pages.push(page);
      for (const child of this.children.get(page.id) ?? []) pending.push(child);
    }
    return pages;
  }

  create(parentId: string | null, title?: string, doc?: Doc): Page {
    if (parentId !== null) assertLive(this.byId.get(parentId));
    assertNoLocalAssets(doc);
    const siblings = this.siblings(parentId);
    return newPage(parentId, siblingPosition(Math.max(0, siblings.at(-1)?.position ?? 0)), title, doc);
  }

  move(id: string, parentId: string | null, beforeId: string | null, revision?: number): Page {
    const page = this.byId.get(id);
    assertLive(page);
    assertRevision(page, revision);
    const subtree = this.subtree(page);
    if (parentId !== null) {
      assertLive(this.byId.get(parentId));
      if (subtree.some((child) => child.id === parentId))
        throw new PageInputError("ページを自身の子孫へ移動できません。");
    }
    const siblings = this.siblings(parentId, id);
    const index = beforeId === null ? siblings.length :
      siblings.findIndex((item) => item.id === beforeId && item.deletedAt === null);
    if (index < 0) throw new PageInputError("移動先が見つかりません。");
    if (page.parentId === parentId && !siblings.some((item) => item.position === page.position)) {
      const next = siblings.find((item) => item.deletedAt === null && item.position > page.position);
      if ((next?.id ?? null) === beforeId) return page;
    }
    const position = siblingPosition(siblings[index - 1]?.position, siblings[index]?.position);
    return { ...page, position, parentId, revision: nextRevision(page), updatedAt: Date.now() };
  }

  duplicate(id: string, revision?: number): Page[] {
    const root = this.byId.get(id);
    assertLive(root);
    assertRevision(root, revision);
    if (root.parentId !== null) assertLive(this.byId.get(root.parentId));
    const siblings = this.siblings(root.parentId);
    const index = siblings.indexOf(root);
    const position = siblingPosition(root.position, siblings[index + 1]?.position);
    const originals = this.subtree(root);
    const mapping = new Map(originals.map((page) => [page.id, crypto.randomUUID()]));
    const suffix = " のコピー";
    const title = root.title.slice(0, 500 - suffix.length).replace(/[\uD800-\uDBFF]$/, "") + suffix;
    const now = Date.now();
    return originals.map((page) => ({
      ...page, id: mapping.get(page.id)!,
      parentId: page === root ? root.parentId : mapping.get(page.parentId!)!,
      title: page === root ? title : page.title,
      position: page === root ? position : page.position,
      revision: 0, createdAt: now, updatedAt: now,
    }));
  }

  trash(id: string, revision?: number): Page[] {
    const root = this.byId.get(id);
    assertOrdinary(root);
    assertRevision(root, revision);
    if (root.deletedAt !== null) return [];
    // A child already in the trash must not join its parent's batch, even
    // when two deletes occur in the same millisecond.
    const deletedAt = this.pages.reduce((stamp, page) => Math.max(stamp, (page.deletedAt ?? 0) + 1), Date.now());
    return this.subtree(root).filter((page) => page.deletedAt === null)
      .map((page) => ({ ...page, deletedAt, revision: nextRevision(page) }));
  }

  restore(id: string, revision?: number): Page[] {
    const root = this.byId.get(id);
    assertOrdinary(root);
    assertRevision(root, revision);
    if (root.deletedAt === null) return [];
    return this.subtree(root).filter((page) => page.deletedAt === root.deletedAt).map((page) => {
      const parent = page.parentId === null ? undefined : this.byId.get(page.parentId);
      if (page.parentId !== null) assertOrdinary(parent);
      const detach = !!parent && parent.deletedAt !== null &&
        (page === root || parent.deletedAt !== root.deletedAt);
      const parentId = detach ? null : page.parentId;
      const siblings = this.siblings(parentId, page.id);
      const position = detach ? siblingPosition(Math.max(0, siblings.at(-1)?.position ?? 0)) : page.position;
      if (siblings.some((sibling) => sibling.position === position))
        throw new PageInputError("ページの並び順が重複しています。");
      if (detach) this.children.set(null, [...siblings, { ...page, parentId, position }]);
      return { ...page, parentId, position, deletedAt: null, revision: nextRevision(page) };
    });
  }

  purge(id?: string, expected?: { id: string; revision: number }[]): string[] {
    const trash = this.pages.filter((page) => page.deletedAt !== null);
    if (expected) {
      const revisions = new Map(expected.map((item) => [item.id, item.revision]));
      if (expected.length !== revisions.size || revisions.size !== trash.length ||
          trash.some((page) => revisions.get(page.id) !== page.revision))
        throw new PageInputError("確認後にゴミ箱の内容が変わりました。もう一度確認してください。");
    }
    const targets = new Set<string>();
    for (const root of id === undefined ? trash : [this.byId.get(id)]) {
      assertOrdinary(root);
      if (targets.has(root.id)) continue;
      for (const page of this.subtree(root)) {
        if (page.deletedAt === null) throw new PageInputError("使用中のページは完全削除できません。");
        targets.add(page.id);
      }
    }
    return [...targets];
  }
}
