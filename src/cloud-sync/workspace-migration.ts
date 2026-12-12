import { collectLegacyMetadata, type LegacyUi } from "../shared/legacy-workspace-metadata";
import {
  readWorkspaceMetadata, workspaceIdSchema, workspaceOwnerIndex, type WorkspaceMetadata, type WorkspaceOwners,
} from "./contract";

export type { LegacyUi };

export type MetadataStore = {
  loadOrCreate(workspaceId: string, create: () => WorkspaceMetadata): Promise<unknown>;
  close(): void;
};

function collect(owners: WorkspaceOwners, source: LegacyUi) {
  if (source.workspaceId !== owners.workspaceId) throw new Error("Unverified legacy workspace");
  const { registered } = workspaceOwnerIndex(owners);
  return readWorkspaceMetadata(owners, {
    format: "folio-workspace-metadata/v1", workspaceId: owners.workspaceId,
    ...collectLegacyMetadata(owners.pages, registered, source),
  });
}

/** Opt-in only. The committed row is the marker, including when all lists are empty. */
export async function migrateWorkspaceMetadata(store: MetadataStore, owners: WorkspaceOwners, source: LegacyUi) {
  const workspaceId = workspaceIdSchema.parse(owners.workspaceId);
  const snapshot = { ...owners, workspaceId };
  const result = await store.loadOrCreate(workspaceId, () => collect(snapshot, source));
  return readWorkspaceMetadata(snapshot, result);
}
