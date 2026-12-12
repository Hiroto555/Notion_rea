import { ErrorBoundary } from "./ErrorBoundary";
import { filterPaletteCommands, clampPaletteIndex, type PaletteCommand } from "./command-palette";
import { ShortcutsModal } from "./ShortcutsModal";
import { ReadingPrefsMenu } from "./ReadingPrefsMenu";
import { PageCoverBar } from "./PageCoverBar";
import { rendererUiStorage } from "../shared/renderer-ui-storage";
import { WorkspaceMetadataSession } from "./workspace-metadata-session";
import { loadLockedPageIds, saveLockedPageIds, toggleLockedPageId } from "./page-locks";
import {
  applySearchFilters,
  type SearchKindFilter,
  type SearchSortMode,
} from "./search-filter";
import { PAGE_TEMPLATES } from "./page-templates";
import { extractDocumentOutline } from "./document-outline";
import {
  loadReadingPreferences,
  saveReadingPreferences,
  type PageFontStyle,
  type ReadingPreferences,
} from "./reading-preferences";
import { pushRecentPageId, resolveRecentPages } from "./recent-pages";
import { computeDocumentStats, formatReadingTime, localStorageLabel } from "./document-stats";
import { attachmentPayload } from "../editor/external-attachments";
import type { AttachedFile, AttachmentInfo, RecordAttachmentActions } from "../shared/assets";
import { SaveScheduler } from "./save-scheduler";
import {createPortal} from "react-dom";
const SharedWorkbench = lazy(() =>
  import("./shared/SharedWorkbench").then((mod) => ({ default: mod.SharedWorkbench })),
);
import { WorkspaceConflictRecoveryPanel } from "./WorkspaceConflictRecoveryPanel";
import { Slice } from "@tiptap/pm/model";
import { freshPastedSlice } from "../editor/block-identity";
import { assertImportedImages, assertSupportedRichHTML, assertSupportedRichMarkdown } from "../document-io/rich-html-guard";
import { validDocument } from "../shared/validation";
import { versionDocument } from "../shared/rich-document";
import { queryBacklinks } from "../persistence/backlinks-query";
import { BacklinksPanel } from "./BacklinksPanel";
import { WorkspaceTools } from "./WorkspaceTools";
import { SaveStateDetails } from "./SaveStateDetails";
import { closeDetailsOnEscape } from "./details-keyboard";
import { saveStateRows as buildSaveStateRows, saveStateAlerts, saveStateAlertLabels } from "./save-state-presentation";
import "./ui-chrome.css";
import { WorkspaceSyncIndicator } from "./WorkspaceSyncIndicator";
import { SyncManagementButton } from "./sync/SyncManagementDialog";
import { inputReadyToClose } from "./input-close-guard";
import { PageOrderRepairDialog } from "./PageOrderRepairDialog";
import { sendPageOrderRepair } from "./reliable-page-order-repair";
import type { PageOrderRepairPreview, PageOrderRepairResult } from "../shared/page-order-repair";
import { PageLayoutControl } from "./page-layout";
import { createPageTree, pageDropPosition, type PageDropPosition } from "./page-tree";
import { effectivePageWidth } from "../shared/page-layout";
import { WebBackupDialog } from "./workspace-backup/WebBackupDialog";
import { useWebCover } from "./web-cover";
import { isAttachmentReference } from "../shared/assets";
import { WorkspaceBackupDialog } from "./workspace-backup/WorkspaceBackupDialog";
import {
  backupCloseReleaseAllowed,
  backupLocalRefusal,
  createBackupWriteEntry,
  createBackupWriteHold,
  type BackupWriteEntry,
  type BackupWriteEntryDeps,
  type BackupWriteHold,
} from "./workspace-backup/backup-write-hold";
import type { BackupPreview, BackupRestored } from "../shared/workspace-backup";
import { SearchResults } from "./SearchPanel";
import type { SearchResultPage } from "../shared/search-snippet";
import { exportMarkdown, importMarkdown } from "../document-io/markdown";
import { Editor as CoreEditor } from "@tiptap/core";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { Editor as TiptapEditor } from "@tiptap/react";
import {
  Search,
  Plus,
  ChevronRight,
  ChevronDown,
  PanelLeft,
  PanelRight,
  ArrowLeft,
  ArrowRight,
  MoreHorizontal,
  Star,
  Trash2,
  Copy,
  FolderInput,
  Moon,
  Sun,
  Download,
  Upload,
  Paperclip,
  History,
  Check,
  BookOpen,
  Command,
  Settings2,
  Link2,
  Database as DatabaseIcon,
  X,
} from "lucide-react";
import { Editor, extensions } from "../editor/Editor";
import { syncEditorTextSelection } from "../editor/dom-selection";
import { DialogFrame } from "./Modal";
import { recoveryContent } from "../shared/recovery";
import { capturePendingJournal, serializePendingJournal } from "../shared/pending-journal";
import { PendingEdits } from "./pending-edits";
import { LiveRecordDatabase } from "./LiveRecordDatabase";
import { DatabaseSessionCoordinator } from "./database-session-coordinator";
import { prepareDatabaseCreation, type DatabaseOperation } from "../shared/database-operation";
import { sendDatabaseOperation, resolveDatabaseOperation, type DiagnosticDatabaseOperationResult } from "./reliable-database-operation";
import { retainDatabaseCreationFailure, settleDatabaseCreation, type DatabaseCreationPending } from "./database-creation-state";
import { PageOperationCoordinator, type PageOperationEntry } from "./page-operation-coordinator";
import { retryUnconfirmedPageOperations } from "./page-operation-recovery";
import { duplicateEditorPage } from "./duplicate-editor-page";
import { NewDatabaseDialog } from "./NewDatabaseDialog";
import { StructuralDatabaseDialog } from "./StructuralDatabaseDialog";
import type { StructuralOperation } from "./structural-operation";
import { CrashRecoveryDialog } from "./CrashRecoveryDialog";
import { RecoveryCheckpoint, type RecoveryCheckpointStatus } from "./recovery-checkpoint";
import { prepareCrashRecovery } from "./prepare-crash-recovery";
import { StorageFailureError } from "./private-request";
import type { AppApi } from "../shared/app-api";
import type { HostServices } from "./host-bindings";
import { emptyCrashRecoverySnapshot, hasCrashRecoveryInput, type CrashRecoveryRead, type CrashRecoverySnapshot } from "../shared/crash-recovery";
import { filterConditions, operatorNeedsValue } from "../database/model";
import { RecordPage } from "../database/RecordPage";
import { parsePropertyNumberInput } from "../database/property-number-input";
import { EditSessionCoordinator } from "./edit-session-coordinator";
import { createPurposeBridges, type PurposeBridges } from "./purpose-bridge";
import { sendReliableSave, resolveReliableSave, retryReliableSave, type DiagnosticSaveResult } from "./reliable-save";
import { retainOrdinaryPageFailure, settleOrdinaryPageSave } from "./ordinary-page-save-state";
import type { SaveOperation } from "../shared/save-contract";
import type { StorageFailureV1 } from "../shared/private-storage-failure";
import { validateRecordReadSnapshot } from "./record-save-coordinator";
import { composing } from "../shared/keyboard";
import { findText } from "../editor/text-search";
import { setFindHighlight } from "../editor/find-highlight";
import { describeDocumentLink, documentLinkClickAction, normalizeWebLink, parseDocumentLink } from "./document-links";
import { pageFindLabel, revealPageFindIndex, stepPageFind } from "./page-find";
import { PageFindBar } from "./PageFindBar";
import { copyText } from "../editor/copy-text";
import { replaceAllInEditor, replaceOneInEditor } from "../editor/find-replace";
import {
  WRITING_GOAL_PRESETS,
  computeWritingGoalProgress,
  loadWritingGoals,
  saveWritingGoals,
} from "./writing-goals";
import { collectExpandableParentIds, filterSidebarTree } from "./sidebar-filter";
import {
  addTagToPage,
  removeTagFromPage,
} from "./page-tags";
import { PageTagsBar } from "./PageTagsBar";
import {
  computeWorkspaceInsights,
  findUnlinkedMentions,
} from "./workspace-insights";
import { WorkspaceInsightsModal } from "./WorkspaceInsightsModal";
import { buildDailyNoteDoc, dailyNoteTitle, findDailyNote } from "./daily-notes";
import {
  adjacentPageTab,
  closePageTab,
  loadOpenTabs,
  openPageTab,
  prunePageTabs,
  reorderPageTabs,
  saveOpenTabs,
  tabAtIndex,
} from "./page-tabs";
import { PageTabsBar } from "./PageTabsBar";
import {
  CommandPaletteFooterExtras,
  CommandPaletteHeaderExtras,
} from "./CommandPaletteBody";
import { buildPrintReadyHtml } from "./page-export-html";
import {
  addPageComment,
  countOpenComments,
  deletePageComment,
  replyToPageComment,
  toggleResolvePageComment,
  type PageCommentsMap,
} from "./page-comments";
import { PageCommentsPanel } from "./PageCommentsPanel";
import {
  buildSyncedBlockNode,
  deleteSyncedBlock,
  propagateSyncedBlockToDoc,
  upsertSyncedBlock,
  type SyncedBlock,
} from "./synced-blocks";
import { SyncedBlocksPanel } from "./SyncedBlocksPanel";
import { customPageIcon, newPageTitleFocusAllowed, titleKeyMovesToBody } from "./page-writing";
import { Database } from "../database/Database";
import {
  textOf,
  emptyDatabase,
  type Page,
  type PagePatch,
  type DatabaseCallbacks,
  type RecordProjection,
  type Version,
  type Doc,
  type Request,
} from "../shared/types";
const pageDragType = "application/x-folio-page";
const icons = [
  "📄",
  "✳️",
  "💡",
  "📚",
  "📝",
  "🌿",
  "🎯",
  "🗂️",
  "☕",
  "◈",
  "🏡",
  "🔬",
];
type Dialog =
  "search" | "templates" | "trash" | "move" | "history" | "link" | "shortcuts" | null;
