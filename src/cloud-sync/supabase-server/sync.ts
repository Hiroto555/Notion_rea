import { createHash } from "node:crypto";
import { canonical } from "../../collaboration/runtime/canonical";
import { CLOUD_FORMAT } from "../contract";
import { applyCloudChange, type CloudOperation } from "../diff";
import { MemoryCloudSync, type CloudReceipt } from "../memory";
import {
  failure, MAX_COMMIT_BYTES, MAX_PAGE_CHANGES, type parseSyncRequest, type ReceiptResponse, type SyncResponse,
} from "../protocol/contract";
import { splitCloudSnapshot } from "../snapshot";
import type { Attachment } from "../transfers/transfer";
import { parse, reject } from "./boundary";
import type { PrivateWorkspace } from "./postgres";

type Request = ReturnType<typeof parseSyncRequest>;
export type Access = {
  db: PrivateWorkspace;
  head: number;
  check: () => Promise<number>;
  writable: () => void;
  expiresAtMs: number;
};

function ack(receipt: CloudReceipt): ReceiptResponse {
  if (receipt.status === "applied") return { status: 200, body: receipt };
  const { proposal, concurrent } = receipt;
  return { status: 409, body: { code: "conflict", retryable: false, proposal,
    concurrent: { after: proposal.baseHead, through: concurrent.at(-1)!.sequence } } };
}

// New pilot workspaces start empty. Only stale proposals need the original dependency graph.
async function decide(db: PrivateWorkspace, op: CloudOperation) {
  const current = await db.snapshot();
  if (op.baseHead > current.head) reject("invalid_request");
  if (op.baseHead === current.head) {
    parse(() => applyCloudChange(current, { sequence: current.head + 1, operation: op }));
    return { head: current.head, concurrent: null };
  }
  const engine = new MemoryCloudSync(db.scope, {
    format: CLOUD_FORMAT, pages: [], databases: [], members: [], versions: [], assets: [],
    pageMetadata: [], syncedBlocks: [],
  });
  for (let after = 0; after < current.head; after += MAX_PAGE_CHANGES) {
    for (const change of await db.changes(after, current.head, MAX_PAGE_CHANGES)) {
      const result = engine.commit(change.operation);
      if (result.status !== "applied" || result.sequence !== change.sequence) reject("retryable");
    }
  }
  // An identical request may have won between receipt lookup and snapshot.
  if (engine.receipt(op)) return null;
  const decision = parse(() => engine.commit(op));
  return { head: current.head, concurrent: decision.status === "conflict" ? decision.concurrent : null };
}

async function commit(access: Access, op: CloudOperation, verify: (asset: Attachment) => Promise<void>) {
  const { db } = access;
  if (op.deviceId !== db.device.deviceId) reject("forbidden");
  const json = canonical(op, MAX_COMMIT_BYTES);
  const fingerprint = createHash("sha256").update(json).digest("hex");
  for (let attempt = 0; attempt < 3; attempt++) {
    const existing = await db.receipt(op.operationId, fingerprint);
    if (existing) return ack(existing);
    access.writable();
    const decision = await decide(db, op);
    if (!decision) continue;
    for (const edit of op.edits) {
      if (edit.kind === "assets" && edit.value !== null)
        await verify(edit.value as Attachment);
    }
    await access.check();
    access.writable();
    const receipt = await db.store(decision.head, json, decision.concurrent);
    if (receipt) return ack(receipt);
  }
  return failure("retryable");
}

type Pin = Awaited<ReturnType<typeof splitCloudSnapshot>>;
export class SyncRoutes {
  private readonly pins = new Map<string, Pin>();

  async handle(access: Access, req: Request, verify: (asset: Attachment) => Promise<void>): Promise<SyncResponse> {
    const { db } = access;
    const key = canonical(db.device);
    switch (req.kind) {
      case "commit": return commit(access, req.operation, verify);
      case "receipt": {
        const result = await db.receipt(req.operationId);
        return result ? ack(result) : failure("receipt_not_found");
      }
      case "changes": {
        const { after } = req;
        const { head } = access;
        if (after > head) reject("invalid_request");
        const changes = [];
        let bytes = 0;
        for (const change of await db.changes(after, head, MAX_PAGE_CHANGES)) {
          bytes += Buffer.byteLength(JSON.stringify(change)) + 1;
          if (changes.length && bytes > MAX_COMMIT_BYTES) break;
          changes.push(change);
        }
        return { status: 200, body: { ...db.scope, head, after, changes } };
      }
      case "snapshot": {
        const pin = await splitCloudSnapshot(await db.snapshot());
        await access.check();
        const previous = this.pins.get(key);
        if (previous && previous.manifest.head > pin.manifest.head) reject("snapshot_expired");
        this.pins.delete(key);
        this.pins.set(key, pin);
        // Retired device IDs must not retain an unbounded number of workspace copies.
        let bytes = 0;
        for (const [id, snapshot] of [...this.pins].reverse()) {
          bytes += snapshot.manifest.bytes;
          if (id !== key && bytes > 64 * 1024 * 1024) this.pins.delete(id);
        }
        return { status: 200, body: pin.manifest };
      }
      case "part": {
        const pin = this.pins.get(key);
        if (!pin || pin.manifest.head !== req.head) reject("snapshot_expired");
        const body = pin.parts[req.part];
        if (!body) reject("invalid_request");
        return { status: 200, body };
      }
    }
  }
}
