import { cloudId, cloudKinds, normalizeCloudContent, type CloudContent } from "../contract";
import { cloudContent, targetKey } from "../diff";
import type { LocalReplica, LocalSyncRunner } from "../local-runner";
import { install } from "../local-runner/transitions";
import type { ConflictPreview, ResolutionChoice } from "../ui-model";
import type { ConflictStore, VerifiedAttachments } from "./copies";

export type ConflictAction =
  | { kind: Exclude<ResolutionChoice["kind"], "merge"> }
  | { kind: "merge"; content: CloudContent };

// Replay only the local write set, including deletions and later saves. Taking the whole
// old working document as a merge would also undo unrelated edits from other devices.
function preferLocal(state: LocalReplica) {
  if (!state.conflict || !state.working || !state.staged) throw new Error("Missing conflict branch");
  const { proposal, followers } = state.conflict;
  const touched = new Set([proposal, ...followers].flatMap(op => op.edits.map(targetKey)));
  const local = cloudContent(state.working);
  const remote = cloudContent(state.staged);
  const rows = cloudKinds.map(kind => {
    const changed = (row: { id: string } | { pageId: string }) => touched.has(targetKey({ kind, id: cloudId(row) }));
    return [kind, [...remote[kind].filter(row => !changed(row)), ...local[kind].filter(changed)]];
  });
  // A dependency conflict may still require a manual merge. Never drop dangling links.
  return normalizeCloudContent({ format: remote.format, ...Object.fromEntries(rows) });
}

function reviewed(runner: LocalSyncRunner, preview: ConflictPreview, state?: LocalReplica) {
  const view = runner.view;
  if (!state || !view.status || !view.conflicts.some(c => c.preview === preview && c.canResolve) ||
      view.lastCheck?.revision !== state.revision || preview.head !== state.knownHead ||
      state.conflict?.proposal.operationId !== preview.operationId || !state.working || !state.staged)
    throw new Error("Stale conflict preview");
  const { ownerId, deviceId, workspaceId, epoch } = view.target;
  const { queue } = state;
  if (queue.userId !== ownerId || queue.deviceId !== deviceId ||
      queue.workspaceId !== workspaceId || queue.epoch !== epoch) throw new Error("Wrong local replica");
  return state.working;
}

export async function resolveConflict(
  runner: LocalSyncRunner, store: ConflictStore, files: VerifiedAttachments,
  preview: ConflictPreview, input: ConflictAction,
) {
  const action = structuredClone(input);
  const state = await runner.read();
  const working = reviewed(runner, preview, state);
  switch (action.kind) {
    case "cloud":
      return runner.resolve(preview);
    case "local":
    case "merge": {
      const next = action.kind === "merge" ? normalizeCloudContent(action.content) : preferLocal(state);
      if (!next.assets.every(asset => files.has(asset))) throw new Error("Unverified attachment");
      return runner.resolve(preview, next);
    }
    case "copy": {
      const copy = await files.prepareCopy(cloudContent(working));
      const saved = await store.commitCopy(copy, current => {
        // Recheck after asynchronous blob reads and while holding the replica write lock.
        reviewed(runner, preview, current);
        if (!current || current.revision !== state.revision) throw new Error("Stale conflict preview");
        const draft = { ...current, revision: current.revision + 1 };
        install(draft);
        return draft;
      });
      // Do not publish even an optimistic checkpoint until the entire transaction commits.
      await runner.read();
      return saved;
    }
    default: throw new Error("Unknown conflict action");
  }
}
