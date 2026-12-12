import { sha256 } from "../platform/web/attachments";
import { validateCloudState, type CloudScope, type CloudState } from "./diff";

export const CLOUD_PART_BYTES = 1024 * 1024;
export type SnapshotManifest = CloudScope & { head: number; bytes: number; parts: number; sha256: string };

/** Pin the cursor, versions (including tombstones) and content before yielding to Web Crypto. */
export async function splitCloudSnapshot(input: CloudState) {
  const snapshot = validateCloudState(input);
  const { workspaceId, epoch, head } = snapshot;
  const payload = new Blob([JSON.stringify(snapshot)]);
  const parts: Blob[] = [];
  for (let offset = 0; offset < payload.size; offset += CLOUD_PART_BYTES)
    parts.push(payload.slice(offset, offset + CLOUD_PART_BYTES));
  const manifest: SnapshotManifest = {
    workspaceId, epoch, head, bytes: payload.size, parts: parts.length, sha256: await sha256(payload),
  };
  return { manifest, parts };
}

/** Publish nothing until the ordered byte stream and the complete reference graph agree. */
export async function readCloudSnapshot(expected: CloudScope, manifest: SnapshotManifest,
  parts: readonly Blob[]): Promise<CloudState> {
  const { workspaceId, epoch, head, bytes, sha256: digest } = manifest;
  if (workspaceId !== expected.workspaceId || epoch !== expected.epoch ||
      !Number.isSafeInteger(bytes) || bytes <= 0 || parts.length !== manifest.parts ||
      parts.length !== Math.ceil(bytes / CLOUD_PART_BYTES)) throw new Error("Invalid snapshot manifest");
  for (const [i, part] of parts.entries()) {
    if (!(part instanceof Blob) || part.size !== Math.min(CLOUD_PART_BYTES, bytes - i * CLOUD_PART_BYTES))
      throw new Error("Invalid snapshot part");
  }
  const payload = new Blob([...parts]);
  if (await sha256(payload) !== digest) throw new Error("Snapshot hash mismatch");
  const snapshot = validateCloudState(JSON.parse(await payload.text()));
  if (snapshot.workspaceId !== workspaceId || snapshot.epoch !== epoch || snapshot.head !== head)
    throw new Error("Snapshot cursor mismatch");
  return snapshot;
}
