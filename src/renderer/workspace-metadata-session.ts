import { emptyRelationConfig } from "../database/relation-rollup";
import { collectLegacyMetadata } from "../shared/legacy-workspace-metadata";
import {
  metadataKey, metadataRequest, readMetadata, workspaceIdSchema, type DatabaseMetadata, type Metadata,
  type MetadataRequest, type MetadataResult,
} from "../shared/workspace-metadata";
import type { Snapshot } from "../shared/types";
import type { RequestTransport } from "./host-bindings";

export interface DatabaseMetadataEditor {
  value: DatabaseMetadata;
  update(change: (prior: DatabaseMetadata) => DatabaseMetadata): Promise<boolean>;
}

// One writer per open workspace. A rejected or unconfirmed send retains both
// the exact request (for replay) and any newer edits made while it was in flight.
export class WorkspaceMetadataSession {
  private workspaceId = "";
  private revision = 0;
  private committed?: Metadata;
  private sending?: MetadataRequest;
  private pending?: Promise<boolean>;
  data: Metadata = { databases: [], pageMetadata: [], syncedBlocks: [] };
  onBlockSaved?: (block: Metadata["syncedBlocks"][number]) => void;
  error = "";

  constructor(private request: RequestTransport, private changed: () => void) {}

  get available() { return !!this.workspaceId; }

  open(snapshot: Snapshot, webId: string | undefined, legacy: () => Pick<Storage, "getItem"> | undefined) {
    if (this.hasUnsaved()) throw new Error("ワークスペース設定の入力を保持しています。");
    const id = workspaceIdSchema.parse(webId ?? snapshot.settings["folio.recovery.workspaceId"]);
    if (this.workspaceId && this.workspaceId !== id) throw new Error("ワークスペースが変わりました。");
    const saved = readMetadata(snapshot.settings[metadataKey]);
    // A refresh can start before an edit and arrive after its acknowledgement.
    if (this.revision && (saved?.revision ?? 0) <= this.revision) return;
    if (saved) {
      this.error = "";
      this.workspaceId = id;
      this.revision = saved.revision;
      this.data = this.committed = saved.data;
      this.changed();
      return;
    }

    const source = legacy();
    if (!source) throw new Error("移行元の画面設定を読み込めません。");
    const owners = snapshot.recordDatabaseIds ?? [];
    const confirmedEmpty = new Set(owners.flatMap(owner => [
      "folio.db-formulas.v1:" + owner, "folio.db-relations.v1:" + owner,
    ]));
    const data = collectLegacyMetadata(snapshot.pages, owners, {
      workspaceId: id, getItem: key => source.getItem(key), confirmedEmpty,
    }, webId === undefined ? "desktop" : "web");
    this.error = "";
    this.workspaceId = id;
    this.revision = 0;
    // Revision zero is the legacy baseline, not yet saved in the workspace.
    // Compare against it even when the user edits a block before migration succeeds.
    this.committed = data;
    void this.edit(data);
  }

  database(pageId: string): DatabaseMetadataEditor {
    const current = () => this.data.databases.find(row => row.pageId === pageId) ??
      { pageId, formulas: [], relations: emptyRelationConfig() };
    return {
      value: current(),
      update: change => {
        const next = change(current());
        const databases = this.data.databases.filter(row => row.pageId !== pageId);
        return this.edit({ ...this.data, databases: [...databases, next] });
      },
    };
  }

  page(pageId: string, patch: Partial<Omit<Metadata["pageMetadata"][number], "pageId">>) {
    const prior = this.data.pageMetadata.find(row => row.pageId === pageId);
    const pageMetadata = this.data.pageMetadata.filter(row => row.pageId !== pageId);
    const next = { ...prior, pageId, ...patch };
    if (!next.coverPreset) delete next.coverPreset;
    if (!next.tags?.length) delete next.tags;
    if (!next.comments?.length) delete next.comments;
    if (next.coverPreset || next.tags || next.comments) pageMetadata.push(next);
    return this.edit({ ...this.data, pageMetadata });
  }

  edit(next: Metadata) {
    if (!this.available) throw new Error("ワークスペース設定を読み込めません。");
    this.data = next;
    this.changed();
    return this.flush();
  }

  hasUnsaved() { return !!this.workspaceId && (!this.revision || this.data !== this.committed); }

  retry() {
    this.error = "";
    this.changed();
    return this.flush();
  }

  flush(): Promise<boolean> {
    if (this.pending) return this.pending;
    if (this.error) return Promise.resolve(false);
    if (!this.hasUnsaved()) return Promise.resolve(true);
    this.pending = Promise.resolve().then(() => this.drain());
    return this.pending;
  }

  private async drain() {
    try {
      while (this.hasUnsaved()) {
        if (!this.sending) {
          const request: MetadataRequest = {
            type: "workspace:metadata", workspaceId: this.workspaceId, revision: this.revision, data: this.data,
          };
          // Invalid drafts can be corrected locally. Only freeze a replay
          // after validation, when a write might actually reach the host.
          metadataRequest.parse(request);
          this.sending = request;
        }
        const sent = this.sending;
        const result = await this.request<MetadataResult>(sent);
        if (result.ok === false) {
          this.sending = undefined;
          throw new Error(result.message);
        }
        if (result.ok !== true || result.workspaceId !== sent.workspaceId || result.revision !== sent.revision + 1)
          throw new Error("保存結果の版を確認できません。");
        const previous = this.committed?.syncedBlocks;
        this.revision = result.revision;
        this.committed = sent.data;
        this.sending = undefined;
        if (previous && previous !== sent.data.syncedBlocks) {
          const prior = new Map(previous.map(block => [block.id, block]));
          for (const block of sent.data.syncedBlocks) {
            if (prior.get(block.id) !== block) this.onBlockSaved?.(block);
          }
        }
      }
      return true;
    } catch (error) {
      this.error = error instanceof Error ? error.message : "設定を保存できません。";
      return false;
    } finally {
      this.pending = undefined;
      this.changed();
    }
  }
}
