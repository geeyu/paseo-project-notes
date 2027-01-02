import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import type { UseQueryResult } from "@tanstack/react-query";
import { createContext, useContext, useMemo, useRef, type Dispatch, type MutableRefObject, type ReactNode, type SetStateAction } from "react";
import type { BoardItem, BoardProject, NoteFields, NoteKind, TaskStatus, UnavailableBoard } from "../shared/board";
import type { DesignStatus } from "../shared/launch";
import type { PromptItem, PromptsFile } from "../shared/prompts";
import type { QuickEntry } from "../shared/quick";
import type { AttachedReportSummary, DesignLibraryEntryView } from "../shared/report-schema";
import type { NeedsYouItem, SpaceInboxEntry, SpaceInboxSnapshot } from "../shared/space-checklist";
import type { Pool, SavedFilter, Taxonomy, TaxonomyOperation } from "../shared/taxonomy";
import type { WorkTreeRollup } from "../shared/tree";
import type { BoardView } from "./board-selectors";
import type { Editor } from "./editor";
import type { LaunchLinks } from "./launch-ui";
import type {
  DesignCreatePrefill,
  DesignFocusRequest,
  DoneConfirmation,
  ExportPreset,
  OverlayState,
  PrimaryOverlay,
  SubOverlay,
} from "./overlay-state";
import type { ResolvedDesignAuthorityRef } from "./primitives/host-bridge";
import type { NotesFilters } from "./store";
import type { DashboardData } from "./sync";
import type { ArchiveTab, NoteActions } from "./ui";
import type { WorkbenchState } from "./workbench-state";

export interface BoardUndoToastState {
  id: number;
  message: string;
  undoLabel: string;
}

/**
 * Cold domain & derived-from-data board context.
 * High-frequency UI state (search, resize, section collapse, checkbox selection, busy flags, filtered lists)
 * lives in `BoardUiStateContext` so keystrokes and transient toggles never invalidate cold consumers.
 */
export interface BoardDataContextValue {
  hostId: string;
  host: PluginSurfaceProps["host"];
  layout: PluginSurfaceProps["layout"];
  navigation: PluginSurfaceProps["navigation"];
  hasServices: boolean;
  visible: boolean;
  board: UseQueryResult<DashboardData, Error>;
  taxonomyData: Taxonomy | undefined;
  unavailable: readonly UnavailableBoard[];
  unavailableText: (entries: readonly UnavailableBoard[], nameOf: (projectId: string) => string) => string;
  errorText: (error: unknown) => string;
  pools: readonly Pool[];
  repos: readonly { id: string; name: string; path: string }[];
  projects: readonly BoardProject[];
  poolById: ReadonlyMap<string, Pool>;
  filters$: readonly SavedFilter[];
  activeFilter: SavedFilter | null;
  selectionPool: Pool | null;
  activePoolId: string | null;
  wb: Pick<WorkbenchState, "view" | "poolId" | "needsOnly" | "workType" | "priority" | "boardLayout" | "boardFlatMode" | "treeIncludeInbox" | "includeTrash" | "kind">;
  filters: NotesFilters;
  view: BoardView;
  designView: boolean;
  showPool: boolean;
  isSpacesView: boolean;
  boardLayout: boolean;
  boardFlatMode: boolean;
  treeIncludeInbox: boolean;
  needsOnly: boolean;
  needsCount: number;
  stats: { pool: Map<string, number>; all: number; doing: number; bugs: number };
  counts: Record<NoteKind, number>;
  workCounts: { tasks: number; inbox: number };
  allItems: readonly BoardItem[];
  activeItems: readonly BoardItem[];
  activeWorkItems: readonly BoardItem[];
  activeTasks: readonly BoardItem[];
  trashedItems: readonly BoardItem[];
  trashCount: number;
  workRollups: ReadonlyMap<string, WorkTreeRollup>;
  parentTitles: ReadonlyMap<string, string>;
  knownTags: readonly string[];
  designs: Readonly<Record<string, DesignStatus | null | undefined>>;
  designLibrary: UseQueryResult<{ designs: DesignLibraryEntryView[]; attachedReports?: AttachedReportSummary[] }, Error>;
  rawDesigns: readonly DesignLibraryEntryView[];
  activeGalleryDesigns: readonly DesignLibraryEntryView[];
  attachedReports: readonly AttachedReportSummary[];
  designCountForFilter: number;
  activeDesignCountsByPool: ReadonlyMap<string, number>;
  designPoolName: (design: DesignLibraryEntryView) => string;
  spaceInbox: SpaceInboxSnapshot | null;
  spaceInboxQuery: UseQueryResult<SpaceInboxSnapshot | null, Error>;
  activeSpacesCount: number;
  promptsQuery: UseQueryResult<PromptsFile | null, Error>;
  allPrompts: readonly PromptItem[];
  activePrompts: readonly PromptItem[];
  promptCount: number;
  launches: LaunchLinks | undefined;
  quickList: readonly QuickEntry[];
  createHere: string | null;
  focusInboxCaptureRef: MutableRefObject<(() => void) | null>;
  projectOf: (projectId: string) => BoardProject;
  projectName: (projectId: string) => string;
  poolOf: (item: BoardItem) => string;
  poolLabel: (item: BoardItem) => string;
  asProject: (item: BoardItem) => BoardProject;
  repoIdsFor: (poolId: string | null | undefined) => string[];
  reposFor: (poolId: string | null | undefined) => { id: string; name: string; path: string }[];
  defaultRepoFor: (poolId: string | null | undefined) => string | null;
  quickNote: (entry: QuickEntry) => BoardItem | null | undefined;
  quickFor: (item: BoardItem) => { on: boolean; template: boolean; toggle: () => void } | undefined;
  filing: (item: BoardItem) => { poolName: string; pools: readonly Pool[]; onFiling: (nextPoolId: string | null) => void };
}