export function App({
  api: appApi,
  host,
  syncMessage,
  experimentalSharedUi = false,
}: {
  api: AppApi;
  host: HostServices;
  syncMessage?: string;
  experimentalSharedUi?: boolean;
}) {
  const api = host.compatibility.request;
  const fileRequest = host.files.request;
  const webFiles = host.webFiles;
  const backup = () => webFiles ? webFiles.downloadBackup() : fileRequest<string | null>({type: "backup"});
  const { conflictRecovery: conflictRecoveryPort, recovery } = host;
  const recordAttachments = useMemo<RecordAttachmentActions>(() => webFiles ? ({
    pick: webFiles.pickAttachment, info: webFiles.attachmentInfo, download: webFiles.downloadAttachment,
  }) : ({
    pick: () => fileRequest<AttachedFile | null>({type: "attach"}),
    info: (url) => fileRequest<AttachmentInfo>({type: "attachmentInfo", url}),
    download: (url) => fileRequest<string | null>({type: "downloadAttachment", url}),
  }), [fileRequest, webFiles]);
  const [sharedOpen,setSharedOpen]=useState(false);
  const sharedOpenRef=useRef(false);sharedOpenRef.current=sharedOpen;
  const [pages, setPages] = useState<Page[]>([]),
    [recordIds, setRecordIds] = useState<Set<string>>(new Set()),
    [activeId, setActiveId] = useState(""),
    [theme, setTheme] = useState("light"),
    [expanded, setExpanded] = useState<Set<string>>(new Set()),
    [sidebar, setSidebar] = useState(true),
    [inspector, setInspector] = useState(false),
    [dialog, setDialog] = useState<Dialog>(null),
    [query, setQuery] = useState(""),
    [results, setResults] = useState<SearchResultPage[]>([]),
    [searchIndex, setSearchIndex] = useState(0),
    [menu, setMenu] = useState(false),
    [iconMenu, setIconMenu] = useState(false),
    [versions, setVersions] = useState<Version[]>([]),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [pending, setPending] = useState(0),
    [ready, setReady] = useState(false),
    [pageFind, setPageFind] = useState(""),
    [findOpen, setFindOpen] = useState(false),
    [findIndex, setFindIndex] = useState(-1),
    [linkHref, setLinkHref] = useState(""),
    [iconDraft, setIconDraft] = useState(""),
    [creatingPage, setCreatingPage] = useState(false),
    [newDatabaseOpen, setNewDatabaseOpen] = useState(false),
    [newDatabaseTitle, setNewDatabaseTitle] = useState("新しいデータベース"),
    [databaseEpoch, setDatabaseEpoch] = useState(0),
    [recordView, setRecordView] = useState<{ id: string; owner: string; mode: "side" | "full" } | null>(null),
    [structural, setStructural] = useState<{family: "migration" | "property"; owner: Page} | null>(null),
    [sessionEpoch, redrawSessions] = useState(0),
    [restoringIds, setRestoringIds] = useState<Set<string>>(new Set());
  const actionRunning = useRef(false);
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [purge, setPurge] = useState<{id?: string; title: string; expected: {id: string; revision: number}[]} | null>(null);
  useEffect(() => {if (dialog !== "trash") setPurge(null);}, [dialog]);
  const [backupOpen, setBackupOpen] = useState(false);
  const [orderRepairOpen, setOrderRepairOpen] = useState(false);
  const [readingPrefs, setReadingPrefs] = useState<ReadingPreferences>(() =>
    loadReadingPreferences(),
  );
  const [recentPageIds, setRecentPageIds] = useState<string[]>([]);
  const [metadata] = useState(() => new WorkspaceMetadataSession(api, () => redrawSessions(n => n + 1)));
  const { syncedBlocks, pageMetadata } = metadata.data;
  const { pageCovers, pageTags, pageComments } = useMemo(() => {
    const pageCovers: Record<string, string> = Object.create(null);
    const pageTags: Record<string, string[]> = Object.create(null);
    const pageComments: PageCommentsMap = Object.create(null);
    for (const { pageId, coverPreset, tags, comments } of pageMetadata) {
      if (coverPreset) pageCovers[pageId] = coverPreset;
      if (tags) pageTags[pageId] = tags;
      if (comments) pageComments[pageId] = comments;
    }
    return { pageCovers, pageTags, pageComments };
  }, [pageMetadata]);
  const [lockedPageIds, setLockedPageIds] = useState<Set<string>>(() =>
    loadLockedPageIds(),
  );
  const [searchKind, setSearchKind] = useState<SearchKindFilter>("all");
  const [searchSort, setSearchSort] = useState<SearchSortMode>("relevance");
  const batchMdInputRef = useRef<HTMLInputElement>(null);
  const setPageCoverPreset = useCallback((pageId: string, coverId: string | null) => {
    void metadata.page(pageId, { coverPreset: coverId ?? undefined });
  }, [metadata]);
  const togglePageLock = useCallback((pageId: string) => {
    setLockedPageIds((prev) => {
      const next = toggleLockedPageId(prev, pageId);
      saveLockedPageIds(next);
      return next;
    });
  }, []);
  function updateComments(updater: (prev: PageCommentsMap) => PageCommentsMap) {
    if (page) void metadata.page(page.id, { comments: updater(pageComments)[page.id] });
  }
  function handleDeleteSyncedBlock(id: string) {
    void metadata.edit({ ...metadata.data, syncedBlocks: deleteSyncedBlock(metadata.data.syncedBlocks, id) });
  }
  const [insightsOpen, setInsightsOpen] = useState(false);
  const [openTabs, setOpenTabs] = useState<string[]>(() => loadOpenTabs());
  useEffect(() => {
    if (!activeId) return;
    setOpenTabs((prev) => {
      const next = openPageTab(prev, activeId);
      if (next.length !== prev.length) saveOpenTabs(next);
      return next;
    });
  }, [activeId]);
  useEffect(() => {
    if (!pages.length) return;
    const liveIds = new Set(pages.filter((p) => !p.deletedAt).map((p) => p.id));
    setOpenTabs((prev) => {
      const next = prunePageTabs(prev, liveIds);
      if (next.length !== prev.length) saveOpenTabs(next);
      return next;
    });
  }, [pages]);
  const openTabsRef = useRef(openTabs);
  openTabsRef.current = openTabs;
  const readingPrefsRef = useRef(readingPrefs);
  readingPrefsRef.current = readingPrefs;
  const handleCloseTab = useCallback(
    (closingId: string) => {
      setOpenTabs((prev) => {
        const res = closePageTab(prev, closingId, activeRef.current);
        saveOpenTabs(res.tabs);
        if (res.nextActiveId && res.nextActiveId !== activeRef.current) {
          select(res.nextActiveId);
        }
        return res.tabs;
      });
    },
    [],
  );
  const handleReorderTab = useCallback((sourceId: string, targetId: string) => {
    setOpenTabs((prev) => {
      const next = reorderPageTabs(prev, sourceId, targetId);
      saveOpenTabs(next);
      return next;
    });
  }, []);
  const openDailyNote = useCallback(() => {
    const existing = findDailyNote(pages);
    if (existing) {
      select(existing.id);
      setNotice(`今日のデイリーノートを開きました: ${existing.title}`);
      return;
    }
    void safe(() => create(null, "page", dailyNoteTitle(), buildDailyNoteDoc()));
  }, [pages]);
  const addPageTag = useCallback((pageId: string, rawTag: string) => {
    void metadata.page(pageId, { tags: addTagToPage(pageTags, pageId, rawTag)[pageId] });
  }, [metadata, pageTags]);
  const removePageTag = useCallback((pageId: string, tag: string) => {
    void metadata.page(pageId, { tags: removeTagFromPage(pageTags, pageId, tag)[pageId] });
  }, [metadata, pageTags]);
  const [sidebarFilter, setSidebarFilter] = useState("");
  const [writingGoals, setWritingGoals] = useState<Record<string, number>>(() =>
    loadWritingGoals(),
  );
  const setPageWritingGoal = useCallback((pageId: string, target: number | null) => {
    setWritingGoals((prev) => {
      const next = { ...prev };
      if (target && target > 0) next[pageId] = target;
      else delete next[pageId];
      saveWritingGoals(next);
      return next;
    });
  }, []);
  const updateReadingPrefs = useCallback(
    (patch: Partial<ReadingPreferences>) => {
      setReadingPrefs((prev) => {
        const next = { ...prev, ...patch };
        saveReadingPreferences(next);
        return next;
      });
    },
    [],
  );
  const [pageDrop, setPageDrop] = useState<{
    targetId: string | null;
    position: PageDropPosition;
  } | null>(null);
  const pageDragSource = useRef<string | null>(null);
  const backupBusy = useRef(false);
  // One backup write hold per bound workspace/renderer session (C04 §6.3):
  // owned once here at the App root, external to the dialog and the entry
  // controller, with no clear/reset. The entry deps are refreshed per render
  // so a stale or direct callback still reaches the current prepare closure
  // while guarding through the same root hold. prepareFailure lets the entry
  // give a validated queue diagnostic priority over a local refusal without
  // changing the shared prepare helper for other callers.
  const backupWriteState = useRef<{
    hold: BackupWriteHold;
    deps: BackupWriteEntryDeps;
    entry: BackupWriteEntry;
  } | null>(null);
  if (backupWriteState.current === null) {
    const hold = createBackupWriteHold();
    const deps: BackupWriteEntryDeps = {
      send: fileRequest,
      prepare: prepareWorkspaceBackup,
      prepareFailure: () => latchedRecoveryError(),
    };
    backupWriteState.current = {hold, deps, entry: createBackupWriteEntry(hold, deps)};
  }
  const backupWriteHold = backupWriteState.current.hold;
  const backupWriteEntry = backupWriteState.current.entry;
  backupWriteState.current.deps.prepare = prepareWorkspaceBackup;
  backupWriteState.current.deps.prepareFailure = latchedRecoveryError;
  const backlinkFocus = useRef<{pageId: string; blockId: string | null} | null>(null);
  const [startupRecovery, setStartupRecovery] = useState<CrashRecoveryRead | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryError, setRecoveryError] = useState("");
  const [recoveryStatus, setRecoveryStatus] = useState<RecoveryCheckpointStatus | null>(null);
  const recoveryQueue = useRef<RecoveryCheckpoint | null>(null);
  const recoveryEnabled = useRef(false);
  const captureError = useRef("");
  const installedRecovery = useRef<CrashRecoverySnapshot | null>(null);
  const checkpointRef = useRef<() => void>(() => {});
  const recoveryBarrierRef = useRef<() => Promise<void>>(async () => {});
  const structuralOperation = useRef<StructuralOperation | undefined>(undefined);
  // The two App-owned edit coordinators and the standalone database
  // create/resolve lane send through the purpose ports only. Ordinary Page
  // saves, page operations and backup lanes keep the compat closure; the
  // startup recovery DB subset uses the same ports behind the queue latch.
  const purposeBridges = useRef<PurposeBridges | null>(null);
  if (purposeBridges.current === null)
    purposeBridges.current = createPurposeBridges(appApi);
  const purpose = purposeBridges.current;
  const pageScheduler = useRef(new SaveScheduler());
  const sessions = useRef(new EditSessionCoordinator(purpose.save, {debounceMs: 500, maxWaitMs: 2500, beforeSend: () => recoveryBarrierRef.current()}));
  const databases = useRef(new DatabaseSessionCoordinator(purpose.database, {beforeSend: () => recoveryBarrierRef.current()}));
  const databaseCreation = useRef<(DatabaseCreationPending & {selection: number}) | undefined>(undefined);
  const databaseCreating = useRef(false);
  // Ordinary Page create/duplicate keeps one operation until its durable
  // result is confirmed. Unresolved operations are added to crash recovery.
  const pageCreation = useRef<PageOperationCoordinator | null>(null);
  if (!pageCreation.current)
    pageCreation.current = new PageOperationCoordinator(api, {
      persist: () => recoveryBarrierRef.current(),
      // Retries recheck the checkpoint latch at the actual request boundary:
      // a capture failure landing between persist and send still sends 0.
      retrySend: recoveryGuardedRequest,
      onChange: () => {
        // Record both retention and resolution. In particular, a successful
        // duplicate may have no subsequent text edit to clear its checkpoint.
        checkpointRef.current();
        redrawSessions((n) => n + 1);
      },
    });
  const creatingRows = useRef(new Set<string>());
  const filterDrafts = useRef<Record<string, Record<string, Record<string, string>>>>({});
  function hasFilterDrafts() {
    return databases.current.views().some(({page, projection}) => projection.settings.views.some((view) =>
      [...filterConditions(view.filter)].some((node) => operatorNeedsValue(node.operator) &&
        projection.settings.properties.some((property) => property.id === node.propertyId && property.type === "number") &&
        filterDrafts.current[page.id]?.[view.id]?.[node.id] !== undefined &&
        parsePropertyNumberInput(filterDrafts.current[page.id][view.id][node.id]).kind === "incomplete")));
  }
  function hasDatabasePending() {
    return metadata.hasUnsaved() || databases.current.hasUnsaved() || databaseCreating.current ||
      !!databaseCreation.current && databaseCreation.current.state !== "rejected" || hasFilterDrafts();
  }
  function setFilterDraft(owner: string, viewId: string, filterId: string, text: string) {
    const prior = filterDrafts.current[owner] ?? {};
    filterDrafts.current = {...filterDrafts.current, [owner]: {...prior, [viewId]: {...prior[viewId], [filterId]: text}}};
    checkpointRef.current();
    redrawSessions((n) => n + 1);
  }
  const pageSessions = useRef(new Map<string, { sessionId: string; page: Page }>());
  const pageOperations = useRef(new Map<string, SaveOperation>());
  // Transient bounded diagnostics for the ordinary-Page operations above,
  // keyed by operationId and only while the operation itself stays pending.
  const pageStorageFailures = useRef(new Map<string, StorageFailureV1>());
  const pageSaveState = () => ({operations: pageOperations.current, storageFailures: pageStorageFailures.current});
  const restoring = useRef(new Set<string>());
  const recordOrigin = useRef<{ element: HTMLElement | null; scroll: number } | null>(null);
  const recordViewRef = useRef(recordView);
  recordViewRef.current = recordView;
  const numberDrafts = useRef<Record<string, Record<string, string>>>({});
  function hasNumberDrafts() {
    return Object.values(numberDrafts.current).some((fields) => Object.values(fields).some((text) =>
      parsePropertyNumberInput(text).kind === "incomplete"));
  }
  function setNumberDraft(id: string, propertyId: string, text: string) {
    numberDrafts.current = { ...numberDrafts.current, [id]: { ...numberDrafts.current[id], [propertyId]: text } };
    checkpointRef.current();
    redrawSessions((n) => n + 1);
  }
  useEffect(() => sessions.current.subscribe((draftOnly) => {if (!draftOnly) checkpointRef.current(); redrawSessions((n) => n + 1);}), []);
  function pageSession(page: Page) {
    let session = pageSessions.current.get(page.id);
    if (!session) {
      session = { sessionId: crypto.randomUUID(), page: structuredClone(page) };
      pageSessions.current.set(page.id, session);
    }
    return session;
  }
  const pageRef = useRef<Page[]>([]),
    recordIdsRef = useRef<Set<string>>(new Set()),
    snapshotRecords = useRef(new Map<string, RecordProjection>()),
    // Record Editors retain the revision of the document they installed.
    // A refresh must never silently pair an older Editor doc with a newer rev.
    recordWriteRevisions = useRef(new Map<string, number>()),
    recordDatabaseIdsRef = useRef<Set<string>>(new Set()),
    activeRef = useRef(""),
    selectionVersion = useRef(0),
    recordOpenTicket = useRef(0),
    refreshEpoch = useRef(0),
    creatingCount = useRef(0),
    queue = useRef(Promise.resolve()),
    pendingRef = useRef(0),
    edits = useRef(new PendingEdits()),
    composition = useRef(false),
    dialogRef = useRef<Dialog>(null),
    editor = useRef<TiptapEditor | null>(null),
    editorId = useRef(""),
    history = useRef<string[]>([]),
    historyIndex = useRef(-1),
    querySeq = useRef(0);
  const linkTarget = useRef<{
    id: string;
    editor: TiptapEditor;
    selection: TiptapEditor["state"]["selection"];
    doc: TiptapEditor["state"]["doc"];
    href: string;
  } | null>(null);
  const dialogOriginDocument = useRef("");
  const pendingTitleFocus = useRef<string | null>(null);
  const historyOrigin = useRef<{ id: string; revision: number } | null>(null);
  dialogRef.current = dialog;
  const commit = (next: Page[]) => {
    pageRef.current = next;
    setPages(next);
  };
  const fail = (e: unknown) =>
    setError(e instanceof Error ? e.message : String(e));
  useEffect(() => databases.current.subscribe(() => {
    const views = databases.current.views();
    const next = pageRef.current.map((page) => {
      const database = views.find((view) => view.page.id === page.id);
      return database ? {...page, title: database.page.title, favorite: database.page.favorite, doc: database.page.doc,
        database: database.page.database, revision: database.page.revision, updatedAt: database.page.updatedAt} : page;
    });
    for (const view of views) {
      const created = view.lastResult;
      if (created?.record && created.page) {
        sessions.current.attach(created.page, created.record);
        recordIdsRef.current = new Set(recordIdsRef.current).add(created.page.id);
        if (!next.some((page) => page.id === created.page!.id)) next.push(created.page);
      }
    }
    setRecordIds(recordIdsRef.current);
    commit(next);
    checkpointRef.current();
    redrawSessions((n) => n + 1);
  }), []);
  function captureCrashRecovery(): CrashRecoverySnapshot {
    const snapshot = emptyCrashRecoverySnapshot();
    for (const [pageId, fields] of Object.entries(numberDrafts.current))
      for (const [key, value] of Object.entries(fields)) if (parsePropertyNumberInput(value).kind === "incomplete")
        snapshot.rawDrafts.push({scope: "record", pageId, key, value});
    for (const {page, projection} of databases.current.views()) for (const view of projection.settings.views)
      for (const node of filterConditions(view.filter)) {
        const value = filterDrafts.current[page.id]?.[view.id]?.[node.id];
        if (value !== undefined && operatorNeedsValue(node.operator) &&
          projection.settings.properties.some((property) => property.id === node.propertyId && property.type === "number") &&
          parsePropertyNumberInput(value).kind === "incomplete")
          snapshot.rawDrafts.push({scope: "database", pageId: page.id, key: JSON.stringify([view.id, node.id]), value});
      }
    snapshot.records = sessions.current.exportRecovery(true).filter((entry) => entry.intents.length || entry.operation ||
      snapshot.rawDrafts.some((draft) => draft.scope === "record" && draft.pageId === entry.base.id));
    snapshot.databases = databases.current.exportRecovery(true).filter((entry) => entry.intents.length || entry.operation ||
      snapshot.rawDrafts.some((draft) => draft.scope === "database" && draft.pageId === entry.base.id));
    const pageInputs = edits.current.snapshotPages();
    const unverified = new Set(pageInputs.filter((entry) => !entry.observedKnown || !pageSessions.current.has(entry.id) || entry.recoveryKind || entry.expectedOwnerId).map((entry) => entry.id));
    if (unverified.size) snapshot.unverifiedInputs = [...unverified].map((id) => ({
      reason: "入力元の編集画面・版・所属を確認できません。別ページに復旧してください。",
      input: {entries: pageInputs.filter((entry) => entry.id === id),
        ...(pageSessions.current.has(id) ? {session: pageSessions.current.get(id)!} : {}),
        ...(pageOperations.current.has(id) ? {operation: pageOperations.current.get(id)!} : {})}}));
    for (const [id, session] of pageSessions.current) {
      if (unverified.has(id)) continue;
      const intents = pageInputs.filter((entry) => entry.id === id).map(({seq, patch}) => ({seq, patch}));
      const operation = pageOperations.current.get(id);
      if (intents.length || operation) snapshot.pages.push({sessionId: session.sessionId, base: session.page,
        seq: edits.current.sequenceFor(id), intents, ...(operation ? {operation} : {})});
    }
    if (databaseCreation.current && databaseCreation.current.state !== "rejected") snapshot.creations.push(databaseCreation.current.operation);
    const creationOperations = pageCreation.current?.unresolvedOperations() ?? [];
    if (creationOperations.length) snapshot.pageOperations = creationOperations;
    if (structuralOperation.current) snapshot.externalOperations.push(structuralOperation.current as CrashRecoverySnapshot["externalOperations"][number]);
    return snapshot;
  }
  checkpointRef.current = () => {
    if (!recoveryEnabled.current || !recoveryQueue.current) return;
    try {recoveryQueue.current.offer(captureCrashRecovery()); captureError.current = "";}
    catch (error) {
      // A capture failure holds the queue itself, so the barrier and every
      // retry path stop identically to a failed write; the App-side message
      // comes from the bounded status, never the raw caught value.
      recoveryQueue.current.captureFailure(error);
      const status = recoveryQueue.current.getStatus();
      captureError.current = status.error ?? String(error);
      setRecoveryError(captureError.current);
    }
  };
  recoveryBarrierRef.current = async () => {
    if (!recoveryEnabled.current || !recoveryQueue.current) throw backupLocalRefusal("復旧用保存の準備ができていません。");
    checkpointRef.current();
    // The retained typed failure crosses the barrier to beforeSend; a raw
    // string wrapper would drop its bounded diagnostic before U7 mapping.
    const held = latchedRecoveryError();
    if (held) throw held;
    if (captureError.current) throw new Error(captureError.current);
    await recoveryQueue.current.flush();
  };
  function enableRecovery(generation: number) {
    recoveryQueue.current = new RecoveryCheckpoint(recovery.write, generation, setRecoveryStatus,
      {diagnostics: "v1", ...host.observeCheckpoint?.(() => recoveryQueue.current)});
    setRecoveryStatus(recoveryQueue.current.getStatus());
    recoveryEnabled.current = true;
  }
  /** A latched v1 checkpoint failure means no retry action may send a new
   * request. Fresh fixed-safe error each call; state stays retained. */
  function latchedRecoveryError(): Error | null {
    const status = recoveryQueue.current?.getStatus();
    if (status?.state !== "error") return null;
    if (status.storageFailure) return new StorageFailureError(status.storageFailure);
    return new Error(status.error ?? "復旧用保存の結果を確認できません。入力を保持しています。");
  }
  /** Recheck the latch at the actual request boundary so a queue failure that
   * lands between an entry guard and a send still sends nothing. */
  function assertRecoveryRequestAllowed() {
    const held = latchedRecoveryError();
    if (held) throw held;
  }
  async function recoveryGuardedRequest<T>(request: Request): Promise<T> {
    assertRecoveryRequestAllowed();
    return api<T>(request);
  }
  async function resumeCrashRecovery(copy = false, retryPages = false) {
    if (recoveryBusy || !startupRecovery?.snapshot || startupRecovery.status !== "ready") return;
    const held = latchedRecoveryError();
    if (held) {setRecoveryError(held.message); return;}
    setRecoveryBusy(true); setRecoveryError("");
    try {
      if (copy) {
        const snapshot = startupRecovery.snapshot;
        const first = snapshot.pages[0] ?? snapshot.records[0] ?? snapshot.databases[0];
        // A rejected/unknown create keeps its full initial body in the page
        // operation. Prefer that body for the copy instead of only the JSON
        // payload, while the complete snapshot still travels as payload.
        const pageOperation = snapshot.pageOperations?.find((operation) => operation.command.kind === "createPage");
        const pageDoc = pageOperation?.command.kind === "createPage" ? pageOperation.command.doc : undefined;
        const body = first ? Object.assign({}, first.base, ...first.intents.map((intent) => "patch" in intent ? intent.patch : {})).doc : pageDoc;
        const title = !first && pageOperation?.command.kind === "createPage" && pageOperation.command.title
          ? pageOperation.command.title.slice(0, 480) + "（復旧入力）" : "復旧した入力";
        assertRecoveryRequestAllowed();
        await recovery.copy({recoveryId: `checkpoint:${startupRecovery.generation}`,
          input: {title, payload: snapshot, ...(body ? {doc: body} : {}), ...(first ? {sourcePageId: first.base.id} : {})}});
        if (!recoveryQueue.current) enableRecovery(startupRecovery.generation);
        await recoveryQueue.current!.retry();
        recoveryQueue.current!.offer(emptyCrashRecoverySnapshot());
        await recoveryQueue.current!.flush();
        window.location.reload(); return;
      }
      // Only an explicit user action reaches this branch. It resolves every
      // retained page operation first and re-sends only unknown ones with the
      // exact same operation identity and payload.
      if (retryPages) await retryUnconfirmedPageOperations(startupRecovery.snapshot, recoveryGuardedRequest);
      const restored = installedRecovery.current ?? await prepareCrashRecovery(startupRecovery.snapshot, recoveryGuardedRequest, {
        recordSend: (request) => {
          const held = latchedRecoveryError();
          if (held) throw held;
          return purpose.save(request);
        },
        databaseSend: (request) => {
          const held = latchedRecoveryError();
          if (held) throw held;
          return purpose.database(request);
        },
        structuralSend: (request) => {
          const held = latchedRecoveryError();
          if (held) throw held;
          return purpose.structural(request);
        },
        readRecord: (pageId) => {
          const held = latchedRecoveryError();
          if (held) throw held;
          return appApi.workspace.readRecord(pageId);
        },
        readDatabase: (databasePageId) => {
          const held = latchedRecoveryError();
          if (held) throw held;
          return appApi.workspace.readDatabase(databasePageId);
        },
      });
      if (!installedRecovery.current) {
      // Validation of all lanes finishes before any editor session is installed.
      for (const entry of restored.records) sessions.current.restoreRecovery(entry, {page: entry.base, record: entry.record});
      for (const entry of restored.databases) databases.current.restoreRecovery(entry, {page: entry.base, database: entry.projection});
      for (const entry of restored.pages) {
        pageSessions.current.set(entry.base.id, {sessionId: entry.sessionId, page: entry.base});
        edits.current.restorePage(entry);
      }
      for (const draft of restored.rawDrafts) {
        if (draft.scope === "record") numberDrafts.current[draft.pageId] = {...numberDrafts.current[draft.pageId], [draft.key]: draft.value};
        else {
          const [viewId, filterId] = JSON.parse(draft.key) as [string, string];
          const prior = filterDrafts.current[draft.pageId] ?? {};
          filterDrafts.current[draft.pageId] = {...prior, [viewId]: {...prior[viewId], [filterId]: draft.value}};
        }
      }
      installedRecovery.current = restored;
      enableRecovery(startupRecovery.generation);
      }
      if (recoveryQueue.current?.getStatus().state === "error") await recoveryQueue.current.retry();
      await recoveryBarrierRef.current();
      await refresh();
      setStartupRecovery(null); setReady(true);
      for (const entry of restored.pages) if (entry.intents.length) update(entry.base.id, edits.current.patch(entry.base.id));
      for (const entry of restored.records) void sessions.current.flush(entry.base.id).catch(fail);
      for (const entry of restored.databases) void databases.current.flush(entry.base.id).catch(fail);
      if (recordIdsRef.current.has(activeRef.current)) void openRecord(activeRef.current, undefined, "full");
      setNotice("保存結果を照合し、残っていた入力を復元しました。");
    } catch (error) {setRecoveryError(error instanceof Error ? error.message : String(error));}
    finally {setRecoveryBusy(false);}
  }
  async function workspaceAction<T>(action: () => Promise<T>) {
    if (actionRunning.current || composition.current || creatingCount.current || structuralOperation.current)
      throw new Error("先行する入力や操作が完了してから実行してください。");
    actionRunning.current = true;
    flushSync(() => setWorkspaceBusy(true));
    try {
      await ensureSaved();
      return await action();
    } finally {
      actionRunning.current = false;
      setWorkspaceBusy(false);
    }
  }
  function invalidateOwner(owner: string) {
    databases.current.detachClean(owner);
    sessions.current.detachCleanOwner(owner);
    setDatabaseEpoch(value => value + 1);
  }
  const refresh = async () => {
    const epoch = ++refreshEpoch.current;
    const state = await appApi.workspace.load();
    if (epoch !== refreshEpoch.current)
      throw new Error("古い読み込み結果を破棄しました。表示と未保存変更は保持しています。");
    if (!metadata.hasUnsaved()) {
      try { metadata.open(state, webFiles?.workspaceId, rendererUiStorage); }
      catch (error) {
        if (metadata.available) throw error;
        // An unreadable legacy key must not prevent access to page bodies.
        // Keep metadata editing disabled rather than committing defaults.
        metadata.error = "ワークスペース設定を読み込めません。設定の編集を停止しています。";
      }
    }
    const merged = edits.current.merge(state.pages.map((page) => {
      const database = databases.current.get(page.id);
      if (database) return {...page, title: database.page.title, favorite: database.page.favorite, doc: database.page.doc, database: database.page.database,
        revision: database.page.revision, updatedAt: database.page.updatedAt};
      const installed = pageSessions.current.get(page.id);
      if (installed && page.id !== activeRef.current && !edits.current.hasAny(page.id) && !pageOperations.current.has(page.id)) {
        pageSessions.current.delete(page.id);
        return page;
      }
      return installed ? { ...page, doc: installed.page.doc, title: installed.page.title, revision: installed.page.revision } : page;
    }));
    if (state.records) snapshotRecords.current = new Map(state.records.map(record => [record.pageId, record]));
    // A stale/partial subsequent load must never reclassify a known record as
    // an ordinary editable Page within this App session.
    recordIdsRef.current = new Set([
      ...recordIdsRef.current,
      ...(state.records ?? []).map((record) => record.pageId),
    ]);
    recordDatabaseIdsRef.current = new Set([
      ...recordDatabaseIdsRef.current,
      ...(state.recordDatabaseIds ?? []),
    ]);
    setRecordIds(recordIdsRef.current);
    commit(merged);
    return { ...state, pages: merged };
  };
  useEffect(() => {
    void refresh()
      .then(async (s) => {
        const restored = await recovery.read();
        setTheme(s.settings.theme || "light");
        if (s.settings.expanded)
          try {
            setExpanded(new Set(JSON.parse(s.settings.expanded) as string[]));
          } catch {}
        const id =
          s.pages.find((p) => p.id === s.settings.activePage && !p.deletedAt)
            ?.id ||
          s.pages.find(
            (p) =>
              !p.deletedAt &&
              !(s.records ?? []).some((record) => record.pageId === p.id),
          )?.id ||
          "";
        activeRef.current = id;
        setActiveId(id);
        history.current = [id];
        historyIndex.current = 0;
        if (restored.status === "blocked" || restored.snapshot && hasCrashRecoveryInput(restored.snapshot)) {
          setStartupRecovery(restored); return;
        }
        enableRecovery(restored.generation);
        setReady(true);
        if (recordIdsRef.current.has(id)) void openRecord(id, undefined, "full");
      })
      .catch(fail);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  // Dismiss transient menus on the next interaction outside their anchor.
  // This only changes menu visibility; page actions still run through the
  // same handlers as before.
  useEffect(() => {
    if (!menu && !iconMenu) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.(".menu-anchor")) return;
      setMenu(false);
      setIconMenu(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [menu, iconMenu]);
  const saveSetting = (
    key: "activePage" | "theme" | "sidebar" | "expanded",
    value: string,
  ) => {
    void api({ type: "setting", key, value }).catch(fail);
  };
  function select(id: string, push = true) {
    if (composition.current) return;
    flushScheduled();
    if (recordIdsRef.current.has(id)) { void openRecord(id, undefined, "full"); return; }
    setRecordView(null);
    selectionVersion.current++;
    recordOpenTicket.current++;
    const changed = activeRef.current !== id;
    activeRef.current = id;
    setActiveId(id);
    setRecentPageIds((prev) => pushRecentPageId(prev, id));
    if (changed) {
      editor.current = null;
      editorId.current = "";
    }
    setMenu(false);
    setIconMenu(false);
    setDialog(null);
    setFindOpen(false);
    saveSetting("activePage", id);
    if (push && changed) {
      history.current = history.current.slice(0, historyIndex.current + 1);
      history.current.push(id);
      historyIndex.current++;
    }
  }
  function back(delta: number) {
    const next = historyIndex.current + delta;
    if (next >= 0 && next < history.current.length) {
      historyIndex.current = next;
      select(history.current[next], false);
    }
  }
  function enqueue<T>(action: () => Promise<T>): Promise<T> {
    pendingRef.current++;
    setPending(pendingRef.current);
    const operation = queue.current.then(action).finally(() => {
      pendingRef.current--;
      setPending(pendingRef.current);
    });
    queue.current = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }
  function assertNoFailed() {
    if (edits.current.failed.size || sessions.current.hasUnsaved() || hasNumberDrafts() || hasDatabasePending() || restoring.current.size)
      throw new Error(
        "未保存の変更があります。保存の再試行または退避を先に実行してください。",
      );
  }
  function flushScheduled() {
    pageScheduler.current.flushAll();
    return Promise.all([sessions.current.flushAll(), databases.current.flushAll(), metadata.flush()]);
  }
  async function ensureSaved() {
    let current;
    do {
      await flushScheduled();
      current = queue.current;
      await current;
    } while (current !== queue.current);
    if (edits.current.size || pageOperations.current.size || pageCreation.current?.hasRetained() ||
        sessions.current.hasUnsaved() || hasNumberDrafts() || hasDatabasePending() || restoring.current.size)
      throw backupLocalRefusal(
        "未保存の変更があります。保存の再試行または退避を先に実行してください。",
      );
  }
  async function openStructural(family: "migration" | "property", id: string) {
    if (composition.current || structuralOperation.current) return;
    try {
      await ensureSaved();
      const owner = pageRef.current.find((page) => page.id === id);
      if (!owner || owner.kind !== "database" || owner.documentError) throw new Error("データベースを確認できません。");
      setMenu(false); setDialog(null);
      setStructural({family, owner: structuredClone(owner)});
    } catch (error) {fail(error);}
  }
  async function retainStructural(operation: StructuralOperation | null) {
    if (operation && !structuralOperation.current) await ensureSaved();
    structuralOperation.current = operation ?? undefined;
    if (recoveryQueue.current?.getStatus().state === "error") await recoveryQueue.current.retry();
    checkpointRef.current();
    await recoveryBarrierRef.current();
    redrawSessions((n) => n + 1);
  }
  function mutate<T>(action: () => Promise<T>, allowDuringCreate = false) {
    if (creatingCount.current && !allowDuringCreate)
      return Promise.reject(
        new Error("ページを作成中です。完了後に操作してください。"),
      );
    const scheduled = flushScheduled();
    return enqueue(async () => {
      await scheduled;
      assertNoFailed();
      return action();
    });
  }
  function update(id: string, patch: PagePatch, sessionId?: string) {
    if (sessionId && pageSessions.current.get(id)?.sessionId !== sessionId) {
      edits.current.addObservedPage(id, 0, patch, false);
      edits.current.failed.add(id);
      checkpointRef.current();
      fail("古い編集画面からの入力を保持し、送信を停止しました。");
      return;
    }
    if (restoring.current.has(id)) { fail("履歴を復元中です。完了まで編集を待ってください。"); return; }
    const page = pageRef.current.find((p) => p.id === id);
    if (page?.documentError) {
      // A late Editor callback must remain inspectable even if a subsequent
      // refresh found an unsupported document. Never send or overlay it.
      edits.current.add(id, patch);
      edits.current.failed.add(id);
      checkpointRef.current();
      fail(page.documentError + " 未保存の変更を保持しています。");
      return;
    }
    if (recordDatabaseIdsRef.current.has(id) && patch.database === undefined) {
      try {
        const database = databases.current.get(id);
        if (!database) throw new Error("データベースを読み込み中です。");
        databases.current.editPage(database.handle, patch);
        void databases.current.flush(id);
      } catch (error) { fail(error); }
      return;
    }
    if (recordIdsRef.current.has(id) || recordDatabaseIdsRef.current.has(id)) {
      // A late callback from a formerly editable surface is captured before
      // switching to read-only. Its unverified base must not use Page-only
      // recovery or generic update.
      edits.current.addObservedPage(
        id,
        page && Number.isSafeInteger(page.revision) && page.revision >= 0 ? page.revision : 0,
        patch,
        false,
        undefined,
        recordIdsRef.current.has(id) ? "record" : "database",
      );
      edits.current.failed.add(id);
      commit(edits.current.merge(pageRef.current));
      checkpointRef.current();
      fail("レコードまたはデータベースの編集は準備中です。未保存変更を保持しています。");
      return;
    }
    if (!page) return;
    const session = pageSession(page);
    const seq = edits.current.addObservedPage(id, session.page.revision, patch, true);
    commit(edits.current.merge(pageRef.current));
    pageScheduler.current.schedule(id, () => sendPage(id, seq, session));
    if (Object.keys(patch).some(key => key !== "title" && key !== "doc")) pageScheduler.current.flush(id);
  }
  function sendPage(id: string, seq: number, session: {sessionId: string; page: Page}) {
    checkpointRef.current();
    void enqueue(async () => {
      if (!edits.current.has(id, seq)) return;
      let operation: SaveOperation | undefined;
      try {
        if (edits.current.failed.has(id) || pageOperations.current.has(id))
          throw new Error("先行する保存で競合または結果不明が発生しました。後続の変更を送信せず保持しています。");
        if (pageSessions.current.get(id) !== session)
          throw new Error("編集セッションが変わりました。未保存変更を保持しています。");
        operation = {
          operationId: crypto.randomUUID(), sessionId: session.sessionId, seq,
          pageId: id, databasePageId: null, revision: session.page.revision,
          patch: edits.current.patch(id, seq),
        };
        pageOperations.current.set(id, operation);
        await recoveryBarrierRef.current();
        const result = await sendReliableSave(operation, api);
        acknowledgePage(operation, result);
      } catch (e) {
        // The checkpoint or the save itself failed for this exact retained
        // operation; latch its bounded diagnostic before surfacing the error.
        const retained = operation ? retainOrdinaryPageFailure(pageSaveState(), operation, e) : undefined;
        edits.current.failed.add(id);
        // A latched diagnostic surfaces only its fixed safe message, never a
        // raw caught message, name or path.
        if (retained) throw new StorageFailureError(retained);
        throw e;
      }
    }).catch(fail);
  }
  function acknowledgePage(operation: SaveOperation, result: DiagnosticSaveResult, resume = false) {
    const session = pageSessions.current.get(operation.pageId);
    const settled = settleOrdinaryPageSave(pageSaveState(), operation, result, session);
    if (settled.kind === "stale") return;
    if (settled.kind === "retained") {
      // Surface the local fixed-text error built from the latched diagnostic,
      // never a raw transport, checkpoint or carrier message.
      const local = settled.storageFailure ? new StorageFailureError(settled.storageFailure)
        : new Error(settled.outcome === "mismatch" ? "保存結果の照合に失敗しました。"
          : "保存結果が不明です。結果を確認してください。");
      local.message = `${local.message} 画面内に未保存の入力を保持しています。新しい保存は確認できていません。`;
      throw local;
    }
    if (settled.kind === "business-rejected")
      throw new Error((settled.message || "保存が競合しました。") + " 未保存変更を保持しています。");
    session!.page = settled.page;
    edits.current.ack(operation.pageId, operation.seq);
    edits.current.failed.delete(operation.pageId);
    commit(edits.current.merge(pageRef.current.map((page) => page.id === operation.pageId ? settled.page : page)));
    checkpointRef.current();
    if (!edits.current.failed.size) setError("");
    // Later input was intentionally held while this operation was unknown.
    // Its next save can now advance only from this confirmed causal ACK.
    if (resume && edits.current.hasAny(operation.pageId)) {
      const patch = edits.current.patch(operation.pageId);
      queueMicrotask(() => update(operation.pageId, patch));
    }
  }
  async function resolvePageSaves() {
    // A held checkpoint still permits the existing read-only receipt lookup.
    // On the healthy path, guard against a new failure while the lookup is queued.
    const useGuardedLookup = !latchedRecoveryError();
    if (useGuardedLookup && composition.current) throw new Error("文字の変換を確定してから再試行してください。");
    await enqueue(async () => {
      if (useGuardedLookup) {
        // Confirmation/retry is resolve-only at this boundary: a latched
        // checkpoint failure means this action sends no new request at all.
        // A healthy queue is only queried — never checkpointed, retried or
        // committed by this action.
        const held = latchedRecoveryError();
        if (held) throw held;
      }
      for (const operation of [...pageOperations.current.values()]) {
        const result = await (useGuardedLookup ? retryReliableSave : resolveReliableSave)(operation, useGuardedLookup ? recoveryGuardedRequest : api);
        acknowledgePage(operation, result, true);
      }
    });
  }

  async function openRecord(pageId: string, expectedOwner?: string, mode: "side" | "full" = "side") {
    if (creatingCount.current || composition.current) return;
    flushScheduled();
    const originId = activeRef.current;
    const selection = ++selectionVersion.current;
    const ticket = ++recordOpenTicket.current;
    const origin = { element: document.activeElement as HTMLElement | null,
      scroll: document.querySelector(".document-scroll")?.scrollTop ?? 0 };
    try {
      const read = await appApi.workspace.readRecord(pageId);
      if (ticket !== recordOpenTicket.current || selection !== selectionVersion.current || creatingCount.current) return;
      const pair = validateRecordReadSnapshot(read, pageId, expectedOwner ?? read.record.databasePageId);
      sessions.current.attach(pair.page, pair.record);
      recordIdsRef.current = new Set(recordIdsRef.current).add(pageId);
      setRecordIds(recordIdsRef.current);
      const owner = pair.record.databasePageId;
      if (!pageRef.current.some((page) => page.id === owner)) throw new Error("所属するデータベースが見つかりません。");
      recordOrigin.current = origin;
      // The database stays mounted beneath the peek. The session is App-owned.
      activeRef.current = owner;
      setActiveId(owner);
      setRecordView({ id: pageId, owner, mode });
      setDialog(null);
      setMenu(false);
      setIconMenu(false);
      editor.current = null;
      editorId.current = "";
      saveSetting("activePage", pageId);
    } catch (error) {
      if (ticket === recordOpenTicket.current && selection === selectionVersion.current && activeRef.current === originId) fail(error);
    }
  }
  function closeRecord() {
    if (composition.current) return;
    flushScheduled();
    selectionVersion.current++;
    recordOpenTicket.current++;
    const current = recordViewRef.current;
    setRecordView(null);
    editor.current = null;
    editorId.current = "";
    if (current) saveSetting("activePage", current.owner);
    const origin = recordOrigin.current;
    requestAnimationFrame(() => {
      const scroll = document.querySelector(".document-scroll");
      if (scroll && origin) scroll.scrollTop = origin.scroll;
      if (origin?.element?.isConnected) origin.element.focus({ preventScroll: true });
      else if (current) {
        const id = CSS.escape(current.id);
        const target = document.querySelector<HTMLElement>(`[data-record-open-id="${id}"], [data-record-origin="${id}"]`) ??
          document.querySelector<HTMLElement>('.r5-view-tabs [aria-selected="true"]') ??
          document.querySelector<HTMLElement>(".page-title");
        target?.focus({ preventScroll: true });
      }
    });
  }
  function editRecord(id: string, patch: PagePatch, values?: Record<string, string | number | boolean | null>) {
    try {
      const session = sessions.current.get(id);
      if (!session) throw new Error("レコードを読み込み中です。");
      sessions.current.edit(session.handle, patch, values);
      sessions.current.scheduleFlush(id);
    } catch (error) { fail(error); }
  }
  async function addRecord(ownerId: string, input: Parameters<DatabaseCallbacks["createRecord"]>[0]) {
    if (creatingRows.current.has(ownerId) || composition.current) throw new Error("行の追加を開始できません。");
    const database = databases.current.get(ownerId);
    if (!database || ["unknown", "conflict", "blocked"].includes(database.state)) throw new Error("DBの保存結果を確認してください。");
    creatingRows.current.add(ownerId);
    redrawSessions((n) => n + 1);
    try {
      const seq = databases.current.createRecord(database.handle, input.title, input.values, input.parent);
      await databases.current.flush(ownerId);
      const saved = databases.current.get(ownerId)?.lastResult;
      if (!saved?.record || saved.seq !== seq) throw new Error("行の追加結果を確認してください。");
      return saved.record;
    }
    finally {creatingRows.current.delete(ownerId); redrawSessions((n) => n + 1);}
  }
  function recordActions(owner: string) {
    async function changeRecord<T>(type: "record:trash" | "record:duplicate" | "record:restore" | "record:reparent",
      id: string, observed: number, parentRecordId: string | null = null) {
      const installed = sessions.current.get(id);
      if (installed && (installed.record?.databasePageId !== owner || installed.baseRevision !== observed))
        throw new Error("レコードの版が変わりました。");
      return workspaceAction(async () => {
        const revision = sessions.current.get(id)?.baseRevision ?? observed;
        try {
          if (type === "record:reparent")
            return await api<T>({type, databasePageId: owner, pageId: id, revision, parentRecordId});
          return await api<T>({type, databasePageId: owner, pageId: id, revision});
        } finally {
          if (recordViewRef.current?.owner === owner) closeRecord();
          invalidateOwner(owner);
          await refresh();
        }
      });
    }
    return {
      trashRecord: (id: string, rev: number) => changeRecord<void>("record:trash", id, rev),
      duplicateRecord: (id: string, rev: number) => changeRecord<RecordProjection>("record:duplicate", id, rev),
      restoreRecord: (id: string, rev: number) => changeRecord<RecordProjection>("record:restore", id, rev),
      reparentRecord: (id: string, rev: number, parent: string | null) =>
        changeRecord<RecordProjection>("record:reparent", id, rev, parent),
    };
  }
  function confirmPurge(target?: Page) {
    const expected = pageRef.current.filter(p => p.deletedAt !== null).map(({id, revision}) => ({id, revision}));
    setPurge({id: target?.id, title: target ? (target.title || "無題") + " と配下の項目" : "ゴミ箱内の全項目", expected});
  }
  function removeTrash() {
    const confirmed = purge;
    if (!confirmed) return;
    setPurge(null);
    safe(() => workspaceAction(async () => {
      const removed = new Set(await api<string[]>({type: "purgeTrash", ...(confirmed.id === undefined ? {} : {id: confirmed.id}), expected: confirmed.expected}));
      for (const view of databases.current.views()) {
        if (removed.has(view.page.id) || view.projection.records.some(row => removed.has(row.pageId))) invalidateOwner(view.page.id);
      }
      for (const id of removed) {
        pageSessions.current.delete(id);
        recordDatabaseIdsRef.current.delete(id);
        recordIdsRef.current.delete(id);
      }
      await refresh();
      setNotice(removed.size + "件を完全に削除しました。");
    }));
  }
  function acceptDatabaseCreation(result: DiagnosticDatabaseOperationResult) {
    const pending = databaseCreation.current;
    const settled = settleDatabaseCreation(pending, result);
    if (settled.kind === "stale") return;
    if (settled.kind !== "applied") {
      redrawSessions((n) => n + 1);
      return;
    }
    const created = settled.page;
    recordDatabaseIdsRef.current = new Set(recordDatabaseIdsRef.current).add(created.id);
    if (!pageRef.current.some((page) => page.id === created.id)) commit([...pageRef.current, created]);
    databases.current.attach(created, settled.database);
    databaseCreation.current = undefined;
    checkpointRef.current();
    setNewDatabaseOpen(false);
    setNewDatabaseTitle("新しいデータベース");
    if (selectionVersion.current === pending!.selection) select(created.id);
    else setNotice("データベースを作成しました。サイドバーから開けます。");
  }
  function openNewDatabase() {
    if (composition.current) return;
    setDialog(null);
    setNewDatabaseOpen(true);
  }
  async function createRegisteredDatabase() {
    if (databaseCreating.current || composition.current || !newDatabaseTitle.trim() ||
        databaseCreation.current && databaseCreation.current.state !== "rejected") return;
    databaseCreating.current = true;
    redrawSessions((n) => n + 1);
    const selected = selectionVersion.current;
    recordOpenTicket.current++;
    try {
      // Finish earlier ordinary Page writes before a schema introduction.
      await queue.current;
      if (edits.current.size || sessions.current.hasUnsaved() || databases.current.hasUnsaved() || hasNumberDrafts() || hasFilterDrafts())
        throw new Error("未保存の変更を保存してから作成してください。");
      const {rows: _rows, ...settings} = emptyDatabase();
      settings.properties = [{id: "note", name: "メモ", type: "text"}, {id: "estimate", name: "見積", type: "number"}, {id: "done", name: "完了", type: "checkbox"}];
      const operation = prepareDatabaseCreation(newDatabaseTitle.trim(), null, settings);
      databaseCreation.current = {operation, selection: selected, state: "saving"};
      redrawSessions((n) => n + 1);
      try {
        await recoveryBarrierRef.current();
      } catch (error) {
        // A checkpoint failure before dispatch keeps this exact operation
        // pending as unknown with its bounded diagnostic.
        retainDatabaseCreationFailure(databaseCreation.current, operation, error);
        throw error;
      }
      acceptDatabaseCreation(await sendDatabaseOperation(operation, purpose.database));
    } catch (error) {fail(error);}
    finally {databaseCreating.current = false; redrawSessions((n) => n + 1);}
  }
  async function resolveDatabaseCreation() {
    const pending = databaseCreation.current;
    if (!pending || pending.state !== "unknown" || databaseCreating.current) return;
    databaseCreating.current = true;
    redrawSessions((n) => n + 1);
    try {acceptDatabaseCreation(await resolveDatabaseOperation(pending.operation, purpose.database));}
    catch (error) {fail(error);}
    finally {databaseCreating.current = false; redrawSessions((n) => n + 1);}
  }
  const create = (
    parentId: string | null = null,
    kind: Page["kind"] = "page",
    title?: string,
    doc?: Doc,
  ) => {
    if (parentId && (recordIdsRef.current.has(parentId) || recordDatabaseIdsRef.current.has(parentId)))
      return Promise.reject(new Error("読み取り専用のレコードやデータベースには子ページを追加できません。"));
    if (creatingCount.current)
      return Promise.reject(
        new Error("ページを作成中です。完了後にもう一度お試しください。"),
      );
    if (composition.current)
      return Promise.reject(
        new Error("文字の変換を確定してからページを作成してください。"),
      );
    // A delayed record read must not invalidate the refresh that follows a
    // committed database creation or cause the user to retry that creation.
    recordOpenTicket.current++;
    const selectionAtStart = selectionVersion.current;
    creatingCount.current++;
    // Close the old input surface in the same event that requested creation.
    // Keep the Editor mounted so its pending state and composition survive.
    flushSync(() => setCreatingPage(true));
    return mutate(async () => {
      // The optional initial body is part of the immutable Page operation, so
      // the Page, its search body and the receipt commit together. Icon and
      // other metadata updates remain separate, explicitly non-atomic steps.
      const p = kind === "page"
        ? await pageCreation.current!.create(parentId, title ?? "無題", doc)
        : await api<Page>({ type: "create", parentId, kind, title });
      if (kind === "database") {
        // Determine v4 membership before selecting the page: the legacy
        // whole-row editor must never appear for a registered database.
        await refresh();
      } else {
        commit([...pageRef.current, p]);
      }
      if (parentId) {
        const next = new Set(expanded).add(parentId);
        setExpanded(next);
        saveSetting("expanded", JSON.stringify([...next]));
      }
      if (selectionVersion.current === selectionAtStart) {
        if (kind === "page") pendingTitleFocus.current = p.id;
        select(p.id);
      }
      if (doc && kind !== "page") update(p.id, { doc });
      return p;
    }, true).finally(() => {
      creatingCount.current--;
      if (creatingCount.current === 0) setCreatingPage(false);
    });
  };
  const safe = (fn: () => Promise<unknown>) => {
    void fn().catch(fail);
  };
  const pagesById = useMemo(() => new Map(pages.map(p => [p.id, p])), [pages]);
  const page = pages.find((p) => p.id === activeId && !p.deletedAt),
    live = pages.filter((p) => !p.deletedAt),
    children = live
      .filter((p) => p.parentId === activeId && !recordIds.has(p.id))
      .sort((a, b) => a.position - b.position);
  const coverImage = useWebCover(page?.cover, webFiles?.resolveImage);
  const registeredDatabaseIds = recordDatabaseIdsRef.current;
  const pageTree = useMemo(
    () => createPageTree(pages, recordIds, registeredDatabaseIds, true),
    [pages, recordIds, registeredDatabaseIds],
  );
  useEffect(() => {
    const source = pageDragSource.current;
    if (source !== null && (!sidebar || !pageTree.canMove(source))) {
      pageDragSource.current = null;
      setPageDrop(null);
    }
  }, [pageTree, sidebar]);
  if (page && !recordIds.has(page.id) && !recordDatabaseIdsRef.current.has(page.id)) pageSession(page);
  const displayedSession = page && !recordIds.has(page.id) && !recordDatabaseIdsRef.current.has(page.id) ? pageSession(page) : undefined;
  const openedRecord = recordView ? sessions.current.get(recordView.id) : undefined;
  const activeDatabase = page ? databases.current.get(page.id) : undefined;
  function toggleTheme() {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    saveSetting("theme", next);
  }
  function openSearch() {
    if (composition.current) return;
    setMenu(false);
    setIconMenu(false);
    dialogOriginDocument.current = recordViewRef.current?.id ?? activeRef.current;
    setQuery("");
    setResults([]);
    setDialog("search");
    setSearchIndex(0);
  }
  function commitSearchQuery(value: string) {
    if (value === query) return;
    setQuery(value);
    setResults([]);
    setSearchIndex(0);
  }
  useEffect(() => {
    if (dialog !== "search" && dialog !== "link") return;
    const seq = ++querySeq.current;
    let cancelled = false;
    void api<SearchResultPage[]>({ type: "search", query })
      .then((r) => {
        if (!cancelled && seq === querySeq.current) {
          setResults(r);
          setSearchIndex(0);
        }
      })
      .catch((error) => { if (!cancelled && seq === querySeq.current) fail(error); });
    return () => { cancelled = true; };
  }, [query, dialog, pages.length]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if(sharedOpenRef.current)return;
      if (e.defaultPrevented || composing(e, composition.current)) return;
      if (
        document.querySelector("dialog[open]") ||
        ((e.target as HTMLElement)?.closest?.('[role="dialog"]') &&
          !dialogRef.current)
      )
        return;
      if (e.key === "Escape") {
        if (dialogRef.current) setDialog(null);
        else if (menu || iconMenu) {
          const trigger = document.querySelector<HTMLElement>(menu
            ? 'button[aria-label="ページメニュー"]' : 'button[aria-label="ページアイコン"]');
          setMenu(false);
          setIconMenu(false);
          trigger?.focus({ preventScroll: true });
        }
        else if (findOpen) setFindOpen(false);
        else if (recordViewRef.current) closeRecord();
        e.preventDefault();
        return;
      }
      if (dialogRef.current) return;
      if (!(e.metaKey || e.ctrlKey)) return;
      const k = e.key.toLowerCase();
      if (
        k === "k" &&
        (e.target as HTMLElement)?.closest?.("input,textarea,select")
      )
        return;
      if (k === "k" || k === "p") {
        e.preventDefault();
        if (k === "k" && editor.current) syncEditorTextSelection(editor.current);
        if (
          k === "k" &&
          editor.current?.isFocused &&
          (!editor.current.state.selection.empty || editor.current.isActive("link"))
        ) {
          openLink();
        } else openSearch();
      } else if (k === "n") {
        e.preventDefault();
        safe(() => create());
      } else if (k === "l" && e.shiftKey) {
        e.preventDefault();
        toggleTheme();
      } else if (k === "\\") {
        e.preventDefault();
        setSidebar((v) => !v);
      } else if (k === "[") {
        e.preventDefault();
        back(-1);
      } else if (k === "]") {
        e.preventDefault();
        back(1);
      } else if (k === "f" && e.shiftKey) {
        e.preventDefault();
        updateReadingPrefs({ focusMode: !readingPrefsRef.current.focusMode });
      } else if (k === "f") {
        e.preventDefault();
        setFindOpen((v) => !v);
      } else if (k === "w" && !e.shiftKey && !e.altKey) {
        if (openTabsRef.current.length > 1 && activeRef.current) {
          e.preventDefault();
          handleCloseTab(activeRef.current);
        }
      } else if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        const nextTab = adjacentPageTab(
          openTabsRef.current,
          activeRef.current,
          e.key === "ArrowLeft" ? -1 : 1,
        );
        if (nextTab) {
          e.preventDefault();
          select(nextTab);
        }
      } else if (!e.shiftKey && !e.altKey && k >= "1" && k <= "9") {
        const targetTab = tabAtIndex(openTabsRef.current, Number(k));
        if (targetTab) {
          e.preventDefault();
          select(targetTab);
        }
      } else if (k === "s") {
        e.preventDefault();
        setNotice("変更は自動保存されます");
      } else if (k === "/") {
        e.preventDefault();
        setDialog("shortcuts");
      }
    };
    const unload = (e: BeforeUnloadEvent) => {
      if (!syncDecisionInputReady() || webFiles?.hasUnsavedUi()) {
        flushScheduled();
        e.preventDefault();
        e.returnValue = "保存中です";
        setNotice("未保存の入力を保持しています。保存中の処理・保存結果・入力途中の数値を確認してから終了してください。");
      }
    };
    const start = () => {
      composition.current = true;
    };
    const end = () => {
      composition.current = false;
    };
    window.addEventListener("compositionstart", start);
    window.addEventListener("compositionend", end);
    window.addEventListener("keydown", key);
    window.addEventListener("beforeunload", unload);
    return () => {
      window.removeEventListener("compositionstart", start);
      window.removeEventListener("compositionend", end);
      window.removeEventListener("keydown", key);
      window.removeEventListener("beforeunload", unload);
    };
  }, [theme, expanded, menu, iconMenu, findOpen]);
  useEffect(() => {
    setFindIndex(-1);
    setFindHighlight(null, null);
  }, [pageFind, findOpen, activeId, recordView?.id]);
  useEffect(() => setIconDraft(""), [iconMenu]);
  useEffect(() => {
    const id = pendingTitleFocus.current;
    if (!id || creatingPage) return;
    if (activeId !== id || recordView) {
      pendingTitleFocus.current = null;
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (pendingTitleFocus.current !== id) return;
      pendingTitleFocus.current = null;
      if (activeRef.current !== id || recordViewRef.current) return;
      const title = document.querySelector<HTMLInputElement>(".page-title");
      if (!title || title.disabled || !newPageTitleFocusAllowed(document.activeElement, title, document.body)) return;
      title.focus({ preventScroll: true });
      if (title.value === "無題") title.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [activeId, creatingPage, recordView]);
  function syncDecisionInputReady() {
    return inputReadyToClose({composing: composition.current, backupBusy: backupBusy.current || actionRunning.current,
      pendingSaves: pendingRef.current, retainedEdits: edits.current.size, unsavedSessions: sessions.current.hasUnsaved(),
      numberDrafts: hasNumberDrafts(), databasePending: !!hasDatabasePending(),
      retainedPageOperations: !!pageCreation.current?.hasRetained(), restoringPages: restoring.current.size,
      structuralOperation: !!structuralOperation.current, recoverySaved: recoveryQueue.current?.getStatus().state === "saved",
      captureError: !!captureError.current});
  }
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(""), 4000);
    return () => clearTimeout(t);
  }, [notice]);
  const duplicate = () => {
    if (page && recordDatabaseIdsRef.current.has(page.id)) {
      safe(() => workspaceAction(async () => {
        const owner = pageRef.current.find(p => p.id === page.id)!;
        const copy = await api<Page>({type: "duplicate", id: owner.id, revision: owner.revision});
        await refresh();
        select(copy.id);
      }));
      return;
    }
    safe(() =>
      mutate(async () => {
        if (!page) return;
        const copy = await duplicateEditorPage(page, pageCreation.current!, api);
        await refresh();
        select(copy.id);
      }),
    );
  };
  function pageCreationUnknown(): PageOperationEntry | undefined {
    return pageCreation.current?.firstUnknown();
  }
  function pageCreationRejected(): PageOperationEntry | undefined {
    return pageCreation.current?.firstRejected();
  }
  function retryUncheckpointedPageCreation() {
    if (composition.current) return;
    const priorMessage = pageCreation.current?.firstUncheckpointed()?.message;
    const selectionAtStart = selectionVersion.current;
    safe(() => mutate(async () => {
      const held = latchedRecoveryError();
      if (held) throw held;
      await recoveryQueue.current?.retry();
      const created = await pageCreation.current!.retryUncheckpointed();
      if (!created) return;
      await refresh();
      if (priorMessage) setError((current) => current.includes(priorMessage) ? "" : current);
      if (selectionVersion.current === selectionAtStart) select(created.id);
      setNotice("保持していた入力からページを作成しました。");
    }));
  }
  /** Explicit exit for a rejected create/duplicate: preserve the exact input
   * as a new Page without replaying the rejected operation. */
  async function preserveRejectedPageCreation() {
    const entry = pageCreationRejected();
    if (!entry) return;
    const command = entry.operation.command;
    const doc = command.kind === "createPage" ? command.doc : undefined;
    const title = command.kind === "createPage" && command.title.trim()
      ? command.title.trim().slice(0, 480) + "（復旧入力）" : "復旧したページ作成";
    const snapshot: CrashRecoverySnapshot = {
      ...emptyCrashRecoverySnapshot(),
      pageOperations: [entry.operation],
    };
    await recovery.copy({
      recoveryId: `page-operation:${entry.operation.operationId}`,
      input: { title, ...(doc ? { doc } : {}), payload: snapshot },
    });
    pageCreation.current?.discard(entry.operation.operationId);
    checkpointRef.current();
    await refresh();
    setError((current) => current.includes(entry.message) ? "" : current);
    setNotice("作成できなかった入力を別ページに保存しました。");
  }
  function resolvePageCreation(retry = false) {
    if (retry && composition.current) return;
    const priorMessage = pageCreationUnknown()?.message ?? pageCreationRejected()?.message;
    const selectionAtStart = selectionVersion.current;
    safe(() =>
      mutate(async () => {
        if (retry) {
          const held = latchedRecoveryError();
          if (held) throw held;
          await recoveryQueue.current?.retry();
        }
        const result = await (retry ? pageCreation.current!.retryUnknown() : pageCreation.current!.resolveNext());
        if (!result) return;
        if (result.status === "applied" && result.page) {
          await refresh();
          if (priorMessage) setError((current) => current.includes(priorMessage) ? "" : current);
          if (selectionVersion.current === selectionAtStart && pageRef.current.some((page) => page.id === result.page!.id)) select(result.page.id);
          setNotice("保留していたページ作成の結果を確認しました。");
          return;
        }
        if (result.status === "rejected") throw new Error(result.message || "ページ操作は拒否されました。");
        throw new Error(result.message || "作成結果を確認できません。入力を保持しています。");
      }),
    );
  }
  const trash = () =>
    safe(() =>
      workspaceAction(async () => {
        if (!page) return;
        const revision = pageRef.current.find(p => p.id === page.id)!.revision;
        try {await api({type: "trash", id: page.id, revision});}
        finally {if (recordDatabaseIdsRef.current.has(page.id)) invalidateOwner(page.id);}
        const s = await refresh();
        select(s.pages.find((p) => !p.deletedAt)?.id || "");
        setMenu(false);
      }),
    );
  const move = (
    id: string,
    targetId: string | null,
    position: PageDropPosition = "inside",
  ) =>
    workspaceAction(async () => {
      // Resolve again after queued saves or moves. In particular, the next
      // sibling of an "after" target may have changed while waiting.
      const destination = createPageTree(pageRef.current, recordIdsRef.current, recordDatabaseIdsRef.current, true)
        .destination(id, targetId, position);
      if (!destination) return;
      const { parentId, beforeId } = destination;
      const binding = pageSessions.current.get(id);
      const observed = pageRef.current.find(p => p.id === id)!;
      const moved = await api<Page>({type: "move", id, parentId, beforeId, expectedRevision: observed.revision});
      if (recordDatabaseIdsRef.current.has(id)) invalidateOwner(id);
      if (binding && binding === pageSessions.current.get(id) && moved.id === id &&
          moved.revision === binding.page.revision + 1 && moved.title === binding.page.title &&
          JSON.stringify(moved.doc) === JSON.stringify(binding.page.doc)) binding.page = moved;
      // The move is committed. Allow editing while the hierarchy refreshes;
      // refresh overlays any subsequent local edits through PendingEdits.
      setWorkspaceBusy(false);
      setDialog((current) => (current === "move" ? null : current));
      await refresh();
      if (position === "inside" && parentId) setExpanded((prev) => new Set(prev).add(parentId));
    });
  const openHistory = () => {if (page) showHistory(page.id);};
  function showHistory(id: string) {
    safe(() => mutate(async () => {
      const revision = sessions.current.get(id)?.baseRevision ?? pageRef.current.find(p => p.id === id)?.revision;
      if (revision === undefined) throw new Error("ページが見つかりません。");
      const entries = await api<Version[]>({type: "versions", id});
      historyOrigin.current = {id, revision};
      setVersions(entries);
      setMenu(false);
      setIconMenu(false);
      setDialog("history");
    }));
  }
  async function restorePageVersion(targetId: string, versionId: number, revision: number) {
    if (composition.current || edits.current.hasAny(targetId) || pageOperations.current.has(targetId) || restoring.current.has(targetId))
      throw new Error("未保存の変更または復元処理があります。内容を確認してください。");
    const record = recordViewRef.current?.id === targetId ? recordViewRef.current : null;
    if (record || recordDatabaseIdsRef.current.has(targetId)) {
      await workspaceAction(async () => {
        const origin = historyOrigin.current;
        if (origin?.id !== targetId || origin.revision !== revision) throw new Error("履歴の対象が変わりました。");
        try {
          const saved = await api<Page>({type: "restoreVersion", id: targetId, versionId, revision,
            ...(record ? {databasePageId: record.owner} : {})});
          if (saved.id !== targetId || saved.revision !== revision + 1) throw new Error("履歴復元の結果を確認できません。");
        } finally {
          invalidateOwner(record?.owner ?? targetId);
          await refresh();
          if (record) await openRecord(targetId, record.owner, record.mode);
        }
        setDialog(null);
        setNotice("履歴を復元しました");
      });
      return;
    }
    if (recordIdsRef.current.has(targetId)) throw new Error("レコードの履歴は所属DBで確認してください。");
    restoring.current.add(targetId);
    if (editorId.current === targetId) editor.current?.setEditable(false, false);
    flushSync(() => setRestoringIds(new Set(restoring.current)));
    let installed = false;
    try {
      await enqueue(async () => {
        const origin = historyOrigin.current;
        if (!origin || origin.id !== targetId || origin.revision !== revision)
          throw new Error("履歴の対象が変わりました。");
        const saved = await api<Page>({ type: "restoreVersion", id: targetId, versionId, revision });
        if (saved.id !== targetId || saved.revision !== revision + 1)
          throw new Error("履歴復元の結果を確認できません。");
        // A delayed reload cannot reopen the old editor even if the modal closes.
        // A successful restore response is sufficient to install its exact snapshot.
        try { await refresh(); } catch (error) { fail(error); }
        pageSessions.current.set(targetId, { sessionId: crypto.randomUUID(), page: structuredClone(saved) });
        commit(pageRef.current.map((page) => page.id === targetId ? saved : page));
        setDatabaseEpoch((value) => value + 1);
        installed = true;
      });
      if (historyOrigin.current?.id === targetId) setDialog(null);
      setNotice("履歴を復元しました");
    } finally {
      if (installed) {
        restoring.current.delete(targetId);
        setRestoringIds(new Set(restoring.current));
      }
    }
  }
  function currentEditor() {
    return creatingCount.current === 0 &&
      editorId.current === (recordViewRef.current?.id ?? activeRef.current) &&
      editor.current &&
      !editor.current.isDestroyed
      ? editor.current
      : null;
  }
  function handleSaveAndSyncBlock(input: { id?: string; name: string; content: string }) {
    if (composition.current) return;
    const { blocks } = upsertSyncedBlock(metadata.data.syncedBlocks, input);
    void metadata.edit({ ...metadata.data, syncedBlocks: blocks });
  }
  metadata.onBlockSaved = (saved: SyncedBlock) => {
    let count = 0;
    try {
      const activeEditor = currentEditor();
      for (const p of pageRef.current) {
        if (p.deletedAt || p.kind !== "page" || p.documentError || recordIdsRef.current.has(p.id) ||
            lockedPageIds.has(p.id) || restoring.current.has(p.id)) continue;
        if (activeEditor && editorId.current === p.id) {
          // Dispatch into the installed editor so subsequent keystrokes use the new content.
          const tr = activeEditor.state.tr;
          activeEditor.state.doc.descendants((node, pos) => {
            if (node.type.name !== "callout") return;
            const next = propagateSyncedBlockToDoc(node.toJSON() as Doc, saved);
            if (!next.updated) return;
            const start = tr.mapping.map(pos);
            tr.replaceWith(start, start + node.nodeSize, activeEditor.schema.nodeFromJSON(next.doc));
            return false;
          });
          if (tr.docChanged) { activeEditor.view.dispatch(tr); count++; }
        } else {
          const next = propagateSyncedBlockToDoc(p.doc, saved);
          if (next.updated) { update(p.id, { doc: next.doc }); count++; }
        }
      }
      setNotice(count ? `同期ブロック「${saved.name}」を ${count} ページへ反映しました` : `同期ブロック「${saved.name}」を保存しました`);
    } catch (error) { fail(error); }
  };
  function openLink() {
    const e = currentEditor();
    if (!e) return;
    syncEditorTextSelection(e);
    const href = e.isActive("link") ? String(e.getAttributes("link").href ?? "") : "";
    linkTarget.current = {
      id: activeRef.current,
      editor: e,
      selection: e.state.selection,
      doc: e.state.doc,
      href,
    };
    dialogOriginDocument.current = recordViewRef.current?.id ?? activeRef.current;
    setLinkHref(href);
    setQuery(parseDocumentLink(href)?.kind === "web" ? href : "");
    setResults([]);
    setDialog("link");
  }
  function openDocumentLink(href: string) {
    const link = parseDocumentLink(href);
    if (!link) return;
    if (link.kind === "page") {
      if (live.some((p) => p.id === link.id)) select(link.id);
      else setNotice("リンク先のページが見つかりません");
      return;
    }
    if (link.kind === "asset") {
      safe(async () => {
        if (webFiles) {
          await webFiles.downloadAttachment(link.url);
          setNotice("添付のダウンロードを開始しました");
          return;
        }
        const saved = await fileRequest<string | null>({
          type: "downloadAttachment",
          url: link.url,
        });
        if (saved) setNotice("添付を保存しました");
      });
      return;
    }
    safe(async () => {
      if (webFiles) webFiles.openExternal(link.url);
      else await fileRequest({ type: "openExternal", url: link.url });
    });
  }
  function handleDocumentLinkClick(e: React.MouseEvent<HTMLElement>) {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    if (
      documentLinkClickAction({
        href: a.href,
        inEditableEditor: !!a.closest('.folio-editor[contenteditable="true"]'),
        modifier: e.metaKey || e.ctrlKey,
      }) === "open"
    )
      openDocumentLink(a.href);
  }
  function restoreDialogFocus() {
    const target = linkTarget.current;
    linkTarget.current = null;
    if ((recordViewRef.current?.id ?? activeRef.current) !== dialogOriginDocument.current) {
      document
        .querySelector<HTMLElement>(recordViewRef.current
          ? '.r3-record-page input[aria-label="レコードのタイトル"]' : ".page-title")
        ?.focus({ preventScroll: true });
      return true;
    }
    if (target && currentEditor() === target.editor) {
      if (target.doc.eq(target.editor.state.doc))
        target.editor.view.dispatch(
          target.editor.state.tr.setSelection(
            target.selection.getBookmark().resolve(target.editor.state.doc),
          ),
        );
      target.editor.view.focus();
      return true;
    }
    return false;
  }
  function applyLink(href: string, text: string) {
    const target = linkTarget.current,
      e = currentEditor();
    if (
      !target ||
      !e ||
      e !== target.editor ||
      activeRef.current !== target.id ||
      !target.doc.eq(e.state.doc)
    ) {
      fail(
        "リンク対象のページまたは本文が変わりました。元のページで選択し直してください。",
      );
      setDialog(null);
      return;
    }
    e.view.dispatch(
      e.state.tr.setSelection(
        target.selection.getBookmark().resolve(e.state.doc),
      ),
    );
    if (!target.selection.empty)
      e.chain()
        .setLink({ href })
        .run();
    else if (target.href)
      e.chain()
        .extendMarkRange("link")
        .setLink({ href })
        .run();
    else
      e.chain()
        .insertContent({
          type: "text",
          text,
          marks: [{ type: "link", attrs: { href } }],
        })
        .run();
    setDialog(null);
  }
  function applyPageLink(p: Page) {
    applyLink("folio-page://" + p.id, p.title || "無題");
  }
  function applyWebLink(url: string) {
    applyLink(url, url);
  }
  function removeLink() {
    const target = linkTarget.current,
      e = currentEditor();
    if (
      !target ||
      !e ||
      e !== target.editor ||
      activeRef.current !== target.id ||
      !target.doc.eq(e.state.doc)
    ) {
      fail(
        "リンク対象のページまたは本文が変わりました。元のページで選択し直してください。",
      );
      setDialog(null);
      return;
    }
    e.view.dispatch(
      e.state.tr.setSelection(
        target.selection.getBookmark().resolve(e.state.doc),
      ),
    );
    e.chain().extendMarkRange("link").unsetLink().run();
    setDialog(null);
  }
  function stepFind(direction: 1 | -1 | 0, focusEditor: boolean) {
    const e = currentEditor();
    if (!e || !pageFind) return;
    const matches = findText(e.state.doc, pageFind);
    const next = direction === 0
      ? revealPageFindIndex(findIndex, matches.length)
      : stepPageFind(findIndex, matches.length, direction);
    setFindIndex(next);
    if (next < 0) {
      setFindHighlight(null, null);
      return;
    }
    const match = matches[next];
    if (focusEditor) {
      e.chain().focus().setTextSelection(match).scrollIntoView().run();
      setFindHighlight(null, null);
    } else {
      e.chain().setTextSelection(match).scrollIntoView().run();
      setFindHighlight(e.view, match);
    }
  }
  function closeFind() {
    setFindOpen(false);
    setFindHighlight(null, null);
    currentEditor()?.commands.focus();
  }
  function applyCustomIcon(id: string) {
    const icon = customPageIcon(iconDraft);
    if (!icon) {
      setNotice("絵文字を1文字入力してください");
      return;
    }
    update(id, { icon });
    setIconMenu(false);
    setIconDraft("");
  }
  const exportPage = (format: "md" | "html" | "json" | "pdf") =>
    safe(async () => {
      if (!page) return;
      if (page.documentError && format !== "json")
        throw new Error("本文を確認できません。「原本JSONを保存」から書き出してください。");
      const e = currentEditor();
      if (page.kind === "page" && format !== "json" && !e)
        throw new Error("本文を取得できないため書き出しを停止しました");
      if (webFiles && format === "md" && e) {
        await webFiles.exportDocument({ name: page.title, format, doc: e.getJSON() as Doc });
        setNotice("ダウンロードを開始しました");
        setMenu(false);
        return;
      }
      const content =
        format === "json"
          ? JSON.stringify(page, null, 2)
          : format === "md"
            ? exportMarkdown(page.title, e?.getMarkdown() ?? JSON.stringify(page.database, null, 2))
            : buildPrintReadyHtml(
                page.title,
                (webFiles && isAttachmentReference(page.cover) ? '<img alt="カバー" src="' + page.cover.replace(/&/g, "&amp;").replace(/"/g, "&quot;") + '">' : "") +
                (e?.getHTML() ??
                  "<pre>" +
                    JSON.stringify(page.database, null, 2)
                      .replace(/&/g, "&amp;")
                      .replace(/</g, "&lt;") +
                    "</pre>"),
              );
      if (webFiles) {
        await webFiles.exportDocument({ name: page.title, format, content });
        if (format !== "pdf") setNotice("ダウンロードを開始しました");
        setMenu(false);
        return;
      }
      const path = await fileRequest<string | null>({
        type: "export",
        name: page.title,
        format,
        content,
      });
      if (path) setNotice("書き出しました：" + path);
      setMenu(false);
    });
  const importPage = () =>
    safe(async () => {
      const file = webFiles ? await webFiles.importDocument() : await fileRequest<{
        name: string;
        format: string;
        content: string;
      } | null>({ type: "import" });
      if (!file) return;
      const imported = [".md", ".markdown"].includes(file.format)
        ? importMarkdown(file.name, file.content) : { title: file.name, body: file.content };
      if ([".md", ".markdown"].includes(file.format)) assertSupportedRichMarkdown(imported.body);
      else assertSupportedRichHTML(imported.body);
      const parser = new CoreEditor({
        extensions: extensions(),
        content: imported.body,
        contentType: [".md", ".markdown"].includes(file.format)
          ? "markdown"
          : "html",
      });
      const importedContent = freshPastedSlice(new Slice(parser.state.doc.content, 0, 0)).content;
      const doc = versionDocument(parser.state.doc.copy(importedContent).toJSON() as Doc);
      parser.destroy();
      assertImportedImages(doc, !!webFiles);
      if (!validDocument(doc)) throw new Error("未対応の本文・表を含むため取り込みを停止しました。元のファイルを保持しています。");
      await create(null, "page", imported.title, doc);
    });
  const importMarkdownBatch = (files: FileList | null) =>
    safe(async () => {
      if (!files || files.length === 0) return;
      let importedCount = 0;
      const failedNames: string[] = [];
      for (const file of Array.from(files)) {
        try {
          const input = webFiles ? await webFiles.readMarkdownFile(file) : {
            name: file.name.replace(/\.(md|markdown)$/i, "") || "無題",
            content: await file.text(),
          };
          const imported = importMarkdown(input.name, input.content);
          assertSupportedRichMarkdown(imported.body);
          const parser = new CoreEditor({
            extensions: extensions(),
            content: imported.body,
            contentType: "markdown",
          });
          const importedContent = freshPastedSlice(
            new Slice(parser.state.doc.content, 0, 0),
          ).content;
          const doc = versionDocument(
            parser.state.doc.copy(importedContent).toJSON() as Doc,
          );
          parser.destroy();
          assertImportedImages(doc, !!webFiles);
          if (!validDocument(doc)) {
            failedNames.push(file.name);
            continue;
          }
          await create(null, "page", imported.title, doc);
          importedCount++;
        } catch {
          failedNames.push(file.name);
        }
      }
      if (failedNames.length > 0) {
        setNotice(
          `${importedCount}件をインポートしました（${failedNames.length}件スキップ: ${failedNames.slice(0, 3).join(", ")}）`,
        );
      } else if (importedCount > 0) {
        setNotice(`${importedCount}件のMarkdownファイルをインポートしました`);
      }
    });
  async function attachDroppedFile(file: File) {
    const owner = currentEditor();
    const assertOwner = () => {
      if (!owner || currentEditor() !== owner) throw new Error("添付先のページが変わりました。");
    };
    assertOwner();
    if (webFiles) {
      const attached = await webFiles.attachFile(file);
      assertOwner();
      return attached;
    }
    const payload = await attachmentPayload(file);
    assertOwner();
    const attached = await fileRequest<AttachedFile>({type: "attachBytes", ...payload});
    assertOwner();
    return attached;
  }
  const attach = () =>
    safe(async () => {
      const e = currentEditor(),
        id = activeRef.current;
      if (!page || !e) return;
      const file = webFiles ? await webFiles.pickAttachment() : await fileRequest<{
        name: string;
        url: string;
        image: boolean;
      } | null>({ type: "attach" });
      if (!file) return;
      if (currentEditor() !== e || activeRef.current !== id)
        throw new Error(
          "添付の選択中にページが変わりました。元のページでやり直してください。",
        );
      if (file.image)
        e.chain().focus().setImage({ src: file.url, alt: file.name }).run();
      else
        e.chain()
          .focus()
          .insertContent({
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "📎 " + file.name,
                marks: [{ type: "link", attrs: { href: file.url } }],
              },
            ],
          })
          .run();
    });
  function clearPageDrag() {
    pageDragSource.current = null;
    setPageDrop(null);
  }
  function pageDropEvents(targetId: string | null) {
    const positionAt = (e: React.DragEvent<HTMLElement>): PageDropPosition => {
      if (targetId === null) return "inside";
      const { top, height } = e.currentTarget.getBoundingClientRect();
      return pageDropPosition(e.clientY, top, height);
    };
    return {
      onDragOver(e: React.DragEvent<HTMLElement>) {
        const id = pageDragSource.current;
        if (id === null || !e.dataTransfer.types.includes(pageDragType)) return;
        const position = positionAt(e);
        if (!pageTree.destination(id, targetId, position)) {
          e.dataTransfer.dropEffect = "none";
          setPageDrop(null);
          return;
        }
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setPageDrop((current) =>
          current?.targetId === targetId && current.position === position
            ? current
            : { targetId, position },
        );
      },
      onDragLeave(e: React.DragEvent<HTMLElement>) {
        if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
        setPageDrop((current) => current?.targetId === targetId ? null : current);
      },
      onDrop(e: React.DragEvent<HTMLElement>) {
        if (!e.dataTransfer.types.includes(pageDragType)) return;
        e.preventDefault();
        e.stopPropagation();
        const id = e.dataTransfer.getData(pageDragType);
        const source = pageDragSource.current;
        clearPageDrag();
        if (!id || id !== source) return;
        const position = positionAt(e);
        if (pageTree.destination(id, targetId, position)) safe(() => move(id, targetId, position));
      },
    };
  }
  const sidebarTreeFilter = useMemo(
    () => filterSidebarTree(live, sidebarFilter, pageTags),
    [live, sidebarFilter, pageTags],
  );
  const expandAllSidebar = useCallback(() => {
    const next = collectExpandableParentIds(live);
    setExpanded(next);
    saveSetting("expanded", JSON.stringify([...next]));
  }, [live]);
  const collapseAllSidebar = useCallback(() => {
    setExpanded(new Set());
    saveSetting("expanded", JSON.stringify([]));
  }, []);
  const copyPageAsMarkdown = useCallback(() => {
    if (!page) return;
    const e = currentEditor();
    const md = exportMarkdown(
      page.title,
      e?.getMarkdown() ?? JSON.stringify(page.database, null, 2),
    );
    void copyText(md).then(
      () => setNotice("Markdown をクリップボードにコピーしました"),
      () => setNotice("クリップボードへのコピーに失敗しました"),
    );
  }, [page]);
  function tree(parentId: string | null, depth = 0): React.ReactNode {
    return pageTree
      .children(parentId)
      .filter((p) => !sidebarTreeFilter.active || sidebarTreeFilter.visibleIds.has(p.id))
      .map((p) => {
        const has = pageTree.children(p.id).length > 0;
        const movable = pageTree.canMove(p.id);
        const isExpanded =
          expanded.has(p.id) ||
          (sidebarTreeFilter.active && sidebarTreeFilter.autoExpandIds.has(p.id));
        return (
          <div
            className="page-tree-node"
            data-depth={depth}
            key={p.id}
            data-drop-position={pageDrop?.targetId === p.id ? pageDrop.position : undefined}
          >
            <div
              className={
                "page-tree-row " +
                (p.id === activeId ? "active " : "") +
                (sidebarTreeFilter.matchedIds.has(p.id) ? "filter-match" : "")
              }
              draggable={movable}
              {...pageDropEvents(p.id)}
              onDragStart={(e) => {
                if (!movable) {
                  e.preventDefault();
                  return;
                }
                e.dataTransfer.setData(pageDragType, p.id);
                e.dataTransfer.effectAllowed = "move";
                pageDragSource.current = p.id;
                setPageDrop(null);
              }}
              onDragEnd={clearPageDrag}
            >
              <button
                className={"tree-toggle " + (!has ? "invisible" : "")}
                aria-label={p.title + " を展開"}
                aria-expanded={has ? isExpanded : undefined}
                onClick={() => {
                  const next = new Set(expanded);
                  if (next.has(p.id)) next.delete(p.id);
                  else next.add(p.id);
                  setExpanded(next);
                  saveSetting("expanded", JSON.stringify([...next]));
                }}
              >
                {isExpanded ? (
                  <ChevronDown size={13} />
                ) : (
                  <ChevronRight size={13} />
                )}
              </button>
              <button
                className="page-tree-label"
                title={p.title || "無題"}
                aria-current={p.id === activeId ? "page" : undefined}
                onClick={() => select(p.id)}
              >
                <span className="page-emoji">{p.icon}</span>
                <span className="page-tree-title">{p.title || "無題"}</span>
              </button>
              <button
                className="tree-add"
                disabled={recordDatabaseIdsRef.current.has(p.id)}
                aria-label={p.title + " に子ページを作成"}
                onClick={() => safe(() => create(p.id))}
              >
                <Plus size={13} />
              </button>
            </div>
            {isExpanded && (
              <div className="page-tree-children">{tree(p.id, depth + 1)}</div>
            )}
          </div>
        );
      });
  }
  const ancestors: Page[] = [];
  let parent = page?.parentId;
  const seen = new Set<string>();
  while (parent && !seen.has(parent)) {
    seen.add(parent);
    const p = pages.find((x) => x.id === parent);
    if (!p) break;
    ancestors.unshift(p);
    parent = p.parentId;
  }
  const backlinkTarget = recordView?.id ?? (inspector ? page?.id : undefined);
  const backlinks = useMemo(() => {
    if (!backlinkTarget) return [];
    const sources = new Map(pages.map(page => [page.id, page]));
    for (const view of sessions.current.views()) sources.set(view.page.id, view.page);
    for (const view of databases.current.views()) sources.set(view.page.id, view.page);
    return queryBacklinks([...sources.values()], backlinkTarget);
  }, [backlinkTarget, pages, sessionEpoch]);
  function focusBacklink() {
    const target = backlinkFocus.current;
    if (!target || editorId.current !== target.pageId || !editor.current) return;
    backlinkFocus.current = null;
    const instance = editor.current;
    requestAnimationFrame(() => {
      if (editor.current !== instance || instance.isDestroyed) return;
      let position: number | undefined;
      if (target.blockId) instance.state.doc.descendants((node, pos) => {
        if (node.attrs.id === target.blockId && position === undefined) position = pos + 1;
      });
      instance.commands.focus(position ?? "start", {scrollIntoView: true});
      if (target.blockId) document.querySelector(`[data-folio-block-id="${CSS.escape(target.blockId)}"]`)?.scrollIntoView({block: "center"});
    });
  }
  function navigateBacklink(pageId: string, blockId: string | null) {
    if (composition.current) return;
    backlinkFocus.current = {pageId, blockId};
    select(pageId);
    focusBacklink();
  }
  async function prepareWorkspaceBackup() {
    if (!metadata.available) throw backupLocalRefusal(metadata.error);
    if (composition.current || creatingCount.current || structuralOperation.current) throw backupLocalRefusal("入力や処理を完了してからバックアップしてください。");
    await ensureSaved();
    await recoveryBarrierRef.current();
    if (captureError.current || recoveryQueue.current?.getStatus().state !== "saved") throw backupLocalRefusal("復旧記録の保存を確認してからバックアップしてください。");
  }
  function assertOrderRepairReady() {
    assertNoFailed();
    if (composition.current || creatingCount.current || structuralOperation.current ||
        edits.current.size || pageOperations.current.size || pageCreation.current?.hasRetained())
      throw new Error("未保存の入力や処理を完了してから並び順を確認してください。");
  }
  function openOrderRepair() {
    safe(async () => {
      await ensureSaved();
      assertOrderRepairReady();
      setDialog(null);
      setOrderRepairOpen(true);
    });
  }
  function applyOrderRepair(sourceFingerprint: string) {
    return enqueue(() => sendPageOrderRepair(sourceFingerprint, async () => {
      assertOrderRepairReady();
      await recoveryBarrierRef.current();
      assertOrderRepairReady();
      if (captureError.current || recoveryQueue.current?.getStatus().state !== "saved")
        throw new Error("復旧用保存を確認してから修復してください。");
    }, (request) => api<PageOrderRepairResult>(request)));
  }
  const outlineHeadings = page?.documentError
    ? []
    : extractDocumentOutline(page?.doc);
  const recentPages = useMemo(
    () => resolveRecentPages(recentPageIds, live, page?.id ?? null),
    [recentPageIds, live, page?.id],
  );
  const isPageLocked = !!page && lockedPageIds.has(page.id);
  const filteredResults = useMemo(
    () =>
      dialog === "search"
        ? applySearchFilters(results, searchKind, searchSort)
        : results,
    [dialog, results, searchKind, searchSort],
  );
  const templates = PAGE_TEMPLATES;
  // Per-target detail rows for the save-state disclosure. Read-only: every row
  // mirrors the original Page/DB operation maps, session lanes, input drafts
  // and the recovery checkpoint status — no save, clear or send happens here.
  const saveStateRows = buildSaveStateRows({
    operations: pageOperations.current,
    storageFailures: pageStorageFailures.current,
    failedPageIds: edits.current.failed,
    recordPageIds: recordIds,
    // Classification uses every loaded database Page — deleted ones still
    // own retained operations and held inputs — while clean presence counts
    // live targets only.
    databasePageIds: new Set([
      ...recordDatabaseIdsRef.current,
      ...pages
        .filter((entry) => entry.kind === "database")
        .map((entry) => entry.id),
    ]),
    liveDatabaseCount: new Set([
      ...recordDatabaseIdsRef.current,
      ...pages
        .filter(
          (entry) => entry.kind === "database" && entry.deletedAt === null,
        )
        .map((entry) => entry.id),
    ]).size,
    pendingInputCount: edits.current.size,
    ordinaryPageCount: pages.filter((entry) => entry.kind === "page" && entry.deletedAt === null && !recordIds.has(entry.id)).length,
    restoringCount: restoring.current.size,
    recordLanes: sessions.current.views().map((view) => ({
      id: view.handle.pageId,
      label: view.record?.title || view.page.title || "レコード",
      state: view.state,
      error: view.error,
    })),
    creatingRecordCount: creatingRows.current.size,
    hasNumberDrafts: hasNumberDrafts(),
    databaseLanes: databases.current.views().map((view) => ({
      id: view.handle.pageId,
      label: view.page.title || "データベース",
      state: view.state,
      error: view.error,
    })),
    hasFilterDrafts: hasFilterDrafts(),
    structuralPending: !!structuralOperation.current,
    databaseCreation: databaseCreation.current && databaseCreation.current.state !== "rejected"
      ? {state: databaseCreation.current.state, error: databaseCreation.current.error}
      : undefined,
    pageCreations: pageCreation.current?.entries() ?? [],
    creatingPageCount: creatingCount.current,
    pendingRequests: pending,
    appError: error,
    recoveryState: recoveryStatus?.state,
    recoveryError: recoveryError || recoveryStatus?.error,
    pageTitle: (pageId) => pageRef.current.find((entry) => entry.id === pageId)?.title,
  });
  // Concise per-target chips on the closed summary: an inactive lane's anomaly
  // stays recognizable even after a successful ACK for another page cleared
  // the global error line. Fixed labels only — no raw error text.
  const saveStateAlertChips = saveStateAlerts(saveStateRows);
  if (startupRecovery) return <CrashRecoveryDialog read={startupRecovery} busy={recoveryBusy} error={recoveryError} onResume={() => void resumeCrashRecovery()} onCopy={() => void resumeCrashRecovery(true)} onRetryPageOperations={() => void resumeCrashRecovery(false, true)} />;
  if (!ready)
    return (
      <main className="loading">
        <div className="brand-mark">f</div>
        <h2>Folio</h2>
        <p>{error || "ワークスペースを開いています…"}</p>
        {error && (
          <button
            onClick={() =>
              safe(async () => {
                const path = await backup();
                if (webFiles) { setError("Web バックアップのダウンロードを開始しました"); return; }
                setError("診断用の原本コピー保存先: " + path + "（完全バックアップの復元には使えません）");
              })
            }
          >
            {webFiles ? "Web バックアップをダウンロード" : "診断用の原本コピーを保存"}
          </button>
        )}
      </main>
    );
  const webLink = dialog === "link" ? normalizeWebLink(query) : null;
  const paletteCommands: PaletteCommand[] = [
    {
      id: "new-page",
      label: "新しいページを作成",
      description: "空白ページを追加します",
      shortcut: "⌘N",
      keywords: ["new", "page", "create", "新規", "ページ", "作成"],
    },
    {
      id: "new-database",
      label: "新しいデータベースを作成",
      description: "表・ボード・カレンダー・ギャラリーで管理できるDBを作成します",
      keywords: ["new", "database", "db", "テーブル", "ボード", "データベース"],
    },
    {
      id: "toggle-theme",
      label: theme === "light" ? "ダークテーマに切り替え" : "ライトテーマに切り替え",
      description: "外観のライト / ダークを切り替えます",
      shortcut: "⌘⇧L",
      keywords: ["theme", "dark", "light", "ダーク", "ライト", "テーマ"],
    },
    {
      id: "toggle-sidebar",
      label: sidebar ? "サイドバーを隠す" : "サイドバーを表示",
      description: "左側のページツリーを表示 / 非表示にします",
      shortcut: "⌘\\",
      keywords: ["sidebar", "tree", "サイドバー", "ツリー"],
    },
    {
      id: "toggle-inspector",
      label: inspector ? "ページ情報を閉じる" : "ページ情報を表示",
      description: "文字数・アウトライン・バックリンクを確認します",
      keywords: ["inspector", "outline", "backlinks", "情報", "アウトライン", "文字数"],
      disabled: !page,
    },
    {
      id: "open-templates",
      label: "テンプレートから作成",
      description: "会議ノート・日次ログなどのテンプレートを選びます",
      keywords: ["template", "templates", "テンプレート"],
    },
    {
      id: "open-history",
      label: "変更履歴を見る",
      description: "現在のページの過去の版を確認・復元します",
      keywords: ["history", "version", "履歴", "バージョン"],
      disabled: !page || recordIds.has(page.id) || !!page.documentError,
    },
    {
      id: "open-trash",
      label: "ゴミ箱を開く",
      description: "削除したページの復元または完全削除を行います",
      keywords: ["trash", "delete", "restore", "ゴミ箱", "復元"],
    },
    {
      id: "import-page",
      label: "Markdown / HTML をインポート",
      description: "外部ファイルから新しいページを作成します",
      keywords: ["import", "markdown", "html", "インポート", "取り込み"],
    },
    {
      id: "import-markdown-batch",
      label: "Markdown を複数ファイル一括インポート",
      description: "複数の .md ファイルからまとめてページを作成します",
      keywords: ["import", "batch", "bulk", "markdown", "obsidian", "notion", "一括", "複数", "移行"],
    },
    {
      id: "open-backup",
      label: "バックアップと復元を開く",
      description: "ワークスペースの完全バックアップ作成・復元を行います",
      keywords: ["backup", "restore", "バックアップ", "復元"],
    },
    {
      id: "open-shortcuts",
      label: "キーボードショートカット一覧",
      description: "操作ショートカットとMarkdown記法を確認します",
      shortcut: "⌘/",
      keywords: ["shortcut", "shortcuts", "keyboard", "help", "ショートカット", "ヘルプ"],
    },
    {
      id: "toggle-focus",
      label: readingPrefs.focusMode ? "集中モードを終了" : "集中モードに切り替え",
      description: "サイドバーとインスペクタを隠して執筆に集中します",
      shortcut: "⌘⇧F",
      keywords: ["focus", "zen", "distraction", "集中", "執筆", "禅"],
    },
    {
      id: "toggle-small-text",
      label: readingPrefs.smallText ? "文字サイズを標準に戻す" : "小さい文字に切り替え",
      description: "本文の文字サイズを切り替えます",
      keywords: ["font", "small", "text", "size", "小さい文字", "文字サイズ"],
    },
    {
      id: "cycle-font",
      label: "書体を切り替え（サンセリフ / セリフ / 等幅）",
      description: `現在: ${readingPrefs.font === "serif" ? "セリフ" : readingPrefs.font === "mono" ? "等幅" : "サンセリフ"}`,
      keywords: ["font", "serif", "sans", "mono", "typography", "フォント", "書体", "明朝", "等幅"],
    },
    {
      id: "toggle-lock",
      label: isPageLocked ? "このページのロックを解除" : "このページをロック（誤編集防止）",
      description: "重要な仕様書や手順書を読み取り専用にして保護します",
      keywords: ["lock", "unlock", "readonly", "protect", "ロック", "保護", "読み取り専用"],
      disabled: !page,
    },
    {
      id: "toggle-cover",
      label: page && pageCovers[page.id] ? "ページカバーを削除" : "グラデーションカバーを追加",
      description: "ページ上部にNotion風のカバーバナーを表示します",
      keywords: ["cover", "banner", "gradient", "カバー", "バナー", "装飾"],
      disabled: !page || isPageLocked,
    },
    {
      id: "duplicate-page",
      label: "現在のページを複製",
      description: "開いているページのコピーを作成します",
      keywords: ["duplicate", "copy", "clone", "複製", "コピー"],
      disabled: !page || recordIds.has(page.id) || !!page.documentError,
    },
    {
      id: "copy-markdown",
      label: "このページを Markdown としてコピー",
      description: "現在のページ内容をクリップボードへコピーします",
      keywords: ["copy", "markdown", "clipboard", "コピー", "マークダウン"],
      disabled: !page || !!page.documentError,
    },
    {
      id: "toggle-favorite",
      label: page?.favorite ? "お気に入りから外す" : "お気に入りに追加",
      description: "サイドバー上部にピン留めします",
      keywords: ["favorite", "star", "pin", "お気に入り", "スター", "ピン"],
      disabled: !page,
    },
    {
      id: "expand-all-tree",
      label: "サイドバーのツリーをすべて展開",
      description: "すべての階層ページを展開表示します",
      keywords: ["expand", "tree", "sidebar", "展開", "すべて開く"],
    },
    {
      id: "collapse-all-tree",
      label: "サイドバーのツリーをすべて折りたたむ",
      description: "ネストした階層ページをまとめて閉じます",
      keywords: ["collapse", "tree", "sidebar", "折りたたむ", "すべて閉じる"],
    },
    {
      id: "cycle-writing-goal",
      label:
        page && writingGoals[page.id]
          ? `執筆目標を切り替え（現在 ${writingGoals[page.id].toLocaleString()}文字）`
          : "このページの執筆文字数目標を設定",
      description: "500 / 1,000 / 2,000 / 3,000 / 5,000文字の目標バーを切り替えます",
      keywords: ["goal", "target", "word", "char", "count", "目標", "文字数", "執筆"],
      disabled: !page || page.kind !== "page",
    },
    {
      id: "open-insights",
      label: "ワークスペース統計・インサイトを開く",
      description: "総ページ数・総文字数・人気タグ・最近の更新を一覧表示します",
      keywords: ["insights", "analytics", "stats", "dashboard", "tags", "統計", "インサイト", "タグ"],
    },
    {
      id: "open-daily-note",
      label: `今日のデイリーノートを開く（${dailyNoteTitle()}）`,
      description: "今日の日記・タスクページを開き、未作成なら自動生成します",
      keywords: ["daily", "journal", "today", "note", "デイリー", "日記", "今日"],
    },
  ];
  const matchedPaletteCommands = dialog === "search" ? filterPaletteCommands(paletteCommands, query) : [];
  const runPaletteCommand = (commandId: string) => {
    setDialog(null);
    if (commandId === "new-page") void safe(() => create());
    else if (commandId === "new-database") openNewDatabase();
    else if (commandId === "toggle-theme") toggleTheme();
    else if (commandId === "toggle-sidebar") setSidebar((v) => !v);
    else if (commandId === "toggle-inspector") setInspector((v) => !v);
    else if (commandId === "open-templates") setDialog("templates");
    else if (commandId === "open-history") openHistory();
    else if (commandId === "open-trash") setDialog("trash");
    else if (commandId === "import-page") void importPage();
    else if (commandId === "import-markdown-batch") batchMdInputRef.current?.click();
    else if (commandId === "open-backup") setBackupOpen(true);
    else if (commandId === "open-shortcuts") setDialog("shortcuts");
    else if (commandId === "toggle-focus")
      updateReadingPrefs({ focusMode: !readingPrefs.focusMode });
    else if (commandId === "toggle-small-text")
      updateReadingPrefs({ smallText: !readingPrefs.smallText });
    else if (commandId === "cycle-font") {
      const order: PageFontStyle[] = ["sans", "serif", "mono"];
      const next = order[(order.indexOf(readingPrefs.font) + 1) % order.length];
      updateReadingPrefs({ font: next });
    } else if (commandId === "toggle-lock" && page) {
      togglePageLock(page.id);
    } else if (commandId === "toggle-cover" && page && !isPageLocked && metadata.available) {
      setPageCoverPreset(page.id, pageCovers[page.id] ? null : "aurora");
    } else if (commandId === "duplicate-page") {
      duplicate();
    } else if (commandId === "copy-markdown") {
      copyPageAsMarkdown();
    } else if (commandId === "toggle-favorite" && page) {
      update(page.id, { favorite: !page.favorite });
    } else if (commandId === "expand-all-tree") {
      expandAllSidebar();
    } else if (commandId === "collapse-all-tree") {
      collapseAllSidebar();
    } else if (commandId === "cycle-writing-goal" && page) {
      const current = writingGoals[page.id];
      const idx = current ? WRITING_GOAL_PRESETS.indexOf(current as (typeof WRITING_GOAL_PRESETS)[number]) : -1;
      const next = idx === -1 ? WRITING_GOAL_PRESETS[1] : idx + 1 < WRITING_GOAL_PRESETS.length ? WRITING_GOAL_PRESETS[idx + 1] : null;
      setPageWritingGoal(page.id, next);
      setNotice(next ? `執筆目標を ${next.toLocaleString()} 文字に設定しました` : "執筆目標を解除しました");
    } else if (commandId === "open-insights") {
      setInsightsOpen(true);
    } else if (commandId === "open-daily-note") {
      openDailyNote();
    }
  };
  const findEditor = findOpen && pageFind ? currentEditor() : null;
  const findTotal = findEditor ? findText(findEditor.state.doc, pageFind).length : 0;
  const findBar = (
    <PageFindBar
      query={pageFind}
      label={pageFindLabel(findTotal, findIndex)}
      onQueryChange={setPageFind}
      onStep={(direction) => stepFind(direction, false)}
      onShow={() => stepFind(0, true)}
      onClose={closeFind}
      isComposing={() => composition.current}
      canReplace={!isPageLocked}
      onReplaceOne={(replacement) => {
        const res = replaceOneInEditor(currentEditor(), pageFind, replacement, findIndex);
        if (res.replaced) setNotice(`1件置換しました（残り ${res.remaining} 件）`);
      }}
      onReplaceAll={(replacement) => {
        const res = replaceAllInEditor(currentEditor(), pageFind, replacement);
        if (res.replaced) setNotice(`${res.replaced}件をすべて置換しました`);
      }}
    />
  );
  return (
    <div
      className={
        "app-shell" +
        (readingPrefs.focusMode ? " is-focus-mode" : "") +
        (readingPrefs.smallText ? " is-small-text" : "")
      }
      data-page-font={readingPrefs.font}
      inert={sharedOpen || workspaceBusy}
    >
      {sharedOpen&&createPortal(<Suspense fallback={null}><SharedWorkbench privatePages={pages.filter(page=>page.deletedAt===null).map(page=>({id:page.id,title:page.title,kind:recordDatabaseIdsRef.current.has(page.id)?"database" as const:recordIds.has(page.id)?"record" as const:"page" as const}))} api={appApi.shared} onClose={()=>setSharedOpen(false)} /></Suspense>,document.body)}
      <div className="r6-recovery-status" role="status" data-recovery-state={recoveryError ? "error" : recoveryStatus?.state ?? "saved"}>
        {recoveryError || recoveryStatus?.state === "error" ? <><span>復旧用保存に失敗: {recoveryError || recoveryStatus?.error}</span><span>画面内に未保存入力を保持しています。新しい保存は確認できていません。入力の確認・救出を行ってください。</span></> :
          recoveryStatus?.state === "saving" ? "復旧用保存中" : "復旧用保存済み"}
      </div>
      <input
        ref={batchMdInputRef}
        type="file"
        accept=".md,.markdown,text/markdown"
        multiple
        hidden
        onChange={(event) => {
          const files = event.target.files;
          void importMarkdownBatch(files);
          event.target.value = "";
        }}
      />
      {sidebar && !readingPrefs.focusMode && (
        <aside className="sidebar" aria-label="サイドバー">
          <div className="mac-drag" />
          <div className="workspace">
            <div className="brand-mark">f</div>
            <span>
              My workspace<small>自分だけの、考える場所</small>
            </span>
            <ChevronDown size={14} />
          </div>
          <nav className="sidebar-nav" aria-label="ワークスペース操作">
            {experimentalSharedUi && <button onClick={()=>setSharedOpen(true)}>共有ワークスペース</button>}
            <button onClick={openSearch}>
              <Search size={17} />
              <span>検索</span>
              <kbd>⌘ K</kbd>
            </button>
            <button onClick={() => safe(() => create())}>
              <Plus size={17} />
              <span>新しいページ</span>
              <kbd>⌘ N</kbd>
            </button>
            <button onClick={openNewDatabase}>
              <DatabaseIcon size={17} /><span>新しいデータベース</span>
            </button>
            <button onClick={openDailyNote}>
              <span>📅</span><span>今日のデイリーノート</span>
            </button>
          </nav>
          <div className="sidebar-filter-box">
            <Search size={13} className="sidebar-filter-icon" />
            <input
              type="search"
              className="sidebar-filter-input"
              value={sidebarFilter}
              onChange={(e) => setSidebarFilter(e.target.value)}
              placeholder="ページを絞り込み…"
              aria-label="サイドバーのページを絞り込み"
            />
            {sidebarFilter && (
              <button
                type="button"
                className="sidebar-filter-clear"
                onClick={() => setSidebarFilter("")}
                aria-label="絞り込みをクリア"
              >
                ×
              </button>
            )}
          </div>
          <div className="sidebar-scroll">
            {live.some((p) => p.favorite) && (
              <div className="sidebar-section">
                <div className="section-label">
                  <span>お気に入り</span>
                </div>
                <div className="favorites">
                  {live
                    .filter((p) => p.favorite)
                    .map((p) => (
                      <button
                        key={p.id}
                        className="favorite-row"
                        title={p.title || "無題"}
                        aria-current={p.id === activeId ? "page" : undefined}
                        onClick={() => select(p.id)}
                      >
                        <span className="page-emoji">{p.icon}</span>
                        <span className="page-tree-title">
                          {p.title || "無題"}
                        </span>
                      </button>
                    ))}
                </div>
              </div>
            )}
            <div className="sidebar-section">
              <div className="section-label">
                <span>プライベート</span>
                <span className="section-meta">
                  <span className="section-count">
                    {sidebarTreeFilter.active
                      ? `${sidebarTreeFilter.matchedIds.size}/${live.length}`
                      : live.length}
                  </span>
                  <button
                    type="button"
                    title="すべて展開"
                    aria-label="ツリーをすべて展開"
                    onClick={expandAllSidebar}
                  >
                    +
                  </button>
                  <button
                    type="button"
                    title="すべて折りたたむ"
                    aria-label="ツリーをすべて折りたたむ"
                    onClick={collapseAllSidebar}
                  >
                    −
                  </button>
                  <button
                    aria-label="ページを追加"
                    onClick={() => safe(() => create())}
                  >
                    <Plus size={14} />
                  </button>
                </span>
              </div>
              {live.length ? (
                <div className="page-tree">{tree(null)}</div>
              ) : (
                <p className="sidebar-empty">
                  ページがまだありません。⌘N で作りはじめましょう。
                </p>
              )}
              <button
                className="new-root"
                {...pageDropEvents(null)}
                data-drop-position={pageDrop?.targetId === null ? pageDrop.position : undefined}
                onClick={() => safe(() => create())}
              >
                <Plus size={15} />
                ページを追加
              </button>
            </div>
          </div>
          <div className="sidebar-footer">
            <div className="sidebar-footer-actions">
              <button
                title="ページテンプレートから作成"
                onClick={() => setDialog("templates")}
              >
                <BookOpen size={16} />
                テンプレート
              </button>
              <button title="Markdown / HTML を読み込む" onClick={importPage}>
                <Upload size={16} />
                インポート
              </button>
              <button
                title="削除したページを復元"
                onClick={() => setDialog("trash")}
              >
                <Trash2 size={16} />
                ゴミ箱{" "}
                <small>{pages.filter((p) => p.deletedAt).length || ""}</small>
              </button>
            </div>
            <div className="sidebar-bottom">
              <span>
                <i aria-hidden="true" />
                ローカルワークスペース
              </span>
              <button
                aria-label="テーマを切り替え"
                aria-pressed={theme === "dark"}
                title="⌘⇧L"
                onClick={toggleTheme}
              >
                {theme === "light" ? <Moon size={16} /> : <Sun size={16} />}
              </button>
            </div>
          </div>
        </aside>
      )}
      <main className="main-pane">
        <PageTabsBar
          tabs={openTabs
            .map((id) => live.find((p) => p.id === id))
            .filter((p): p is Page => !!p)
            .map((p) => ({ id: p.id, title: p.title, icon: p.icon }))}
          activeId={activeId}
          onSelect={(id) => select(id)}
          onClose={handleCloseTab}
          onReorder={handleReorderTab}
          onNewPage={() => void safe(() => create())}
        />
        <header className="topbar">
          <div className="topbar-group topbar-nav">
            <button
              aria-label="サイドバーを切り替え"
              aria-pressed={sidebar}
              title="サイドバー (⌘\\)"
              onClick={() => setSidebar((v) => !v)}
            >
              <PanelLeft size={17} />
            </button>
            <span className="topbar-divider" aria-hidden="true" />
            <button
              aria-label="前のページ"
              title="前のページ (⌘[)"
              onClick={() => back(-1)}
              disabled={historyIndex.current <= 0}
            >
              <ArrowLeft size={16} />
            </button>
            <button
              aria-label="次のページ"
              title="次のページ (⌘])"
              onClick={() => back(1)}
              disabled={historyIndex.current >= history.current.length - 1}
            >
              <ArrowRight size={16} />
            </button>
          </div>
          <nav className="breadcrumbs" aria-label="ページの階層">
            {ancestors.map((p) => (
              <span className="crumb" key={p.id}>
                <button title={p.title} onClick={() => select(p.id)}>
                  {p.icon} {p.title}
                </button>
                <span className="crumb-separator" aria-hidden="true">
                  /
                </span>
              </span>
            ))}
            <span className="crumb crumb-current" aria-current="page">
              {page?.icon} {page?.title || "ワークスペース"}
            </span>
          </nav>
          <div className="spacer" />
          <div className="topbar-group topbar-shell-tools">
            <details className="save-state-menu" onKeyDown={closeDetailsOnEscape}>
              <summary className="save-state-menu-summary">
                <span
                  className={"save-state " + (error ? "error" : "")}
                  data-state={error ? "error" : pending || edits.current.size || sessions.current.hasUnsaved() || hasNumberDrafts() || hasDatabasePending() || recoveryStatus?.state !== "saved" || recoveryError ? "pending" : "saved"}
                  aria-live="polite"
                >
                  {error ? (
                    "保存エラー"
                  ) : pending || edits.current.size || sessions.current.hasUnsaved() || hasNumberDrafts() || hasDatabasePending() || recoveryStatus?.state !== "saved" || recoveryError ? (
                    "保存中…"
                  ) : (
                    <>
                      <Check size={12} />
                      保存済み
                    </>
                  )}
                </span>
                {saveStateAlertChips.map((alert) => (
                  <span
                    key={`${alert.target}:${alert.state}`}
                    className="save-state-alert"
                    data-target={alert.target}
                    data-state={alert.state}
                  >
                    {alert.target} {saveStateAlertLabels[alert.state] ?? alert.state}
                    {alert.count > 1 ? ` ×${alert.count}` : ""}
                  </span>
                ))}
              </summary>
              <SaveStateDetails rows={saveStateRows} />
            </details>
            <WorkspaceTools
              storage={appApi.storage}
              webBackup={webFiles && <button onClick={() => setBackupOpen(true)}>Web バックアップと復元</button>}
              maintenance={host.maintenance}
              markdownExport={<button onClick={() => safe(async () => {
                await ensureSaved();
                if (webFiles) {
                  await webFiles.exportWorkspaceMarkdown();
                  setNotice("ダウンロードを開始しました");
                  return;
                }
                const path = await appApi.original.exportWorkspaceMarkdown();
                if (path) setNotice("書き出し先 " + path);
              })}>Markdown一括書き出し</button>}
              onRepairOrder={openOrderRepair}
              conflictRecovery={conflictRecoveryPort && (
                <details className="conflict-recovery-details" onKeyDown={closeDetailsOnEscape}>
                  <summary>保全した競合データを取り出す</summary>
                  <WorkspaceConflictRecoveryPanel port={conflictRecoveryPort} />
                </details>
              )}
            />
          </div>
          <div
            className="topbar-group topbar-actions"
            inert={creatingPage || !!recordView || undefined}
          >
            {experimentalSharedUi && <>
              {!webFiles && <><WorkspaceSyncIndicator startupMessage={syncMessage} inputReady={syncDecisionInputReady} sync={appApi.sync} conflict={appApi.conflict} capabilities={appApi.capabilities} />
              <SyncManagementButton sync={appApi.sync} /></>}
            </>}
            {page && (
              <button
                aria-label="お気に入り"
                aria-pressed={!!page.favorite}
                title="お気に入りに追加"
                className={page.favorite ? "starred" : ""}
                disabled={recordIds.has(page.id) || !!page.documentError || (recordDatabaseIdsRef.current.has(page.id) && !activeDatabase)}
                onClick={() => update(page.id, { favorite: !page.favorite })}
              >
                <Star
                  size={17}
                  fill={page.favorite ? "currentColor" : "none"}
                />
              </button>
            )}
            <button
              aria-label="ページ情報"
              aria-pressed={inspector}
              title={
                countOpenComments(pageComments, page?.id) > 0
                  ? `ページ情報（未解決コメント ${countOpenComments(pageComments, page?.id)} 件）`
                  : "ページ情報"
              }
              onClick={() => setInspector((v) => !v)}
            >
              <PanelRight size={17} />
            </button>
            <div className="menu-anchor">
              <button
                aria-label="ページメニュー"
                aria-expanded={menu}
                title="ページメニュー"
                onClick={() => { setIconMenu(false); setMenu((v) => !v); }}
              >
                <MoreHorizontal size={20} />
              </button>
              {menu && page && (
                <div className="dropdown">
                  <div className="menu-section-label">ページ</div>
                  <button onClick={duplicate} disabled={recordIds.has(page.id) || !!page.documentError}>
                    <Copy size={15} />
                    複製
                  </button>
                  <button
                    disabled={!pageTree.canMove(page.id)}
                    onClick={() => {
                      setDialog("move");
                      setMenu(false);
                    }}
                  >
                    <FolderInput size={15} />
                    移動する
                  </button>
                  <button disabled={recordIds.has(page.id) || recordDatabaseIdsRef.current.has(page.id)} onClick={() => safe(() => create(page.id))}>
                    <Plus size={15} />
                    子ページを追加
                  </button>
                  <button onClick={openHistory} disabled={recordIds.has(page.id) || !!page.documentError}>
                    <History size={15} />
                    変更履歴
                  </button>
                  <hr />
                  <div className="menu-section-label">表示</div>
                  <div className="menu-page-layout">
                    <PageLayoutControl value={effectivePageWidth(activeDatabase?.page ?? page)} disabled={!!page.documentError || restoringIds.has(page.id)} onChange={(width) => {if (!composition.current) update(page.id, {width});}} />
                    <ReadingPrefsMenu
                      prefs={readingPrefs}
                      onChange={updateReadingPrefs}
                      onCloseMenu={() => setMenu(false)}
                    />
                    <div className="reading-prefs-group">
                      <button
                        type="button"
                        aria-pressed={isPageLocked}
                        onClick={() => {
                          togglePageLock(page.id);
                          setMenu(false);
                        }}
                      >
                        ページロック {isPageLocked ? "ON（解除）" : "OFF"}
                      </button>
                      <button
                        type="button"
                        disabled={isPageLocked || !metadata.available}
                        onClick={() => {
                          setPageCoverPreset(
                            page.id,
                            pageCovers[page.id] ? null : "aurora",
                          );
                          setMenu(false);
                        }}
                      >
                        {pageCovers[page.id]
                          ? "グラデーションカバーを削除"
                          : "グラデーションカバーを追加"}
                      </button>
                    </div>
                  </div>
                  <hr />
                  <div className="menu-section-label">書き出し・復旧</div>
                  {!webFiles && <button
                    onClick={() =>
                      safe(() =>
                        mutate(async () => {
                          const copies = await fileRequest<Page[] | null>({
                            type: "recover",
                          });
                          if (copies?.length) {
                            await refresh();
                            select(copies[0].id);
                            setNotice(
                              "退避内容を新しいページとして復旧しました。元のページも保持しています。",
                            );
                          }
                        }),
                      )
                    }
                  >
                    退避JSONから復旧
                  </button>}
                  <button onClick={() => exportPage("md")}>
                    <Download size={15} />
                    Markdownを書き出す
                  </button>
                  <button onClick={() => exportPage("html")}>
                    <Download size={15} />
                    HTMLを書き出す
                  </button>
                  <button onClick={() => exportPage("pdf")} disabled={!!page.documentError}>
                    <Download size={15} />
                    {webFiles ? "印刷／PDFとして保存" : "PDFを書き出す"}
                  </button>
                  <button onClick={() => exportPage("json")}>
                    <Download size={15} />
                    JSONを書き出す
                  </button>
                  <button onClick={() => {if (!composition.current) {setMenu(false); setBackupOpen(true);}}}>
                    <Copy size={15} />バックアップと復元
                  </button>
                  <hr />
                  <button className="danger" onClick={trash} disabled={recordIds.has(page.id) || !!page.documentError}>
                    <Trash2 size={15} />
                    ゴミ箱に移動
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>
        {error && (
          <div className="error-banner" role="alert">
            {error}
            {edits.current.size ? (
              <div>
                {pageOperations.current.size > 0 ? <>
                  <span>入力を保持しています。保存結果を照会しても、変更は再送されません。</span>
                  <button onClick={() => safe(resolvePageSaves)}>保存結果を確認</button>
                </> : <span>保存の競合を安全に再試行できません。未保存の変更を記録してから内容を確認してください。</span>}
                <button
                  onClick={() =>
                    safe(async () => {
                      // IME text may not yet have reached the pending queue.
                      if (composition.current)
                        throw new Error("文字の変換を確定してから未保存の変更を記録してください。変更は保持しています。");
                      // Capture synchronously. Saving the journal never ACKs or
                      // discards any edit, including input made during the dialog.
                      const journal = capturePendingJournal(edits.current);
                      const content = serializePendingJournal(journal);
                      pendingRef.current++;
                      setPending(pendingRef.current);
                      try {
                        const started = webFiles ? (webFiles.downloadPendingJournal(content), true) :
                          await fileRequest<string | null>({ type: "exportPendingJournal", content });
                        if (started) {
                          const later = edits.current.sequence !== journal.capturedThrough;
                          setNotice(
                            "記録開始時点の未保存変更を保存しました。添付・履歴は含まれず、自動復元はできません。" +
                            (later ? "記録開始後の入力は含まれていません。" : "") +
                            "この記録の作成では未保存の変更を消去していません。",
                          );
                        }
                      } finally {
                        pendingRef.current--;
                        setPending(pendingRef.current);
                      }
                    })
                  }
                >
                  未保存の変更を別ファイルに記録
                </button>
                {!webFiles && <button
                  onClick={() =>
                    safe(async () => {
                      await enqueue(async () => {
                        if (pageOperations.current.size || sessions.current.hasUnsaved() || hasNumberDrafts() || hasDatabasePending())
                          throw new Error("保存結果不明または未保存レコードがあります。結果を確認するまで退避・再読込できません。");
                        const through = edits.current.sequence;
                        const recoverySelection = selectionVersion.current;
                        const recoveryEditor = currentEditor();
                        if (composition.current)
                          throw new Error("文字の変換を確定してから退避してください。未保存変更を保持しています。");
                        // Re-read authoritative membership before writing a
                        // Page-only recovery file. A newly created v4 database
                        // may not yet be present in the last rendered snapshot.
                        // If load fails, leave every pending entry untouched.
                        const membershipEpoch = refreshEpoch.current;
                        const membership = await appApi.workspace.load();
                        if (membershipEpoch !== refreshEpoch.current)
                          throw new Error("所属の確認中に表示が変わりました。未保存変更を保持しています。");
                        if ((recordIdsRef.current.size || recordDatabaseIdsRef.current.size) &&
                            (!membership.records || !membership.recordDatabaseIds))
                          throw new Error("レコードの所属を確認できません。未保存変更を保持しています。");
                        refreshEpoch.current++;
                        recordIdsRef.current = new Set([
                          ...recordIdsRef.current,
                          ...(membership.records ?? []).map((record) => record.pageId),
                        ]);
                        recordDatabaseIdsRef.current = new Set([
                          ...recordDatabaseIdsRef.current,
                          ...(membership.recordDatabaseIds ?? []),
                        ]);
                        setRecordIds(recordIdsRef.current);
                        if (
                          edits.current
                            .snapshotValues()
                            .some((entry) => entry.seq <= through) ||
                          edits.current
                            .snapshotSettings()
                            .some((entry) => entry.seq <= through) ||
                          edits.current
                            .snapshot()
                            .some(
                              (entry) =>
                                entry.seq <= through &&
                                (recordIdsRef.current.has(entry.id) ||
                                  recordDatabaseIdsRef.current.has(entry.id)),
                            )
                        )
                          throw new Error(
                            "レコードとそのデータベースの退避には所属・値・添付を含む新しい復旧形式が必要です。未保存変更を保持しています。",
                          );
                        const content = recoveryContent(
                          pageRef.current,
                          edits.current.snapshot(),
                        );
                        const path = await fileRequest<string | null>({
                          type: "exportRecovery",
                          content,
                        });
                        if (!path) return;
                        // Do not discard pending edits if the post-write reload fails.
                        const persisted = await appApi.workspace.load();
                        if (selectionVersion.current !== recoverySelection ||
                            refreshEpoch.current !== membershipEpoch + 1 ||
                            currentEditor() !== recoveryEditor || composition.current ||
                            edits.current.sequence !== through)
                          throw new Error("退避後に表示や入力が変わりました。ファイルは保存されていますが未保存変更は保持しています。");
                        edits.current.discardThrough(through);
                        pageSessions.current.clear();
                        // The verified legacy export has taken ownership of these
                        // inputs. Retire the crash checkpoint before a restart.
                        await recoveryBarrierRef.current();
                        const state = {
                          ...persisted,
                          pages: edits.current.merge(persisted.pages),
                        };
                        commit(state.pages);
                        const current = state.pages.find(
                          (p) => p.id === activeRef.current,
                        );
                        if (current && !current.documentError)
                          currentEditor()?.commands.setContent(current.doc, {
                            emitUpdate: false,
                          });
                        setError("");
                        setNotice(
                          "未保存の内容をJSONに退避し、保存済みデータを読み直しました",
                        );
                      });
                    })
                  }
                >
                  退避して再読込
                </button>}
              </div>
            ) : (
              <button onClick={() => setError("")}>閉じる</button>
            )}
          </div>
        )}
        {metadata.error && <div className="r5-database-operation" role="alert">
          {metadata.available ? <>
            <span>ワークスペース設定を保存できません。入力は保持しています。{metadata.error}</span>
            <button onClick={() => void metadata.retry()}>設定の保存を再試行</button>
          </> : <>
            <span>{metadata.error}</span>
            <button onClick={() => safe(async () => { await refresh(); })}>設定の読込を再試行</button>
          </>}
        </div>}
        {databaseCreation.current?.state === "unknown" && !newDatabaseOpen && <div className="r5-database-operation" role="status">
          <span>{databaseCreation.current.error ?? "データベースの作成結果を確認できません。"} 名前と操作を画面内に保持しています。新しい保存は確認できていません。</span>
          <button disabled={databaseCreating.current} onClick={() => void resolveDatabaseCreation()}>作成結果を確認</button>
        </div>}
        {pageCreationUnknown() && <div className="r5-database-operation" role="status">
          <span>{pageCreationUnknown()!.message} ページの内容と操作を保持しています。</span>
          <button onClick={() => resolvePageCreation()}>作成結果を確認</button>
          <button onClick={() => resolvePageCreation(true)}>同じ操作で再試行</button>
        </div>}
        {pageCreationRejected() && <div className="r5-database-operation" role="status">
          <span>{pageCreationRejected()!.message} 入力は保持しています。</span>
          <button onClick={() => safe(preserveRejectedPageCreation)}>入力を別ページに保存</button>
        </div>}
        {pageCreation.current?.firstUncheckpointed() && <div className="r5-database-operation" role="status">
          <span>{pageCreation.current.firstUncheckpointed()!.message}</span>
          {latchedRecoveryError()
            ? <span>ページ作成は未送信です。復旧用保存の結果を確認できないため、入力を保持して再送を停止しました。</span>
            : <button onClick={retryUncheckpointedPageCreation}>ページ作成を再試行</button>}
        </div>}
        <div className="document-layout" style={{ position: "relative" }}>
          <div
            className="document-scroll"
            inert={recordView?.mode === "full" || undefined}
            onClick={handleDocumentLinkClick}
          >
            {creatingPage && <p role="status">ページを作成中です…</p>}
            {page ? (
              <ErrorBoundary key={page.id} backup={backup} webBackup={!!webFiles}>
              <article
                className={
                  "document " + (effectivePageWidth(activeDatabase?.page ?? page) === "wide" ? "wide" : "")
                }
                key={page.id}
                hidden={creatingPage}
                inert={restoringIds.has(page.id) || undefined}
                data-kind={page.kind}
                data-page-width={effectivePageWidth(activeDatabase?.page ?? page)}
                data-document-error={page.documentError ? "true" : undefined}
              >
                {pageCovers[page.id] && (
                  <PageCoverBar
                    coverId={pageCovers[page.id]}
                    locked={isPageLocked}
                    onSelectCover={(coverId) => setPageCoverPreset(page.id, coverId)}
                    onRemoveCover={() => setPageCoverPreset(page.id, null)}
                  />
                )}
                {isPageLocked && (
                  <div className="page-lock-banner" role="status">
                    <span>🔒 このページはロックされています（誤編集防止中）</span>
                    <button
                      type="button"
                      onClick={() => togglePageLock(page.id)}
                    >
                      ロックを解除
                    </button>
                  </div>
                )}
                {page.kind === "page" && writingGoals[page.id] && (() => {
                  const stats = computeDocumentStats(page.doc);
                  const prog = computeWritingGoalProgress(stats.characters, writingGoals[page.id]);
                  return (
                    <div className={"writing-goal-bar" + (prog.completed ? " is-complete" : "")}>
                      <div className="writing-goal-meta">
                        <span>
                          {prog.completed ? "目標達成！" : "執筆目標"} {prog.current.toLocaleString()} / {prog.target.toLocaleString()} 文字（{prog.percent}%）
                        </span>
                        <button
                          type="button"
                          onClick={() => setPageWritingGoal(page.id, null)}
                          aria-label="執筆目標を解除"
                        >
                          解除
                        </button>
                      </div>
                      <div className="writing-goal-track">
                        <div className="writing-goal-fill" style={{ width: `${prog.percent}%` }} />
                      </div>
                    </div>
                  );
                })()}
                {page.cover && !pageCovers[page.id] && (
                  <div
                    className={
                      "cover " +
                      (page.cover.startsWith("folio-asset:")
                        ? "image-cover"
                        : page.cover)
                    }
                    style={
                      page.cover.startsWith("folio-asset:") && coverImage
                        ? { backgroundImage: `url("${coverImage}")` }
                        : undefined
                    }
                  >
                    <div className="cover-landscape" />
                    <button
                      title="カバーの色・画像を切り替え"
                      disabled={isPageLocked || recordIds.has(page.id) || recordDatabaseIdsRef.current.has(page.id)}
                      onClick={() =>
                        update(page.id, {
                          cover:
                            page.cover === "sage"
                              ? "sand"
                              : page.cover === "sand"
                                ? "dusk"
                                : page.cover === "dusk"
                                  ? ""
                                  : "sage",
                        })
                      }
                    >
                      カバーを変更
                    </button>
                  </div>
                )}
                <div className="document-content">
                  <div className="page-decoration">
                    {page.recoveredFrom && (
                      <span
                        className="recovered-badge"
                        title="退避JSONから別ページに復旧しました"
                      >
                        復旧ページ
                      </span>
                    )}
                    <div className="menu-anchor">
                      <button
                        className="page-icon"
                        aria-label="ページアイコン"
                        aria-expanded={iconMenu}
                        title="アイコンを変更"
                        disabled={recordIds.has(page.id) || recordDatabaseIdsRef.current.has(page.id)}
                        onClick={() => { setMenu(false); setIconMenu((v) => !v); }}
                      >
                        {page.icon}
                      </button>
                      {iconMenu && (
                        <div
                          className="icon-picker"
                          role="group"
                          aria-label="アイコンを選択"
                        >
                          {icons.map((i) => (
                            <button
                              key={i}
                              aria-label={"アイコン " + i}
                              onClick={() => {
                                update(page.id, { icon: i });
                                setIconMenu(false);
                              }}
                            >
                              {i}
                            </button>
                          ))}
                          <div className="icon-custom">
                            <input
                              aria-label="任意の絵文字"
                              placeholder="絵文字を入力"
                              maxLength={32}
                              value={iconDraft}
                              onChange={(e) => setIconDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (
                                  e.key === "Enter" &&
                                  !composing(e.nativeEvent, composition.current)
                                ) {
                                  e.preventDefault();
                                  applyCustomIcon(page.id);
                                }
                              }}
                            />
                            <button
                              type="button"
                              aria-label="入力した絵文字を設定"
                              onClick={() => applyCustomIcon(page.id)}
                            >
                              設定
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                    <div className="page-tools" hidden={recordIds.has(page.id) || recordDatabaseIdsRef.current.has(page.id)}>
                      {!page.cover && !pageCovers[page.id] && (
                        <button
                          title="このページにカバーを追加"
                          disabled={isPageLocked}
                          onClick={() => update(page.id, { cover: "sage" })}
                        >
                          カバーを追加
                        </button>
                      )}
                      <button title="ファイルを添付" onClick={attach}>
                        <Paperclip size={12} />
                        添付
                      </button>
                      <button
                        title="画像をカバーに設定"
                        disabled={isPageLocked}
                        onClick={() =>
                          safe(async () => {
                            const f = webFiles ? await webFiles.pickAttachment() : await fileRequest<{
                              url: string;
                              image: boolean;
                            } | null>({ type: "attach" });
                            if (webFiles && (activeRef.current !== page.id || pageRef.current.find((p) => p.id === page.id)?.cover !== page.cover))
                              throw new Error("添付の選択中に対象が変わりました。元のカバーは変更していません。");
                            if (f?.image) update(page.id, { cover: f.url });
                            else if (f)
                              setNotice("カバーには画像を選択してください");
                          })
                        }
                      >
                        画像カバー
                      </button>
                    </div>
                  </div>
                  <input
                    className="page-title"
                    aria-label="ページタイトル"
                    placeholder="無題"
                    value={page.title}
                    disabled={isPageLocked || !!page.documentError || restoringIds.has(page.id) || recordIds.has(page.id) ||
                      (recordDatabaseIdsRef.current.has(page.id) && (!activeDatabase || ["unknown", "conflict", "blocked"].includes(activeDatabase.state)))}
                    onChange={(e) => update(page.id, { title: e.target.value }, displayedSession?.sessionId)}
                    onKeyDown={(e) => {
                      if (!titleKeyMovesToBody(e.nativeEvent, composition.current)) return;
                      const body = currentEditor();
                      if (!body) return;
                      e.preventDefault();
                      body.commands.focus("start");
                    }}
                  />
                  <PageTagsBar
                    tags={pageTags[page.id] ?? []}
                    locked={isPageLocked || !metadata.available}
                    onAddTag={(tag) => addPageTag(page.id, tag)}
                    onRemoveTag={(tag) => removePageTag(page.id, tag)}
                    onSelectTag={(tag) => {
                      setSidebarFilter("#" + tag);
                      setSidebar(true);
                    }}
                  />
                  {findOpen && !recordView && !page.documentError && findBar}
                  {page.kind === "database" && page.database && !page.documentError && !recordDatabaseIdsRef.current.has(page.id) && <div className="r6-database-tools">
                    <button type="button" onClick={() => void openStructural("migration", page.id)}>旧DBをページ形式へ移行</button>
                  </div>}
                  {page.documentError ? (
                    <div role="alert">
                      <p>{page.documentError}</p>
                      <button
                        onClick={() =>
                          safe(async () => {
                            const content = await api<string>({
                              type: "pageSource",
                              id: page.id,
                            });
                            const output = { name: page.title + "-original", format: "json" as const, content };
                            if (webFiles) await webFiles.exportDocument(output);
                            else await fileRequest({ type: "export", ...output });
                          })
                        }
                      >
                        原本JSONを保存
                      </button>
                    </div>
                  ) : recordIds.has(page.id) ? (
                    <section aria-label="レコード本文" className="record-body-preview">
                      <p role="status">レコード本文は読み取り専用です。</p>
                      <div style={{ whiteSpace: "pre-wrap" }}>{textOf(page.doc)}</div>
                    </section>
                  ) : page.kind === "page" ? (
                    <Editor
                      key={pageSession(page).sessionId}
                      documentId={page.id}
                      doc={page.doc}
                      editable={!restoringIds.has(page.id) && !isPageLocked}
                      onChange={(doc) => update(page.id, { doc }, displayedSession?.sessionId)}
                      onError={fail}
                      onReady={(e) => {
                        if (pageSessions.current.get(page.id)?.sessionId !== displayedSession?.sessionId || activeRef.current !== page.id) return;
                        editor.current = e;
                        editorId.current = page.id;
                        focusBacklink();
                        if (
                          recordIdsRef.current.has(page.id) &&
                          !recordWriteRevisions.current.has(page.id)
                        )
                          recordWriteRevisions.current.set(
                            page.id,
                            page.revision,
                          );
                      }}
                      onAttachFile={attachDroppedFile}
                      resolveWebImage={webFiles?.resolveImage}
                      onLink={openLink}
                    />
                  ) : recordDatabaseIdsRef.current.has(page.id) ? (
                    <LiveRecordDatabase
                      metadata={metadata.available ? metadata.database(page.id) : undefined}
                      attachments={recordAttachments}
                      key={page.id + ":" + databaseEpoch}
                      pages={pagesById}
                      snapshotRecords={snapshotRecords.current}
                      registeredDatabaseIds={registeredDatabaseIds}
                      onOpenRelatedItem={id => {
                        if (recordIds.has(id)) void openRecord(id);
                        else select(id);
                      }}
                      lifecycle={recordActions(page.id)}
                      databasePageId={page.id}
                      workspace={appApi.workspace}
                      sessions={sessions.current}
                      databases={databases.current}
                      creatingRecord={creatingRows.current.has(page.id)}
                      onCreateRecord={input => addRecord(page.id, input)}
                      onOpenProperties={() => void openStructural("property", page.id)}
                      filterInputTexts={filterDrafts.current[page.id] ?? {}}
                      onFilterInputTextChange={(viewId, filterId, text) => setFilterDraft(page.id, viewId, filterId, text)}
                      numberDrafts={numberDrafts.current}
                      onNumberDraft={setNumberDraft}
                      onOpenRecord={(id) => void openRecord(id, page.id)}
                      onError={fail}
                    />
                  ) : (
                    page.database && (
                      <Database
                        key={page.id + ":" + databaseEpoch}
                        value={page.database}
                        onChange={(database) => update(page.id, { database })}
                      />
                    )
                  )}
                  {children.length > 0 && (
                    <section className="child-pages" aria-label="子ページ">
                      <div className="child-pages-heading">
                        <span>子ページ</span>
                        <small>{children.length}</small>
                        {!recordIds.has(page.id) && !recordDatabaseIdsRef.current.has(page.id) && (
                          <button
                            type="button"
                            className="child-pages-add"
                            onClick={() => safe(() => create(page.id))}
                            title="このページの下に子ページを追加"
                          >
                            <Plus size={12} />
                            追加
                          </button>
                        )}
                      </div>
                      {children.map((child) => (
                        <button
                          key={child.id}
                          title={child.title}
                          onClick={() => select(child.id)}
                        >
                          <span className="page-emoji">{child.icon}</span>
                          <strong>{child.title}</strong>
                          <ChevronRight size={15} aria-hidden="true" />
                        </button>
                      ))}
                    </section>
                  )}
                  <div className="document-end">
                    <span>✧</span>
                    <span>考えを、少しずつ。</span>
                  </div>
                </div>
              </article>
              </ErrorBoundary>
            ) : (
              <div className="empty-workspace">
                <BookOpen size={40} />
                <h1>新しいページから、はじめよう。</h1>
                <button
                  className="primary"
                  onClick={() => safe(() => create())}
                >
                  ページを作成
                </button>
              </div>
            )}
          </div>
          {recordView && openedRecord?.record && (
            <ErrorBoundary key={openedRecord.handle.sessionId} backup={backup} webBackup={!!webFiles} onClose={closeRecord}>
            <RecordPage
              key={openedRecord.handle.sessionId}
              pageId={recordView.id}
              record={openedRecord.record}
              draft={{ title: openedRecord.record.title, values: openedRecord.record.values }}
              properties={pageRef.current.find((p) => p.id === recordView.owner)?.database?.properties ?? []}
              editablePropertyTypes={["text", "number", "checkbox", "select", "date", "attachment"]}
              attachments={recordAttachments}
              propertyInputTexts={numberDrafts.current[recordView.id]}
              onPropertyInputTextChange={(propertyId, text) => setNumberDraft(recordView.id, propertyId, text)}
              mode={recordView.mode}
              pageWidth={effectivePageWidth(openedRecord.page)}
              onModeChange={(mode) => setRecordView((view) => view && { ...view, mode })}
              onClose={closeRecord}
              onBack={closeRecord}
              saveState={openedRecord.state === "pending" ? "saving" : openedRecord.state}
              error={openedRecord.error}
              onHistory={() => showHistory(recordView.id)}
              onTrash={() => safe(() => recordActions(recordView.owner).trashRecord(recordView.id, openedRecord.baseRevision))}
              onDuplicate={() => safe(() => recordActions(recordView.owner).duplicateRecord(recordView.id, openedRecord.baseRevision))}
              onResolve={() => void sessions.current.resolve(recordView.id)}
              onTitleChange={(title) => editRecord(recordView.id, { title })}
              onValueChange={(propertyId, value) => editRecord(recordView.id, {}, { [propertyId]: value })}
              focusBody={() => editor.current?.commands.focus()}
              onBodyClick={handleDocumentLinkClick}
              findBar={findOpen && !openedRecord.page.documentError ? findBar : undefined}
              displayOptions={<PageLayoutControl value={effectivePageWidth(openedRecord.page)} onChange={(width) => {if (!composition.current) editRecord(recordView.id, {width});}} />}
              body={<><Editor
                key={openedRecord.handle.sessionId}
                documentId={recordView.id}
                doc={openedRecord.page.doc}
                onChange={(doc) => editRecord(recordView.id, { doc })}
                onReady={(instance) => { editor.current = instance; editorId.current = recordView.id; focusBacklink(); }}
                onError={fail}
                onAttachFile={attachDroppedFile}
                      resolveWebImage={webFiles?.resolveImage}
                onLink={openLink}
              /><BacklinksPanel groups={backlinks} onNavigate={navigateBacklink} /></>}
            />
            </ErrorBoundary>
          )}
          {inspector && page && (
            <aside
              className="inspector"
              aria-label="ページの情報"
              inert={creatingPage || !!recordView || undefined}
            >
              <h2 className="inspector-heading">
                <span>ページの情報</span>
                <span className="inspector-heading-actions">
                  <Settings2 size={14} aria-hidden="true" />
                  <button
                    className="inspector-close"
                    aria-label="情報パネルを閉じる"
                    title="情報パネルを閉じる"
                    onClick={() => setInspector(false)}
                  >
                    <X size={14} />
                  </button>
                </span>
              </h2>
              <section className="inspector-section">
                <h3 className="inspector-label">このページ</h3>
                <p className="inspector-page">
                  {page.icon} {page.title}
                </p>
                <dl>
                  <dt>種類</dt>
                  <dd>
                    {page.kind === "database"
                      ? "データベース"
                      : "プライベートページ"}
                  </dd>
                  <dt>更新日</dt>
                  <dd>
                    {new Date(page.updatedAt).toLocaleDateString("ja-JP", {
                      month: "long",
                      day: "numeric",
                    })}
                  </dd>
                  <dt>作成日</dt>
                  <dd>
                    {new Date(page.createdAt).toLocaleDateString("ja-JP")}
                  </dd>
                  <dt>文字数</dt>
                  <dd>
                    {page.documentError
                      ? "—"
                      : computeDocumentStats(page.doc).characters.toLocaleString()}
                  </dd>
                  <dt>ブロック数</dt>
                  <dd>
                    {page.documentError
                      ? "—"
                      : computeDocumentStats(page.doc).blocks.toLocaleString()}
                  </dd>
                  <dt>読了目安</dt>
                  <dd>
                    {page.documentError
                      ? "—"
                      : formatReadingTime(computeDocumentStats(page.doc).readingMinutes)}
                  </dd>
                  <dt>保存先</dt>
                  <dd>{localStorageLabel()}</dd>
                </dl>
              </section>
              <section className="inspector-section">
                <h3 className="inspector-label">アウトライン</h3>
                {outlineHeadings.length ? (
                  outlineHeadings.map((h) => (
                    <button
                      className="outline-item"
                      key={h.index}
                      style={{
                        paddingLeft: h.level * 7 - 7,
                      }}
                      title={h.text}
                      onClick={() =>
                        document
                          .querySelectorAll(
                            ".folio-editor h1,.folio-editor h2,.folio-editor h3",
                          )
                          [h.index]?.scrollIntoView({
                            behavior: "smooth",
                            block: "center",
                          })
                      }
                    >
                      {h.text}
                    </button>
                  ))
                ) : (
                  <p className="subtle">見出しを追加すると表示されます</p>
                )}
              </section>
              <BacklinksPanel groups={backlinks} onNavigate={navigateBacklink} />
              {page && metadata.available && (
                <section className="inspector-section">
                  <PageCommentsPanel
                    comments={pageComments[page.id] ?? []}
                    onAdd={(body) => {
                      const sel = currentEditor()?.state.selection;
                      const quote =
                        sel && !sel.empty
                          ? currentEditor()?.state.doc.textBetween(sel.from, sel.to, " ")
                          : undefined;
                      updateComments((prev) =>
                        addPageComment(prev, page.id, body, quote),
                      );
                    }}
                    onReply={(commentId, body) =>
                      updateComments((prev) =>
                        replyToPageComment(prev, page.id, commentId, body),
                      )
                    }
                    onToggleResolve={(commentId) =>
                      updateComments((prev) =>
                        toggleResolvePageComment(prev, page.id, commentId),
                      )
                    }
                    onDelete={(commentId) =>
                      updateComments((prev) =>
                        deletePageComment(prev, page.id, commentId),
                      )
                    }
                  />
                </section>
              )}
              {metadata.available && <SyncedBlocksPanel
                blocks={syncedBlocks}
                canInsert={!metadata.hasUnsaved() && !!page && page.kind === "page" && !isPageLocked && !recordIds.has(page.id)}
                onSaveAndSync={handleSaveAndSyncBlock}
                onInsert={(block) => {
                  const ed = currentEditor();
                  if (!ed || !page || isPageLocked) return;
                  ed.chain().focus().insertContent(buildSyncedBlockNode(block)).run();
                  setNotice(`同期ブロック「${block.name}」を挿入しました`);
                }}
                onDelete={handleDeleteSyncedBlock}
              />}
              {(() => {
                const linkedIds = new Set(backlinks.map((g) => g.pageId));
                const unlinked = findUnlinkedMentions(page, pages, linkedIds);
                if (!unlinked.length) return null;
                return (
                  <section className="inspector-section">
                    <h3 className="inspector-label">
                      未リンクの言及 ({unlinked.length})
                    </h3>
                    <div className="unlinked-mentions-list">
                      {unlinked.map((m) => (
                        <button
                          key={m.pageId}
                          type="button"
                          className="unlinked-mention-row"
                          onClick={() => select(m.pageId)}
                        >
                          <strong>
                            {m.icon} {m.title}
                          </strong>
                          <span>{m.snippet}</span>
                        </button>
                      ))}
                    </div>
                  </section>
                );
              })()}
              <button className="history-link" onClick={openHistory} disabled={!page || recordIds.has(page.id) || !!page.documentError}>
                <History size={14} aria-hidden="true" />
                変更履歴を見る
              </button>
              <div className="inspector-tip">
                <Command size={17} aria-hidden="true" />
                <p>
                  <kbd>⌘ K</kbd> で、すぐに移動。
                  <br />
                  アイデアの流れを止めずに。
                </p>
              </div>
            </aside>
          )}
        </div>
      </main>
      {notice && (
        <div className="toast" role="status">
          <Check size={15} />
          <span>{notice}</span>
          <button
            type="button"
            className="toast-dismiss"
            aria-label="通知を閉じる"
            onClick={() => setNotice("")}
          >
            <X size={13} />
          </button>
        </div>
      )}
      {insightsOpen && (
        <WorkspaceInsightsModal
          insights={computeWorkspaceInsights(pages, lockedPageIds, pageTags)}
          onSelectPage={(id) => select(id)}
          onSelectTag={(tag) => {
            setSidebarFilter("#" + tag);
            setSidebar(true);
          }}
          onClose={() => setInsightsOpen(false)}
        />
      )}
      {newDatabaseOpen && <NewDatabaseDialog title={newDatabaseTitle} onTitle={setNewDatabaseTitle}
        state={databaseCreating.current ? "saving" : databaseCreation.current?.state ?? "idle"}
        error={databaseCreation.current?.error} onSubmit={() => void createRegisteredDatabase()}
        onResolve={() => void resolveDatabaseCreation()} onClose={() => setNewDatabaseOpen(false)} />}
      {dialog && (
        <DialogFrame
          modal={["search", "link"].includes(dialog)}
          className={
            "modal " +
            (["search", "link"].includes(dialog) ? "search-modal" : "")
          }
          name={
            dialog === "search"
              ? "ワークスペース検索"
              : dialog === "link"
                ? "ページリンク"
                : dialog === "move"
                  ? "ページを移動"
                  : dialog === "history"
                    ? "変更履歴"
                    : dialog === "trash"
                      ? "ゴミ箱"
                      : dialog === "shortcuts"
                        ? "キーボードショートカット"
                        : "テンプレート"
          }
          onClose={() => setDialog(null)}
          restoreFocus={restoreDialogFocus}
        >
          {["search", "link"].includes(dialog) ? (
            <>
              <div className="search-input">
                <Search size={20} />
                <input
                  key={dialog}
                  data-initial-focus
                  aria-label="検索キーワード"
                  placeholder={
                    dialog === "link"
                      ? "リンクするページを検索、またはURLを入力…"
                      : "ページや本文を検索…"
                  }
                  defaultValue={query}
                  maxLength={dialog === "search" ? 500 : undefined}
                  onCompositionEnd={(e) => commitSearchQuery(e.currentTarget.value)}
                  onChange={(e) => {
                    if (!composing(e.nativeEvent as InputEvent, composition.current))
                      commitSearchQuery(e.currentTarget.value);
                  }}
                  onKeyDown={(e) => {
                    if (
                      e.defaultPrevented ||
                      composing(e.nativeEvent, composition.current)
                    )
                      return;
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      const total = dialog === "search" ? filteredResults.length + matchedPaletteCommands.length : filteredResults.length;
                      setSearchIndex((i) => clampPaletteIndex(i + 1, total));
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setSearchIndex((i) => Math.max(0, i - 1));
                    }
                    if (e.key === "Enter") {
                      if (dialog === "link" && webLink) {
                        e.preventDefault();
                        applyWebLink(webLink);
                      } else if (filteredResults[searchIndex]) {
                        e.preventDefault();
                        if (dialog === "link") {
                          applyPageLink(filteredResults[searchIndex]);
                        } else select(filteredResults[searchIndex].id);
                      } else if (dialog === "search") {
                        const cmd = matchedPaletteCommands[searchIndex - filteredResults.length];
                        if (cmd) {
                          e.preventDefault();
                          runPaletteCommand(cmd.id);
                        }
                      }
                    }
                  }}
                />
                <button aria-label="閉じる" onClick={() => setDialog(null)}>
                  閉じる
                </button>
              </div>
              {dialog === "link" && linkHref && (
                <div className="link-current" role="group" aria-label="現在のリンク">
                  <span>現在のリンク：{describeDocumentLink(linkHref, (id) => {
                    const p = pagesById.get(id);
                    return p && !p.deletedAt ? p.title : undefined;
                  })}</span>
                  <button type="button" onClick={() => { setDialog(null); openDocumentLink(linkHref); }}>リンク先を開く</button>
                  <button type="button" onClick={removeLink}>リンクを解除</button>
                </div>
              )}
              {dialog === "search" && (
                <CommandPaletteHeaderExtras
                  query={query.trim()}
                  recentPages={recentPages}
                  searchKind={searchKind}
                  searchSort={searchSort}
                  onSelectPage={(id) => select(id)}
                  onChangeKind={(kind) => {
                    setSearchKind(kind);
                    setSearchIndex(0);
                  }}
                  onToggleSort={() =>
                    setSearchSort((mode) =>
                      mode === "relevance" ? "updated" : "relevance",
                    )
                  }
                />
              )}
              <div className="menu-caption">
                {query.trim() ? "検索結果" : "すべてのページ"}
              </div>
              {webLink && (
                <button
                  type="button"
                  className="link-web-candidate"
                  onClick={() => applyWebLink(webLink)}
                >
                  Webリンクを設定：{webLink}
                </button>
              )}
              <SearchResults results={filteredResults} query={query} searchIndex={searchIndex}
                onSelect={(p) => { if (dialog === "link") applyPageLink(p); else select(p.id); }} />
              {dialog === "search" && (
                <CommandPaletteFooterExtras
                  commands={matchedPaletteCommands}
                  resultsOffset={filteredResults.length}
                  searchIndex={searchIndex}
                  theme={theme}
                  onHoverIndex={setSearchIndex}
                  onRunCommand={runPaletteCommand}
                  onCreatePage={() => safe(() => create())}
                  onCreateDatabase={openNewDatabase}
                  onToggleTheme={toggleTheme}
                />
              )}
              <footer className="search-footer">
                <span className="search-hint">
                  <kbd>↑</kbd>
                  <kbd>↓</kbd> 選択
                </span>
                <span className="search-hint">
                  <kbd>↵</kbd> 開く
                </span>
                <span className="search-hint search-hint-end">
                  タイトルと本文を検索
                </span>
              </footer>
            </>
          ) : (
            <>
              <div className="modal-header">
                <h3>
                  {dialog === "move"
                    ? "ページを移動"
                    : dialog === "history"
                      ? "変更履歴"
                      : dialog === "trash"
                        ? "ゴミ箱"
                        : dialog === "shortcuts"
                          ? "キーボードショートカット"
                          : "新しいページのはじまり"}
                </h3>
                <button
                  className="modal-close"
                  data-initial-focus={dialog === "history" ? true : undefined}
                  onClick={() => setDialog(null)}
                >
                  閉じる
                </button>
              </div>
              {dialog === "templates" && (
                <div className="templates">
                  <button
                    className="template-card"
                    title="空のページを作成"
                    onClick={() => safe(() => create())}
                  >
                    <span>📄</span>
                    <strong>空のページ</strong>
                    <small>自由に書きはじめる</small>
                  </button>
                  {templates.map((t) => (
                    <button
                      className="template-card"
                      key={t.title}
                      title={t.title + "を作成"}
                      onClick={() =>
                        safe(async () => {
                          const p = await create(null, "page", t.title, t.doc);
                          update(p.id, { icon: t.icon });
                        })
                      }
                    >
                      <span>{t.icon}</span>
                      <strong>{t.title}</strong>
                      <small>{t.description}</small>
                    </button>
                  ))}
                  <button
                    onClick={openNewDatabase}
                  >
                    <span>▦</span>
                    <strong>データベース</strong>
                    <small>テーブル・ボード・カレンダー</small>
                  </button>
                </div>
              )}
              {dialog === "move" && (
                <div className="dialog-list">
                  {pageTree.canMove(activeId) && (
                    <button onClick={() => safe(() => move(activeId, null))}>
                      ⌂ ワークスペースの最上位
                    </button>
                  )}
                  {live
                    .filter((p) => pageTree.destination(activeId, p.id, "inside"))
                    .map((p) => (
                      <button
                        key={p.id}
                        onClick={() => safe(() => move(activeId, p.id))}
                      >
                        {p.icon} {p.title}
                      </button>
                    ))}
                </div>
              )}
              {dialog === "trash" && (
                <div className="dialog-list">
                  {purge && <section role="alert">
                    <p>{purge.title}を完全に削除します。変更履歴も削除され、復元できません。</p>
                    <button onClick={removeTrash}>完全削除を確定</button>
                    <button onClick={() => setPurge(null)}>キャンセル</button>
                  </section>}
                  {!purge && pages.some(p => p.deletedAt !== null) && <button onClick={() => confirmPurge()}>ゴミ箱を空にする</button>}
                  {pages.filter((p) => p.deletedAt !== null).length ? (
                    pages
                      .filter((p) => p.deletedAt !== null)
                      .map((p) => (
                        <div key={p.id}>
                          <span>
                            {p.icon} {p.title}
                          </span>
                          <button
                            disabled={!!p.documentError}
                            onClick={() =>
                              safe(async () => {
                                await workspaceAction(async () => {
                                  await api({type: "restore", id: p.id, revision: p.revision});
                                  const owner = recordDatabaseIdsRef.current.has(p.id) ? p.id :
                                    databases.current.views().find(view => view.projection.records.some(record => record.pageId === p.id))?.page.id;
                                  if (owner) invalidateOwner(owner);
                                  await refresh();
                                });
                                setNotice("ページを復元しました");
                              })
                            }
                          >
                            復元
                          </button>
                          <button disabled={!!purge || !!p.documentError} onClick={() => confirmPurge(p)}>完全に削除</button>
                        </div>
                      ))
                  ) : (
                    <p className="empty">ゴミ箱は空です</p>
                  )}
                </div>
              )}
              {dialog === "shortcuts" && <ShortcutsModal />}
              {dialog === "history" && (
                <div className="dialog-list">
                  {versions.length ? (
                    versions.map((v) => (
                      <div key={v.id}>
                        <span>
                          <strong>
                            {new Date(v.createdAt).toLocaleString("ja-JP")}
                          </strong>
                          <small>
                            {v.title} ·{" "}
                            {v.database
                              ? `${v.database.rows.length} 行: ${v.database.rows.map((r) => r.title).join(", ")} / ${v.database.properties.map((p) => p.name).join(", ")}`
                              : textOf(v.doc).slice(0, 80)}
                          </small>
                        </span>
                        <button
                          onClick={() =>
                            safe(async () => {
                              const origin = historyOrigin.current;
                              if (!origin || origin.id !== (recordViewRef.current?.id ?? activeId)) throw new Error("履歴の対象が変わりました。");
                              await restorePageVersion(origin.id, v.id, origin.revision);
                            })
                          }
                        >
                          復元
                        </button>
                      </div>
                    ))
                  ) : (
                    <p className="empty">
                      本文・タイトル・DBを編集すると履歴が保存されます
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </DialogFrame>
      )}
      {backupOpen && (webFiles ? <WebBackupDialog files={webFiles} prepare={prepareWorkspaceBackup} close={() => setBackupOpen(false)} /> :
      <WorkspaceBackupDialog
        backupHold={backupWriteHold}
        onClose={() => {if (!backupBusy.current) safe(async () => {
          if (!backupCloseReleaseAllowed(backupWriteHold)) {setBackupOpen(false); return;}
          await fileRequest({type: "workspaceBackup:release"});
          setBackupOpen(false);
        });}}
        onBusyChange={(busy) => {backupBusy.current = busy;}}
        onCreate={() => backupWriteEntry.create<BackupPreview>({type: "workspaceBackup:create"})}
        onChoose={() => backupWriteEntry.query<BackupPreview | null>({type: "workspaceBackup:choose"})}
        onRestore={(preview) => backupWriteEntry.write<BackupRestored | null>({type: "workspaceBackup:restore", ticket: preview.ticket})}
        onOpen={async (result) => {await backupWriteEntry.write({type: "workspaceBackup:open", ticket: result.ticket});}}
      />)}
      {structural && <StructuralDatabaseDialog family={structural.family} owner={structural.owner}
        workspace={appApi.workspace} structure={appApi.structure} checkpointHeld={!!latchedRecoveryError()}
        onClose={() => setStructural(null)} retain={retainStructural}
        onApplied={async () => {await ensureSaved(); await retainStructural(null); window.location.reload();}} />}
      {orderRepairOpen && <PageOrderRepairDialog pages={pages}
        onPreview={() => api<PageOrderRepairPreview>({ type: "pageOrder:preview" })}
        onApply={applyOrderRepair}
        onPendingChange={(pending) => { backupBusy.current = pending; }}
        onClose={() => setOrderRepairOpen(false)}
        onReload={async () => {
          await prepareWorkspaceBackup();
          assertOrderRepairReady();
          backupBusy.current = false;
          window.location.reload();
        }} />}
    </div>
  );
}
