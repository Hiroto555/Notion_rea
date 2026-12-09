import { rendererUiStorage } from "../shared/renderer-ui-storage";
export interface CommentReply {
  id: string;
  body: string;
  createdAt: number;
}

export interface PageComment {
  id: string;
  pageId: string;
  body: string;
  quote?: string;
  resolved: boolean;
  createdAt: number;
  replies: CommentReply[];
}

export type PageCommentsMap = Record<string, PageComment[]>;

const STORAGE_KEY = "folio.page-comments.v1";

function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function addPageComment(
  map: Readonly<PageCommentsMap>,
  pageId: string,
  rawBody: string,
  quote?: string,
  now = Date.now(),
): PageCommentsMap {
  const body = rawBody.trim();
  if (!pageId || !body) return { ...map };
  const list = map[pageId] ?? [];
  const next: PageComment = {
    id: genId("cmt"),
    pageId,
    body,
    quote: quote?.trim() || undefined,
    resolved: false,
    createdAt: now,
    replies: [],
  };
  return { ...map, [pageId]: [next, ...list] };
}

export function replyToPageComment(
  map: Readonly<PageCommentsMap>,
  pageId: string,
  commentId: string,
  rawBody: string,
  now = Date.now(),
): PageCommentsMap {
  const body = rawBody.trim();
  const list = map[pageId];
  if (!list || !body) return { ...map };
  return {
    ...map,
    [pageId]: list.map((c) =>
      c.id === commentId
        ? {
            ...c,
            replies: [
              ...c.replies,
              { id: genId("rep"), body, createdAt: now },
            ],
          }
        : c,
    ),
  };
}

export function toggleResolvePageComment(
  map: Readonly<PageCommentsMap>,
  pageId: string,
  commentId: string,
): PageCommentsMap {
  const list = map[pageId];
  if (!list) return { ...map };
  return {
    ...map,
    [pageId]: list.map((c) =>
      c.id === commentId ? { ...c, resolved: !c.resolved } : c,
    ),
  };
}

export function deletePageComment(
  map: Readonly<PageCommentsMap>,
  pageId: string,
  commentId: string,
): PageCommentsMap {
  const list = map[pageId];
  if (!list) return { ...map };
  return {
    ...map,
    [pageId]: list.filter((c) => c.id !== commentId),
  };
}

export function countOpenComments(
  map: Readonly<PageCommentsMap>,
  pageId: string | undefined,
): number {
  if (!pageId) return 0;
  return (map[pageId] ?? []).filter((c) => !c.resolved).length;
}

export function loadPageComments(): PageCommentsMap {
  if (!rendererUiStorage()) return {};
  try {
    const raw = rendererUiStorage()?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as PageCommentsMap)
      : {};
  } catch {
    return {};
  }
}

export function savePageComments(map: Readonly<PageCommentsMap>): void {
  if (!rendererUiStorage()) return;
  try {
    rendererUiStorage()?.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}
