import type { CloudChange, CloudOperation, CloudScope } from "../diff";
import { changesPage } from "./contract";

export type SyncQueue = CloudScope & {
  userId: string;
  deviceId: string;
  pending: CloudOperation[];
  receivedHead: number;
  appliedHead: number;
  unapplied: CloudChange[];
};

/** Stage one contiguous page; only applyCloudChange against local content can advance appliedHead. */
export function receiveChanges(queue: SyncQueue, input: unknown): SyncQueue {
  const { workspaceId, epoch, after, head, changes } = changesPage.parse(input);
  const receivedHead = after + changes.length;
  if (workspaceId !== queue.workspaceId || epoch !== queue.epoch || after !== queue.receivedHead ||
      receivedHead > head || (!changes.length && after !== head)) throw new Error("Invalid changes page");
  for (const [index, { sequence, operation: op }] of changes.entries()) {
    if (sequence !== after + index + 1 || op.baseHead >= sequence ||
        op.workspaceId !== workspaceId || op.epoch !== epoch) throw new Error("Invalid change sequence or scope");
  }
  return { ...queue, receivedHead, unapplied: queue.unapplied.concat(structuredClone(changes)) };
}
