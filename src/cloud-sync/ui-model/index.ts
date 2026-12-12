import type { OperationKey } from "../diff";

type SyncTarget = Omit<OperationKey, "operationId"> & { ownerId: string };

/** Immutable references to both sides of the whole operation, not just the first conflicting row. */
export type ConflictPreview = Readonly<{
  operationId: string;
  proposalRef: string;
  concurrentRef: string;
  head: number;
}>;

/**
 * Atomic host projection. Increment revision on every durable change, including preview refreshes.
 * A send ACK can raise knownHead, never receivedHead. Only verified application moves appliedHead.
 */
export type SyncCheckpoint = Readonly<{
  target: Readonly<SyncTarget>;
  revision: number;
  pendingCount: number; // Includes in-flight/unknown results; excludes quarantined conflicts.
  knownHead: number;
  receivedHead: number;
  appliedHead: number;
  attachmentsVerified: boolean;
  conflicts: readonly ConflictPreview[];
}>;

const connectionLabels = {
  off: "同期オフ",
  online: "オンライン",
  offline: "オフライン",
  reconnecting: "接続確認中",
  reauthenticate: "再認証が必要",
  quota: "容量不足",
  revoked: "端末失効",
  "account-changed": "アカウント変更",
} as const;

type Guard = "composing" | "unsaved" | "recovering" | "otherTabWriting";
type Stopped = "off" | "revoked" | "account-changed";
type Active = Readonly<{
  connection: Exclude<keyof typeof connectionLabels, Stopped>;
  checkpoint: SyncCheckpoint;
  guards: Readonly<Record<Guard, boolean>>;
  lastCheck: Readonly<{ at: number; head: number; revision: number }> | null;
}>;

export type SyncUiState = Active | { readonly connection: Stopped };
export type SyncUiEvent =
  | { type: "guard"; guard: Guard; active: boolean }
  | { type: "checkpoint"; checkpoint: SyncCheckpoint }
  | { type: "offline" | "reconnect" | "reauthenticate" | "quota" | "revoked" | "account-changed" }
  | { type: "checked"; startedFrom: SyncUiState; head: number; at: number };

function counter(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}

function snapshot(input: SyncCheckpoint): SyncCheckpoint {
  const { revision, pendingCount, knownHead, receivedHead, appliedHead, conflicts } = input;
  if (![revision, pendingCount, knownHead, receivedHead, appliedHead].every(counter) ||
      appliedHead > receivedHead || receivedHead > knownHead ||
      new Set(conflicts.map(c => c.operationId)).size !== conflicts.length ||
      conflicts.some(c => !counter(c.head) || c.head > knownHead ||
        !c.operationId.trim() || !c.proposalRef.trim() || !c.concurrentRef.trim()))
    throw new Error("Invalid sync checkpoint");
  return structuredClone(input);
}

export function createSyncUi(initial?: SyncCheckpoint): SyncUiState {
  if (!initial) return { connection: "off" };
  return {
    connection: "reconnecting", checkpoint: snapshot(initial), lastCheck: null,
    guards: { composing: false, unsaved: false, recovering: false, otherTabWriting: false },
  };
}

function sameTarget(a: SyncTarget, b: SyncTarget) {
  return a.ownerId === b.ownerId && a.workspaceId === b.workspaceId &&
    a.epoch === b.epoch && a.deviceId === b.deviceId;
}

export function reduceSyncUi(state: SyncUiState, event: SyncUiEvent): SyncUiState {
  // A new authorized session must opt in from its own durable checkpoint.
  if (!("checkpoint" in state)) return state;
  const { checkpoint, lastCheck } = state;
  switch (event.type) {
    case "revoked":
    case "account-changed":
      return { connection: event.type };
    case "guard":
      return { ...state, guards: { ...state.guards, [event.guard]: event.active } };
    case "checkpoint": {
      const next = event.checkpoint;
      if (!sameTarget(checkpoint.target, next.target) || next.revision <= checkpoint.revision ||
          next.knownHead < checkpoint.knownHead || next.receivedHead < checkpoint.receivedHead ||
          next.appliedHead < checkpoint.appliedHead) return state;
      return { ...state, checkpoint: snapshot(next) };
    }
    case "offline":
    case "reauthenticate":
    case "quota":
      return { ...state, connection: event.type };
    case "reconnect":
      return { ...state, connection: "reconnecting" };
    case "checked":
      // Echo the exact state captured when starting the check. Never revive a stale session.
      if (event.startedFrom !== state || (state.connection !== "online" && state.connection !== "reconnecting") ||
          !counter(event.at) || !counter(event.head) ||
          event.head < Math.max(checkpoint.knownHead, lastCheck?.head ?? 0)) return state;
      return { ...state, connection: "online",
        lastCheck: { at: event.at, head: event.head, revision: checkpoint.revision } };
  }
}

