import { verifyAsset } from "../../platform/web/attachments";
import { normalizeCloudContent, type CloudContent } from "../contract";
import type { CloudSnapshot } from "../indexed-rows";
import type { LocalStore } from "../local-runner";
import type { Attachment } from "../transfers/transfer";

export type ConflictCopy = {
  id: string;
  content: CloudContent;
  files: { id: string; bytes: Uint8Array<ArrayBuffer> }[];
};

/** Both the copy and replica replacement commit, or neither does. One store per replica. */
export interface ConflictStore extends LocalStore {
  commitCopy(copy: ConflictCopy, change: Parameters<LocalStore["transaction"]>[0]): ReturnType<LocalStore["transaction"]>;
  copyIds(): Promise<string[]>;
  loadCopy(id: string): Promise<CloudSnapshot>;
}

export async function restoreCopy(copy: ConflictCopy): Promise<CloudSnapshot> {
  const content = normalizeCloudContent(copy.content);
  const files = new Map(copy.files.map(file => [file.id, file.bytes]));
  if (files.size !== copy.files.length || files.size !== content.assets.length)
    throw new Error("Invalid copy inventory");
  const blobs = new Map<string, Blob>();
  for (const asset of content.assets) {
    const bytes = files.get(asset.id);
    if (!bytes) throw new Error("Missing copy attachment");
    const blob = new Blob([bytes], { type: asset.mime });
    await verifyAsset({ ...asset, blob }, asset.id);
    blobs.set(asset.id, blob);
  }
  return { content, blobs };
}

function key({ id, mime, sha256, size }: Attachment) {
  return JSON.stringify([id, mime, sha256, size]);
}

/** Keep the exact immutable bytes checked by the runner, including conflicting versions of one ID. */
export class VerifiedAttachments {
  private readonly blobs = new Map<string, Blob>();

  async add(input: Attachment, blob: Blob) {
    const asset = structuredClone(input);
    await verifyAsset({ ...asset, blob }, asset.id);
    this.blobs.set(key(asset), blob);
  }

  has(asset: Attachment) {
    return this.blobs.has(key(asset));
  }

  async prepareCopy(content: CloudContent): Promise<ConflictCopy> {
    const files = [];
    for (const asset of content.assets) {
      const blob = this.blobs.get(key(asset));
      if (!blob) throw new Error("Unverified attachment");
      files.push({ id: asset.id, bytes: new Uint8Array(await blob.arrayBuffer()) });
    }
    return { id: crypto.randomUUID(), content, files };
  }
}
