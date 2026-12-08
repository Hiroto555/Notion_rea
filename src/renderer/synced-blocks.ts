import type { Doc } from "../shared/types";

export interface SyncedBlock {
  id: string;
  name: string;
  content: string;
  updatedAt: number;
}

const STORAGE_KEY = "folio.synced-blocks.v1";

export function syncedBlockMarker(blockId: string): string {
  return `[SYNC:${blockId}]`;
}

export function buildSyncedBlockNode(block: SyncedBlock): Doc {
  const lines = [`🔁 ${block.name} ${syncedBlockMarker(block.id)}`, ...block.content.split("\n")];
  return {
    type: "callout",
    attrs: { tone: "note" },
    content: lines.map((line) =>
      line.length > 0
        ? { type: "paragraph", content: [{ type: "text", text: line }] }
        : { type: "paragraph" },
    ),
  };
}

function nodeContainsMarker(node: Doc, marker: string): boolean {
  if (node.text?.includes(marker)) return true;
  if (!node.content) return false;
  return node.content.some((child) => nodeContainsMarker(child, marker));
}

export function propagateSyncedBlockToDoc(
  doc: Doc,
  block: SyncedBlock,
): { doc: Doc; updated: boolean } {
  const marker = syncedBlockMarker(block.id);
  let updated = false;

  const walk = (node: Doc): Doc => {
    if (node.type === "callout" && nodeContainsMarker(node, marker)) {
      updated = true;
      return buildSyncedBlockNode(block);
    }
    if (!node.content) return node;
    let childChanged = false;
    const nextContent = node.content.map((child) => {
      const walked = walk(child);
      if (walked !== child) childChanged = true;
      return walked;
    });
    return childChanged ? { ...node, content: nextContent } : node;
  };

  const nextDoc = walk(doc);
  return { doc: nextDoc, updated };
}

export function upsertSyncedBlock(
  blocks: readonly SyncedBlock[],
  input: { id?: string; name: string; content: string },
  now = Date.now(),
): { blocks: SyncedBlock[]; saved: SyncedBlock } {
  const name = input.name.trim() || "同期ブロック";
  const content = input.content;
  const id =
    input.id ||
    `sync_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const saved: SyncedBlock = { id, name, content, updatedAt: now };
  const exists = blocks.some((b) => b.id === id);
  const next = exists
    ? blocks.map((b) => (b.id === id ? saved : b))
    : [saved, ...blocks];
  return { blocks: next, saved };
}

export function deleteSyncedBlock(
  blocks: readonly SyncedBlock[],
  id: string,
): SyncedBlock[] {
  return blocks.filter((b) => b.id !== id);
}

export function loadSyncedBlocks(): SyncedBlock[] {
  if (typeof window === "undefined" || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as SyncedBlock[]) : [];
  } catch {
    return [];
  }
}

export function saveSyncedBlocks(blocks: readonly SyncedBlock[]): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(blocks));
  } catch {
    // ignore quota errors
  }
}