const statusLabels = {
  local: "端末に保存",
  pending: "送信待ち",
  received: "受信済・未適用",
  conflict: "競合",
} as const;

function applyBlocker(state: Active) {
  if (state.connection !== "online") return state.connection;
  const { guards, checkpoint } = state;
  if (guards.composing) return "composing";
  if (guards.unsaved) return "unsaved";
  if (guards.recovering) return "recovering";
  if (guards.otherTabWriting) return "otherTabWriting";
  if (checkpoint.pendingCount) return "pending";
  // An older staged prefix may predate our own acknowledged writes.
  if (checkpoint.receivedHead < checkpoint.knownHead) return "catching-up";
  if (!checkpoint.attachmentsVerified) return "attachments";
  return null;
}

function canResolve(state: Active, preview: ConflictPreview) {
  const { checkpoint, lastCheck } = state;
  return applyBlocker(state) === null && lastCheck?.revision === checkpoint.revision &&
    preview.head === checkpoint.knownHead && preview.head === lastCheck.head;
}

export function syncUiView(state: SyncUiState) {
  const connectionLabel = connectionLabels[state.connection];
  if (!("checkpoint" in state)) {
    return { connectionLabel, status: null, canSend: false, canApply: false, synced: false } as const;
  }
  const { checkpoint, lastCheck, guards } = state;
  const { target, conflicts, pendingCount, receivedHead, appliedHead, knownHead } = checkpoint;
  const unappliedCount = receivedHead - appliedHead;
  const status = conflicts.length ? "conflict" : pendingCount ? "pending" : unappliedCount ? "received" : "local";
  const blockedBy = applyBlocker(state) ?? (conflicts.length ? "conflict" : null);
  const editing = guards.composing ? "入力中" : guards.unsaved ? "未保存の編集あり" : null;
  return {
    connectionLabel, target, lastCheck, status, editing,
    label: status === "local" && editing ? editing : statusLabels[status],
    pendingCount, unappliedCount, blockedBy, guards,
    conflicts: conflicts.map(preview => ({ preview, canResolve: canResolve(state, preview) })),
    canSend: state.connection === "online" && !guards.recovering && !guards.otherTabWriting && pendingCount > 0,
    canApply: blockedBy === null && unappliedCount > 0,
    synced: blockedBy === null && appliedHead === knownHead &&
      lastCheck?.revision === checkpoint.revision && lastCheck.head === knownHead,
  } as const;
}

export const resolutionLabels = {
  local: "ローカル採用",
  cloud: "クラウド採用",
  copy: "別コピー保存",
  merge: "手動統合",
} as const;

export type ResolutionChoice = { operationId: string } & (
  | { kind: "local" | "cloud" | "copy" }
  | { kind: "merge"; mergedRef: string }
);

/**
 * Return an intent only. The host must compare the revision and head again, allocate
 * any copy before replacement, and commit atomically under a fresh operation key.
 * Only a subsequent durable checkpoint can remove the conflict from the UI.
 */
export function planResolution(state: SyncUiState, preview: ConflictPreview, choice: ResolutionChoice) {
  if (!("checkpoint" in state)) return null;
  const { target, conflicts, revision } = state.checkpoint;
  // Every accepted checkpoint detaches its previews. Never retarget an old dialog by ID.
  if (!conflicts.includes(preview) || !canResolve(state, preview) || !choice.operationId.trim() ||
      conflicts.some(c => c.operationId === choice.operationId)) return null;
  const { ownerId, ...scope } = target;
  const plan = {
    ownerId, key: { ...scope, operationId: choice.operationId }, expectedRevision: revision,
    baseHead: preview.head, resolves: preview.operationId,
  };
  switch (choice.kind) {
    case "local":
      return { ...plan, kind: "enqueue", sourceRef: preview.proposalRef } as const;
    case "cloud":
      return { ...plan, kind: "adopt", sourceRef: preview.concurrentRef } as const;
    case "copy":
      return { ...plan, kind: "copy-then-adopt", copyRef: preview.proposalRef, sourceRef: preview.concurrentRef } as const;
    case "merge":
      return choice.mergedRef.trim() ? { ...plan, kind: "enqueue", sourceRef: choice.mergedRef } as const : null;
  }
}
