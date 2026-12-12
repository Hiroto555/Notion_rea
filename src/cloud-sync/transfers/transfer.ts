import { verifyAsset } from "../../platform/web/attachments";
import { CLOUD_FORMAT, normalizeCloudContent, type CloudContent } from "../contract";

export const TUS_CHUNK_BYTES = 6 * 1024 * 1024;
export const UPLOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;

export type Attachment = CloudContent["assets"][number];
export type Transfer = {
  key: string;
  asset: Attachment;
  mode: "single" | "tus";
  signatureExpiresAt: number;
  uploadExpiresAt: number;
  state: "reserved" | "transferring" | "uploaded" | "verified" | "committed" | "expired" | "corrupt";
  offset: number;
};

export type TransferReferences = Record<
  "current" | "history" | "conflicts" | "restorePoints" | "inFlight", ReadonlySet<string>
>;

/** Scoped to one authorized workspace. The store owns deadlines, offsets and publication. */
export interface TransferStore {
  reserve(asset: Attachment, options?: { unstable?: boolean }): Promise<Transfer>;
  resume(key: string): Promise<Transfer>;
  append(key: string, offset: number, chunk: Blob): Promise<Transfer>;
  verify(key: string): Promise<Transfer>;
  commit(key: string): Promise<Transfer>;
  reference(asset: Attachment): Promise<Blob>;
  collect(): Promise<string[]>;
}

export function normalizeAttachment(asset: Attachment): Attachment {
  return normalizeCloudContent({
    format: CLOUD_FORMAT, pages: [], databases: [], members: [], versions: [], assets: [asset],
  }).assets[0];
}

export function nextChunkSize({ asset, mode, offset }: Transfer) {
  return mode === "tus" ? Math.min(TUS_CHUNK_BYTES, asset.size - offset) : asset.size;
}

/** Retry with the same key after a lost response, even after the last append or commit. */
export async function uploadAttachment(store: TransferStore, key: string, source: Blob) {
  let transfer = await store.resume(key);
  if (source.size !== transfer.asset.size) throw new Error("Attachment size mismatch");
  while (transfer.state === "reserved" || transfer.state === "transferring") {
    const { offset } = transfer;
    transfer = await store.append(key, offset, source.slice(offset, offset + nextChunkSize(transfer)));
  }
  if (transfer.state === "uploaded") transfer = await store.verify(key);
  if (transfer.state === "verified") transfer = await store.commit(key);
  if (transfer.state !== "committed") throw new Error("Attachment transfer " + transfer.state);
  return transfer.asset;
}

export async function downloadAttachment(store: TransferStore, input: Attachment) {
  const asset = normalizeAttachment(input);
  const blob = await store.reference(asset);
  return verifyAsset({ ...asset, blob }, asset.id);
}
