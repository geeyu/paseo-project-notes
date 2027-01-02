import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginWorkspaceLayout, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ComponentType } from "react";
import { Pressable, Text, View } from "react-native";
import { projectsRpc, readDashboardRpc, writeBoardRpc, type BoardItem, type BoardProject } from "../shared/board";
import { sanitizeDesignLabel } from "../shared/display-labels";
import { NO_REPO_ID } from "../shared/launch";
import { reconcileNowRpc, undoTaskTransitionRpc } from "../shared/reconcile";
import { designLibraryCreateBlankRpc, designLibraryListRpc } from "../shared/report-rpc";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { WORKSPACE_META_KEYS, spaceInboxRpc, spaceSetProjectRpc, spaceTotalsRpc, spaceUnbindTaskRpc, type SpaceInboxTask } from "../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { t } from "../shared/text";
import type { NotesServices } from "./board-controller";
import { repoOptionsOf } from "./board-selectors";
import type { CallRpc } from "./canvas/types";
import type { DesignDialogProps, TaskDialogProps } from "./design-popover";
import { useI18n } from "./i18n-client";
import { Badge, Banner, Button, NO_WRAP_LABEL, Spacer, UndoToast, errorMessage, fontSize, hairline, iconSize, space } from "./kit";
import { EmbeddedNativeModalHost } from "./platform/overlay-portal";
import type { DesignLinkPickerModalProps } from "./primitives/design-link-picker";
import { createRpcDispatcher, openDesignCanvas, resolveHostId } from "./primitives/host-bridge";
import { ReparentPicker } from "./primitives/reparent-picker";
import type { TaskNewDesignModal } from "./primitives/task-detail-shared";
import { queryKeys, useHostWorkspaceStateInvalidation, usePluginQueryClient } from "./queries/keys";
import { useTaskMutations } from "./queries/use-task-mutations";
import { SpaceDetailView, undoMarkerKey } from "./space-cockpit-tree";
import type { TaskCreateDraft, TaskCreateSheetProps } from "./task-create-sheet";

export type CockpitNotesServices = NotesServices & {
  openTaskDialog?: (itemId: string, agentId?: string, workspaceId?: string) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
};

export type TaskNewDesignModalProps = ComponentProps<typeof TaskNewDesignModal>;

/** Optional dialog surfaces injected lazily by `index.client.tsx` (or statically by `client/space-cockpit.tsx`). */
export interface SpaceCockpitDialogs {
  DesignDialog: ComponentType<DesignDialogProps>;
  TaskDialog: ComponentType<TaskDialogProps>;
  TaskCreateSheet: ComponentType<TaskCreateSheetProps>;
  DesignLinkPickerModal?: ComponentType<DesignLinkPickerModalProps>;
  TaskNewDesignModal?: ComponentType<TaskNewDesignModalProps>;
}

export type SpaceCockpitPanelProps = PluginWorkspacePanelProps & {
  services?: CockpitNotesServices;
  dialogs?: SpaceCockpitDialogs;
};

function safeClient<K extends keyof typeof paseoClient>(k: K): (typeof paseoClient)[K] | undefined {
  try { return paseoClient[k]; } catch { return undefined; }
}

const rawUseWorkspace = safeClient("useWorkspace");
const rawUseWorkspaceLayout = safeClient("useWorkspaceLayout");

const useWorkspacePoolId: (workspaceId: string) => string | null = typeof rawUseWorkspace === "function"
  ? wsId => { const val = rawUseWorkspace(wsId, w => w.metadata?.[WORKSPACE_META_KEYS.POOL_ID]); return typeof val === "string" && val.trim() ? val.trim() : null; }
  : () => null;
const useCockpitWorkspaceLayout: (wsId: string) => PluginWorkspaceLayout | null =
  typeof rawUseWorkspaceLayout === "function" ? wsId => rawUseWorkspaceLayout(wsId) : () => null;

function spaceTaskToBoardItem(task: SpaceInboxTask): BoardItem {
  return {
    id: task.itemId,
    projectId: task.projectId,
    kind: "task",
    title: task.title,
    body: task.body,
    status: task.status,
    priority: task.priority,
    pinned: task.pinned,
    parentId: task.parentId ?? null,
    poolId: task.poolId ?? null,
    repoId: task.repoId ?? null,
    workType: task.workType,
    snapshot: task.snapshot ?? undefined,
    autoSummary: task.autoSummary,
    lastActor: task.lastActor,
    completedAt: null,
    revision: task.revision,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    deletedAt: null,
  };
}

