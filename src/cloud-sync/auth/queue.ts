import type { CloudScope } from "../diff";
import type { SyncQueue } from "../protocol/queue";
import type { DeviceSession } from "./devices";
import { CloudAuthError } from "./ports";

function sameScope(a: CloudScope, b: CloudScope) {
  return a.workspaceId === b.workspaceId && a.epoch === b.epoch;
}

/** One immutable local binding. A different login must start its own queue, never relabel this one. */
export class GuardedSyncQueue {
  readonly #queue: SyncQueue;
  #quarantined = false;
  #sending = false;

  constructor(queue: SyncQueue) {
    this.#queue = structuredClone(queue);
    const q = this.#queue;
    this.#quarantined = q.pending.some(op => !sameScope(q, op) || op.deviceId !== q.deviceId) ||
      q.unapplied.some(change => !sameScope(q, change.operation));
  }

  get quarantined() { return this.#quarantined; }

  async sendNext(session: DeviceSession) {
    if (this.#quarantined) throw new CloudAuthError("queue_quarantined");
    if (this.#sending) throw new CloudAuthError("busy");
    this.#sending = true;
    const q = this.#queue;
    try {
      const device = await session.identity();
      if (!sameScope(device, q) || device.userId !== q.userId || device.deviceId !== q.deviceId)
        throw new CloudAuthError("queue_quarantined");
      if (!q.pending.length) return null;
      const response = await session.sync({
        method: "POST", path: `/v2/workspaces/${encodeURIComponent(q.workspaceId)}/commits`,
        epoch: q.epoch, body: structuredClone(q.pending[0]),
      });
      if (response.status === 200) {
        if ("status" in response.body && response.body.status === "applied") q.pending.shift();
      } else if (response.status === 403 || response.body.code === "epoch_mismatch") this.#quarantined = true;
      return response;
    } catch (error) {
      if (error instanceof CloudAuthError) this.#quarantined = true;
      throw error;
    } finally {
      this.#sending = false;
    }
  }

  /** Owner-only local export, even after a device/epoch change. Never resumes automatic delivery. */
  async recover(session: DeviceSession) {
    const device = await session.identity();
    if (device.userId !== this.#queue.userId || device.workspaceId !== this.#queue.workspaceId)
      throw new CloudAuthError("forbidden");
    return structuredClone(this.#queue);
  }
}
