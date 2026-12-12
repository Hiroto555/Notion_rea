import type { CloudContent } from "../contract";
import type { CloudState } from "../diff";
import type { ChangesRequest, ChangesResponse, CommitRequest, CommitResponse, ReceiptRequest } from "../protocol/contract";
import type { SyncPrincipal } from "../protocol/memory";
import {
  createSyncUi, planResolution, reduceSyncUi, syncUiView, type ConflictPreview,
  type SyncCheckpoint, type SyncUiEvent,
} from "../ui-model";
import { initialReplica, type LocalReplica, type LocalStore, type LocalTarget } from "./store";
import { enqueue, install, prepare, record, root, stage } from "./transitions";

export type { LocalReplica, LocalStore, LocalTarget } from "./store";

interface Transport {
  handle(principal: SyncPrincipal, request: ChangesRequest): Promise<ChangesResponse>;
  handle(principal: SyncPrincipal, request: CommitRequest): Promise<CommitResponse>;
  handle(principal: SyncPrincipal, request: ReceiptRequest): Promise<CommitResponse>;
}

type Guard = Extract<SyncUiEvent, { type: "guard" }>["guard"];
type Options = {
  enabled?: boolean;
  target: LocalTarget;
  store: LocalStore;
  transport: Transport;
  // Host inventory of verified bytes, scoped to this copy. No network IO here.
  verified?: (asset: CloudContent["assets"][number]) => boolean;
};

/** One opt-in session per authorized device and workspace copy. No timers or implicit IO. */
export class LocalSyncRunner {
  private ui = createSyncUi();
  private readonly target: LocalTarget;
  private running = false;
  private stopped = false;

  constructor(private readonly options: Options) {
    this.target = { ...options.target };
  }

  get view() {
    return syncUiView(this.ui);
  }

  guard(guard: Guard, active: boolean) {
    this.ui = reduceSyncUi(this.ui, { type: "guard", guard, active });
  }

  stop(reason: "off" | "account-changed" | "revoked" = "off") {
    this.stopped = true;
    this.ui = { connection: reason };
  }

  private checkpoint(state: LocalReplica): SyncCheckpoint {
    const { revision, knownHead, queue, conflict } = state;
    const { receivedHead, appliedHead, pending } = queue;
    const operationId = conflict?.proposal.operationId;
    const candidate = state.staged ?? state.applied;
    const verified = (row: CloudState["entities"][number]) => row.kind !== "assets" || !row.value ||
      this.options.verified?.(structuredClone(row.value as CloudContent["assets"][number])) === true;
    return {
      target: this.target, revision, knownHead, receivedHead, appliedHead, pendingCount: pending.length,
      attachmentsVerified: candidate.entities.every(verified),
      conflicts: operationId ? [{
        operationId, proposalRef: JSON.stringify([operationId, state.generation]),
        concurrentRef: JSON.stringify([appliedHead, knownHead]), head: knownHead,
      }] : [],
    };
  }

  private checkTarget({ queue }: LocalReplica) {
    const { ownerId, deviceId, workspaceId, epoch } = this.target;
    if (queue.userId !== ownerId || queue.deviceId !== deviceId ||
        queue.workspaceId !== workspaceId || queue.epoch !== epoch) {
      this.stop("account-changed");
      throw new Error("Wrong local replica");
    }
  }

  /** Supply a verified snapshot only on first import. Reopen never replaces a durable queue. */
  async open(snapshot?: CloudState) {
    if (!this.options.enabled || this.stopped || this.ui.connection !== "off") return;
    const seed = snapshot && initialReplica(this.target, snapshot);
    const saved = await this.options.store.transaction(current => {
      const state = current ?? seed;
      if (!state) throw new Error("Missing local replica");
      this.checkTarget(state);
      return state;
    });
    if (!this.stopped) this.ui = createSyncUi(this.checkpoint(saved));
  }

  private active() {
    if (!("checkpoint" in this.ui)) throw new Error("Sync session stopped");
    return this.ui;
  }

  private writable() {
    const { guards } = this.active();
    return !guards.otherTabWriting && !guards.recovering;
  }

  private async update(change: (draft: LocalReplica) => boolean, check?: Extract<SyncUiEvent, { type: "checked" }>) {
    this.active();
    const saved = await this.options.store.transaction(current => {
      this.active();
      if (!current) throw new Error("Missing local replica");
      this.checkTarget(current);
      const draft = { ...current };
      if (!change(draft)) {
        const verified = this.checkpoint(current).attachmentsVerified;
        if (!this.writable() || verified === this.active().checkpoint.attachmentsVerified) return current;
      }
      if (!this.writable()) throw new Error("Read-only replica");
      draft.revision++;
      return draft;
    });
    this.active();
    if (check) this.ui = reduceSyncUi(this.ui, check);
    this.ui = reduceSyncUi(this.ui, { type: "checkpoint", checkpoint: this.checkpoint(saved) });
    return saved;
  }