/** Pure local spinoff draft builder (mirrors `buildSpinoffDraft` without statically pulling `task-create-sheet.tsx` into `cockpit-chunk`). */
function buildCockpitSpinoffDraft(
  task: SpaceInboxTask,
  fallbackPoolId: string | null,
  fallbackRepoId: string | null,
  designTitles: ReadonlyMap<string, string>,
): TaskCreateDraft {
  const cleanBody = task.body?.trim() ? task.body.trim().slice(0, 32000) : "";
  const resolvedParentId = task.itemId ?? null;
  const serializedDesignTitles: Record<string, string> = {};
  designTitles.forEach((value, key) => {
    if (value) serializedDesignTitles[key] = value;
  });
  return {
    title: task.title,
    body: cleanBody,
    status: "todo",
    workType: task.workType ?? "requirement",
    priority: task.priority ?? "normal",
    poolId: task.poolId ?? fallbackPoolId ?? null,
    repoId: task.repoId ?? fallbackRepoId ?? null,
    parentId: resolvedParentId,
    ...(resolvedParentId ? { parentTitle: task.title } : {}),
    ...(task.projectId ? { parentProjectId: task.projectId } : {}),
    sourceDesignRefs: task.designRefs ?? [],
    ...(Object.keys(serializedDesignTitles).length > 0 ? { designTitles: serializedDesignTitles } : {}),
  };
}

/**
 * Focused Current Space panel (`project-notes`) decoupled from heavy dialog bundles.
 * Production `cockpit-chunk` mounts this directly with lazy `dialogs-chunk` surfaces injected by `index.client.tsx`.
 */
