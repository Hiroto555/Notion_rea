import { AssetInputError, verifyAsset } from "../../platform/web/attachments";
import {
  nextChunkSize, normalizeAttachment, TUS_CHUNK_BYTES, UPLOAD_LIFETIME_MS,
  type Attachment, type Transfer, type TransferReferences, type TransferStore,
} from "./transfer";

type Entry = { transfer: Transfer; blob: Blob; unreferencedSince?: number };

function snapshot({ transfer }: Entry): Transfer {
  return { ...transfer, asset: { ...transfer.asset } };
}

/** Private staging keys become immutable once uploaded. Only the committed index permits reads. */
export class MemoryTransferStore implements TransferStore {
  private readonly entries = new Map<string, Entry>();
  private readonly committed = new Map<string, Entry>();

  constructor(private readonly options: {
    now: () => number;
    signatureLifetimeMs: number;
    graceMs: number;
    references: () => TransferReferences;
  }) {
    for (const duration of [options.signatureLifetimeMs, options.graceMs]) {
      if (!Number.isSafeInteger(duration) || duration <= 0) throw new Error("Invalid transfer lifetime");
    }
  }

  async reserve(input: Attachment, options?: { unstable?: boolean }) {
    const asset = normalizeAttachment(input);
    if (this.committed.has(asset.id)) throw new Error("Attachment already committed");
    const now = this.options.now();
    const transfer: Transfer = {
      key: crypto.randomUUID(), asset, offset: 0, state: "reserved",
      mode: options?.unstable || asset.size > TUS_CHUNK_BYTES ? "tus" : "single",
      signatureExpiresAt: now + this.options.signatureLifetimeMs,
      uploadExpiresAt: now + UPLOAD_LIFETIME_MS,
    };
    const entry = { transfer, blob: new Blob([], { type: asset.mime }) };
    this.entries.set(transfer.key, entry);
    return snapshot(entry);
  }

  private entry(key: string) {
    const entry = this.entries.get(key);
    if (!entry) throw new Error("Unknown transfer");
    const t = entry.transfer;
    if (t.state !== "committed" && t.state !== "corrupt" &&
        this.options.now() >= Math.min(t.signatureExpiresAt, t.uploadExpiresAt)) {
      t.state = "expired";
    }
    return entry;
  }

  async resume(key: string) {
    return snapshot(this.entry(key));
  }

  async append(key: string, offset: number, chunk: Blob) {
    const entry = this.entry(key);
    const t = entry.transfer;
    if (t.state !== "reserved" && t.state !== "transferring") throw new Error("Transfer not writable");
    if (!(chunk instanceof Blob) || offset !== t.offset || chunk.size !== nextChunkSize(t))
      throw new Error("Invalid chunk offset or size");
    entry.blob = new Blob([entry.blob, chunk], { type: t.asset.mime });
    t.offset = entry.blob.size;
    t.state = t.offset === t.asset.size ? "uploaded" : "transferring";
    return snapshot(entry);
  }

  async verify(key: string) {
    const entry = this.entry(key);
    const t = entry.transfer;
    if (t.state === "verified" || t.state === "committed") return snapshot(entry);
    if (t.state !== "uploaded") throw new Error("Transfer not uploaded");
    try {
      await verifyAsset({ ...t.asset, blob: entry.blob }, t.asset.id);
    } catch (error) {
      if (error instanceof AssetInputError && t.state === "uploaded") t.state = "corrupt";
      throw error;
    }
    // Hashing may outlive the grant or race a second verification and commit.
    const current = this.entry(key);
    if (current.transfer.state === "expired") throw new Error("Transfer expired");
    if (current.transfer.state === "uploaded") current.transfer.state = "verified";
    return snapshot(current);
  }

  async commit(key: string) {
    const entry = this.entry(key);
    const t = entry.transfer;
    if (t.state === "committed") return snapshot(entry);
    if (t.state !== "verified") throw new Error("Transfer not verified");
    if (this.committed.has(t.asset.id)) throw new Error("Attachment already committed");
    this.committed.set(t.asset.id, entry);
    t.state = "committed";
    return snapshot(entry);
  }

  async reference(input: Attachment) {
    const asset = normalizeAttachment(input);
    const entry = this.committed.get(asset.id);
    const stored = entry?.transfer.asset;
    if (!entry || !stored || stored.sha256 !== asset.sha256 || stored.size !== asset.size ||
        stored.name !== asset.name || stored.mime !== asset.mime) {
      throw new Error("No matching committed attachment");
    }
    return entry.blob;
  }

  async collect() {
    const refs = Object.values(this.options.references());
    const now = this.options.now();
    const removed: string[] = [];
    for (const key of this.entries.keys()) {
      const entry = this.entry(key);
      const { state, asset } = entry.transfer;
      if (state === "committed" && refs.some(ids => ids.has(asset.id))) {
        delete entry.unreferencedSince;
        continue;
      }
      if (state !== "committed" && state !== "expired" && state !== "corrupt") continue;
      entry.unreferencedSince ??= now;
      if (now - entry.unreferencedSince < this.options.graceMs) continue;
      if (state === "committed") this.committed.delete(asset.id);
      this.entries.delete(key);
      removed.push(key);
    }
    return removed;
  }
}
