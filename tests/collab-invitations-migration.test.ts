import { describe, expect, it } from "vitest";
import { cloudManifest, normalizeCloudContent } from "../src/cloud-sync/contract";
import {
  MemorySharedImports, previewSharedImport, type ImportBinding, type Session,
} from "../src/collaboration/invitations";
import { fileId, fixture, otherVersionId } from "./fixtures/cloud-content";

function source() {
  const snapshot = fixture();
  const { content } = snapshot;
  content.versions.push({ ...content.versions[0], id: otherVersionId, title: "同時刻の別版" });
  content.pageMetadata.push({
    pageId: "root", tags: ["共有"], comments: [{
      id: "thread", pageId: "root", body: "コメント", createdAt: 11, resolved: false,
      replies: [{ id: "reply", body: "返信", createdAt: 12 }],
    }],
  });
  content.syncedBlocks.push({ id: "block", name: "同期", content: "本文", updatedAt: 2 });
  return snapshot;
}

const identity = { actorId: "admin", deviceId: "mac", orgId: "org", workspaceId: "shared" };
async function setup() {
  const snapshot = source();
  const preview = await previewSharedImport(snapshot);
  const binding: ImportBinding = {
    ...identity, migrationId: "import", sourceId: "personal", sourceGeneration: "epoch-1-head-4", sha256: preview.sha256,
  };
  const store = MemorySharedImports.create({ enabled: true, now: () => 10, authorize: () => true })!;
  return { snapshot, binding, preview, store };
}