export function SpaceCockpitPanelBase({ theme, host, layout, workspaceId, navigation, tab, openScreen, services, dialogs }: SpaceCockpitPanelProps) {
  useI18n({ full: true });
  const { colors } = theme;
  const hostId = resolveHostId(host);
  const queryClient = usePluginQueryClient();
  const wsLayout = useCockpitWorkspaceLayout(workspaceId);
  const toast = useToast();

  const readInbox = paseoClient.useRpc(spaceInboxRpc);
  const readSpaceTotals = paseoClient.useRpc(spaceTotalsRpc);
  const setSpaceProject = paseoClient.useRpc(spaceSetProjectRpc);
  const unbindSpaceTask = paseoClient.useRpc(spaceUnbindTaskRpc);
  const readTaxonomy = paseoClient.useRpc(readTaxonomyRpc);
  const readProjects = paseoClient.useRpc(projectsRpc);
  const readDashboard = paseoClient.useRpc(readDashboardRpc);
  const writeBoard = paseoClient.useRpc(writeBoardRpc);
  const reconcileNow = paseoClient.useRpc(reconcileNowRpc);
  const undoTaskTransition = paseoClient.useRpc(undoTaskTransitionRpc);
  const listDesigns = paseoClient.useRpc(designLibraryListRpc);
  const createBlankDesign = paseoClient.useRpc(designLibraryCreateBlankRpc);

  const metaPoolId = useWorkspacePoolId(workspaceId);

  const [poolOverride, setPoolOverride] = useState<string | null | undefined>(undefined);
  const [poolBusy, setPoolBusy] = useState(false);
  const [organizing, setOrganizing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [undoneTasks, setUndoneTasks] = useState<Record<string, boolean>>({});
  const [localTaskDialog, setLocalTaskDialog] = useState<{ itemId: string; initialEdit?: boolean } | null>(null);
  const [localDesignDialog, setLocalDesignDialog] = useState<{ designKey?: string; slug: string; itemId?: string; workspaceId?: string } | null>(null);
  const [reparentTask, setReparentTask] = useState<SpaceInboxTask | null>(null);
  const [linkDesignTask, setLinkDesignTask] = useState<SpaceInboxTask | null>(null);
  const [newDesignTarget, setNewDesignTarget] = useState<{ task: SpaceInboxTask; poolId: string | null } | null>(null);
  const [sheet, setSheet] = useState<{ open: boolean; mode: "create" | "subtask" | "spinoff"; workspaceId: string | null; draft?: TaskCreateDraft }>({ open: false, mode: "create", workspaceId });
  const [unbindingIds, setUnbindingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [undoToast, setUndoToast] = useState<{ id: number; message: string; undoLabel: string; onUndo: () => Promise<void> } | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const undoSeqRef = useRef(0);

  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => {
    setPoolOverride(undefined);
    setLocalTaskDialog(null);
    setLocalDesignDialog(null);
    setReparentTask(null);
    setLinkDesignTask(null);
    setNewDesignTarget(null);
    setUndoToast(null);
  }, [workspaceId]);

  const projectsKey = useMemo(() => queryKeys.projects(hostId), [hostId]);
  const inboxKey = useMemo(() => queryKeys.spaceInbox(hostId, workspaceId), [hostId, workspaceId]);
  const inboxQuery = useQuery({
    queryKey: inboxKey,
    queryFn: () => readInbox({ workspaceId, includeBody: true }),
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const totalsQuery = useQuery({
    queryKey: queryKeys.spaceTotals(hostId),
    queryFn: async () => {
      try {
        return await readSpaceTotals({});
      } catch {
        return null;
      }
    },
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const taxonomyQuery = useQuery({ queryKey: queryKeys.taxonomy(hostId), queryFn: () => readTaxonomy({}).catch(() => ({ revision: 0, pools: [] as Pool[], filters: [] })), staleTime: 30_000, refetchOnWindowFocus: false, retry: false });
  const projectsQuery = useQuery({ queryKey: projectsKey, queryFn: () => readProjects({}).catch(() => ({ projects: [] as BoardProject[] })), staleTime: 30_000, refetchOnWindowFocus: false, retry: false });
  const designsQuery = useQuery({
    queryKey: queryKeys.designs(hostId, `workspace:${workspaceId}`),
    queryFn: () => listDesigns({ filter: "designs", workspaceId, onlyWorkspace: true, includeComments: false }).catch(() => ({ designs: [] as DesignLibraryEntryView[] })),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  useHostWorkspaceStateInvalidation({ queryClient, hostId, workspaceId, debounceMs: 250 });

  const callMutationRpc = useMemo<CallRpc>(
    () => createRpcDispatcher<CallRpc>([
      [writeBoardRpc, writeBoard],
      [undoTaskTransitionRpc, undoTaskTransition],
      [designLibraryCreateBlankRpc, createBlankDesign],
    ]),
    [writeBoard, undoTaskTransition, createBlankDesign],
  );

  const mutations = useTaskMutations({ callRpc: callMutationRpc, queryClient, hostId, onMutated: () => setError(null), onError: setError });

  const inbox = inboxQuery.data ?? null;
  const pools = taxonomyQuery.data?.pools ?? [];
  const hostDesigns = useMemo(() => (designsQuery.data?.designs ?? []).filter(d => d.kind !== "report" && d.key !== "reports"), [designsQuery.data?.designs]);
  const repos = useMemo(() => repoOptionsOf(projectsQuery.data?.projects ?? []), [projectsQuery.data?.projects]);

  const currentSpaceEntry = useMemo(() => inbox?.spaces.find(e => e.workspaceId === workspaceId) ?? null, [inbox, workspaceId]);
  const spaceBoardItems = useMemo(
    () => (currentSpaceEntry?.linkedTasks ?? []).map(spaceTaskToBoardItem),
    [currentSpaceEntry?.linkedTasks],
  );
  const globalTasksQuery = useQuery({
    queryKey: ["project-notes", "cockpit-global-tasks", hostId],
    enabled: reparentTask !== null || sheet.open,
    queryFn: async () => {
      try {
        const res = await readDashboard({ projection: "summary", includeTrash: false });
        if (res && !("unchanged" in res && res.unchanged)) {
          return (res.boards ?? []).flatMap(b => b?.items ?? []).filter((e): e is BoardItem => Boolean(e) && e.deletedAt === null);
        }
      } catch {
        // Fall back to dashboard cache or current Space tasks.
      }
      return null;
    },
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const globalBoardItems = useMemo(() => {
    if (globalTasksQuery.data && globalTasksQuery.data.length > 0) return globalTasksQuery.data;
    for (const [, cached] of queryClient.getQueriesData<{ boards?: Array<{ items?: BoardItem[] }> }>({
      queryKey: queryKeys.dashboard(hostId),
    })) {
      const cachedItems = cached?.boards?.flatMap(b => b?.items ?? []).filter((e): e is BoardItem => Boolean(e) && e.deletedAt === null) ?? [];
      if (cachedItems.length > 0) return cachedItems;
    }
    return spaceBoardItems;
  }, [globalTasksQuery.data, queryClient, hostId, spaceBoardItems]);
  const needsYouCount = totalsQuery.data?.needsYouCount ?? inbox?.totals.needsYouCount ?? 0;
  const currentActiveTaskCount = useMemo(() => (currentSpaceEntry?.linkedTasks ?? []).filter(task => task.status !== "done").length, [currentSpaceEntry]);

  const { setTitle } = tab ?? {};
  useEffect(() => {
    if (typeof setTitle !== "function") return;
    setTitle(needsYouCount > 0 ? t("boot.headerHubNeeds", { count: needsYouCount }) : currentActiveTaskCount > 0 ? t("boot.headerHubLabel", { count: currentActiveTaskCount }) : t("cockpit.currentSpaceTitle"));
  }, [setTitle, needsYouCount, currentActiveTaskCount]);

  const workspaceAgentId = useMemo(() => {
    if (currentSpaceEntry?.agentId) return currentSpaceEntry.agentId;
    return services?.directory.ready() ? services.directory.list().find(a => a.workspaceId === workspaceId)?.id ?? null : null;
  }, [currentSpaceEntry, services, workspaceId]);

  const handleSelectPool = useCallback(async (targetWsId: string, poolId: string | null) => {
    setPoolOverride(poolId);
    setPoolBusy(true);
    setError(null);
    try {
      await setSpaceProject({ workspaceId: targetWsId, poolId, migrateSpaceTasks: true });
      if (!mountedRef.current) return;
      toast.show(t("cockpit.projectSwitched"), { variant: "success" });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.spaceInbox(hostId, targetWsId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.spaceTotals(hostId) }),
      ]);
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err, t("board.operationFailed")));
    } finally {
      if (mountedRef.current) {
        setPoolOverride(undefined);
        setPoolBusy(false);
      }
    }
  }, [setSpaceProject, toast, queryClient, hostId]);

  const handleOrganize = useCallback(async (targetWsId: string, targetAgentId?: string | null) => {
    if (organizing) return;
    setOrganizing(true);
    setError(null);
    try {
      const res = await reconcileNow({ scope: "workspace", workspaceId: targetWsId, ...(targetAgentId ? { agentId: targetAgentId } : {}), dryRun: false });
      if (!mountedRef.current) return;
      if (res.aiStatus === "unavailable" || res.aiStatus === "failed") {
        toast.show(t("cockpit.aiUnavailable", { error: res.error || res.skippedReason || t("board.operationFailed") }), { variant: "warning" });
        return;
      }
      toast.show(t("boot.summaryDone"), { variant: "success" });
      if (res.changedCount > 0) {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.spaceInbox(hostId, targetWsId) }),
          queryClient.invalidateQueries({ queryKey: queryKeys.spaceTotals(hostId) }),
          queryClient.invalidateQueries({ queryKey: queryKeys.designs(hostId, `workspace:${targetWsId}`) }),
        ]);
      }
    } catch (err) {
      if (mountedRef.current) { const msg = errorMessage(err, t("board.operationFailed")); toast.error(msg); setError(msg); }
    } finally {
      if (mountedRef.current) setOrganizing(false);
    }
  }, [organizing, reconcileNow, toast, queryClient, hostId]);

  const handleCycleTaskStatus = useCallback(async (task: SpaceInboxTask) => {
    await mutations.cycleStatus({ id: task.itemId, projectId: task.projectId, revision: task.revision, status: task.status });
  }, [mutations]);

  const handleReparentTask = useCallback(async (task: SpaceInboxTask, nextParentId: string | null) => {
    await mutations.reparent({ id: task.itemId, projectId: task.projectId, revision: task.revision, parentId: task.parentId ?? null }, nextParentId);
  }, [mutations]);

  const handleUndoTask = useCallback(async (task: SpaceInboxTask) => {
    const res = await mutations.undoAutoTransition({ id: task.itemId, projectId: task.projectId });
    if (res && mountedRef.current) {
      setUndoneTasks(prev => ({ ...prev, [undoMarkerKey(task)]: true }));
      toast.show(t("cockpit.undoAutoSuccess"), { variant: "success" });
    }
  }, [mutations, toast]);

  const onSelectPool = useCallback((wsId: string, poolId: string | null) => {
    void handleSelectPool(wsId, poolId);
  }, [handleSelectPool]);

  const onOrganize = useCallback((wsId: string, agentId?: string | null) => {
    void handleOrganize(wsId, agentId);
  }, [handleOrganize]);

  const onCreateTask = useCallback((wsId: string, poolId: string | null) => {
    const targetPool = poolId ? pools.find(p => p.id === poolId) ?? null : null;
    const hasBoundRepo = Boolean(targetPool?.repoIds?.some(id => repos.some(r => r.id === id)));
    const prefillNoRepo = !currentSpaceEntry?.projectId && !hasBoundRepo;
    setSheet({
      open: true,
      mode: "create",
      workspaceId: wsId,
      draft: { poolId, ...(prefillNoRepo ? { repoId: NO_REPO_ID } : {}) },
    });
  }, [pools, repos, currentSpaceEntry?.projectId]);

  const onAddSubtask = useCallback((wsId: string, task: SpaceInboxTask, fallbackPoolId: string | null) => {
    setSheet({
      open: true,
      mode: "subtask",
      workspaceId: wsId,
      draft: { parentId: task.itemId, parentTitle: task.title, parentProjectId: task.projectId, poolId: task.poolId ?? fallbackPoolId, repoId: task.repoId ?? null },
    });
  }, []);

  const onSpinoffTask = useCallback((task: SpaceInboxTask, fallbackPoolId: string | null) => {
    const designTitles = new Map<string, string>();
    for (const d of currentSpaceEntry?.linkedDesigns ?? []) {
      const label = sanitizeDesignLabel({ title: d.title, slug: d.slug, key: d.key }, "");
      if (!label) continue;
      designTitles.set(`${d.key}/${d.slug}`, label);
      if (d.slug && !designTitles.has(d.slug)) designTitles.set(d.slug, label);
    }
    for (const d of hostDesigns) {
      const label = sanitizeDesignLabel({ title: d.title, slug: d.slug, key: d.key }, "");
      if (!label) continue;
      if (!designTitles.has(`${d.key}/${d.slug}`)) designTitles.set(`${d.key}/${d.slug}`, label);
      if (d.slug && !designTitles.has(d.slug)) designTitles.set(d.slug, label);
    }
    setSheet({ open: true, mode: "spinoff", workspaceId: null, draft: buildCockpitSpinoffDraft(task, fallbackPoolId, task.repoId ?? null, designTitles) });
  }, [currentSpaceEntry?.linkedDesigns, hostDesigns]);

  const onCycleTaskStatus = useCallback((task: SpaceInboxTask) => {
    void handleCycleTaskStatus(task);
  }, [handleCycleTaskStatus]);

  const onUndoTask = useCallback((task: SpaceInboxTask) => {
    void handleUndoTask(task);
  }, [handleUndoTask]);

  const effectiveBusyIds = useMemo(() => {
    if (unbindingIds.size === 0) return mutations.busyIds;
    const merged = new Set(mutations.busyIds);
    for (const id of unbindingIds) merged.add(id);
    return merged;
  }, [mutations.busyIds, unbindingIds]);

  const handleUnbindTask = useCallback(async (task: SpaceInboxTask) => {
    if (unbindingIds.has(task.itemId)) return;
    setError(null);
    setUnbindingIds(prev => { const next = new Set(prev); next.add(task.itemId); return next; });
    try {
      await unbindSpaceTask({ workspaceId, itemId: task.itemId });
      if (!mountedRef.current) return;
      toast.show(t("cockpit.unboundTaskToast"), { variant: "success" });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.spaceInbox(hostId, workspaceId) }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "space-inbox", hostId] }),
        queryClient.invalidateQueries({ queryKey: queryKeys.spaceTotals(hostId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.dashboard(hostId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, task.itemId) }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", hostId] }),
        queryClient.invalidateQueries({ queryKey: ["project-notes", "chat-footer", hostId] }),
      ]);
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err, t("board.operationFailed")));
    } finally {
      if (mountedRef.current) {
        setUnbindingIds(prev => {
          if (!prev.has(task.itemId)) return prev;
          const next = new Set(prev);
          next.delete(task.itemId);
          return next;
        });
      }
    }
  }, [unbindingIds, unbindSpaceTask, workspaceId, toast, queryClient, hostId]);

  const handleDeleteTask = useCallback(async (task: SpaceInboxTask) => {
    const res = await mutations.deleteTaskWithRevision({
      id: task.itemId,
      projectId: task.projectId,
      revision: task.revision,
      parentId: task.parentId ?? null,
    });
    if (!res.ok || !mountedRef.current) return;
    const deletedRevision = res.revision;
    const seq = ++undoSeqRef.current;
    setUndoToast({
      id: seq,
      message: t("board.trashed"),
      undoLabel: t("board.undoAction"),
      onUndo: async () => {
        const restored = await mutations.restoreTask(task.projectId, task.itemId, deletedRevision, {
          parentId: task.parentId ?? null,
        });
        if (restored && mountedRef.current) {
          toast.show(t("board.restoredKind", { kind: t("board.taskNoun") }), { variant: "success" });
        }
      },
    });
  }, [mutations, toast]);

  const onUnbindTask = useCallback((task: SpaceInboxTask) => {
    void handleUnbindTask(task);
  }, [handleUnbindTask]);

  const onDeleteTask = useCallback((task: SpaceInboxTask) => {
    void handleDeleteTask(task);
  }, [handleDeleteTask]);

  const executeUndoToast = useCallback(async () => {
    if (!undoToast || undoBusy) return;
    const currentId = undoToast.id;
    setUndoBusy(true);
    try {
      await undoToast.onUndo();
    } finally {
      if (mountedRef.current) {
        setUndoBusy(false);
        setUndoToast(prev => (prev?.id === currentId ? null : prev));
      }
    }
  }, [undoToast, undoBusy]);

  const openDesignTarget = useCallback((design: { key?: string | null; slug: string; taskIds?: readonly string[]; workspaceId?: string | null; multipleInSpace?: boolean }) => {
    const taskId = design.taskIds?.[0] ?? null;
    const normalizedKey = design.key?.trim() || undefined;
    const normalizedSlug = design.slug.trim();
    const isHostSpace = !design.workspaceId || design.workspaceId === workspaceId;
    if (isHostSpace) {
      setLocalTaskDialog(null);
      setLocalDesignDialog({
        designKey: normalizedKey,
        slug: normalizedSlug,
        itemId: taskId ?? undefined,
        workspaceId: design.workspaceId ?? workspaceId,
      });
      return;
    }
    openDesignCanvas({ services, openScreen }, normalizedKey ? `${normalizedKey}/${normalizedSlug}` : normalizedSlug, {
      workspaceId: null,
      taskId: null,
      agentId: null,
      slug: normalizedSlug,
      exact: true,
    });
  }, [workspaceId, services, openScreen]);

  const openTaskDetail = useCallback((task: SpaceInboxTask) => {
    setLocalDesignDialog(null);
    setLocalTaskDialog({ itemId: task.itemId });
  }, []);

  const openTaskEdit = useCallback((task: SpaceInboxTask) => {
    setLocalDesignDialog(null);
    setLocalTaskDialog({ itemId: task.itemId, initialEdit: true });
  }, []);

  const openGlobalWorkbench = useCallback(() => {
    openScreen({ screenId: "notes", params: { view: "spaces" } });
  }, [openScreen]);

  const handleCreateDesign = useCallback((_wsId: string, poolId: string | null) => {
    const primaryTask = currentSpaceEntry?.linkedTasks[0] ?? null;
    if (primaryTask && dialogs?.TaskNewDesignModal) {
      setLocalTaskDialog(null);
      setLocalDesignDialog(null);
      setNewDesignTarget({ task: primaryTask, poolId });
      return;
    }
    openScreen({ screenId: "notes", params: { view: "designs", ...(poolId ? { pool: poolId } : {}) } });
  }, [currentSpaceEntry?.linkedTasks, dialogs?.TaskNewDesignModal, openScreen]);

  const handleLinkDesign = useCallback((_wsId: string, primaryTask: SpaceInboxTask | null) => {
    if (primaryTask && dialogs?.DesignLinkPickerModal) {
      setLocalTaskDialog(null);
      setLocalDesignDialog(null);
      setLinkDesignTask(primaryTask);
      return;
    }
    const poolId = poolOverride !== undefined ? poolOverride : (metaPoolId ?? currentSpaceEntry?.poolId ?? null);
    openScreen({ screenId: "notes", params: { view: "designs", ...(poolId ? { pool: poolId } : {}) } });
  }, [dialogs?.DesignLinkPickerModal, poolOverride, metaPoolId, currentSpaceEntry?.poolId, openScreen]);

  const displayError = error ?? (inboxQuery.isError && !inbox ? errorMessage(inboxQuery.error, t("board.readFailed")) : null);

  const DesignDialogComponent = dialogs?.DesignDialog;
  const TaskDialogComponent = dialogs?.TaskDialog;
  const TaskCreateSheetComponent = dialogs?.TaskCreateSheet;
  const DesignLinkPickerComponent = dialogs?.DesignLinkPickerModal;
  const TaskNewDesignComponent = dialogs?.TaskNewDesignModal;

  const modalHostOpen = Boolean(
    (localTaskDialog && TaskDialogComponent)
    || (localDesignDialog && DesignDialogComponent)
    || (sheet.open && TaskCreateSheetComponent)
    || (linkDesignTask && DesignLinkPickerComponent)
    || (newDesignTarget && TaskNewDesignComponent)
    || reparentTask,
  );

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {/* Clean Current Space Header */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          columnGap: space.xs + 2,
          rowGap: space.xs,
          minHeight: 44,
          paddingHorizontal: space.md,
          paddingVertical: space.xs,
          borderBottomWidth: hairline,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface0,
        }}
      >
        <Icon name="ListChecks" size={iconSize.lg} color={colors.foregroundMuted} />
        <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
          {t("cockpit.currentSpaceTitle")}
        </Text>
        {currentActiveTaskCount > 0 ? (
          <Badge theme={theme} label={String(currentActiveTaskCount)} tone="neutral" />
        ) : null}
        <Spacer />
        {needsYouCount > 0 ? (
          <Pressable
            testID="cockpit-needs-you-badge"
            accessibilityRole="button"
            accessibilityLabel={t("boot.headerHubNeeds", { count: needsYouCount })}
            onPress={openGlobalWorkbench}
            hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
            style={({ pressed }) => ({ flexShrink: 0, opacity: pressed ? 0.75 : 1 })}
          >
            <Badge theme={theme} icon="TriangleAlert" tone="warning" label={String(needsYouCount)} />
          </Pressable>
        ) : null}
        <Button
          testID="cockpit-open-global-workbench"
          theme={theme}
          size="sm"
          variant="ghost"
          compact={layout.compact}
          icon="LayoutGrid"
          label={t("cockpit.openGlobalWorkbench")}
          onPress={openGlobalWorkbench}
        />
      </View>

      {displayError ? (
        <View style={{ paddingHorizontal: space.md, paddingTop: space.sm }}>
          <Banner theme={theme} tone="danger" message={displayError} onDismiss={() => setError(null)} />
        </View>
      ) : null}

      <SpaceDetailView
        theme={theme}
        compact={layout.compact}
        hostId={hostId}
        workspaceId={workspaceId}
        entry={currentSpaceEntry}
        pools={pools}
        poolIdOverride={poolOverride}
        metaPoolId={metaPoolId}
        extraDesigns={hostDesigns}
        loading={inboxQuery.isPending}
        organizing={organizing}
        busyIds={effectiveBusyIds}
        poolBusy={poolBusy}
        undoneTasks={undoneTasks}
        wsLayout={wsLayout}
        onSelectPool={onSelectPool}
        onOrganize={onOrganize}
        onCreateTask={onCreateTask}
        onAddSubtask={onAddSubtask}
        onSpinoffTask={onSpinoffTask}
        onCycleTaskStatus={onCycleTaskStatus}
        onReparentTask={handleReparentTask}
        onUndoTask={onUndoTask}
        onUnbindTask={onUnbindTask}
        onDeleteTask={onDeleteTask}
        onOpenTaskDetail={openTaskDetail}
        onEditTask={openTaskEdit}
        onOpenDesign={openDesignTarget}
        onCreateDesign={handleCreateDesign}
        onLinkDesign={handleLinkDesign}
        onRequestReparent={setReparentTask}
      />

      <EmbeddedNativeModalHost
        open={modalHostOpen}
        onRequestClose={() => {
          if (reparentTask) setReparentTask(null);
          else if (linkDesignTask) setLinkDesignTask(null);
          else if (newDesignTarget) setNewDesignTarget(null);
          else if (localDesignDialog) setLocalDesignDialog(null);
          else if (localTaskDialog) setLocalTaskDialog(null);
          else if (sheet.open) setSheet(prev => ({ ...prev, open: false }));
        }}
      >
        {localTaskDialog && TaskDialogComponent ? (
          <TaskDialogComponent
            theme={theme}
            host={host}
            layout={layout}
            itemId={localTaskDialog.itemId}
            initialEdit={localTaskDialog.initialEdit}
            currentAgentId={workspaceAgentId}
            wsLayout={wsLayout}
            workspaceProjectId={currentSpaceEntry?.projectId ?? null}
            openAgent={agentId => navigation?.openAgent?.({ agentId })}
            openScreen={openScreen}
            pools={pools}
            repos={repos}
            onClose={() => setLocalTaskDialog(null)}
            onSelectTask={nextId => setLocalTaskDialog({ itemId: nextId })}
            onOpenDesign={design => {
              const targetTaskId = localTaskDialog.itemId;
              setLocalTaskDialog(null);
              setLocalDesignDialog({
                designKey: design.key?.trim() || undefined,
                slug: design.slug,
                itemId: targetTaskId,
                workspaceId,
              });
            }}
          />
        ) : null}

        {localDesignDialog && DesignDialogComponent ? (
          <DesignDialogComponent
            theme={theme}
            host={host}
            layout={layout}
            itemId={localDesignDialog.itemId}
            slug={localDesignDialog.slug}
            designKey={localDesignDialog.designKey}
            mode="latest"
            workspaceId={localDesignDialog.workspaceId ?? workspaceId}
            currentAgentId={workspaceAgentId}
            openAgent={agentId => navigation?.openAgent?.({ agentId })}
            openScreen={openScreen}
            onClose={() => setLocalDesignDialog(null)}
          />
        ) : null}

        {reparentTask ? (
          <ReparentPicker
            itemId={reparentTask.itemId}
            currentParentId={reparentTask.parentId ?? null}
            items={globalBoardItems}
            pools={pools}
            theme={theme}
            open
            compact={layout.compact}
            busy={mutations.busyIds.has(reparentTask.itemId)}
            onClose={() => setReparentTask(null)}
            onSelectParent={async nextParentId => {
              await handleReparentTask(reparentTask, nextParentId);
              if (mountedRef.current) setReparentTask(null);
            }}
          />
        ) : null}

        {linkDesignTask && DesignLinkPickerComponent ? (
          <DesignLinkPickerComponent
            theme={theme}
            hostId={hostId}
            taskId={linkDesignTask.itemId}
            open
            compact={layout.compact}
            initialLinkedRefs={linkDesignTask.designRefs}
            onClose={() => setLinkDesignTask(null)}
          />
        ) : null}

        {newDesignTarget && TaskNewDesignComponent ? (
          <TaskNewDesignComponent
            theme={theme}
            hostId={hostId}
            item={{ id: newDesignTarget.task.itemId, title: newDesignTarget.task.title }}
            poolId={newDesignTarget.poolId}
            open
            compact={layout.compact}
            defaultMode="manual"
            callRpc={callMutationRpc}
            onCreatedBlank={created => {
              const targetTaskId = newDesignTarget.task.itemId;
              setNewDesignTarget(null);
              setLocalDesignDialog({
                designKey: created.key,
                slug: created.slug,
                itemId: targetTaskId,
                workspaceId,
              });
            }}
            onClose={() => setNewDesignTarget(null)}
          />
        ) : null}

        {sheet.open && TaskCreateSheetComponent ? (
          <TaskCreateSheetComponent
            open={sheet.open}
            onClose={() => setSheet(prev => ({ ...prev, open: false }))}
            theme={theme}
            hostId={hostId}
            compact={layout.compact}
            pools={pools}
            repos={repos}
            allItems={globalBoardItems}
            workspaceId={sheet.workspaceId}
            agentId={sheet.workspaceId ? workspaceAgentId : null}
            projectlessSpace={sheet.workspaceId ? !currentSpaceEntry?.projectId : false}
            mode={sheet.mode}
            initialDraft={sheet.draft}
            onOpenAgent={agentId => navigation?.openAgent?.({ agentId })}
            onOpenWorkspace={wsId => navigation?.openWorkspace?.({ workspaceId: wsId })}
          />
        ) : null}
      </EmbeddedNativeModalHost>

      <UndoToast
        theme={theme}
        visible={undoToast !== null}
        toastKey={undoToast?.id}
        message={undoToast?.message ?? ""}
        undoLabel={undoToast?.undoLabel ?? t("board.undoAction")}
        busy={undoBusy}
        onUndo={executeUndoToast}
        onDismiss={() => setUndoToast(null)}
        testID="cockpit-undo-toast"
      />
    </View>
  );
}
