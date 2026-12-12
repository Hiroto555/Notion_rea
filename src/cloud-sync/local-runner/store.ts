import { workspaceIdSchema } from "../contract";
import { validateCloudState, type CloudChange, type CloudOperation, type CloudState } from "../diff";
import { parseSyncRequest, type ConflictResponse } from "../protocol/contract";
import type { SyncQueue } from "../protocol/queue";
import type { SyncCheckpoint } from "../ui-model";

export type LocalTarget = SyncCheckpoint["target"];
export type LocalConflict = Pick<ConflictResponse["body"], "proposal" | "concurrent"> & {
  followers: CloudOperation[];
};

export type LocalReplica = {
  queue: SyncQueue;
  revision: number;
  generation: number;
  knownHead: number;
  applied: CloudState;
  staged: CloudState | null;
  // Private branch. Its synthetic sequence numbers are never receive cursors.
  working: CloudState | null;
  uncertain: boolean;
  acknowledged: CloudChange[];
  conflict: LocalConflict | null;
  backup: CloudState | null;
};

/** Serialize read/modify/write, roll back on throw, and return detached data only after commit.
 * An unchanged reference means read-only. Never hold the transaction across network IO. */
export interface LocalStore {
  transaction(change: (current: LocalReplica | undefined) => LocalReplica): Promise<LocalReplica>;
}

export function initialReplica(target: LocalTarget, snapshot: CloudState): LocalReplica {
  const { workspaceId, epoch, ownerId, deviceId } = target;
  workspaceIdSchema.parse(ownerId);
  workspaceIdSchema.parse(deviceId);
  const applied = structuredClone(validateCloudState(snapshot));
  const { head } = applied;
  parseSyncRequest({ method: "GET", path: `/v2/workspaces/${encodeURIComponent(workspaceId)}/changes?after=${head}`, epoch });
  if (applied.workspaceId !== workspaceId || applied.epoch !== epoch) throw new Error("Wrong snapshot");
  return {
    queue: { workspaceId, epoch, userId: ownerId, deviceId, pending: [],
      receivedHead: head, appliedHead: head, unapplied: [] },
    revision: 0, generation: 0, knownHead: head, applied, staged: null, working: null,
    uncertain: false, acknowledged: [], conflict: null, backup: null,
  };
}
