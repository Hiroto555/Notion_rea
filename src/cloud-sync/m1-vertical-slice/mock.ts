import { cloudContent, type CloudScope } from "../diff";
import type { CloudSnapshot } from "../indexed-rows";
import type { LocalTarget } from "../local-runner";
import { MemoryCloudSync } from "../memory";
import { MemorySyncProtocol, type WorkspaceAccess } from "../protocol/memory";
import { readCloudSnapshot } from "../snapshot";
import { MemoryTransferStore } from "../transfers/memory-store";
import { uploadAttachment, type Attachment } from "../transfers/transfer";

export type MockOptions = { enabled?: boolean; scope: CloudScope; access: WorkspaceAccess };
export type MockWorkspace = Awaited<ReturnType<typeof seedMock>>;

/** Each explicitly provisioned mock owns one fresh epoch. Never reseed it on replica restart. */
export async function seedMock({ enabled, scope, access }: MockOptions, snapshot: CloudSnapshot) {
  if (enabled !== true) throw new Error("Sync disabled");
  const engine = new MemoryCloudSync(scope, snapshot.content);
  const protocol = new MemorySyncProtocol(engine, access);
  const published = new Set<string>();
  const files = new MemoryTransferStore({
    now: Date.now, signatureLifetimeMs: 60_000, graceMs: 60_000,
    references: () => ({
      current: published, history: new Set(), conflicts: new Set(), restorePoints: new Set(), inFlight: new Set(),
    }),
  });
  async function publish(asset: Attachment, blob: Blob) {
    if (!published.has(asset.id)) {
      const { key } = await files.reserve(asset);
      await uploadAttachment(files, key, blob);
      published.add(asset.id);
    }
    await files.reference(asset);
  }
  for (const asset of cloudContent(engine.snapshot()).assets) {
    const blob = snapshot.blobs.get(asset.id);
    if (!blob) throw new Error("Missing seed attachment");
    await publish(asset, blob);
  }
  return { protocol, files, publish, id: crypto.randomUUID() };
}

export async function fetchSeed({ protocol }: MockWorkspace, target: LocalTarget) {
  const { workspaceId, epoch, deviceId, ownerId: userId } = target;
  const path = `/v2/workspaces/${encodeURIComponent(workspaceId)}/snapshot` as const;
  const response = await protocol.handle({ userId, deviceId }, { method: "GET", path, epoch });
  if (response.status !== 200 || response.body instanceof Blob) throw new Error("Snapshot unavailable");
  const manifest = response.body;
  const parts: Blob[] = [];
  for (let i = 0; i < manifest.parts; i++) {
    const part = await protocol.handle({ userId, deviceId }, {
      method: "GET", path: `${path}?head=${manifest.head}&part=${i}`, epoch,
    });
    if (part.status !== 200 || !(part.body instanceof Blob)) throw new Error("Snapshot part unavailable");
    parts.push(part.body);
  }
  return readCloudSnapshot({ workspaceId, epoch }, manifest, parts);
}