/** High-frequency UI state & search-filtered lists split out from `BoardDataContext`. */
export interface BoardUiStateContextValue {
  search: string;
  needle: string;
  settledSearch: string;
  width: number;
  compact: boolean;
  boardView: boolean;
  mobileBoard: boolean;
  filterBarOpen: boolean;
  closedSections: ReadonlySet<string>;
  selectedIds: Set<string> | null;
  selectedItems: BoardItem[];
  hasSelection: boolean;
  syncState: "live" | "syncing" | "stale" | "error" | null;
  refreshing: boolean;
  savingEditor: boolean;
  quickBusy: boolean;
  quickError: string | null;
  operationError: string | null;
  pendingKey: string | null;
  busyKeys: ReadonlySet<string>;
  bulkBusy: boolean;
  purging: boolean;
  startingSpace: boolean;
  capturingInbox: boolean;
  sharingDesignKey: string | null;
  visibleItems: readonly BoardItem[];
  boardVisibleItems: readonly BoardItem[];
  scoped: readonly BoardItem[];
  byStatus: Record<TaskStatus, BoardItem[]>;
  undoToast: BoardUndoToastState | null;
  undoBusy: boolean;
}

/** Minimal status slice subscribed by `BoardOverlays` so typing in search or collapsing sections causes 0 overlay re-renders. */
export interface BoardOverlayStatusContextValue {
  compact: boolean;
  savingEditor: boolean;
  operationError: string | null;
  pendingKey: string | null;
  busyKeys: ReadonlySet<string>;
  purging: boolean;
  quickBusy: boolean;
  quickError: string | null;
  hasSelection: boolean;
}

