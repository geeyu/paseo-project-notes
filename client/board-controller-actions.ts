import type { QueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, type Dispatch, type SetStateAction } from "react";
import type { z } from "zod";
import {
  INBOX_PROJECT_ID,
  type BoardItem,
  type BoardProject,
  type BoardSnapshot,
  type NoteFields,
  type TaskStatus,
} from "../shared/board";
import { sanitizeDesignLabel } from "../shared/display-labels";
import type { DesignStatus, orchestrateRpc, unbindWorkspaceRpc } from "../shared/launch";
import type { undoTaskTransitionRpc } from "../shared/reconcile";
import type { DesignLibraryEntryView } from "../shared/report";
import {
  WORKSPACE_META_KEYS,
  type NeedsYouItem,
  type SpaceInboxEntry,
  type SpaceInboxSnapshot,
  type spaceDismissNeedsYouRpc,
} from "../shared/space-checklist";
import { computeDemoteParent, computePromoteParent, wouldCreateCycle } from "../shared/tree";
import { t as sharedT } from "../shared/text";
import type { Pool } from "../shared/taxonomy";
import { createBoardActions, type PerformBoardWrite } from "./board-actions";
import { runBulkBoardOperations } from "./board-bulk";
import { errorText, isWorkItem, type BoardView } from "./board-selectors";
import { editorFor, type Editor } from "./editor-draft";
import type { LaunchLinks } from "./launch-chip";
import type { TaskMutationService } from "./mutations/task-mutation-service";
import type { DesignFocusRequest, DoneConfirmation, OverlayState } from "./overlay-state";
import { invalidateProjectNotesQueries } from "./queries/keys";
import { KIND_LABELS, STATUS_LABELS, itemKey, type NoteActions } from "./ui";

export type { DesignFocusRequest, DoneConfirmation };

type Translate = typeof sharedT;
type ToastLike = { show(message: string, options?: { variant?: "success" | "warning" | "error" | "info" }): void };
type OrchestrateFn = (input: z.input<typeof orchestrateRpc.input>) => Promise<z.output<typeof orchestrateRpc.output>>;
type UnbindWorkspaceFn = (input: z.input<typeof unbindWorkspaceRpc.input>) => Promise<z.output<typeof unbindWorkspaceRpc.output>>;
type DismissNeedsYouFn = (input: z.input<typeof spaceDismissNeedsYouRpc.input>) => Promise<z.output<typeof spaceDismissNeedsYouRpc.output>>;
type UndoTaskTransitionFn = (input: z.input<typeof undoTaskTransitionRpc.input>) => Promise<z.output<typeof undoTaskTransitionRpc.output>>;

/** Cohesive 5-domain input for `useBoardControllerActions` (replacing the 66-param bag-of-props). */
export interface UseBoardControllerActionsInput {
  env: {
    hostId: string;
    queryClient: QueryClient;
    mounted: { readonly current: boolean };
    starting: { current: Set<string> };
    t: Translate;
    toast: ToastLike;
    paseo: unknown;
    defaultProjectId?: string;
  };
  rpc: {
    mutationService: TaskMutationService;
    perform: PerformBoardWrite;
    copy: (value: string) => Promise<void>;
    orchestrate: OrchestrateFn;
    unbindWorkspace: UnbindWorkspaceFn;
    dismissNeedsYou: DismissNeedsYouFn;
    undoTaskTransition: UndoTaskTransitionFn;
    commitEdit: (projectId: string, id: string, expectedRevision: number, fields: NoteFields, returnTo: string | null) => Promise<void>;
    dropQuick: (refs: readonly string[]) => void;
  };
  data: {
    projects: readonly BoardProject[];
    repos: readonly { id: string; name: string; path: string }[];
    pools: readonly Pool[];
    boards: readonly BoardSnapshot[];
    allItems: readonly BoardItem[];
    rawDesigns: readonly DesignLibraryEntryView[];
    designs: Readonly<Record<string, DesignStatus | null | undefined>>;
    spaceInbox: SpaceInboxSnapshot | null;
    inboxPoolId: string | null;
    poolId: string | null;
    boardView: boolean;
    launches: LaunchLinks | undefined;
    selectedItems: BoardItem[];
    poolOf: (item: BoardItem) => string;
    poolLabel: (item: BoardItem) => string;
    repoIdsFor: (poolId: string | null | undefined) => string[];
    defaultRepoFor: (poolId: string | null | undefined) => string | null;
    needsDoneConfirm: (item: BoardItem) => boolean;
  };
  overlay: {
    state: OverlayState;
    sheetItem: BoardItem | null;
    openDetail: (item: BoardItem) => void;
    openEditor: (editor: Editor, returnTo: string | null) => void;
    openCreate: (status?: TaskStatus, options?: { returnTo?: string | null; parentId?: string | null; poolId?: string | null }) => void;
    createSubtask: (parent: BoardItem) => void;
    closePrimary: () => void;
    closeDetailIfKey: (key: string) => void;
    closeSub: () => void;
    openConfirmDone: (confirm: DoneConfirmation) => void;
    openDesignFocus: (focus: DesignFocusRequest, preserveReturnTo?: boolean) => void;
    openDesign: (itemId: string, artboardId?: string | null, slug?: string | null) => void;
    openDesignEntry: (entry: DesignLibraryEntryView, reportId?: string | null, artboardId?: string | null) => void;
  };
  ui: {
    switchView: (view: BoardView) => void;
    openAgent?: (agentId: string) => void;
    openWorkspace: (workspaceId: string) => void;
    setSelectedIds: Dispatch<SetStateAction<Set<string> | null>>;
    bulkBusy: boolean;
    setBulkBusy: Dispatch<SetStateAction<boolean>>;
    purging: boolean;
    setPurging: Dispatch<SetStateAction<boolean>>;
    startingSpace: boolean;
    setStartingSpace: Dispatch<SetStateAction<boolean>>;
    capturingInbox: boolean;
    setCapturingInbox: Dispatch<SetStateAction<boolean>>;
    setOperationError: Dispatch<SetStateAction<string | null>>;
    setPendingKey: Dispatch<SetStateAction<string | null>>;
    showUndoToast?: (message: string, onUndo: () => Promise<void>) => void;
  };
}