  read() {
    return this.update(() => false);
  }

  /** A stale editor must reload before writing a whole document on top of a remote apply. */
  save(generation: number, input: CloudContent) {
    const next = structuredClone(input);
    return this.update(state => {
      if (!this.writable() || generation !== state.generation) throw new Error("Stale or read-only editor");
      return enqueue(state, next);
    });
  }

  private async request<T extends CommitResponse | ChangesResponse>(send: (principal: SyncPrincipal) => Promise<T>) {
    this.active();
    const { ownerId: userId, deviceId } = this.target;
    let response: T;
    try {
      response = await send({ userId, deviceId });
    } catch {
      this.ui = reduceSyncUi(this.ui, { type: "offline" });
      return;
    }
    this.active();
    if (response.status === 200 || response.status === 404 ||
        (response.status === 409 && response.body.code === "conflict")) return response;
    switch (response.body.code) {
      case "forbidden": case "epoch_mismatch": this.stop("account-changed"); break;
      case "device_revoked": this.stop("revoked"); break;
      case "quota_exceeded": this.ui = reduceSyncUi(this.ui, { type: "quota" }); break;
      case "retryable": this.ui = reduceSyncUi(this.ui, { type: "offline" }); break;
      default: throw new Error(response.body.code);
    }
  }

  private async pull(from: LocalReplica) {
    const { epoch, receivedHead } = from.queue;
    const startedFrom = this.ui;
    const response = await this.request(p => this.options.transport.handle(p, {
      method: "GET", path: `${root(from.queue)}/changes?after=${receivedHead}`, epoch,
    }));
    if (!response || response.status !== 200) return;
    return this.update(state => stage(state, response.body), {
      type: "checked", startedFrom, head: response.body.head, at: Date.now(),
    });
  }

  private async send() {
    let lookup = false;
    const saved = await this.update(state => {
      if (!this.view.canSend || !state.queue.pending.length) return false;
      lookup = state.uncertain;
      return prepare(state);
    });
    if (!saved.uncertain || !this.view.canSend) return;
    const op = saved.queue.pending[0];
    const { epoch, operationId } = op;
    const path = root(saved.queue);
    let response = lookup ? await this.request(p => this.options.transport.handle(p, {
      method: "GET", path: `${path}/receipts/${encodeURIComponent(operationId)}`, epoch,
    })) : undefined;
    if ((!lookup || response?.status === 404) && this.view.canSend) {
      response = await this.request(p => this.options.transport.handle(p, {
        method: "POST", path: `${path}/commits`, body: structuredClone(op), epoch,
      }));
    }
    if (!response) return;
    const receipt = response;
    return this.update(state => record(state, op, receipt));
  }

  /** Bounded turn: at most one commit and two feed pages. The host schedules retries. */
  async sync() {
    if (this.running || !("checkpoint" in this.ui) || !this.writable()) return this.view;
    this.running = true;
    try {
      this.ui = reduceSyncUi(this.ui, { type: "reconnect" });
      let saved = await this.pull(await this.read());
      if (!saved) return this.view;
      if (this.view.canSend) {
        const result = await this.send();
        if (!result) return this.view;
        saved = await this.pull(result);
        if (!saved) return this.view;
      }
      if (this.view.canApply) {
        const revision = saved.revision;
        await this.update(state => this.view.canApply && state.revision === revision &&
          this.checkpoint(state).attachmentsVerified && install(state));
      }
      return this.view;
    } finally {
      this.running = false;
    }
  }

  /** Adopt the reviewed cloud copy, or queue a manually merged document as a fresh operation. */
  resolve(preview: ConflictPreview, merged?: CloudContent) {
    const next = merged && structuredClone(merged);
    const operationId = crypto.randomUUID();
    return this.update(state => {
      const plan = planResolution(this.ui, preview, next
        ? { kind: "merge", operationId, mergedRef: operationId }
        : { kind: "cloud", operationId });
      if (!plan || plan.expectedRevision !== state.revision || plan.baseHead !== state.knownHead ||
          plan.resolves !== state.conflict?.proposal.operationId ||
          !this.checkpoint(state).attachmentsVerified) throw new Error("Stale conflict preview");
      install(state);
      if (next) enqueue(state, next, operationId);
      return true;
    });
  }
}