describe("explicit personal to shared import", () => {
  it("is off by default; validates the verified owner/device and pinned source again at publication", async () => {
    const { snapshot, binding } = await setup();
    let active = true;
    const authorize = (request: ImportBinding) => active && request.actorId === identity.actorId &&
      request.deviceId === identity.deviceId && request.sourceGeneration === binding.sourceGeneration;
    expect(MemorySharedImports.create({ authorize })).toBeNull();
    const store = MemorySharedImports.create({ enabled: true, authorize })!;
    for (const change of [{ actorId: "stranger" }, { deviceId: "old" }, { sourceGeneration: "stale" }])
      expect(await store.import({ ...binding, ...change }, snapshot)).toBe("forbidden");
    const pending = store.import(binding, snapshot);
    active = false;
    expect(await pending).toBe("forbidden");
    expect(store.workspace(identity)).toBeNull();
    active = true;
    expect(await store.import(binding, snapshot)).toBe("created");
  });

  it("preserves all seven sets, UUID history and attachment columns without writing through legacy copy", async () => {
    const { store, binding, snapshot, preview } = await setup();
    expect(preview.legacyIssues).toEqual([{ id: "db", kind: "pages", reason: "attachment-column" }]);
    const original = structuredClone(snapshot);
    expect(await store.import(binding, snapshot)).toBe("created");
    expect(snapshot.content).toEqual(original.content);
    expect(store.workspace({ ...identity, orgId: "elsewhere" })).toBeNull();
    const shared = store.workspace(identity)!;
    expect(shared.snapshot.content).toEqual(normalizeCloudContent(original.content));
    expect(await cloudManifest(shared.snapshot.content)).toEqual(await cloudManifest(original.content));
    expect(shared.snapshot.blobs.size).toBe(original.blobs.size);
    for (const [id, blob] of original.blobs) {
      const imported = shared.snapshot.blobs.get(id)!;
      expect(imported).not.toBe(snapshot.blobs.get(id));
      expect(await imported.arrayBuffer()).toEqual(await blob.arrayBuffer());
    }
    expect(shared.invitations.snapshot().users).toEqual([{
      kind: "member", userId: "admin", deviceIds: ["mac"],
      organization: { role: "owner", commenter: true }, workspace: { role: "owner", commenter: true },
    }]);
    expect(shared.invitations.remove({ ...identity, generation: 1 }, "admin")).toBe(false);
    expect(store.audit()).toEqual([{ now: 10, binding, outcome: "created" }]);
    expect(JSON.stringify(store.audit())).not.toMatch(/本文|返信|\.txt/);
  });

  it("isolates the source before hashing and returns detached snapshots", async () => {
    const { store, binding, snapshot } = await setup();
    const original = normalizeCloudContent(snapshot.content);
    const result = store.import(binding, snapshot);
    snapshot.content.pages[0].title = "modified";
    (snapshot.blobs as Map<string, Blob>).clear();
    binding.workspaceId = "elsewhere";
    expect(await result).toBe("created");
    const copy = store.workspace(identity)!;
    copy.snapshot.content.versions.length = 0;
    (copy.snapshot.blobs as Map<string, Blob>).clear();
    expect(store.workspace(identity)!.snapshot.content).toEqual(original);
    expect(store.workspace(identity)!.snapshot.blobs.size).toBe(1);
    expect(store.workspace(binding)).toBeNull();
  });

  it("publishes once across concurrent retries without resetting roles, guest roots or consumed invitations", async () => {
    const { store, binding, snapshot } = await setup();
    const concurrent = await Promise.all([store.import(binding, snapshot), store.import(binding, snapshot)]);
    expect(concurrent.sort()).toEqual(["created", "replayed"]);
    const { invitations } = store.workspace(identity)!;
    const admin: Session = { ...identity, generation: 1 };
    const invite = invitations.issue(admin, {
      destination: { kind: "link" }, expiresAt: 20,
      access: { kind: "guest", role: "viewer", commenter: false, roots: ["db"] },
    })!;
    expect(invitations.accept({ ...admin, actorId: "guest" }, invite.fragment)).toBe(true);
    expect(await store.import(binding, snapshot)).toBe("replayed");
    const authority = store.workspace(identity)!.invitations;
    expect(authority).toBe(invitations);
    const guest = { ...admin, actorId: "guest", generation: 2 };
    expect(authority.authorize(guest, { action: "read", surface: "attachment", pageIds: ["parent", "child"] })).toBe(true);
    expect(authority.authorize(guest, { action: "read", surface: "page", pageIds: ["root"] })).toBe(false);
    expect(authority.accept({ ...guest, actorId: "other" }, invite.fragment)).toBe(false);
    expect(store.audit().filter(event => event.outcome === "created")).toHaveLength(1);
  });

  it("rejects changed bindings, occupied destinations and source changes rather than merging", async () => {
    const { store, binding, snapshot } = await setup();
    expect(await store.import({ ...binding, workspaceId: binding.sourceId }, snapshot)).toBe("invalid");
    expect(await store.import(binding, snapshot)).toBe("created");
    for (const change of [
      { sourceGeneration: "new" }, { sourceId: "other" }, { migrationId: "new" },
      { workspaceId: "other" }, { orgId: "different" }, { actorId: "other" }, { deviceId: "different" },
    ]) expect(await store.import({ ...binding, ...change }, snapshot)).toBe("conflict");
    snapshot.content.pageMetadata = [];
    expect(await store.import(binding, snapshot)).toBe("invalid");
    const { sha256 } = await previewSharedImport(snapshot);
    expect(await store.import({ ...binding, sha256 }, snapshot)).toBe("conflict");
    expect(store.workspace(identity)!.snapshot.content.pageMetadata).toHaveLength(1);
  });

  it("leaves no target after missing, extra, truncated, corrupt or mistyped blobs and permits a clean retry", async () => {
    const { store, binding, snapshot } = await setup();
    const blob = snapshot.blobs.get(fileId)!;
    const corrupt = new Blob([new Uint8Array(blob.size)], { type: blob.type });
    for (const blobs of [
      new Map(), new Map([...snapshot.blobs, ["extra", blob]]), new Map([["wrong", blob]]),
      new Map([[fileId, blob.slice(1, blob.size, blob.type)]]), new Map([[fileId, corrupt]]),
      new Map([[fileId, blob.slice(0, blob.size, "image/png")]]),
    ]) {
      await expect(previewSharedImport({ ...snapshot, blobs })).rejects.toThrow();
      expect(await store.import(binding, { ...snapshot, blobs })).toBe("invalid");
      expect(store.workspace(identity)).toBeNull();
    }
    expect(await store.import(binding, snapshot)).toBe("created");
  });

  it("does not discard missing history, unsupported rows, unrepresentable ACL IDs or broken references", async () => {
    const { store, binding, snapshot: original } = await setup();
    for (const mutate of [
      (s: ReturnType<typeof source>) => s.content.versions.pop(),
      (s: ReturnType<typeof source>) => Object.assign(s.content.pages[0], { unsupported: true }),
      (s: ReturnType<typeof source>) => { s.content.members[1].parentRecordId = "unknown"; },
    ]) {
      const snapshot = structuredClone(original);
      mutate(snapshot);
      expect(await store.import(binding, snapshot)).toBe("invalid");
      expect(store.workspace(identity)).toBeNull();
    }
    original.content.pages.push({ ...original.content.pages[0], id: "unsupported id" });
    const { sha256 } = await cloudManifest(original.content);
    expect(await store.import({ ...binding, sha256 }, original)).toBe("invalid");
    expect(store.workspace(identity)).toBeNull();
  });

  it("preflights UTF-8 document and wire limits for current and historical content", async () => {
    const { store, binding, snapshot } = await setup();
    const doc = (n: number) => ({
      type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "あ".repeat(n) }] }],
    });
    snapshot.content.pages[0].doc = doc(700_000);
    snapshot.content.versions[0].doc = doc(350_000);
    const { legacyIssues, sha256 } = await previewSharedImport(snapshot);
    expect(legacyIssues).toContainEqual({ kind: "pages", id: "root", reason: "document-size" });
    expect(legacyIssues.filter(issue => issue.reason === "wire-size")).toHaveLength(2);
    expect(legacyIssues.filter(issue => issue.reason === "document-size")).toHaveLength(1);
    expect(await store.import({ ...binding, sha256 }, snapshot)).toBe("created");
    expect(store.workspace(identity)!.snapshot.content.versions[0].doc).toEqual(doc(350_000));
  });
});
