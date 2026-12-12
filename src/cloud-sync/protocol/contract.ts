import { z } from "zod";
import { canonical } from "../../collaboration/runtime/canonical";
import { workspaceIdSchema } from "../contract";
import { operation, targetKey, type CloudOperation } from "../diff";
import type { CloudReceipt } from "../memory";
import type { SnapshotManifest } from "../snapshot";

// Origin-form request target, decoded X-Folio-Epoch and (for POST only) parsed JSON.
// The authenticated user/device is supplied separately by the host, never by this envelope.
type Root = `/v2/workspaces/${string}`;
export type CommitRequest = { method: "POST"; path: `${Root}/commits`; epoch: string; body: CloudOperation };
export type ReceiptRequest = { method: "GET"; path: `${Root}/receipts/${string}`; epoch: string };
export type ChangesRequest = { method: "GET"; path: `${Root}/changes?after=${number}`; epoch: string };
export type SnapshotRequest = {
  method: "GET"; path: `${Root}/snapshot` | `${Root}/snapshot?head=${number}&part=${number}`; epoch: string;
};
export type SyncRequest = CommitRequest | ReceiptRequest | ChangesRequest | SnapshotRequest;

const errors = {
  invalid_request: 400, forbidden: 403, device_revoked: 403, receipt_not_found: 404,
  epoch_mismatch: 409, operation_id_reused: 409, snapshot_expired: 410,
  payload_too_large: 413, quota_exceeded: 507, retryable: 503,
} as const;
type ErrorCode = keyof typeof errors;
export function failure<C extends ErrorCode>(code: C) {
  return { status: errors[code], body: { code, retryable: code === "retryable" } };
}
export type SyncFailure = ReturnType<typeof failure>;
type Success<T> = { status: 200; body: T };

// (after, through] is an immutable reference into this epoch's contiguous changes.
// Never inline an unbounded history in a conflict or move through on a receipt retry.
export type ConflictResponse = {
  status: 409;
  body: { code: "conflict"; retryable: false; proposal: CloudOperation; concurrent: { after: number; through: number } };
};
export type CommitResponse = Success<Extract<CloudReceipt, { status: "applied" }>> | ConflictResponse | SyncFailure;
export type ReceiptResponse = CommitResponse;
export type ChangesPage = z.infer<typeof changesPage>;
export type ChangesResponse = Success<ChangesPage> | SyncFailure;
export type SnapshotResponse = Success<SnapshotManifest> | Success<Blob> | SyncFailure;
export type SyncResponse = CommitResponse | ReceiptResponse | ChangesResponse | SnapshotResponse;

export const MAX_COMMIT_BYTES = 8 * 1024 * 1024;
export const MAX_PAGE_CHANGES = 100;
const id = workspaceIdSchema.refine(value => !/[\x00-\x1f\x7f]/.test(value));
const segmentId = id.refine(value => value !== "." && value !== ".." && !/[/\\]/.test(value));
const counter = z.int().nonnegative();
export const changesPage = z.strictObject({
  workspaceId: segmentId, epoch: id, after: counter, head: counter,
  changes: z.array(z.strictObject({ sequence: z.int().positive(), operation })).max(MAX_PAGE_CHANGES),
});
const envelope = z.strictObject({ path: z.string().max(10_000), epoch: id });
const request = z.discriminatedUnion("method", [
  envelope.extend({ method: z.literal("GET") }),
  envelope.extend({ method: z.literal("POST"), body: operation }),
]);

function cursor(value: string) {
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid cursor");
  return Number(value);
}

/** Structural validation only. The engine validates versions, complete rows and references atomically. */
export function parseSyncRequest(input: unknown) {
  const req = request.parse(input);
  const match = /^\/v2\/workspaces\/([^/?#]+)\/(.+)$/.exec(req.path);
  if (!match || /[\s#\\]/.test(req.path)) throw new Error("Invalid path");
  const scope = { workspaceId: segmentId.parse(decodeURIComponent(match[1])), epoch: req.epoch };
  const route = match[2];
  if (req.method === "POST") {
    const op = req.body;
    if (route !== "commits" || scope.workspaceId !== op.workspaceId || scope.epoch !== op.epoch)
      throw new Error("Invalid commit scope");
    id.parse(op.deviceId);
    segmentId.parse(op.operationId);
    if (new Set(op.edits.map(targetKey)).size !== op.edits.length) throw new Error("Repeated target");
    canonical(op, MAX_COMMIT_BYTES);
    return { ...scope, kind: "commit", operation: op } as const;
  }
  const receipt = /^receipts\/([^/?]+)$/.exec(route);
  if (receipt) return { ...scope, kind: "receipt", operationId: segmentId.parse(decodeURIComponent(receipt[1])) } as const;
  const changes = /^changes\?after=(\d+)$/.exec(route);
  if (changes) return { ...scope, kind: "changes", after: cursor(changes[1]) } as const;
  if (route === "snapshot") return { ...scope, kind: "snapshot" } as const;
  const part = /^snapshot\?head=(\d+)&part=(\d+)$/.exec(route);
  if (part) return { ...scope, kind: "part", head: cursor(part[1]), part: cursor(part[2]) } as const;
  throw new Error("Invalid route");
}
