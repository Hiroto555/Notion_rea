import { assetReferences, recordAttachmentUrls } from "../../platform/web/attachments";
import { editedMetadata, PageInputError } from "../../platform/web/ordinary-pages";
import { mergeValues, projection } from "../../platform/web/record-store";
import { canonicalOperation, type SaveOperation, type SaveResult } from "../../shared/save-contract";
import {
  prepareMetadataSave, validateMetadata, type Metadata, type MetadataRequest, type MetadataResult,
} from "../../shared/workspace-metadata";
import type { ConflictStore } from "../conflict-actions";
import { fromWorkspaceSettings, type CloudContent } from "../contract";
import { cloudContent } from "../diff";
import type { LocalReplica, LocalTarget } from "../local-runner";
import { enqueue } from "../local-runner/transitions";
import type { Attachment } from "../transfers/transfer";

type Workspace = LocalReplica & {
  m1: { serverId: string; metadataRevision: number; receipts: SaveResult[] };
};

export function workspace(state?: LocalReplica): Workspace {
  if (!state || !("m1" in state) || !state.m1) throw new Error("Missing M1 replica");
  return state as Workspace;
}

export function document(state: LocalReplica) {
  return cloudContent(state.working ?? state.applied);
}

export function settings({ databases, pageMetadata, syncedBlocks }: Metadata): Metadata {
  return { databases, pageMetadata, syncedBlocks };
}

// The editable branch IS the local workspace. All transitions (including conflict
// adoption) share its transaction, without mirroring rows into the original host.
export function bindStore(store: ConflictStore, target: LocalTarget, serverId: string): ConflictStore {
  type Change = Parameters<ConflictStore["transaction"]>[0];
  const bind = (change: Change): Change => current => {
    if (!current) return { ...change(current), m1: { serverId, metadataRevision: 1, receipts: [] } };
    const { queue, m1 } = workspace(current);
    if (m1.serverId !== serverId || queue.workspaceId !== target.workspaceId || queue.epoch !== target.epoch ||
        queue.deviceId !== target.deviceId || queue.userId !== target.ownerId) throw new Error("Wrong replica binding");
    const next = workspace(change(current));
    if (next.generation !== current.generation && next.m1.metadataRevision === m1.metadataRevision &&
        canonicalOperation(settings(document(next))) !== canonicalOperation(settings(document(current)))) {
      next.m1 = { ...m1, metadataRevision: m1.metadataRevision + 1 };
    }
    return next;
  };
  return {
    ...store,
    transaction: change => store.transaction(bind(change)),
    commitCopy: (copy, change) => store.commitCopy(copy, bind(change)),
  };
}

function edit(state: Workspace, generation: number) {
  if (state.generation !== generation) throw new Error("Stale editor");
  return { ...state, revision: state.revision + 1, m1: { ...state.m1 } };
}

export function saveSettings(state: Workspace, generation: number, request: MetadataRequest):
    [Workspace, MetadataResult] {
  const data = document(state);
  const workspaceId = state.queue.workspaceId;
  const raw = JSON.stringify({ revision: state.m1.metadataRevision, data: settings(data) });
  const pages = new Map(data.pages.map(page => [page.id, page]));
  const members = new Map(data.members.map(member => [member.pageId, member]));
  // The wire sets are sorted and have an explicit entry even for an empty DB.
  // Compare retries in that same representation, not the editor's insertion order.
  const normalize = () => settings(fromWorkspaceSettings({
    workspaceId, pages: data.pages, members: data.members, databases: data.databases.map(({ pageId }) => ({ pageId })),
  }, request.data));
  const retry = request.workspaceId === workspaceId && request.revision + 1 === state.m1.metadataRevision;
  const { result, value } = prepareMetadataSave(workspaceId, raw, retry ? { ...request, data: normalize() } : request,
    next => validateMetadata(next, pages, members));
  if (!value || !result.ok) return [state, result];
  const next = edit(state, generation);
  enqueue(next, { ...data, ...normalize() });
  next.m1.metadataRevision = result.revision;
  return [next, result];
}

export function savePage(state: Workspace, generation: number, op: SaveOperation, fingerprint: string,
  commit: boolean, additions: Attachment[]): [Workspace, SaveResult] {
  const { operationId, sessionId, pageId, seq } = op;
  const identity = { operationId, sessionId, pageId, seq, fingerprint };
  const prior = state.m1.receipts.find(row => row.operationId === operationId);
  if (prior) return [state, prior.fingerprint === fingerprint ? prior : { ...identity, status: "rejected" }];
  if (!commit) return [state, { ...identity, status: "unknown" }];

  const next = edit(state, generation);
  const data = document(state);
  let receipt: SaveResult;
  try {
    const applied = applyPage(data, op, additions);
    receipt = { ...identity, status: "applied", ...applied };
  } catch (error) {
    if (!(error instanceof PageInputError)) throw error;
    receipt = { ...identity, status: "rejected", message: error.message };
  }
  if (receipt.status === "applied") enqueue(next, data);
  next.m1.receipts = [...state.m1.receipts, receipt];
  return [next, receipt];
}

// Only mutate the detached document: a domain rejection commits the receipt alone.
function applyPage(data: CloudContent, { pageId, databasePageId, revision, patch, values }: SaveOperation,
  additions: Attachment[]) {
  const page = data.pages.find(row => row.id === pageId);
  const member = data.members.find(row => row.pageId === pageId);
  if (!page || page.deletedAt !== null || (member?.databasePageId ?? null) !== databasePageId)
    throw new PageInputError("ページが削除されたか、所属先が変わりました。入力を保持しています。");
  const updated = editedMetadata(page, revision, patch);
  const version = { id: crypto.randomUUID(), pageId, createdAt: updated.updatedAt, title: page.title,
    doc: page.doc, database: page.database };
  const result: Pick<SaveResult, "page" | "record"> = { page: updated };
  let urls: string[] = [];
  if (member) {
    const owner = data.pages.find(row => row.id === member.databasePageId);
    if (!owner?.database || owner.deletedAt !== null) throw new PageInputError("データベースが削除されました。");
    data.versions.push({ ...version, record: { databasePageId: member.databasePageId, values: member.values } });
    member.values = mergeValues(owner.database, member.values, values ?? {});
    urls = recordAttachmentUrls(owner.database, member.values);
    result.record = projection(updated, member);
  } else data.versions.push(version);
  Object.assign(page, updated);
  const referenced = new Set([...assetReferences(page, urls)].map(row => row.id));
  if (additions.some(asset => !referenced.has(asset.id))) throw new Error("Unreferenced attachment");
  data.assets.push(...additions);
  return result;
}