export interface BoardActionsContextValue {
  refresh(): Promise<void>;
  switchView(next: BoardView): void;
  setSearch(value: string): void;
  setFilters(patch: Partial<NotesFilters>): void;
  setPoolScope(poolId: string | null): void;
  setActiveSavedFilterId: Dispatch<SetStateAction<string | null>>;
  toggleNeedsOnly(): void;
  setBoardLayout(kanban: boolean): void;
  setBoardFlatMode(flat: boolean): void;
  setTreeIncludeInbox(value: boolean | ((prev: boolean) => boolean)): void;
  setFilterBarOpen(value: boolean | ((prev: boolean) => boolean)): void;
  clearFilters(): void;
  resetViewFilters(): void;
  openSection(key: string): void;
  toggleSection(key: string): void;
  toggleSelect(id: string): void;
  setSelectedIds: Dispatch<SetStateAction<Set<string> | null>>;
  setOperationError(error: string | null): void;
  copy(value: string): Promise<void>;
  applyTaxonomy(operation: TaxonomyOperation): Promise<boolean>;
  actions: NoteActions;
  save(start?: boolean, override?: NoteFields, askAgent?: boolean, workflowId?: string, profileId?: string): Promise<void>;
  commitEdit(projectId: string, id: string, expectedRevision: number, fields: NoteFields, returnTo: string | null): Promise<void>;
  updateItem(item: BoardItem, fields: Partial<NoteFields>): Promise<boolean>;
  bulkChange(fields: (item: BoardItem) => Partial<NoteFields>, targets?: BoardItem[]): Promise<void>;
  requestBulkDone(): void;
  bulkDelete(): Promise<void>;
  moveSelected(targetPoolId: string | null): Promise<void>;
  reparentItem(item: BoardItem, nextParentId: string | null): Promise<boolean>;
  promoteItem(item: BoardItem): Promise<void>;
  demoteItem(item: BoardItem, orderedSiblingIds?: readonly string[]): Promise<void>;
  stablePromote(item: BoardItem): void;
  stableDemote(item: BoardItem, orderedSiblingIds?: readonly string[]): void;
  stableReparent(item: BoardItem, nextParentId: string | null): void;
  quickCaptureInbox(rawTitle: string): Promise<boolean>;
  moveInboxToTodo(item: BoardItem): Promise<boolean>;
  attachInboxToParent(item: BoardItem, nextParentId: string | null): Promise<boolean>;
  changeItemPool(item: BoardItem, targetPoolId: string | null): Promise<boolean>;
  undoAutoTransition(item: BoardItem): Promise<void>;
  restoreVersion(item: BoardItem, revision: number): void;
  repairHistory(item: BoardItem, expectedRevision: number): Promise<boolean>;
  confirmPurge(): Promise<void>;
  actionPurge(item: BoardItem): Promise<void>;
  actionEmptyTrash(): Promise<void>;
  startNote(item: BoardItem, workflow?: string, profileId?: string): Promise<void>;
  startInboxItem(item: BoardItem): Promise<void>;
  submitConfirmDone(): Promise<void>;
  unbindWorkspaceFrom(launchId: string): Promise<void>;
  dismissNeedsYou(entry: NeedsYouItem): void;
  dismissAllNeedsYou(): void;
  openNeedsYou(entry: NeedsYouItem): void;
  openInboxSpace(entry: SpaceInboxEntry): void;
  instantStartSpace(): Promise<void>;
  openAgent?: (agentId: string) => void;
  openWorkspace(workspaceId: string): void;
  openPromptsScreen(query?: string | null): void;
  openSpaceCockpitEntry(opts?: { tab?: "space" | "global"; workspaceId?: string | null }): void;
  openDesign(itemId: string, artboardId?: string | null, slug?: string | null, designKey?: string | null): void;
  openDesignArtboard(itemId: string, artboardId: string, slug?: string | null, designKey?: string | null): void;
  openDesignReport(itemId: string, reportId: string, slug?: string | null, designKey?: string | null): void;
  openDesignEntry(entry: DesignLibraryEntryView, reportId?: string | null, artboardId?: string | null): void;
  openAuthorityDesign(item: BoardItem, target: ResolvedDesignAuthorityRef): void;
  promoteToDesign(item: BoardItem): void;
  shareDesignQuick(design: DesignLibraryEntryView): Promise<void>;
  notifyDesignArchived(design: DesignLibraryEntryView): void;
  executeUndoToast(): Promise<void>;
  dismissUndoToast(): void;
  changeQuick(change: (entries: QuickEntry[]) => QuickEntry[] | null, done?: string): Promise<void>;
  setQuickError(error: string | null): void;
}

