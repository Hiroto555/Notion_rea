import { z } from "zod";
import {
  cloudId, cloudKinds, cloudManifest, MAX_ENTITY_BYTES, normalizeCloudContent, workspaceIdSchema, type CloudContent,
} from "../../cloud-sync/contract";
import type { CloudSnapshot } from "../../cloud-sync/indexed-rows";
import { verifyAsset } from "../../platform/web/attachments";
import { contextSchema, policySchema, type PermissionPolicy } from "../permissions/contract";
import { canonical } from "../runtime/canonical";
import { MAX_DOCUMENT_BYTES } from "../runtime/copy";
import { MemoryInvitations } from "./invitations";

const bindingSchema = contextSchema.omit({ now: true, generation: true }).extend({
  migrationId: workspaceIdSchema,
  sourceId: workspaceIdSchema,
  sourceGeneration: workspaceIdSchema,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type ImportBinding = z.infer<typeof bindingSchema>;
type ImportOptions = {
  enabled?: boolean;
  now?: () => number;
  /** Verify the personal owner, pinned generation and manifest, active device and target creation rights. */
  authorize: (binding: Readonly<ImportBinding>) => boolean;
};

type LegacyIssue = {
  kind: "pages" | "versions";
  id: string;
  reason: "attachment-column" | "document-size" | "wire-size";
};

function legacyIssues(content: CloudContent) {
  const issues: LegacyIssue[] = [];
  for (const kind of ["pages", "versions"] as const) {
    for (const row of content[kind]) {
      const { id } = row;
      if (row.database?.properties.some(property => property.type === "attachment"))
        issues.push({ kind, id, reason: "attachment-column" });
      const bytes = new TextEncoder().encode(canonical(row.doc, MAX_ENTITY_BYTES)).length;
      if (bytes > MAX_DOCUMENT_BYTES) issues.push({ kind, id, reason: "document-size" });
      if (bytes > 1_000_000) issues.push({ kind, id, reason: "wire-size" });
    }
  }
  return issues;
}

function losslessContent(source: CloudContent) {
  const content = normalizeCloudContent(source);
  for (const page of content.pages) policySchema.shape.pages.element.shape.id.parse(page.id);
  for (const kind of cloudKinds) {
    const rows = new Map(source[kind].map(row => [cloudId(row), row]));
    for (const row of content[kind]) {
      if (canonical(rows.get(cloudId(row)), MAX_ENTITY_BYTES) !== canonical(row, MAX_ENTITY_BYTES))
        throw new Error("Unsupported conversion");
    }
  }
  return content;
}

/** A cloud-format destination does not send the data through legacy copy or wire. */
export async function previewSharedImport(source: CloudSnapshot) {
  const { snapshot, sha256 } = await stage(source);
  return { sha256, legacyIssues: legacyIssues(snapshot.content) };
}

async function stage(source: CloudSnapshot) {
  const content = losslessContent(source.content);
  if (source.blobs.size !== content.assets.length) throw new Error("Inventory mismatch");
  const blobs = new Map<string, Blob>();
  // Capture every immutable Blob before hashing the first one.
  for (const asset of content.assets) {
    const blob = source.blobs.get(asset.id);
    if (!(blob instanceof Blob)) throw new Error("Missing attachment");
    blobs.set(asset.id, blob.slice(0, blob.size, blob.type));
  }
  for (const asset of content.assets)
    await verifyAsset({ ...asset, blob: blobs.get(asset.id)! }, asset.id);
  const { sha256 } = await cloudManifest(content);
  return { snapshot: { content, blobs }, sha256 };
}

function initialPolicy({ orgId, workspaceId, actorId, deviceId }: ImportBinding, content: CloudContent): PermissionPolicy {
  const owner = { role: "owner", commenter: true } as const;
  // Record pages are stored at the root. ACLs must follow the actual record / database hierarchy.
  const parents = new Map(content.members.map(row => [row.pageId, row.parentRecordId ?? row.databasePageId]));
  return {
    orgId, workspaceId, generation: 1,
    users: [{ kind: "member", userId: actorId, deviceIds: [deviceId], organization: owner, workspace: owner }],
    pages: content.pages.map(({ id, parentId }) => ({ id, parentId: parents.get(id) ?? parentId, limits: [] })),
  };
}

type ImportOutcome = "created" | "replayed" | "forbidden" | "conflict" | "invalid";
type ImportEvent = { now: number; binding: ImportBinding | null; outcome: ImportOutcome };

/** Server-only reference store. A committed destination is never merged, reset or replaced. */
export class MemorySharedImports {
  readonly #events: ImportEvent[] = [];
  readonly #destinations = new Map<string, {
    binding: ImportBinding;
    snapshot: CloudSnapshot;
    invitations: MemoryInvitations;
  }>();
  readonly #migrations = new Set<string>();

  static create(options: ImportOptions) {
    return options.enabled === true ? new MemorySharedImports(options.authorize, options.now ?? Date.now) : null;
  }

  private constructor(private readonly authorize: ImportOptions["authorize"], private readonly clock: () => number) {}

  audit() {
    return structuredClone(this.#events);
  }

  /** Trusted host only, not a user-facing read. Always use the live authority before delivery. */
  workspace({ orgId, workspaceId }: Pick<ImportBinding, "orgId" | "workspaceId">) {
    const entry = this.#destinations.get(workspaceId);
    if (!entry || entry.binding.orgId !== orgId) return null;
    return { invitations: entry.invitations, snapshot: structuredClone(entry.snapshot) };
  }

  async import(input: ImportBinding, source: CloudSnapshot): Promise<ImportOutcome> {
    const binding = bindingSchema.safeParse(input).data ?? null;
    const finish = (outcome: ImportOutcome) => {
      this.#events.push({ now: this.clock(), binding, outcome });
      return outcome;
    };
    if (!binding || binding.sourceId === binding.workspaceId) return finish("invalid");
    Object.freeze(binding);
    if (this.authorize(binding) !== true) return finish("forbidden");

    let snapshot: CloudSnapshot;
    let invitations: MemoryInvitations;
    try {
      const staged = await stage(source);
      if (staged.sha256 !== binding.sha256) return finish("invalid");
      snapshot = staged.snapshot;
      invitations = MemoryInvitations.create(initialPolicy(binding, snapshot.content), {
        enabled: true, now: this.clock,
      })!;
    } catch {
      return finish("invalid");
    }

    // Recheck after all asynchronous work. No await between the comparison and publication.
    if (this.authorize(binding) !== true) return finish("forbidden");
    const prior = this.#destinations.get(binding.workspaceId);
    if (prior) return finish(canonical(prior.binding) === canonical(binding) ? "replayed" : "conflict");
    if (this.#migrations.has(binding.migrationId)) return finish("conflict");
    this.#migrations.add(binding.migrationId);
    this.#destinations.set(binding.workspaceId, { binding, snapshot, invitations });
    return finish("created");
  }
}
