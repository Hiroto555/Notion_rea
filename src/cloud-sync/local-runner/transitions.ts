import { canonical } from "../../collaboration/runtime/canonical";
import type { CloudContent } from "../contract";
import {
  applyCloudChange, cloudContent, diffCloudContent, entityIndex, targetKey,
  type CloudChange, type CloudOperation,
} from "../diff";
import { MemoryCloudSync } from "../memory";
import { MAX_COMMIT_BYTES, parseSyncRequest, type ChangesPage, type CommitResponse } from "../protocol/contract";
import { receiveChanges } from "../protocol/queue";
import type { LocalConflict, LocalReplica } from "./store";

export function root({ workspaceId }: LocalReplica["queue"]) {
  return `/v2/workspaces/${encodeURIComponent(workspaceId)}` as const;
}

export function enqueue(state: LocalReplica, next: CloudContent, operationId = crypto.randomUUID()) {
  const base = state.working ?? state.applied;
  const op = diffCloudContent(base, next, { deviceId: state.queue.deviceId, operationId });
  if (!op) return false;
  parseSyncRequest({ method: "POST", path: `${root(state.queue)}/commits`, epoch: op.epoch, body: op });
  state.working = applyCloudChange(base, { sequence: base.head + 1, operation: op });
  (state.conflict?.followers ?? state.queue.pending).push(op);
  state.generation++;
  return true;
}

function same(a: CloudOperation, b: CloudOperation) {
  return canonical(a, MAX_COMMIT_BYTES) === canonical(b, MAX_COMMIT_BYTES);
}

function verifyEcho(state: LocalReplica, { sequence, operation }: CloudChange) {
  if (sequence <= state.queue.receivedHead) {
    const echo = state.queue.unapplied[sequence - state.queue.appliedHead - 1];
    if (!echo || !same(echo.operation, operation)) throw new Error("Receipt does not match feed");
  }
}

export function stage(state: LocalReplica, page: ChangesPage) {
  const queue = receiveChanges(state.queue, page);
  if (page.head < state.knownHead) throw new Error("Regressed cloud head");
  if (!page.changes.length) return false;
  // Verify the whole page before publishing even its receive cursor. Never expose this
  // candidate as the editable document while the host has an application hold.
  state.staged = queue.unapplied.slice(state.queue.unapplied.length)
    .reduce(applyCloudChange, state.staged ?? state.applied);
  state.queue = queue;
  state.knownHead = page.head;
  for (const ack of state.acknowledged) verifyEcho(state, ack);
  return true;
}

function quarantine(state: LocalReplica, concurrent: LocalConflict["concurrent"]) {
  const [proposal, ...followers] = state.queue.pending;
  state.conflict = { proposal, concurrent, followers };
  state.queue.pending = [];
  state.uncertain = false;
  state.knownHead = Math.max(state.knownHead, concurrent.through);
}

// If another device got in before a predecessor's ACK, its edits were not visible
// when we authored this successor. Prove independence with the same dependency
// rules as the server, rather than silently rebasing across an unseen write.
function independent(state: LocalReplica, successor: CloudOperation, through: number) {
  const { workspaceId, epoch } = state.queue;
  try {
    let branch = state.applied;
    const own = new Set<number>();
    for (const { sequence, operation } of state.acknowledged) {
      own.add(sequence);
      branch = applyCloudChange(branch, {
        sequence: branch.head + 1, operation: { ...operation, baseHead: branch.head },
      });
    }
    const probe = new MemoryCloudSync({ workspaceId, epoch }, cloudContent(branch));
    // The scratch epoch starts at zero, including fresh versions for live entities.
    const translate = (op: CloudOperation) => {
      const base = probe.snapshot();
      const index = entityIndex(base.entities);
      return { ...op, baseHead: base.head, edits: op.edits.map(edit => ({
        ...edit, baseVersion: index.get(targetKey(edit))?.version ?? 0,
      })) };
    };
    const proposal = translate(successor);
    for (const { sequence, operation } of state.queue.unapplied) {
      if (sequence > through) break;
      if (own.has(sequence)) continue;
      probe.commit(translate(operation));
    }
    return probe.commit(proposal).status === "applied";
  } catch {
    // A dependency can't be reconstructed (e.g. delete vs reference): keep both branches.
    return false;
  }
}

export function prepare(state: LocalReplica) {
  const op = state.queue.pending[0];
  const through = state.acknowledged.at(-1)?.sequence ?? state.queue.appliedHead;
  if (state.uncertain || through > state.queue.receivedHead) return false;
  if (op.baseHead !== through) {
    if (!independent(state, op, through)) {
      quarantine(state, { after: state.queue.appliedHead, through });
      return true;
    }
    op.baseHead = through;
  }
  // Persist the exact wire operation before handing it to the transport.
  state.uncertain = true;
  return true;
}

export function record(state: LocalReplica, op: CloudOperation, response: CommitResponse) {
  const { queue } = state;
  if (!state.uncertain || !queue.pending.length || !same(op, queue.pending[0]))
    throw new Error("Stale commit response");
  const { body } = response;
  if (response.status === 200) {
    const { status, sequence } = response.body;
    if (status !== "applied" || !Number.isSafeInteger(sequence) || sequence <= op.baseHead)
      throw new Error("Invalid receipt");
    const ack = { sequence, operation: op };
    verifyEcho(state, ack);
    state.acknowledged.push(ack);
    state.knownHead = Math.max(state.knownHead, sequence);
    queue.pending.shift();
    state.uncertain = false;
  } else if (response.status === 409 && "code" in body && body.code === "conflict") {
    const { after, through } = body.concurrent;
    if (!same(body.proposal, op) || after !== op.baseHead || !Number.isSafeInteger(through) || through <= after)
      throw new Error("Invalid conflict");
    quarantine(state, { after, through });
  } else throw new Error("Missing receipt");
  return true;
}

export function install(state: LocalReplica) {
  if (!state.staged || state.staged.head !== state.queue.receivedHead ||
      state.queue.receivedHead !== state.knownHead || state.queue.pending.length)
    throw new Error("Incomplete feed");
  state.backup = state.working ?? state.applied;
  state.applied = state.staged;
  state.queue.appliedHead = state.applied.head;
  state.staged = state.working = state.conflict = null;
  state.acknowledged = [];
  state.queue.unapplied = [];
  state.generation++;
  return true;
}