export interface BoardOverlayContextValue {
  state: OverlayState;
  primary: PrimaryOverlay;
  sub: SubOverlay;
  anyOverlayOpen: boolean;
  shortcutsBlocked: boolean;
  primaryBlocked: boolean;
  poolManagerOpen: boolean;
  activePeekKey: string | null;
  sheetItem: BoardItem | null;
  editor: Editor | null;
  editorParentLabel: string | undefined;
  editorRepos: { id: string; name: string; path: string }[];
  editorChangedElsewhere: boolean;
  latestEditorItem: BoardItem | null;
  detailSpace: { workspaceId: string } | null;
  detailOnOpenSpace(workspaceId?: string): void;
  openDetail(item: BoardItem): void;
  openCreate(status?: TaskStatus, options?: { returnTo?: string | null; parentId?: string | null; poolId?: string | null }): void;
  createSubtask(parent: BoardItem): void;
  openEditor(editor: Editor, returnTo: string | null): void;
  updateDraft(fields: Partial<Editor["fields"]>): void;
  replaceEditor(editor: Editor): void;
  closePrimary(restoreReturnTo?: boolean): void;
  cancelEditor(): void;
  dismissPrimary(): void;
  openDesignFocus(focus: DesignFocusRequest, preserveReturnTo?: boolean): void;
  closeDesignFocus(): void;
  openDesignCreate(prefill?: DesignCreatePrefill | null, preserveReturnTo?: boolean): void;
  closeDesignCreate(): void;
  openPoolManager(): void;
  closePoolManager(): void;
  openArchive(tab: ArchiveTab): void;
  openExport(preset?: ExportPreset | null): void;
  openQuickPrompts(): void;
  openLaunch(item: BoardItem): void;
  openOnboarding(): void;
  openEntitySearch(): void;
  openEntityGraph(focusUid?: string | null): void;
  openPortfolioViews(initialTab?: "portfolio" | "views"): void;
  openBoardMenu(): void;
  openViewMenu(): void;
  openDetailMenu(): void;
  openCardMenu(item: BoardItem): void;
  openDesignCardMenu(design: DesignLibraryEntryView, step: "menu" | "status"): void;
  openConfirmDone(confirm: DoneConfirmation): void;
  openConfirmPurge(item: BoardItem): void;
  openMove(items: BoardItem[]): void;
  openReparent(item: BoardItem): void;
  openBindWorkspace(item: BoardItem): void;
  closeSub(): void;
  closeAll(): void;
  setExternalOverlay(id: string, open: boolean): void;
}

export const BoardDataContext = createContext<BoardDataContextValue | null>(null);
export const BoardUiStateContext = createContext<BoardUiStateContextValue | null>(null);
export const BoardOverlayStatusContext = createContext<BoardOverlayStatusContextValue | null>(null);
export const BoardActionsContext = createContext<BoardActionsContextValue | null>(null);
export const BoardOverlayContext = createContext<BoardOverlayContextValue | null>(null);

/**
 * Provides scoped board contexts:
 * - `BoardDataContext`: cold domain records, counts, and lookup helpers
 * - `BoardUiStateContext`: hot UI state (search, resize, collapse, selection, busy flags, filtered lists)
 * - `BoardOverlayStatusContext`: minimal status slice for `BoardOverlays` (immune to search/collapse churn)
 * - `BoardActionsContext`: referentially stable action dispatch proxy (never triggers consumer re-renders)
 * - `BoardOverlayContext`: two-slot modal state machine (`primary` + `sub`)
 */
