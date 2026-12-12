import { createWebFiles, type BrowserFilePort } from "../platform/web/file-io";
import { openWebPageWorkspace, type WebWorkspaceOptions } from "../platform/web/page-workspace";
import { openWebUiState } from "../platform/web/ui-state";
import { readWebSelection, writeWebSelection } from "../platform/web/active-workspace";
import type { RequestReplyV1 } from "../shared/private-storage-failure";
import type { StoragePressureSnapshot } from "../shared/storage-pressure";
import type { Request } from "../shared/types";
import { createDesktopRootBindings } from "./desktop-api";
import type { RootBindings } from "./host-bindings";

async function storageEstimate(): Promise<StoragePressureSnapshot> {
  const fallback: StoragePressureSnapshot = { state: "unknown", checkedAt: new Date().toISOString(),
    availableBytes: null, additionalBytes: 0, reserveBytes: 0, reason: "capacity-unknown" };
  try {
    const estimate = await globalThis.navigator?.storage?.estimate();
    if (!Number.isFinite(estimate?.quota) || !Number.isFinite(estimate?.usage)) return fallback;
    const availableBytes = Math.max(0, Math.floor(estimate!.quota! - estimate!.usage!));
    return { ...fallback, state: availableBytes > 0 ? "ready" : "blocked", availableBytes,
      reason: availableBytes > 0 ? undefined : "capacity-exceeded" };
  } catch { return fallback; }
}

export async function createWebHost(options: Omit<WebWorkspaceOptions, "name" | "create"> & {
  filePort: BrowserFilePort;
  storage: Pick<Storage, "getItem" | "setItem">;
  reportUiFailure(): void;
  reload(): void;
}) {
  const factory = options.indexedDB ?? globalThis.indexedDB;
  const selection = readWebSelection(options.storage);
  const workspace = await openWebPageWorkspace({ ...options, indexedDB: factory, name: selection.current, create: selection.fresh });
  try {
    if (selection.fresh && workspace.writable) writeWebSelection(options.storage, selection.current, selection.current);
    const ui = await openWebUiState(workspace, options.reportUiFailure);
    const restored = new Set<string>();

    const api = createDesktopRootBindings({
      requestDiagnostic: async (input: Request): Promise<RequestReplyV1<unknown>> => {
        const value: unknown = await workspace.request(input);
        return { tag: "folio-request-result", version: 1, ok: true,
          valueSlot: value === undefined ? { present: false } : { present: true, value } };
      },
    });
    const files = createWebFiles({
      workspace, factory, port: options.filePort, flushUi: ui.flush,
      async activate(name) {
        if (!workspace.writable || (!restored.has(name) && name !== selection.previous))
          throw new Error("検証済みの復元先を確認できません。");
        await ui.flush();
        const target = await openWebPageWorkspace({ ...options, indexedDB: factory, name, create: false });
        await target.close();
        // A failed pointer write leaves the current database and writer intact.
        writeWebSelection(options.storage, selection.current, name);
        await workspace.close();
        options.reload();
      },
    });
    const host: RootBindings = {
      ...api,
      maintenance: undefined, conflictRecovery: undefined, salvageOnStartup: undefined,
      writable: { ...api.writable, storage: { readPressure: storageEstimate } },
      webFiles: { ...files, workspaceId: selection.current, previousWorkspace: selection.previous, hasUnsavedUi: ui.hasUnsaved,
        async verifyAndRestore(file) {
          const name = await files.verifyAndRestore(file);
          restored.add(name);
          return name;
        },
      },
    };
    return { host, ui, close: workspace.close };
  } catch (error) {
    await workspace.close();
    throw error;
  }
}