/**
 * Encapsulates mutation workflows for the board controller: bulk updates, hierarchy moves,
 * inbox quick-capture/triage, space actions, instant session creation, and stable row callbacks.
 * Every write flows through `TaskMutationService` (per-item serial queue — zero global mutex drops).
 */
export function useBoardControllerActions({ env, rpc, data, overlay, ui }: UseBoardControllerActionsInput) {
  const { hostId, queryClient, mounted, starting, t, toast, paseo, defaultProjectId } = env;
  const {
    mutationService, perform, copy, orchestrate, unbindWorkspace, dismissNeedsYou: dismissNeedsYouRpc,
    undoTaskTransition: undoTaskTransitionCall, commitEdit, dropQuick,
  } = rpc;
  const {
    projects, repos, pools, boards, allItems, rawDesigns, designs, spaceInbox, inboxPoolId, poolId,
    boardView, launches, selectedItems, poolOf, poolLabel, repoIdsFor, defaultRepoFor, needsDoneConfirm,
  } = data;
  const {
    state: overlayState, sheetItem, openDetail, openEditor, openCreate, createSubtask, closePrimary,
    closeDetailIfKey, closeSub, openConfirmDone, openDesignFocus, openDesign, openDesignEntry,
  } = overlay;
  const {
    switchView, openAgent, openWorkspace, setSelectedIds, bulkBusy, setBulkBusy,
    purging, setPurging, startingSpace, setStartingSpace, capturingInbox, setCapturingInbox,
    setOperationError, setPendingKey, showUndoToast,
  } = ui;

  const moving = overlayState.sub?.kind === "popover" && overlayState.sub.target === "move"
    ? overlayState.sub.items
    : null;
  const confirmDone = overlayState.sub?.kind === "confirm" ? overlayState.sub.confirm : null;
  const purgeItem = overlayState.sub?.kind === "purge" ? overlayState.sub.item : null;

  const performBulkAdapter = useCallback(
    (projectId: string, operation: Parameters<PerformBoardWrite>[1], key?: string | null) =>
      perform(projectId, operation, { key }),
    [perform],
  );

  const unbindWorkspaceFrom = async (launchId: string) => {
    try {
      await unbindWorkspace({ launchId });
      await invalidateProjectNotesQueries(queryClient, hostId, {
        ...(sheetItem ? { itemId: sheetItem.id } : {}),
        includeDashboard: false,
        includeLaunches: true,
      });
    } catch (error) {
      if (mounted.current) setOperationError(errorText(error));
    }
  };

  const bulkChange = async (fields: (item: BoardItem) => Partial<NoteFields>, targets: BoardItem[] = selectedItems) => {
    if (bulkBusy || !targets.length) return;
    const done = await runBulkBoardOperations({
      items: targets,
      perform: performBulkAdapter,
      setBusy: setBulkBusy,
      operationOf: item => ({ type: "update", id: item.id, expectedRevision: item.revision, fields: fields(item) }),
    });
    if (done) {
      setSelectedIds(null);
      toast.show(t("library.updated", { count: done }), { variant: "success" });
    }
  };

  const requestBulkDone = () => {
    if (bulkBusy) return;
    const pending = selectedItems.filter(item => isWorkItem(item) && item.status !== "done");
    if (!pending.length) return;
    if (pending.some(needsDoneConfirm)) {
      openConfirmDone({ kind: "bulk", items: pending });
      return;
    }
    void bulkChange(
      item => (item.kind === "idea" ? { kind: "task", status: "done", workType: item.workType ?? "requirement" } : { status: "done" }),
      pending,
    );
  };

  const bulkDelete = async () => {
    if (bulkBusy || !selectedItems.length) return;
    const done = await runBulkBoardOperations({
      items: selectedItems,
      perform: performBulkAdapter,
      setBusy: setBulkBusy,
      operationOf: item => ({ type: "delete", id: item.id, expectedRevision: item.revision }),
    });
    if (done) {
      setSelectedIds(null);
      toast.show(t("board.trashed"), { variant: "success" });
    }
  };

  const moveSelected = async (targetPoolId: string | null) => {
    const items = moving;
    closeSub();
    if (!items?.length || bulkBusy) return;
    const repoId = targetPoolId ? defaultRepoFor(targetPoolId) : null;
    const done = await runBulkBoardOperations({
      items,
      perform: performBulkAdapter,
      setBusy: setBulkBusy,
      operationOf: item => ({
        type: "update",
        id: item.id,
        expectedRevision: item.revision,
        fields: { poolId: targetPoolId, ...(repoId ? { repoId } : {}) },
      }),
    });
    if (done) {
      setSelectedIds(null);
      toast.show(t("library.moved", { count: done }), { variant: "success" });
    }
  };

  // ── Hierarchy mutations (reparent / promote / demote) ────────────────────────────────────────
  const reparentItem = async (item: BoardItem, nextParentId: string | null): Promise<boolean> => {
    if ((item.parentId ?? null) === nextParentId) return false;
    if (wouldCreateCycle(allItems, item.id, nextParentId)) {
      toast.show(t("treeView.cycleError"), { variant: "error" });
      return false;
    }
    const result = await perform(
      item.projectId,
      { type: "update", id: item.id, expectedRevision: item.revision, fields: { parentId: nextParentId } },
      {
        key: itemKey(item),
        optimisticPatch: { itemId: item.id, projectId: item.projectId, fields: { parentId: nextParentId } },
      },
    );
    if (!result) return false;
    void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id, includeDashboard: false });
    if (mounted.current) {
      toast.show(t(nextParentId ? "reparent.movedToast" : "reparent.movedToTopToast"), { variant: "success" });
    }
    return true;
  };

  const promoteItem = async (item: BoardItem) => {
    const nextParentId = computePromoteParent(allItems, item.id);
    if (nextParentId === undefined) return;
    const ok = await reparentItem(item, nextParentId);
    if (ok && mounted.current) toast.show(t("treeView.promotedToast"), { variant: "success" });
  };

  const demoteItem = async (item: BoardItem, orderedSiblingIds?: readonly string[]) => {
    const targetParentId = computeDemoteParent(allItems, item.id, { orderedSiblingIds });
    if (!targetParentId) return;
    const ok = await reparentItem(item, targetParentId);
    if (ok && mounted.current) toast.show(t("treeView.demotedToast"), { variant: "success" });
  };

  // ── Inbox fast capture & triage (move to todo, attach under parent, change project) ──────────
  const quickCaptureInbox = async (rawTitle: string): Promise<boolean> => {
    const title = rawTitle.trim();
    if (!title || capturingInbox) return false;
    const filedPool = poolId ?? null;
    const targetProjectId = defaultProjectId && projects.some(project => project.id === defaultProjectId)
      ? defaultProjectId
      : filedPool && projects.some(project => project.id === filedPool)
        ? filedPool
        : INBOX_PROJECT_ID;
    const nextPoolId = filedPool && filedPool !== INBOX_PROJECT_ID ? filedPool : null;
    setCapturingInbox(true);
    try {
      const result = await perform(targetProjectId, {
        type: "create",
        fields: {
          kind: "task",
          status: "inbox",
          title: title.slice(0, 160),
          body: "",
          priority: "normal",
          pinned: false,
          poolId: nextPoolId,
          repoId: defaultRepoFor(nextPoolId),
          workType: "requirement",
          parentId: null,
        },
      });
      if (!result || !mounted.current) return false;
      toast.show(t("inboxView.capturedToast"), { variant: "success" });
      return true;
    } finally {
      if (mounted.current) setCapturingInbox(false);
    }
  };

  const moveInboxToTodo = async (item: BoardItem): Promise<boolean> => {
    const patch: Partial<NoteFields> = item.kind === "idea"
      ? { kind: "task", status: "todo", workType: item.workType ?? "requirement" }
      : { status: "todo" };
    const result = await perform(
      item.projectId,
      { type: "update", id: item.id, expectedRevision: item.revision, fields: patch },
      { key: itemKey(item), optimisticPatch: { itemId: item.id, projectId: item.projectId, fields: patch } },
    );
    if (!result || !mounted.current) return false;
    toast.show(t("inboxView.movedToTodoToast"), { variant: "success" });
    return true;
  };

  /** Attaches an Inbox item under a parent WorkNode and transitions it from `inbox -> todo` atomically. */
  const attachInboxToParent = async (item: BoardItem, nextParentId: string | null): Promise<boolean> => {
    if (nextParentId === null) return reparentItem(item, null);
    if (wouldCreateCycle(allItems, item.id, nextParentId)) {
      toast.show(t("treeView.cycleError"), { variant: "error" });
      return false;
    }
    const parent = allItems.find(entry => entry.id === nextParentId) ?? null;
    const itemPool = poolOf(item);
    const parentPool = parent ? poolOf(parent) : null;
    const inheritPool = itemPool === INBOX_PROJECT_ID && parentPool && parentPool !== INBOX_PROJECT_ID;
    const patch: Partial<NoteFields> = {
      parentId: nextParentId,
      status: "todo",
      ...(item.kind === "idea" ? { kind: "task", workType: item.workType ?? "requirement" } : {}),
      ...(inheritPool ? { poolId: parentPool, repoId: parent?.repoId ?? defaultRepoFor(parentPool) } : {}),
    };
    const result = await perform(
      item.projectId,
      { type: "update", id: item.id, expectedRevision: item.revision, fields: patch },
      { key: itemKey(item), optimisticPatch: { itemId: item.id, projectId: item.projectId, fields: patch } },
    );
    if (!result || !mounted.current) return false;
    void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id, includeDashboard: false });
    toast.show(t("inboxView.attachedToParentToast"), { variant: "success" });
    return true;
  };

  const changeItemPool = async (item: BoardItem, targetPoolId: string | null): Promise<boolean> => {
    const repoId = targetPoolId ? defaultRepoFor(targetPoolId) : null;
    const fields: Partial<NoteFields> = { poolId: targetPoolId, ...(repoId ? { repoId } : {}) };
    const result = await perform(
      item.projectId,
      { type: "update", id: item.id, expectedRevision: item.revision, fields },
      { key: itemKey(item), optimisticPatch: { itemId: item.id, projectId: item.projectId, fields } },
    );
    if (!result || !mounted.current) return false;
    toast.show(t("library.moved", { count: 1 }), { variant: "success" });
    return true;
  };

  const undoAutoTransition = async (item: BoardItem) => {
    setOperationError(null);
    setPendingKey(itemKey(item));
    try {
      await mutationService.undoAutoTransition({
        queryClient,
        hostId,
        projectId: item.projectId,
        itemId: item.id,
        execute: undoTaskTransitionCall,
      });
      if (mounted.current) toast.show(t("cockpit.undoAutoSuccess"), { variant: "success" });
    } catch (error) {
      if (mounted.current) setOperationError(errorText(error));
    } finally {
      if (mounted.current) setPendingKey(null);
    }
  };

  const dismissNeedsYouRefs = async (designRefs: string[]) => {
    if (!designRefs.length) return;
    const refSet = new Set(designRefs);
    queryClient.setQueriesData<SpaceInboxSnapshot | null>({ queryKey: ["project-notes", "space-inbox", hostId] }, current => {
      if (!current) return current;
      const nextNeeds = current.needsYou.filter(item => !(item.designKey && item.designSlug && refSet.has(`${item.designKey}/${item.designSlug}`)));
      return { ...current, needsYou: nextNeeds, totals: { ...current.totals, needsYouCount: nextNeeds.length } };
    });
    try {
      await dismissNeedsYouRpc({ designRefs });
      await invalidateProjectNotesQueries(queryClient, hostId, { includeDashboard: false, includeTaskContext: false });
      if (mounted.current) toast.show(t("cockpit.needsYouDismissed"), { variant: "success" });
    } catch (error) {
      await invalidateProjectNotesQueries(queryClient, hostId, { includeDashboard: false, includeTaskContext: false });
      if (mounted.current) setOperationError(errorText(error));
    }
  };

  const dismissNeedsYou = (entry: NeedsYouItem) => {
    if (!entry.designKey || !entry.designSlug) return;
    void dismissNeedsYouRefs([`${entry.designKey}/${entry.designSlug}`]);
  };

  const dismissAllNeedsYou = () => {
    const refs = [...new Set(
      (spaceInbox?.needsYou ?? [])
        .filter(entry => Boolean(entry.designKey && entry.designSlug))
        .map(entry => `${entry.designKey}/${entry.designSlug}`),
    )];
    if (refs.length) void dismissNeedsYouRefs(refs);
  };

  const openNeedsYou = (entry: NeedsYouItem) => {
    if ((entry.kind === "design_review" || entry.kind === "decision" || entry.kind === "dev_sync") && (entry.designKey || entry.designSlug)) {
      const matched = rawDesigns.find(design => (entry.designKey ? design.key === entry.designKey : true) && (!entry.designSlug || design.slug === entry.designSlug));
      if (matched) { openDesignEntry(matched); return; }
      if (entry.designKey && entry.designSlug) {
        openDesignEntry({
          key: entry.designKey,
          slug: entry.designSlug,
          title: sanitizeDesignLabel({ title: entry.title, slug: entry.designSlug, key: entry.designKey }, t("boot.designLabel")),
          commit: "",
          createdAt: entry.at,
          updatedAt: entry.at,
          archived: false,
          artboards: [],
          artboardRefs: [],
          live: true,
          ...(entry.poolId ? { poolId: entry.poolId } : {}),
          ...(entry.itemId ? { noteId: entry.itemId, taskIds: [entry.itemId] } : {}),
          ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}),
        });
        return;
      }
      if (entry.itemId && designs[entry.itemId]) { openDesign(entry.itemId, null, entry.designSlug ?? null); return; }
      openDesignFocus({ ...(entry.itemId ? { noteId: entry.itemId } : {}), slug: entry.designSlug ?? null });
      return;
    }
    if (entry.agentId && openAgent) { openAgent(entry.agentId); return; }
    if (entry.workspaceId) { openWorkspace(entry.workspaceId); return; }
    if (entry.itemId) {
      const matched = allItems.find(item => item.id === entry.itemId && item.deletedAt === null);
      if (matched) { openDetail(matched); return; }
    }
    switchView("spaces");
  };

  const openInboxSpace = useCallback((entry: SpaceInboxEntry) => {
    if (entry.agentId && openAgent) { openAgent(entry.agentId); return; }
    openWorkspace(entry.workspaceId);
  }, [openAgent, openWorkspace]);

  const instantStartSpace = async () => {
    if (startingSpace) return;
    const boundRepoId = inboxPoolId ? repoIdsFor(inboxPoolId)[0] ?? null : null;
    const boundRepo = boundRepoId ? projects.find(project => project.id === boundRepoId) ?? null : null;
    const workspacesApi = (paseo as { workspaces?: { create?: (input: Record<string, unknown>) => Promise<unknown> } } | null)?.workspaces;
    if (typeof workspacesApi?.create === "function") {
      try {
        setStartingSpace(true);
        const metadata = inboxPoolId ? { [WORKSPACE_META_KEYS.POOL_ID]: inboxPoolId } : undefined;
        let created: unknown = null;
        if (boundRepo?.path) {
          created = await workspacesApi.create({
            source: { kind: "directory", projectId: boundRepo.id, path: boundRepo.path },
            ...(metadata ? { metadata } : {}),
          });
        } else {
          try {
            created = await workspacesApi.create({
              source: { kind: "managed_directory" },
              ...(metadata ? { metadata } : {}),
            });
          } catch (managedError) {
            const fallbackRepo = repos[0] ? projects.find(project => project.id === repos[0]!.id) ?? null : null;
            if (fallbackRepo?.path) {
              created = await workspacesApi.create({
                source: { kind: "directory", projectId: fallbackRepo.id, path: fallbackRepo.path },
                ...(metadata ? { metadata } : {}),
              });
            } else {
              throw managedError;
            }
          }
        }
        const workspaceId = (created as { id?: string; ref?: { workspaceId?: string } } | null)?.id
          ?? (created as { ref?: { workspaceId?: string } } | null)?.ref?.workspaceId;
        if (workspaceId) {
          openWorkspace(workspaceId);
          void invalidateProjectNotesQueries(queryClient, hostId);
          return;
        }
        throw new Error(t("board.operationFailed"));
      } catch (error) {
        if (mounted.current) {
          toast.show(errorText(error), { variant: "error" });
        }
      } finally {
        if (mounted.current) setStartingSpace(false);
      }
      return;
    }
    toast.show(t("board.operationFailed"), { variant: "error" });
  };

  const { restoreVersion, repairHistory, confirmPurge, actionPurge, actionEmptyTrash, startNote } = createBoardActions({
    perform,
    mounted,
    toast,
    t,
    itemKey,
    closeDetailIfKey,
    closePrimary,
    dropQuick,
    boards,
    purgeItem,
    clearPurge: closeSub,
    purging,
    setPurging,
    starting,
    launches,
    orchestrate,
    queryClient,
    hostId,
    openAgent,
    setOperationError,
    setPendingKey,
  });

  const startInboxItem = async (item: BoardItem) => {
    const patch: Partial<NoteFields> = item.kind === "idea"
      ? { kind: "task", status: "doing", workType: item.workType ?? "requirement" }
      : { status: "doing" };
    const result = await perform(
      item.projectId,
      { type: "update", id: item.id, expectedRevision: item.revision, fields: patch },
      { key: itemKey(item), optimisticPatch: { itemId: item.id, projectId: item.projectId, fields: patch } },
    );
    if (!result || !mounted.current) return;
    const updated = result.item ?? result.board.items.find(entry => entry.id === item.id) ?? { ...item, ...patch };
    void startNote(updated);
  };

  const commitStatus = (item: BoardItem, next: TaskStatus) => {
    const fields: Partial<NoteFields> = item.kind === "idea" && next !== "inbox"
      ? { kind: "task", status: next, workType: item.workType ?? "requirement" }
      : { status: next };
    void perform(
      item.projectId,
      { type: "update", id: item.id, expectedRevision: item.revision, fields },
      {
        key: itemKey(item),
        optimisticPatch: { itemId: item.id, projectId: item.projectId, fields },
      },
    ).then(result => {
      if (!result) return;
      void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id, includeDashboard: false });
      if (!mounted.current) return;
      if (next === "done") { toast.show(t("board.movedStatus", { status: STATUS_LABELS.done }), { variant: "success" }); return; }
      if (item.status === "done") { toast.show(t("lifecycle.restoredToast"), { variant: "success" }); return; }
      if (!boardView && overlayState.primary === null) toast.show(t("board.movedStatus", { status: STATUS_LABELS[next] }), { variant: "success" });
    });
  };

  const submitConfirmDone = async () => {
    const pending = confirmDone;
    if (!pending) return;
    closeSub();
    if (pending.kind === "single") { commitStatus(pending.item, "done"); return; }
    if (pending.kind === "bulk") {
      await bulkChange(item => (item.kind === "idea" ? { kind: "task", status: "done", workType: item.workType ?? "requirement" } : { status: "done" }), pending.items);
      return;
    }
    await commitEdit(pending.projectId, pending.id, pending.expectedRevision, pending.fields, pending.returnTo);
  };

  // Stable row callbacks that always run the latest handlers, so memoized rows skip unrelated re-renders.
  const latest = useRef<NoteActions>(null as unknown as NoteActions);
  latest.current = {
    open: item => openDetail(item),
    start: item => { setOperationError(null); void startNote(item); },
    edit: item => {
      setOperationError(null);
      openEditor(editorFor(item), overlayState.primary?.kind === "detail" ? itemKey(item) : null);
    },
    copy: item => void copy(item.body || item.title),
    remove: item => void perform(
      item.projectId,
      { type: "delete", id: item.id, expectedRevision: item.revision },
      { key: itemKey(item), optimisticPatch: { itemId: item.id, projectId: item.projectId, deleted: "soft" } },
    ).then(result => {
      if (!result || !mounted.current) return;
      closeDetailIfKey(itemKey(item));
      if (showUndoToast) {
        const deletedRevision =
          result.item?.revision
          ?? result.board?.items?.find(entry => entry.id === item.id)?.revision
          ?? item.revision + 1;
        showUndoToast(t("board.trashed"), async () => {
          const restored = await perform(
            item.projectId,
            { type: "restore", id: item.id, expectedRevision: deletedRevision },
            { key: itemKey(item) },
          );
          if (restored && mounted.current) {
            toast.show(t("board.restoredKind", { kind: KIND_LABELS[item.kind] }), { variant: "success" });
          }
        });
      } else {
        toast.show(t("board.trashed"), { variant: "success" });
      }
    }),
    restore: item => void perform(
      item.projectId,
      { type: "restore", id: item.id, expectedRevision: item.revision },
      { key: itemKey(item) },
    ).then(result => {
      if (!result || !mounted.current) return;
      closeDetailIfKey(itemKey(item));
      toast.show(t("board.restoredKind", { kind: KIND_LABELS[item.kind] }), { variant: "success" });
    }),
    status: (item, next) => {
      if (item.status === next) return;
      if (isWorkItem(item) && next === "done" && needsDoneConfirm(item)) {
        openConfirmDone({ kind: "single", item });
        return;
      }
      commitStatus(item, next);
    },
    update: (item, fields) => void perform(
      item.projectId,
      { type: "update", id: item.id, expectedRevision: item.revision, fields },
      { key: itemKey(item), optimisticPatch: { itemId: item.id, projectId: item.projectId, fields } },
    ),
    undoAutoTransition: item => void undoAutoTransition(item),
    createSubtask: parent => createSubtask(parent),
    reparent: (item, nextParentId) => void reparentItem(item, nextParentId),
    promote: item => void promoteItem(item),
    demote: (item, orderedSiblingIds) => void demoteItem(item, orderedSiblingIds),
    moveToTodo: item => void moveInboxToTodo(item),
  };
  const actions = useMemo<NoteActions>(() => ({
    open: item => latest.current.open(item),
    start: item => latest.current.start(item),
    edit: item => latest.current.edit(item),
    copy: item => latest.current.copy(item),
    remove: item => latest.current.remove(item),
    restore: item => latest.current.restore(item),
    status: (item, next) => latest.current.status(item, next),
    update: (item, fields) => latest.current.update(item, fields),
    undoAutoTransition: item => latest.current.undoAutoTransition?.(item),
    createSubtask: parent => latest.current.createSubtask?.(parent),
    reparent: (item, nextParentId) => latest.current.reparent?.(item, nextParentId),
    promote: item => latest.current.promote?.(item),
    demote: (item, orderedSiblingIds) => latest.current.demote?.(item, orderedSiblingIds),
    moveToTodo: item => latest.current.moveToTodo?.(item),
  }), []);

  const stablePromote = useCallback((item: BoardItem) => { actions.promote?.(item); }, [actions]);
  const stableDemote = useCallback((item: BoardItem, sibs?: readonly string[]) => { actions.demote?.(item, sibs); }, [actions]);
  const stableReparent = useCallback((item: BoardItem, nextParentId: string | null) => { actions.reparent?.(item, nextParentId); }, [actions]);

  const latestFiling = useRef({ poolLabel, pools, defaultRepoFor });
  latestFiling.current = { poolLabel, pools, defaultRepoFor };
  const filing = useCallback((item: BoardItem) => ({
    poolName: latestFiling.current.poolLabel(item),
    pools: latestFiling.current.pools,
    onFiling: (nextPoolId: string | null) => {
      const repoId = nextPoolId ? latestFiling.current.defaultRepoFor(nextPoolId) : null;
      actions.update(item, { poolId: nextPoolId, ...(repoId ? { repoId } : {}) });
    },
  }), [actions]);

  const updateItem = async (item: BoardItem, fields: Partial<NoteFields>): Promise<boolean> =>
    Boolean(await perform(
      item.projectId,
      { type: "update", id: item.id, expectedRevision: item.revision, fields },
      { key: itemKey(item), optimisticPatch: { itemId: item.id, projectId: item.projectId, fields } },
    ));

  // Ref-proxy + empty-deps memo keeps every returned handler and the aggregate object referentially stable across
  // search keystrokes and single-item pending transitions, preventing cascading BoardActionsContext re-renders.
  const latestHandlers = useRef({
    unbindWorkspaceFrom,
    bulkChange,
    requestBulkDone,
    bulkDelete,
    moveSelected,
    reparentItem,
    promoteItem,
    demoteItem,
    quickCaptureInbox,
    moveInboxToTodo,
    attachInboxToParent,
    changeItemPool,
    undoAutoTransition,
    dismissNeedsYou,
    dismissAllNeedsYou,
    openNeedsYou,
    openInboxSpace,
    instantStartSpace,
    restoreVersion,
    repairHistory,
    confirmPurge,
    actionPurge,
    actionEmptyTrash,
    startNote,
    startInboxItem,
    submitConfirmDone,
    updateItem,
  });
  latestHandlers.current = {
    unbindWorkspaceFrom,
    bulkChange,
    requestBulkDone,
    bulkDelete,
    moveSelected,
    reparentItem,
    promoteItem,
    demoteItem,
    quickCaptureInbox,
    moveInboxToTodo,
    attachInboxToParent,
    changeItemPool,
    undoAutoTransition,
    dismissNeedsYou,
    dismissAllNeedsYou,
    openNeedsYou,
    openInboxSpace,
    instantStartSpace,
    restoreVersion,
    repairHistory,
    confirmPurge,
    actionPurge,
    actionEmptyTrash,
    startNote,
    startInboxItem,
    submitConfirmDone,
    updateItem,
  };

  return useMemo(() => ({
    unbindWorkspaceFrom: (launchId: string) => latestHandlers.current.unbindWorkspaceFrom(launchId),
    bulkChange: (fields: (item: BoardItem) => Partial<NoteFields>, targets?: BoardItem[]) =>
      latestHandlers.current.bulkChange(fields, targets),
    requestBulkDone: () => latestHandlers.current.requestBulkDone(),
    bulkDelete: () => latestHandlers.current.bulkDelete(),
    moveSelected: (targetPoolId: string | null) => latestHandlers.current.moveSelected(targetPoolId),
    reparentItem: (item: BoardItem, nextParentId: string | null) =>
      latestHandlers.current.reparentItem(item, nextParentId),
    promoteItem: (item: BoardItem) => latestHandlers.current.promoteItem(item),
    demoteItem: (item: BoardItem, orderedSiblingIds?: readonly string[]) =>
      latestHandlers.current.demoteItem(item, orderedSiblingIds),
    quickCaptureInbox: (rawTitle: string) => latestHandlers.current.quickCaptureInbox(rawTitle),
    moveInboxToTodo: (item: BoardItem) => latestHandlers.current.moveInboxToTodo(item),
    attachInboxToParent: (item: BoardItem, nextParentId: string | null) =>
      latestHandlers.current.attachInboxToParent(item, nextParentId),
    changeItemPool: (item: BoardItem, targetPoolId: string | null) =>
      latestHandlers.current.changeItemPool(item, targetPoolId),
    undoAutoTransition: (item: BoardItem) => latestHandlers.current.undoAutoTransition(item),
    dismissNeedsYou: (entry: NeedsYouItem) => latestHandlers.current.dismissNeedsYou(entry),
    dismissAllNeedsYou: () => latestHandlers.current.dismissAllNeedsYou(),
    openNeedsYou: (entry: NeedsYouItem) => latestHandlers.current.openNeedsYou(entry),
    openInboxSpace: (entry: SpaceInboxEntry) => latestHandlers.current.openInboxSpace(entry),
    instantStartSpace: () => latestHandlers.current.instantStartSpace(),
    restoreVersion: (item: BoardItem, revision: number) => latestHandlers.current.restoreVersion(item, revision),
    repairHistory: (item: BoardItem, expectedRevision: number) =>
      latestHandlers.current.repairHistory(item, expectedRevision),
    confirmPurge: () => latestHandlers.current.confirmPurge(),
    actionPurge: (item: BoardItem) => latestHandlers.current.actionPurge(item),
    actionEmptyTrash: () => latestHandlers.current.actionEmptyTrash(),
    startNote: (item: BoardItem, workflow?: string, profileId?: string) =>
      latestHandlers.current.startNote(item, workflow, profileId),
    startInboxItem: (item: BoardItem) => latestHandlers.current.startInboxItem(item),
    submitConfirmDone: () => latestHandlers.current.submitConfirmDone(),
    actions,
    stablePromote,
    stableDemote,
    stableReparent,
    filing,
    updateItem: (item: BoardItem, fields: Partial<NoteFields>) => latestHandlers.current.updateItem(item, fields),
  }), [actions, stablePromote, stableDemote, stableReparent, filing]);
}
