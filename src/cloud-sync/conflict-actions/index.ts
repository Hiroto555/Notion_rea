import type { CloudContent } from "../contract";
import type { CloudState } from "../diff";
import { LocalSyncRunner } from "../local-runner";
import type { Attachment } from "../transfers/transfer";
import type { ConflictPreview } from "../ui-model";
import { VerifiedAttachments, type ConflictStore } from "./copies";
import { resolveConflict, type ConflictAction } from "./resolve";

export type { ConflictStore } from "./copies";
export type { ConflictAction } from "./resolve";

type Options = Omit<ConstructorParameters<typeof LocalSyncRunner>[0], "store" | "verified"> & {
  store: ConflictStore;
};

/** One explicitly opened session. No polling: call drain on startup, reconnect, save or hold release. */
export class CloudSyncHost {
  private readonly runner: LocalSyncRunner;
  private readonly store: ConflictStore;
  private readonly files = new VerifiedAttachments();
  private draining?: Promise<LocalSyncRunner["view"]>;
  private wake?: () => void;

  constructor(options: Options) {
    this.store = options.store;
    this.runner = new LocalSyncRunner({ ...options, verified: asset => this.files.has(asset) });
  }

  get view() {
    return this.runner.view;
  }

  open(snapshot?: CloudState) {
    return this.runner.open(snapshot);
  }

  read() {
    return this.runner.read();
  }

  save(generation: number, content: CloudContent) {
    return this.runner.save(generation, content);
  }

  guard(...args: Parameters<LocalSyncRunner["guard"]>) {
    this.runner.guard(...args);
  }

  stop(reason?: Parameters<LocalSyncRunner["stop"]>[0]) {
    this.runner.stop(reason);
    this.wake?.();
  }

  verify(asset: Attachment, blob: Blob) {
    return this.files.add(asset, blob);
  }

  resolve(preview: ConflictPreview, action: ConflictAction) {
    return resolveConflict(this.runner, this.store, this.files, preview, action);
  }

  drain() {
    return this.draining ??= this.run().finally(() => { this.draining = undefined; });
  }

  private backoff(attempt: number) {
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => this.wake?.(), Math.min(250 * 2 ** attempt, 4000));
      this.wake = () => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
    });
  }

  private async run() {
    let retries = 0;
    let rechecking = false;
    while (this.view.status) {
      // The runner freezes an uncertain send durably and looks up its receipt on the
      // next turn (including after restart). Never reconstruct or POST it here.
      const view = await this.runner.sync();
      if (!view.status || view.synced || view.conflicts.some(c => c.canResolve)) return view;
      if (view.guards.recovering || view.guards.otherTabWriting) return view;
      // A guard change during a pull invalidates that check. Refresh it once, without
      // spinning on a persistently uncheckable connection.
      if (view.blockedBy === "reconnecting" && !rechecking) {
        rechecking = true;
        continue;
      }
      rechecking = false;
      if (view.blockedBy === "offline") {
        if (retries === 6 || !this.view.status) return this.view;
        await this.backoff(retries++);
        continue;
      }
      retries = 0;
      // A new apply or conflict needs one more head check at the new revision.
      if (view.blockedBy !== null && view.blockedBy !== "pending" &&
          view.blockedBy !== "catching-up" && view.blockedBy !== "conflict") return view;
    }
    return this.view;
  }
}
