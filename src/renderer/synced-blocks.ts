import { rendererUiStorage } from "../shared/renderer-ui-storage";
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

function replaceSyncedCallout(node: Doc, block: SyncedBlock): Doc | undefined {
  const header = node.content?.[0];
  const text = header?.content?.map(part => part.text ?? "").join("");
  if (header?.type !== "paragraph" || !text?.endsWith(syncedBlockMarker(block.id))) return;
  const replacement = buildSyncedBlockNode(block);
  return { ...node, content: replacement.content?.map((paragraph, index) => {
    const previous = node.content?.[index];
    return previous?.type === "paragraph" && previous.attrs ? { ...paragraph, attrs: previous.attrs } : paragraph;
  }) };
}

export function propagateSyncedBlockToDoc(
  doc: Doc,
  block: SyncedBlock,
): { doc: Doc; updated: boolean } {
  let updated = false;

  const walk = (node: Doc): Doc => {
    const replacement = node.type === "callout" && replaceSyncedCallout(node, block);
    if (replacement) {
      updated = true;
      return replacement;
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
  if (!rendererUiStorage()) return [];
  try {
    const raw = rendererUiStorage()?.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as SyncedBlock[]) : [];
  } catch {
    return [];
  }
}

export function saveSyncedBlocks(blocks: readonly SyncedBlock[]): void {
  if (!rendererUiStorage()) return;
  try {
    rendererUiStorage()?.setItem(STORAGE_KEY, JSON.stringify(blocks));
  } catch {
    // ignore quota errors
  }
}
