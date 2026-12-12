import { CollaborationError } from "../../collaboration/runtime/contract";
import type { CloudChange, CloudScope } from "../diff";
import type { CloudReceipt, MemoryCloudSync } from "../memory";
import { splitCloudSnapshot } from "../snapshot";
import {
  failure, MAX_COMMIT_BYTES, MAX_PAGE_CHANGES, parseSyncRequest,
  type ChangesRequest, type ChangesResponse, type CommitRequest, type CommitResponse,
  type ReceiptRequest, type ReceiptResponse, type SnapshotRequest, type SnapshotResponse, type SyncResponse,
} from "./contract";

export type SyncPrincipal = { userId: string; deviceId: string };
export type WorkspaceAccess = {
  ownerId: string;
  activeDevices: ReadonlySet<string>;
  quotaExceeded?: () => boolean;
};

function receiptResponse(receipt: CloudReceipt): ReceiptResponse {
  if (receipt.status === "applied") return { status: 200, body: receipt };
  const { proposal, concurrent } = receipt;
  return { status: 409, body: {
    code: "conflict", retryable: false, proposal,
    concurrent: { after: proposal.baseHead, through: concurrent.at(-1)!.sequence },
  } };
}

function invalidInput(error: unknown) {
  return error instanceof CollaborationError && error.code === "JSON_LIMIT"
    ? failure("payload_too_large") : failure("invalid_request");
}

// Bound the wire page, not the workspace. A single accepted operation always fits with its wrapper.
function page(changes: CloudChange[]) {
  const encoder = new TextEncoder();
  let bytes = 0;
  const result: CloudChange[] = [];
  for (const change of changes) {
    bytes += encoder.encode(JSON.stringify(change)).length + 1;
    if (result.length && bytes > MAX_COMMIT_BYTES) break;
    result.push(change);
    if (result.length === MAX_PAGE_CHANGES) break;
  }
  return result;
}

/** One workspace epoch, explicitly constructed by tests. No listener, credentials or network IO. */
export class MemorySyncProtocol {
  private readonly scope: CloudScope;
  private readonly pins = new Map<string, Awaited<ReturnType<typeof splitCloudSnapshot>>>();

  constructor(private readonly engine: MemoryCloudSync, private readonly access: WorkspaceAccess) {
    const { workspaceId, epoch } = engine.snapshot();
    this.scope = { workspaceId, epoch };
  }

  handle(principal: SyncPrincipal, input: CommitRequest): Promise<CommitResponse>;
  handle(principal: SyncPrincipal, input: ReceiptRequest): Promise<ReceiptResponse>;
  handle(principal: SyncPrincipal, input: ChangesRequest): Promise<ChangesResponse>;
  handle(principal: SyncPrincipal, input: SnapshotRequest): Promise<SnapshotResponse>;
  handle(principal: SyncPrincipal, input: unknown): Promise<SyncResponse>;
  async handle({ userId, deviceId }: SyncPrincipal, input: unknown): Promise<SyncResponse> {
    let req: ReturnType<typeof parseSyncRequest>;
    try {
      req = parseSyncRequest(input);
    } catch (error) {
      return invalidInput(error);
    }
    try {
      if (userId !== this.access.ownerId || req.workspaceId !== this.scope.workspaceId)
        return failure("forbidden");
      if (!this.access.activeDevices.has(deviceId)) return failure("device_revoked");
      if (req.epoch !== this.scope.epoch) return failure("epoch_mismatch");

      switch (req.kind) {
        case "commit": {
          const op = req.operation;
          if (op.deviceId !== deviceId) return failure("forbidden");
          // A lost ACK must still be replayable at quota. Let the engine compare fingerprints.
          if (this.access.quotaExceeded?.() && !this.engine.receipt(op)) return failure("quota_exceeded");
          try {
            return receiptResponse(this.engine.commit(op));
          } catch (error) {
            if (error instanceof Error && error.message === "Operation ID reused with different content")
              return failure("operation_id_reused");
            return invalidInput(error);
          }
        }
        case "receipt": {
          const receipt = this.engine.receipt({ ...this.scope, deviceId, operationId: req.operationId });
          return receipt ? receiptResponse(receipt) : failure("receipt_not_found");
        }
        case "changes": {
          const { after } = req;
          const changes = this.engine.changesAfter(after);
          return { status: 200, body: { ...this.scope, after, head: after + changes.length, changes: page(changes) } };
        }
        case "snapshot": {
          const pinned = await splitCloudSnapshot(this.engine.snapshot());
          if (!this.access.activeDevices.has(deviceId)) return failure("device_revoked");
          const previous = this.pins.get(deviceId);
          if (previous && previous.manifest.head > pinned.manifest.head) return failure("snapshot_expired");
          this.pins.set(deviceId, pinned);
          return { status: 200, body: { ...pinned.manifest } };
        }
        case "part": {
          const pinned = this.pins.get(deviceId);
          if (!pinned || req.head !== pinned.manifest.head) return failure("snapshot_expired");
          const part = pinned.parts[req.part];
          return part ? { status: 200, body: part } : failure("invalid_request");
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message === "Invalid cloud cursor") return failure("invalid_request");
      return failure("retryable");
    }
  }
}
