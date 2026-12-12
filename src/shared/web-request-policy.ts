import type { SharedRuntimeRequest } from "./shared-runtime-ipc";
import { requestSchema, type Request } from "./types";

type WebDisposition = "local-pages" | "local-databases" | "replacement" | "unsupported";

export const webPrivateRequestPolicy = {
  "startup:status": "local-pages",
  load: "local-pages",
  "page:commit": "local-pages",
  "page:resolve": "local-pages",
  "save:commit": "local-pages",
  "save:resolve": "local-pages",
  create: "local-pages",
  update: "local-pages",
  move: "local-pages",
  duplicate: "local-pages",
  trash: "local-pages",
  restore: "local-pages",
  setting: "local-pages",
  "workspace:metadata": "local-pages",
  search: "local-pages",
  versions: "local-pages",
  pageSource: "local-pages",
  restoreVersion: "local-pages",
  purgeTrash: "local-pages",
  "recovery:read": "local-pages",
  "recovery:write": "local-pages",
  "recovery:copy": "local-pages",

  "database:commit": "local-databases",
  "database:resolve": "local-databases",
  "database:read": "local-databases",
  "database:load": "local-databases",
  "database:settings": "local-databases",
  "record:get": "local-databases",
  "record:read": "local-databases",
  "record:pageUpdate": "local-databases",
  "record:create": "local-databases",
  "record:trash": "local-databases",
  "record:restore": "local-databases",
  "record:duplicate": "local-databases",
  "record:patch": "local-databases",
  "record:reparent": "local-databases",
  "migration:preview": "local-databases",
  "migration:commit": "local-databases",
  "migration:resolve": "local-databases",
  "property:preview": "local-databases",
  "property:commit": "local-databases",
  "property:resolve": "local-databases",

  attachBytes: "replacement",
  attach: "replacement",
  attachmentInfo: "replacement",
  downloadAttachment: "replacement",
  openExternal: "replacement",
  import: "replacement",
  export: "replacement",
  exportWorkspaceMarkdown: "replacement",
  recover: "replacement",
  exportRecovery: "replacement",
  exportPendingJournal: "replacement",
  backup: "replacement",
  "workspaceBackup:create": "replacement",
  "workspaceBackup:choose": "replacement",
  "workspaceBackup:restore": "replacement",
  "workspaceBackup:open": "replacement",
  "workspaceBackup:release": "replacement",
  "storage:pressure": "replacement",

  "desktop:capabilities": "unsupported",
  "storage:readLimits": "unsupported",
  "storage:applyLimits": "unsupported",
  "storage:overview": "unsupported",
  "storage:archivePlan": "unsupported",
  "storage:orphanPlan": "unsupported",
  "storage:orphanMove": "unsupported",
  "storage:archiveMove": "unsupported",
  "storage:rawSalvage": "unsupported",
  "pageOrder:preview": "unsupported",
  "pageOrder:apply": "unsupported",
  "sync:status": "unsupported",
  "sync:connectionStatus": "unsupported",
  "sync:retentionStatus": "unsupported",
  "sync:connectionConfigure": "unsupported",
  "sync:connectionDisable": "unsupported",
  "sync:connectionResolve": "unsupported",
  "sync:transferInventory": "unsupported",
  "sync:transferPlan": "unsupported",
  "sync:transferRelease": "unsupported",
  "sync:transferResolve": "unsupported",
  "sync:run": "unsupported",
  "sync:restartStatus": "unsupported",
  "sync:restartRequest": "unsupported",
  "sync:restartCancel": "unsupported",
  "sync:conflict": "unsupported",
  "sync:conflictDecisionStatus": "unsupported",
  "sync:conflictPreview": "unsupported",
  "sync:conflictConfirm": "unsupported",
  "sync:conflictCancel": "unsupported",
  "sync:conflictCandidate": "unsupported",
  "sync:conflictExport": "unsupported",
  "recovery:list": "unsupported",
  "recovery:status": "unsupported",
  "recovery:export": "unsupported",
  "recovery:restore": "unsupported",
} as const satisfies Record<Request["type"], WebDisposition>;

export const webSharedRequestPolicy = {
  admin: "unsupported",
  join: "unsupported",
  connect: "unsupported",
  resume: "unsupported",
  connections: "unsupported",
  disconnect: "unsupported",
  list: "unsupported",
  open: "unsupported",
  refresh: "unsupported",
  closeDocument: "unsupported",
  assetStage: "unsupported",
  assetRead: "unsupported",
  backupExport: "unsupported",
  copyPreview: "unsupported",
  copyCommit: "unsupported",
  copyAbandon: "unsupported",
  copyCatalog: "unsupported",
  command: "unsupported",
  resource: "unsupported",
  resourceReconcile: "unsupported",
  resourceRecover: "unsupported",
  recoveryList: "unsupported",
  recoveryRead: "unsupported",
  resourceInvalidate: "unsupported",
  resourceArchive: "unsupported",
  parkDraft: "unsupported",
  draft: "unsupported",
  document: "unsupported",
  editorDocument: "unsupported",
  reconcile: "unsupported",
  undo: "unsupported",
  redo: "unsupported",
  recover: "unsupported",
  invalidate: "unsupported",
  archive: "unsupported",
} as const satisfies Record<SharedRuntimeRequest["type"], "unsupported">;

type WebRequestType = {
  [K in Request["type"]]: (typeof webPrivateRequestPolicy)[K] extends "unsupported" ? never : K;
}[Request["type"]];

type WebRequestHandlers = {
  readonly [K in WebRequestType]?: (request: Request & { type: K }) => Promise<unknown>;
};

export type WebPageRequestHandlers = Required<Pick<WebRequestHandlers, {
  [K in WebRequestType]: (typeof webPrivateRequestPolicy)[K] extends "local-pages" ? K : never;
}[WebRequestType]>>;
export type WebDatabaseRequestHandlers = Required<Pick<WebRequestHandlers, {
  [K in WebRequestType]: (typeof webPrivateRequestPolicy)[K] extends "local-databases" ? K : never;
}[WebRequestType]>>;

export class UnsupportedWebRequestError extends Error {
  readonly code = "UNSUPPORTED_WEB_REQUEST";
  constructor(readonly requestType: Request["type"]) {
    super("この操作は Web 版では利用できません。");
    this.name = "UnsupportedWebRequestError";
  }
}

/** No implicit handler, raw resend, or synthetic success on missing capability. */
export function createWebRequestRouter(handlers: WebRequestHandlers) {
  return async (input: unknown): Promise<unknown> => {
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) throw new TypeError("無効な Web リクエストです。");

    const request = parsed.data;
    const type = request.type;
    if (webPrivateRequestPolicy[type] === "unsupported" || !Object.hasOwn(handlers, type)) {
      throw new UnsupportedWebRequestError(type);
    }
    // Lookup and the parsed request use the same discriminant; only that handler can run.
    const handler = handlers[type as WebRequestType] as ((input: Request) => Promise<unknown>) | undefined;
    if (typeof handler !== "function") throw new UnsupportedWebRequestError(type);
    return handler(request);
  };
}