export function BoardProvider({
  data,
  ui,
  overlayStatus,
  actions,
  overlay,
  children,
}: {
  data: BoardDataContextValue;
  ui: BoardUiStateContextValue;
  overlayStatus?: BoardOverlayStatusContextValue;
  actions: BoardActionsContextValue;
  overlay: BoardOverlayContextValue;
  children: ReactNode;
}) {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;

  const derivedOverlayStatus = useMemo<BoardOverlayStatusContextValue>(() => ({
    compact: ui.compact,
    savingEditor: ui.savingEditor,
    operationError: ui.operationError,
    pendingKey: ui.pendingKey,
    busyKeys: ui.busyKeys,
    purging: ui.purging,
    quickBusy: ui.quickBusy,
    quickError: ui.quickError,
    hasSelection: ui.hasSelection,
  }), [ui.compact, ui.savingEditor, ui.operationError, ui.pendingKey, ui.busyKeys, ui.purging, ui.quickBusy, ui.quickError, ui.hasSelection]);
  const resolvedOverlayStatus = overlayStatus ?? derivedOverlayStatus;

  const stableActions = useMemo<BoardActionsContextValue>(() => ({
    refresh: () => actionsRef.current.refresh(),
    switchView: next => actionsRef.current.switchView(next),
    setSearch: value => actionsRef.current.setSearch(value),
    setFilters: patch => actionsRef.current.setFilters(patch),
    setPoolScope: poolId => actionsRef.current.setPoolScope(poolId),
    setActiveSavedFilterId: value => actionsRef.current.setActiveSavedFilterId(value),
    toggleNeedsOnly: () => actionsRef.current.toggleNeedsOnly(),
    setBoardLayout: kanban => actionsRef.current.setBoardLayout(kanban),
    setBoardFlatMode: flat => actionsRef.current.setBoardFlatMode(flat),
    setTreeIncludeInbox: value => actionsRef.current.setTreeIncludeInbox(value),
    setFilterBarOpen: value => actionsRef.current.setFilterBarOpen(value),
    clearFilters: () => actionsRef.current.clearFilters(),
    resetViewFilters: () => actionsRef.current.resetViewFilters(),
    openSection: key => actionsRef.current.openSection(key),
    toggleSection: key => actionsRef.current.toggleSection(key),
    toggleSelect: id => actionsRef.current.toggleSelect(id),
    setSelectedIds: value => actionsRef.current.setSelectedIds(value),
    setOperationError: error => actionsRef.current.setOperationError(error),
    copy: value => actionsRef.current.copy(value),
    applyTaxonomy: operation => actionsRef.current.applyTaxonomy(operation),
    get actions() { return actionsRef.current.actions; },
    save: (start, override, askAgent, workflowId, profileId) => actionsRef.current.save(start, override, askAgent, workflowId, profileId),
    commitEdit: (projectId, id, expectedRevision, fields, returnTo) => actionsRef.current.commitEdit(projectId, id, expectedRevision, fields, returnTo),
    updateItem: (item, fields) => actionsRef.current.updateItem(item, fields),
    bulkChange: (fields, targets) => actionsRef.current.bulkChange(fields, targets),
    requestBulkDone: () => actionsRef.current.requestBulkDone(),
    bulkDelete: () => actionsRef.current.bulkDelete(),
    moveSelected: targetPoolId => actionsRef.current.moveSelected(targetPoolId),
    reparentItem: (item, nextParentId) => actionsRef.current.reparentItem(item, nextParentId),
    promoteItem: item => actionsRef.current.promoteItem(item),
    demoteItem: (item, orderedSiblingIds) => actionsRef.current.demoteItem(item, orderedSiblingIds),
    stablePromote: item => actionsRef.current.stablePromote(item),
    stableDemote: (item, orderedSiblingIds) => actionsRef.current.stableDemote(item, orderedSiblingIds),
    stableReparent: (item, nextParentId) => actionsRef.current.stableReparent(item, nextParentId),
    quickCaptureInbox: rawTitle => actionsRef.current.quickCaptureInbox(rawTitle),
    moveInboxToTodo: item => actionsRef.current.moveInboxToTodo(item),
    attachInboxToParent: (item, nextParentId) => actionsRef.current.attachInboxToParent(item, nextParentId),
    changeItemPool: (item, targetPoolId) => actionsRef.current.changeItemPool(item, targetPoolId),
    undoAutoTransition: item => actionsRef.current.undoAutoTransition(item),
    restoreVersion: (item, revision) => actionsRef.current.restoreVersion(item, revision),
    repairHistory: (item, expectedRevision) => actionsRef.current.repairHistory(item, expectedRevision),
    confirmPurge: () => actionsRef.current.confirmPurge(),
    actionPurge: item => actionsRef.current.actionPurge(item),
    actionEmptyTrash: () => actionsRef.current.actionEmptyTrash(),
    startNote: (item, workflow, profileId) => actionsRef.current.startNote(item, workflow, profileId),
    startInboxItem: item => actionsRef.current.startInboxItem(item),
    submitConfirmDone: () => actionsRef.current.submitConfirmDone(),
    unbindWorkspaceFrom: launchId => actionsRef.current.unbindWorkspaceFrom(launchId),
    dismissNeedsYou: entry => actionsRef.current.dismissNeedsYou(entry),
    dismissAllNeedsYou: () => actionsRef.current.dismissAllNeedsYou(),
    openNeedsYou: entry => actionsRef.current.openNeedsYou(entry),
    openInboxSpace: entry => actionsRef.current.openInboxSpace(entry),
    instantStartSpace: () => actionsRef.current.instantStartSpace(),
    get openAgent() { return actionsRef.current.openAgent; },
    openWorkspace: workspaceId => actionsRef.current.openWorkspace(workspaceId),
    openPromptsScreen: query => actionsRef.current.openPromptsScreen(query),
    openSpaceCockpitEntry: opts => actionsRef.current.openSpaceCockpitEntry(opts),
    openDesign: (itemId, artboardId, slug, designKey) => actionsRef.current.openDesign(itemId, artboardId, slug, designKey),
    openDesignArtboard: (itemId, artboardId, slug, designKey) => actionsRef.current.openDesignArtboard(itemId, artboardId, slug, designKey),
    openDesignReport: (itemId, reportId, slug, designKey) => actionsRef.current.openDesignReport(itemId, reportId, slug, designKey),
    openDesignEntry: (entry, reportId, artboardId) => actionsRef.current.openDesignEntry(entry, reportId, artboardId),
    openAuthorityDesign: (item, target) => actionsRef.current.openAuthorityDesign(item, target),
    promoteToDesign: item => actionsRef.current.promoteToDesign(item),
    shareDesignQuick: design => actionsRef.current.shareDesignQuick(design),
    notifyDesignArchived: design => actionsRef.current.notifyDesignArchived(design),
    executeUndoToast: () => actionsRef.current.executeUndoToast(),
    dismissUndoToast: () => actionsRef.current.dismissUndoToast(),
    changeQuick: (change, done) => actionsRef.current.changeQuick(change, done),
    setQuickError: error => actionsRef.current.setQuickError(error),
  }), []);

  return (
    <BoardDataContext.Provider value={data}>
      <BoardUiStateContext.Provider value={ui}>
        <BoardOverlayStatusContext.Provider value={resolvedOverlayStatus}>
          <BoardActionsContext.Provider value={stableActions}>
            <BoardOverlayContext.Provider value={overlay}>
              {children}
            </BoardOverlayContext.Provider>
          </BoardActionsContext.Provider>
        </BoardOverlayStatusContext.Provider>
      </BoardUiStateContext.Provider>
    </BoardDataContext.Provider>
  );
}

export function useBoardData(): BoardDataContextValue {
  const ctx = useContext(BoardDataContext);
  if (!ctx) throw new Error("useBoardData must be used inside <BoardProvider>");
  return ctx;
}

export function useBoardUiState(): BoardUiStateContextValue {
  const ctx = useContext(BoardUiStateContext);
  if (!ctx) throw new Error("useBoardUiState must be used inside <BoardProvider>");
  return ctx;
}

export function useBoardOverlayStatus(): BoardOverlayStatusContextValue {
  const ctx = useContext(BoardOverlayStatusContext);
  if (!ctx) throw new Error("useBoardOverlayStatus must be used inside <BoardProvider>");
  return ctx;
}

export function useBoardActions(): BoardActionsContextValue {
  const ctx = useContext(BoardActionsContext);
  if (!ctx) throw new Error("useBoardActions must be used inside <BoardProvider>");
  return ctx;
}

export function useBoardOverlay(): BoardOverlayContextValue {
  const ctx = useContext(BoardOverlayContext);
  if (!ctx) throw new Error("useBoardOverlay must be used inside <BoardProvider>");
  return ctx;
}
