import { verifyAsset, type WebAsset } from "../../platform/web/attachments";
import { operationFingerprint, type SaveOperation, type SaveResult } from "../../shared/save-contract";
import { requestSchema } from "../../shared/types";
import type { MetadataRequest, MetadataResult } from "../../shared/workspace-metadata";
import { CloudSyncHost, type ConflictStore } from "../conflict-actions";
import { cloudContent } from "../diff";
import { initialReplica, type LocalTarget } from "../local-runner/store";
import type { ChangesRequest, ChangesResponse, CommitRequest, CommitResponse, ReceiptRequest } from "../protocol/contract";
import type { SyncPrincipal } from "../protocol/memory";
import { downloadAttachment, normalizeAttachment, type Attachment } from "../transfers/transfer";
import { fetchSeed, type MockWorkspace } from "./mock";
import { bindStore, document, savePage, saveSettings, settings, workspace } from "./workspace";

export type Storage = {
  store: ConflictStore;
  get(hash: string): Promise<Uint8Array<ArrayBuffer> | undefined>;
  put(hash: string, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  close(): void | Promise<void>;
  signal?: AbortSignal;
};

export type ReplicaOptions = {
  enabled?: boolean;
  initialize?: boolean;
  target: LocalTarget;
  server: MockWorkspace;
};

type PageRequest = { type: "save:commit" | "save:resolve"; operation: SaveOperation };

export async function openReplica(options: ReplicaOptions, storage: Storage) {
  const { server } = options;
  const target = { ...options.target };
  const store = bindStore(storage.store, target, server.id);
  let closed = false;
  function active() {
    storage.signal?.throwIfAborted();
    if (closed) throw new Error("Replica closed");
  }

  async function local(asset: Attachment) {
    const bytes = await storage.get(asset.sha256);
    if (!bytes) throw new Error("Missing local attachment");
    const blob = new Blob([bytes], { type: asset.mime });
    await verifyAsset({ ...asset, blob }, asset.id);
    return blob;
  }

  function transferring() {
    active();
    if (!host.view.status) throw new Error("Sync stopped");
  }
  function handle(p: SyncPrincipal, request: ChangesRequest): Promise<ChangesResponse>;
  function handle(p: SyncPrincipal, request: CommitRequest | ReceiptRequest): Promise<CommitResponse>;
  async function handle(p: SyncPrincipal, request: ChangesRequest | CommitRequest | ReceiptRequest) {
    if (request.method === "POST") {
      for (const edit of request.body.edits) {
        if (edit.kind !== "assets" || !edit.value) continue;
        const asset = normalizeAttachment(edit.value as Attachment);
        const blob = await local(asset);
        transferring();
        await server.publish(asset, blob);
      }
    }
    transferring();
    return server.protocol.handle(p, request);
  }
  const host = new CloudSyncHost({ enabled: options.enabled, target, store, transport: { handle } });
  const stop = () => host.stop();
  storage.signal?.addEventListener("abort", stop, { once: true });

  // Immutable, hash-addressed bytes can be staged ahead of a save. Their first
  // visible reference is committed with the document, history and queue.
  async function stage({ blob, ...input }: WebAsset) {
    const asset = normalizeAttachment(input as Attachment);
    await verifyAsset({ ...asset, blob }, asset.id);
    await storage.put(asset.sha256, new Uint8Array(await blob.arrayBuffer()));
    await host.verify(asset, await local(asset));
    return asset;
  }

  async function close() {
    if (closed) return;
    closed = true;
    stop();
    storage.signal?.removeEventListener("abort", stop);
    await storage.close();
  }

  try {
    active();
    if (options.enabled !== true) throw new Error("Sync disabled");
    if (options.initialize) {
      const seed = initialReplica(target, await fetchSeed(server, target));
      for (const asset of document(seed).assets) await stage(await downloadAttachment(server.files, asset));
      await store.transaction(current => {
        active();
        if (current) throw new Error("Replica already initialized");
        return seed;
      });
    }
    await host.open();
    const state = await host.read();
    for (const asset of document(state).assets) await host.verify(asset, await local(asset));
    await host.read();
    active();
  } catch (error) {
    await close();
    throw error;
  }

  async function read() {
    active();
    const state = workspace(await store.transaction(current => workspace(current)));
    const content = document(state);
    return {
      generation: state.generation, content, metadata: { workspaceId: target.workspaceId,
        revision: state.m1.metadataRevision, data: settings(content) },
      incoming: state.staged && cloudContent(state.staged),
    };
  }

  function save(generation: number, request: MetadataRequest): Promise<MetadataResult>;
  function save(generation: number, request: PageRequest, files?: WebAsset[]): Promise<SaveResult>;
  async function save(generation: number, request: PageRequest | MetadataRequest, files: WebAsset[] = []) {
    active();
    const input = requestSchema.parse(structuredClone(request));
    if (input.type !== "workspace:metadata" && input.type !== "save:commit" && input.type !== "save:resolve")
      throw new Error("Unsupported replica request");
    if (files.length && input.type !== "save:commit") throw new Error("Attachments require a save");
    const additions: Attachment[] = [];
    for (const file of structuredClone(files)) additions.push(await stage(file));
    const fingerprint = input.type === "workspace:metadata" ? "" : await operationFingerprint(input.operation);
    let result: SaveResult | MetadataResult;
    await store.transaction(current => {
      active();
      const view = host.view;
      if (view.status && (view.guards.recovering || view.guards.otherTabWriting)) throw new Error("Read-only replica");
      const state = workspace(current);
      const [next, response] = input.type === "workspace:metadata"
        ? saveSettings(state, generation, input)
        : savePage(state, generation, input.operation, fingerprint, input.type === "save:commit", additions);
      result = response;
      return next;
    });
    if (host.view.status) await host.read();
    return result!;
  }

  async function sync() {
    active();
    let view = await host.drain();
    while (view.status && view.blockedBy === "attachments") {
      const state = await host.read();
      for (const asset of cloudContent(state.staged ?? state.applied).assets) {
        transferring();
        const bytes = await storage.get(asset.sha256);
        if (bytes) await host.verify(asset, new Blob([bytes], { type: asset.mime }));
        else await stage(await downloadAttachment(server.files, asset));
      }
      view = await host.drain();
    }
    return view;
  }

  return {
    get view() { return host.view; },
    read, save, sync, close, stop,
    guard: host.guard.bind(host), resolve: host.resolve.bind(host),
    copyIds: store.copyIds, loadCopy: store.loadCopy,
    async attachment(id: string) {
      const asset = (await read()).content.assets.find(row => row.id === id);
      if (!asset) throw new Error("Unknown attachment");
      return local(asset);
    },
  };
}
