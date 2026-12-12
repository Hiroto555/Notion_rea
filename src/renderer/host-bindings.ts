import type { AppApi, ReadOnlyAppApi } from "../shared/app-api";
import type { RecoveryPanelPort } from "../shared/conflict-recovery";
import type { CrashRecoveryRead } from "../shared/crash-recovery";
import type { StartupStatus } from "../shared/startup-status";
import type { Page, Request } from "../shared/types";
import type { RecoveryCheckpoint, RecoveryWriteRequest } from "./recovery-checkpoint";
import type { WebFiles } from "../platform/web/file-io";

export type RequestTransport<Input = Request> = <T>(request: Input) => Promise<T>;

export type BackupRequest = Extract<Request, { type: `workspaceBackup:${string}` }>;
export type FileRequest = BackupRequest | Extract<Request, { type:
  | "attach" | "attachBytes" | "attachmentInfo" | "downloadAttachment"
  | "backup" | "export" | "import" | "openExternal"
  | "recover" | "exportRecovery" | "exportPendingJournal"
}>;
export type MaintenanceRequest = Extract<Request, { type:
  | "storage:readLimits" | "storage:applyLimits" | "storage:overview"
  | "storage:archivePlan" | "storage:orphanPlan" | "storage:orphanMove"
  | "storage:archiveMove" | "storage:rawSalvage"
}>;
export type RecoveryCopyInput = Omit<Extract<Request, { type: "recovery:copy" }>, "type">;

export interface HostServices {
  // Compatibility lane for callers not yet using a purpose API.
  readonly compatibility: { request: RequestTransport };
  readonly files: { request: RequestTransport<FileRequest> };
  readonly webFiles?: WebFiles & { readonly workspaceId: string; readonly previousWorkspace: string | undefined; hasUnsavedUi(): boolean };
  readonly recovery: {
    read(): Promise<CrashRecoveryRead>;
    write(request: RecoveryWriteRequest): Promise<unknown>;
    copy(input: RecoveryCopyInput): Promise<Page>;
  };
  readonly maintenance?: RequestTransport<MaintenanceRequest>;
  readonly conflictRecovery?: RecoveryPanelPort;
  readonly observeCheckpoint?: (getQueue: () => RecoveryCheckpoint | null) => { testObservation: "v1" } | undefined;
}

export interface RootBindings extends HostServices {
  readonly readOnly: ReadOnlyAppApi;
  readonly writable: AppApi;
  readonly salvageOnStartup?: () => Promise<string | null>;
}

type StartupRoute =
  | { mode: "readOnly"; status: StartupStatus; api: ReadOnlyAppApi }
  | { mode: "writable"; status: StartupStatus; api: AppApi };

export async function resolveStartupRoute(host: RootBindings): Promise<StartupRoute> {
  const status = await host.readOnly.workspace.startupStatus();
  return status.mode === "readOnly"
    ? { mode: "readOnly", status, api: host.readOnly }
    : { mode: "writable", status, api: host.writable };
}
