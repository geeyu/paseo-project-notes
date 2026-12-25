import type { PluginTheme } from "@getpaseo/plugin";
import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginWorkspaceLayout, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { Icon, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createElement, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { projectsRpc, readDashboardRpc, readTaskContextRpc, writeBoardRpc, type BoardItem, type BoardProject } from "../shared/board";
import { designStatusRpc, type DesignStatus } from "../shared/launch";
import { undoTaskTransitionRpc } from "../shared/reconcile";
import { spaceInboxRpc, type PagePeekParams } from "../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { t as translateKey } from "../shared/i18n";
import { t } from "../shared/text";
import { ancestorChain, buildWorkTree, collectDescendantIds, flattenWorkTree, type WorkTreeNode } from "../shared/tree";
import type { NotesServices } from "./board-controller";
import { isWorkItem, repoOptionsOf } from "./board-selectors";
import type { CallRpc } from "./canvas/types";
import { designStatusBadge } from "./design";
import { useI18n } from "./i18n-client";
import { Badge, Banner, Button, EmptyState, IconButton, StatusDot, fontSize, hairline, radius, relativeTime, space, toneColor, type Tone } from "./kit";
import { NoteBody } from "./media";
import { openCommitDiffPanel, openDesignCanvas, openFilePanel, openSpaceWorkspace, openTaskPeek, resolveHostId } from "./primitives/host-bridge";
import { ReparentPicker } from "./primitives/reparent-picker";
import { TaskBreadcrumbs } from "./primitives/task-breadcrumbs";
import { TaskSnapshotCard, isLocalPathRef } from "./primitives/task-snapshot-card";
import { StatusGlyph, StatusSegmented, statusLabel, type Status } from "./primitives/task-status";
import { invalidateProjectNotesQueries, queryKeys, useHostWorkspaceStateInvalidation } from "./queries/keys";
import { useTaskMutations } from "./queries/use-task-mutations";
import { readableBody } from "./readable-body";
import { TaskCreateSheet, buildSpinoffDraft, type TaskCreateDraft } from "./task-create-sheet";
import { WORK_TYPE_LABELS, WORK_TYPE_TONES } from "./ui";

export type ExtendedNotesServices = NotesServices & {
  openPagePeek?: (workspaceId: string, params: PagePeekParams) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
};

export type PagePeekPanelProps = PluginWorkspacePanelProps<PagePeekParams> & {
  services?: ExtendedNotesServices;
};

type PeekLinkedSpace = { workspaceId: string; title: string; agentId?: string | null; agentStatus?: string | null; archived: boolean };
type PeekLinkedDesign = { key: string; slug: string; title: string; lifecycleState: string; openDecisions: number; needsDevSync?: boolean; activeBaseline?: string | null; workingVersion?: string | null };
type PeekContextData = {
  task: BoardItem | null;
  ancestors: BoardItem[];
  descendants: BoardItem[];
  linkedSpaces: PeekLinkedSpace[];
  linkedDesigns: PeekLinkedDesign[];
  fallbackProjects: BoardProject[];
  fallbackItems: BoardItem[];
};

function safeClient<K extends keyof typeof paseoClient>(k: K): (typeof paseoClient)[K] | undefined {
  try { return paseoClient[k]; } catch { return undefined; }
}
function safeUi<K extends keyof typeof paseoUi>(k: K): (typeof paseoUi)[K] | undefined {
  try { return paseoUi[k]; } catch { return undefined; }
}

const rawUseWorkspaceLayout = safeClient("useWorkspaceLayout");
const rawOpenExternalUrl = safeClient("openExternalUrl");
const usePanelWorkspaceLayout: (wsId: string) => PluginWorkspaceLayout | null =
  typeof rawUseWorkspaceLayout === "function" ? wsId => rawUseWorkspaceLayout(wsId) : () => null;
const HostMarkdown = safeUi("Markdown") as ComponentType<paseoUi.MarkdownProps> | undefined;

function findTreeNode<T extends { id: string }>(roots: readonly WorkTreeNode<T & { status: Status }>[], targetId: string): WorkTreeNode<T & { status: Status }> | null {
  for (const node of roots) {
    if (node.item.id === targetId) return node;
    const found = findTreeNode(node.children, targetId);
    if (found) return found;
  }
  return null;
}

function PeekActionButton({ theme, compact, label, icon, onPress, variant = "secondary", disabled = false, tone, testID }: {
  theme: PluginTheme; compact: boolean; label: string; icon?: string; onPress: () => void;
  variant?: "primary" | "secondary" | "ghost" | "danger"; disabled?: boolean; tone?: Tone; testID?: string;
}) {
  if (!compact) return <Button theme={theme} testID={testID} label={label} icon={icon} onPress={onPress} variant={variant} size="sm" disabled={disabled} tone={tone} />;
  const { colors } = theme;
  const tint = variant === "danger" ? ("danger" as const) : tone && tone !== "neutral" && variant !== "primary" ? tone : null;
  const bg = variant === "primary" ? colors.accent : tint ? toneColor(theme, tint, "soft") : variant === "secondary" ? colors.surface2 : "transparent";
  const fg = variant === "primary" ? colors.accentForeground : tint ? toneColor(theme, tint, "text") : variant === "ghost" ? colors.foregroundMuted : colors.foreground;
  return (
    <Pressable testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} hitSlop={6}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, backgroundColor: bg, borderWidth: tint ? hairline : 0, borderColor: tint ? toneColor(theme, tint, "line") : colors.border, opacity: disabled ? 0.45 : pressed ? 0.8 : 1 })}>
      {icon ? <Icon name={icon} size={15} color={fg} /> : null}
      <Text numberOfLines={1} style={{ color: fg, fontSize: fontSize.small, fontWeight: variant === "primary" ? "600" : "500" }}>{label}</Text>
    </Pressable>
  );
}

/**
 * Paseo 0.22 native single-slot Side Peek workspace panel (`page-peek`).
 * Powered by focused `readTaskContextRpc` (~5 KB) via TanStack Query with zero full-board fetches.
 */
export function PagePeekPanel({ theme, host, layout, workspaceId, params, revision, tab, navigation, openScreen, services }: PagePeekPanelProps) {
  useI18n({ full: true });
  const { colors } = theme;
  const minTouch = layout.compact ? 44 : 30;
  const hostId = resolveHostId(host);
  const queryClient = useQueryClient();
  const wsLayout = usePanelWorkspaceLayout(workspaceId);
  const toast = useToast();

  const readTaskContext = paseoClient.useRpc(readTaskContextRpc);
  const readDashboard = paseoClient.useRpc(readDashboardRpc);
  const writeBoard = paseoClient.useRpc(writeBoardRpc);
  const undoTaskTransition = paseoClient.useRpc(undoTaskTransitionRpc);
  const readTaxonomy = paseoClient.useRpc(readTaxonomyRpc);
  const readProjects = paseoClient.useRpc(projectsRpc);
  const readInbox = paseoClient.useRpc(spaceInboxRpc);
  const readDesignStatus = paseoClient.useRpc(designStatusRpc);

  const [error, setError] = useState<string | null>(null);
  const [collapsedSubIds, setCollapsedSubIds] = useState<Set<string>>(() => new Set());
  const [subtasksExpanded, setSubtasksExpanded] = useState(true);
  const [reparentOpen, setReparentOpen] = useState(false);
  const [sheetState, setSheetState] = useState<{ open: boolean; mode: "subtask" | "spinoff" | "edit"; draft?: TaskCreateDraft; editingItem?: BoardItem | null }>({ open: false, mode: "subtask" });
  const mountedRef = useRef(true);
  const priorityBusyRef = useRef<Set<string>>(new Set());
  const [priorityBusyIds, setPriorityBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setError(null);
    setCollapsedSubIds(new Set());
    setReparentOpen(false);
    setSheetState({ open: false, mode: "subtask" });
  }, [params.entityId]);

  const callMutationRpc = useMemo<CallRpc>(() => ((contract, input) => {
    if (contract.name === writeBoardRpc.name) return writeBoard(input as never) as Promise<never>;
    if (contract.name === undoTaskTransitionRpc.name) return undoTaskTransition(input as never) as Promise<never>;
    return Promise.reject(new Error(`Unsupported RPC: ${contract.name}`));
  }) as CallRpc, [writeBoard, undoTaskTransition]);

  const mutations = useTaskMutations({ callRpc: callMutationRpc, queryClient, hostId, onMutated: () => setError(null), onError: setError });
  const isTaskMode = params.entityType === "task" && Boolean(params.entityId);

  const contextQuery = useQuery<PeekContextData>({
    queryKey: queryKeys.taskContext(hostId, params.entityId),
    enabled: isTaskMode,
    queryFn: async () => {
      try {
        const res = await readTaskContext({ itemId: params.entityId, ...(params.projectId ? { projectId: params.projectId } : {}) });
        return {
          task: res.task && res.task.deletedAt === null && isWorkItem(res.task) ? res.task : null,
          ancestors: res.ancestors ?? [],
          descendants: (res.descendants ?? []).filter(d => d.deletedAt === null && isWorkItem(d)),
          linkedSpaces: res.linkedSpaces ?? [],
          linkedDesigns: res.linkedDesigns ?? [],
          fallbackProjects: [],
          fallbackItems: [],
        };
      } catch {
        const [dashRes, inboxRes, dStatusRes] = await Promise.all([
          readDashboard({}),
          readInbox({}).catch(() => null),
          readDesignStatus({ itemIds: [params.entityId] }).catch(() => ({} as Record<string, DesignStatus>)),
        ]);
        const allItems = dashRes.unchanged ? [] : dashRes.boards.flatMap(b => b.items).filter(c => c.deletedAt === null && isWorkItem(c));
        const task = allItems.find(c => c.id === params.entityId) ?? null;
        const descendantIds = task ? collectDescendantIds(allItems, task.id) : new Set<string>();
        const seenDesigns = new Map<string, PeekLinkedDesign>();
        if (task && inboxRes) {
          for (const sp of inboxRes.spaces) {
            for (const d of sp.linkedDesigns) if (d.taskIds.includes(task.id)) seenDesigns.set(`${d.key}/${d.slug}`, d);
          }
        }
        const dStatus = task ? dStatusRes[task.id] : undefined;
        const statusEntries = dStatus?.designs?.length ? dStatus.designs : dStatus?.slug ? [dStatus] : [];
        if (dStatus?.key) {
          for (const d of statusEntries) {
            if (!d.slug) continue;
            const ref = `${dStatus.key}/${d.slug}`;
            if (!seenDesigns.has(ref)) {
              seenDesigns.set(ref, { key: dStatus.key, slug: d.slug, title: d.title ?? d.slug, lifecycleState: d.lifecycleState ?? "drafting", openDecisions: d.openDecisions ?? 0, needsDevSync: Boolean(d.needsDevSync), activeBaseline: d.activeBaseline ?? null, workingVersion: d.workingVersion ?? null });
            }
          }
        }
        return {
          task,
          ancestors: task ? ancestorChain(allItems, task.id) : [],
          descendants: task ? allItems.filter(c => descendantIds.has(c.id)) : [],
          linkedSpaces: task && inboxRes ? inboxRes.spaces.filter(sp => sp.linkedTasks.some(l => l.itemId === task.id)) : [],
          linkedDesigns: [...seenDesigns.values()],
          fallbackProjects: !dashRes.unchanged && dashRes.projects ? dashRes.projects : [],
          fallbackItems: allItems,
        };
      }
    },
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const taxonomyQuery = useQuery({
    queryKey: queryKeys.taxonomy(hostId),
    queryFn: () => readTaxonomy({}).catch(() => ({ revision: 0, pools: [] as Pool[], filters: [] })),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const fallbackProjects = contextQuery.data?.fallbackProjects ?? [];
  const fallbackItems = contextQuery.data?.fallbackItems ?? [];

  const projectsQuery = useQuery({
    queryKey: ["project-notes", "projects", hostId],
    enabled: sheetState.open && fallbackProjects.length === 0,
    queryFn: () => readProjects({}).catch(() => ({ projects: [] as BoardProject[] })),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const reparentCandidatesQuery = useQuery({
    queryKey: queryKeys.dashboard(hostId),
    enabled: reparentOpen && fallbackItems.length === 0,
    queryFn: () => readDashboard({}),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  useEffect(() => {
    if (isTaskMode && revision > 1) void queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, params.entityId) });
  }, [isTaskMode, revision, queryClient, hostId, params.entityId]);

  useHostWorkspaceStateInvalidation({ queryClient, hostId, workspaceId: "*", debounceMs: 250 });

  const item = contextQuery.data?.task ?? null;
  const ancestors = contextQuery.data?.ancestors ?? [];
  const descendants = contextQuery.data?.descendants ?? [];
  const linkedSpaces = contextQuery.data?.linkedSpaces ?? [];
  const linkedDesigns = contextQuery.data?.linkedDesigns ?? [];
  const pools = taxonomyQuery.data?.pools ?? [];

  const { setTitle } = tab ?? {};
  useEffect(() => {
    if (typeof setTitle !== "function") return;
    setTitle(params.entityType === "design" ? (params.slug || params.entityId || t("peek.designRedirectTitle")) : (item?.title ?? t("boot.pagePeekTitle")));
  }, [setTitle, item?.title, params.entityType, params.slug, params.entityId]);

  const poolName = useMemo(() => (item?.poolId ? pools.find(p => p.id === item.poolId)?.name ?? null : null), [item?.poolId, pools]);
  const repos = useMemo(() => repoOptionsOf(fallbackProjects.length > 0 ? fallbackProjects : (projectsQuery.data?.projects ?? [])), [fallbackProjects, projectsQuery.data?.projects]);

  const reparentPoolItems = useMemo<BoardItem[]>(() => {
    if (fallbackItems.length > 0) return fallbackItems;
    const dash = reparentCandidatesQuery.data;
    if (dash && !dash.unchanged) return dash.boards.flatMap(b => b.items).filter(it => it.deletedAt === null && isWorkItem(it));
    return [...ancestors, ...(item ? [item] : []), ...descendants];
  }, [fallbackItems, reparentCandidatesQuery.data, ancestors, item, descendants]);

  const treeNode = useMemo(() => (item ? findTreeNode(buildWorkTree([item, ...descendants]), item.id) : null), [item, descendants]);
  const flatDescendants = useMemo(() => (treeNode && treeNode.children.length > 0 ? flattenWorkTree(treeNode.children, collapsedSubIds) : []), [treeNode, collapsedSubIds]);

  const retargetPeek = useCallback((nextId: string, projectId?: string) => {
    openTaskPeek({ wsLayout, services, openScreen }, nextId, { workspaceId, projectId, placement: "focused" });
  }, [wsLayout, services, openScreen, workspaceId]);

  const openCommitDiff = useCallback((sha: string) => {
    if (!openCommitDiffPanel({ wsLayout }, sha)) void copyText(sha).then(() => toast.show(sha.slice(0, 7), { variant: "info" }), () => undefined);
  }, [wsLayout, toast]);

  const openAuthorityRef = useCallback((ref: string) => {
    const trimmed = ref.trim();
    if (!trimmed) return;
    if (/^https?:\/\//i.test(trimmed) && typeof rawOpenExternalUrl === "function") { void rawOpenExternalUrl(trimmed).catch(() => undefined); return; }
    if (isLocalPathRef(trimmed) && openFilePanel({ wsLayout }, trimmed)) return;
    void copyText(trimmed).then(() => toast.show(trimmed, { variant: "info" }), () => undefined);
  }, [wsLayout, toast]);

  const openDesignTarget = useCallback((design: { key: string; slug: string; taskId?: string | null; exact?: boolean }) => {
    openDesignCanvas({ services, openScreen }, `${design.key}/${design.slug}`, { workspaceId, taskId: design.taskId, slug: design.slug, exact: design.exact });
  }, [services, workspaceId, openScreen]);

  const openSpaceTarget = useCallback((sp: PeekLinkedSpace) => {
    if (sp.agentId && sp.workspaceId === workspaceId && wsLayout) {
      try { wsLayout.open({ panelId: "paseo/agent", params: { agentId: sp.agentId } }, { placement: { type: "focused" } }); return; } catch { /* fall through */ }
    }
    openSpaceWorkspace({ navigation, services, openScreen }, sp.workspaceId, { agentId: sp.agentId });
  }, [workspaceId, wsLayout, navigation, services, openScreen]);

  const togglePriority = useCallback(async (target: BoardItem) => {
    if (priorityBusyRef.current.has(target.id)) return;
    priorityBusyRef.current.add(target.id);
    if (mountedRef.current) {
      setPriorityBusyIds(new Set(priorityBusyRef.current));
      setError(null);
    }
    try {
      await writeBoard({ projectId: target.projectId, requestId: `peek-prio-${target.id}-${Date.now()}`, operation: { type: "update", id: target.id, expectedRevision: target.revision, fields: { priority: target.priority === "high" ? "normal" : "high" } } });
      await invalidateProjectNotesQueries(queryClient, hostId, { itemId: target.id });
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : t("board.operationFailed"));
    } finally {
      priorityBusyRef.current.delete(target.id);
      if (mountedRef.current) setPriorityBusyIds(new Set(priorityBusyRef.current));
    }
  }, [writeBoard, queryClient, hostId]);

  const toggleSubCollapse = (id: string) => setCollapsedSubIds(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });

  if (params.entityType === "design") {
    const [keyPart, slugPart] = params.entityId.includes("/") ? params.entityId.split("/", 2) : [params.entityId, params.slug ?? ""];
    const resolvedSlug = params.slug || slugPart || "";
    return (
      <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0, justifyContent: "center", padding: space.xl }}>
        <EmptyState theme={theme} icon="Palette" tone="accent" title={resolvedSlug || t("peek.designRedirectTitle")} message={t("peek.designRedirectHint")}
          action={{ label: t("cockpit.openCanvas"), icon: "ExternalLink", onPress: () => openDesignTarget({ key: keyPart || params.entityId, slug: resolvedSlug, exact: true }) }} />
      </View>
    );
  }

  if (contextQuery.isPending && !item) {
    return (
      <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0, alignItems: "center", justifyContent: "center", gap: space.sm }}>
        <ActivityIndicator size="small" color={toneColor(theme, "accent", "mark")} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("peek.loading")}</Text>
      </View>
    );
  }

  if (!item) {
    return (
      <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0, justifyContent: "center" }}>
        <EmptyState theme={theme} icon="FileSearch" tone="neutral" title={t("peek.notFound")}
          action={{ label: t("cockpit.openFullscreen"), icon: "Maximize2", onPress: () => openScreen({ screenId: "notes" }) }} />
      </View>
    );
  }

  const rollup = treeNode?.rollup;
  const workType = item.workType ?? "requirement";
  const itemBusy = mutations.busyIds.has(item.id) || priorityBusyIds.has(item.id);
  const ancestorById = new Map(ancestors.map(a => [a.id, a]));
  const sectionCard = { padding: space.md, gap: space.sm, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 };

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
        <TaskBreadcrumbs
          ancestors={ancestors.map(a => ({ id: a.id, title: a.title, status: a.status }))}
          currentTitle={item.title}
          theme={theme}
          compact={layout.compact}
          onSelect={id => retargetPeek(id, ancestorById.get(id)?.projectId ?? item.projectId)}
          prefix={
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Icon name="FolderKanban" size={12} color={colors.foregroundMuted} />
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, maxWidth: 120 }}>{poolName ?? t("peek.unassignedPool")}</Text>
            </View>
          }
        />
        <IconButton theme={theme} icon="Maximize2" size="sm" label={t("peek.openFullscreen")} onPress={() => openScreen({ screenId: "notes", params: { itemId: item.id, projectId: item.projectId } })} />
      </View>

      <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space.md, gap: space.md, paddingBottom: space.xxl }}>
        {error ? <Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /> : null}

        <View style={{ gap: space.sm }}>
          <Text selectable style={{ color: colors.foreground, fontSize: fontSize.heading, fontWeight: "700", lineHeight: 24 }}>{item.title}</Text>
          <StatusSegmented value={item.status} theme={theme} disabled={itemBusy} compact={layout.compact} onChange={next => { void mutations.setStatus(item, next); }} />
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <Badge theme={theme} icon="FolderKanban" label={poolName ?? t("peek.unassignedPool")} tone={poolName ? "accent" : "neutral"} />
            <Badge theme={theme} label={WORK_TYPE_LABELS[workType]} tone={WORK_TYPE_TONES[workType]} />
            <Pressable accessibilityRole="button" accessibilityLabel={item.priority === "high" ? t("peek.priorityHigh") : t("peek.priorityNormal")} disabled={itemBusy} onPress={() => { void togglePriority(item); }} hitSlop={6}
              style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: layout.compact ? 44 : 24, paddingHorizontal: layout.compact ? 10 : 8, borderRadius: radius.sm, borderWidth: hairline, borderColor: item.priority === "high" ? toneColor(theme, "danger", "line") : colors.border, backgroundColor: item.priority === "high" ? toneColor(theme, "danger", "soft") : pressed ? colors.surface2 : colors.surface1 })}>
              <Icon name="Flag" size={11} color={item.priority === "high" ? toneColor(theme, "danger", "mark") : colors.foregroundMuted} />
              <Text style={{ color: item.priority === "high" ? toneColor(theme, "danger", "text") : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>
                {item.priority === "high" ? t("peek.priorityHigh") : t("peek.priorityNormal")}
              </Text>
            </Pressable>
            <Pressable testID="peek-reparent-btn" accessibilityRole="button" accessibilityLabel={translateKey("reparent.action")} disabled={itemBusy} onPress={() => setReparentOpen(true)} hitSlop={6}
              style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: layout.compact ? 44 : 24, paddingHorizontal: layout.compact ? 10 : 8, borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
              <Icon name="GitBranch" size={11} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{translateKey("reparent.action")}</Text>
            </Pressable>
            {item.updatedAt ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{relativeTime(item.updatedAt)}</Text> : null}
          </View>
        </View>

        <TaskSnapshotCard snapshot={item.snapshot} autoSummary={item.autoSummary} theme={theme} compact={layout.compact} onOpenCommit={openCommitDiff} onOpenRef={openAuthorityRef} />

        {/* Subtasks Tree */}
        <View style={{ borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderBottomWidth: subtasksExpanded ? hairline : 0, borderBottomColor: colors.border }}>
            <Pressable accessibilityRole="button" accessibilityLabel={t("peek.subtasksTitle")} onPress={() => setSubtasksExpanded(p => !p)} hitSlop={6} style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minHeight: layout.compact ? 44 : 26 }}>
              <Icon name={subtasksExpanded ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("peek.subtasksTitle")}</Text>
              {rollup && rollup.totalDescendants > 0 ? <Badge theme={theme} tone={rollup.progressPct === 100 ? "success" : "info"} label={t("cockpit.rollupProgress", { done: rollup.doneDescendants, total: rollup.totalDescendants, pct: rollup.progressPct })} /> : null}
            </Pressable>
            <PeekActionButton theme={theme} compact={layout.compact} icon="Plus" label={t("cockpit.addSubtask")} variant="ghost"
              onPress={() => setSheetState({ open: true, mode: "subtask", draft: { parentId: item.id, parentTitle: item.title, parentProjectId: item.projectId, poolId: item.poolId ?? null, repoId: item.repoId ?? null } })} />
          </View>
          {rollup && rollup.totalDescendants > 0 ? (
            <View style={{ height: 3, backgroundColor: colors.surface2 }}>
              <View style={{ height: 3, width: `${Math.min(100, Math.max(0, rollup.progressPct))}%`, backgroundColor: toneColor(theme, rollup.progressPct === 100 ? "success" : "info", "mark") }} />
            </View>
          ) : null}
          {subtasksExpanded ? (
            flatDescendants.length === 0 ? (
              <View style={{ paddingHorizontal: space.md, paddingVertical: space.md }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("peek.noSubtasks")}</Text>
              </View>
            ) : (
              <View style={{ paddingVertical: space.xs }}>
                {flatDescendants.map(node => {
                  const indent = Math.min(Math.max(0, node.depth - (treeNode?.depth ?? 0) - 1), 4) * 14;
                  const collapsed = collapsedSubIds.has(node.item.id);
                  const nextStatus: Status = node.item.status === "done" ? "todo" : "done";
                  return (
                    <View key={node.item.id} style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: space.sm + indent, paddingRight: space.sm, minHeight: layout.compact ? 44 : 34 }}>
                      {node.children.length > 0 ? (
                        <Pressable accessibilityRole="button" accessibilityLabel={node.item.title} onPress={() => toggleSubCollapse(node.item.id)} hitSlop={8} style={{ width: layout.compact ? 44 : 20, height: layout.compact ? 44 : 24, alignItems: "center", justifyContent: "center" }}>
                          <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={13} color={colors.foregroundMuted} />
                        </Pressable>
                      ) : <View style={{ width: 20 }} />}
                      <StatusGlyph status={node.item.status} theme={theme} size={15} minTouchSize={layout.compact ? 44 : 24} disabled={mutations.busyIds.has(node.item.id)} accessibilityLabel={statusLabel(node.item.status)} onPress={() => { void mutations.setStatus(node.item, nextStatus); }} />
                      <Pressable accessibilityRole="button" accessibilityLabel={node.item.title} onPress={() => retargetPeek(node.item.id, node.item.projectId)}
                        style={({ pressed }) => ({ flex: 1, minWidth: 0, minHeight: layout.compact ? 44 : 32, flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 4, paddingHorizontal: 4, borderRadius: radius.sm, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
                        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: node.item.status === "done" ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.small }}>{node.item.title}</Text>
                        {node.rollup.totalDescendants > 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{`${node.rollup.doneDescendants}/${node.rollup.totalDescendants}`}</Text> : null}
                        <Icon name="ChevronRight" size={12} color={colors.foregroundMuted} />
                      </Pressable>
                    </View>
                  );
                })}
              </View>
            )
          ) : null}
        </View>

        {/* Backlinks: Linked Designs + Linked Spaces */}
        <View style={sectionCard}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="Link2" size={14} color={colors.foregroundMuted} />
            <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("peek.backlinksTitle")}</Text>
          </View>
          {linkedDesigns.length === 0 && linkedSpaces.length === 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("peek.noBacklinks")}</Text>
          ) : (
            <View style={{ gap: space.sm }}>
              {linkedDesigns.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("peek.backlinksDesigns")}</Text>
                  {linkedDesigns.map(design => {
                    const badge = designStatusBadge({ branch: null, commit: null, updatedAt: null, lifecycleState: design.lifecycleState as DesignStatus["lifecycleState"], openDecisions: design.openDecisions, needsDevSync: design.needsDevSync, activeBaseline: design.activeBaseline ?? null, workingVersion: design.workingVersion ?? undefined });
                    return (
                      <Pressable key={`${design.key}/${design.slug}`} accessibilityRole="button" accessibilityLabel={design.title}
                        onPress={() => openDesignTarget({ key: design.key, slug: design.slug, taskId: item.id, exact: linkedDesigns.length > 1 })}
                        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: minTouch, paddingHorizontal: space.sm + 2, paddingVertical: space.xs + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}>
                        <Icon name="Palette" size={14} color={toneColor(theme, "accent", "mark")} />
                        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{design.title}</Text>
                        {badge ? <Badge theme={theme} label={badge.label} tone={badge.tone} /> : null}
                        <Icon name="ExternalLink" size={13} color={colors.foregroundMuted} />
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
              {linkedSpaces.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("peek.backlinksSpaces")}</Text>
                  {linkedSpaces.map(sp => (
                    <Pressable key={sp.workspaceId} accessibilityRole="button" accessibilityLabel={`${t("peek.openSpace")}: ${sp.title}`} onPress={() => openSpaceTarget(sp)}
                      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: minTouch, paddingHorizontal: space.sm + 2, paddingVertical: space.xs + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}>
                      <StatusDot theme={theme} tone={sp.agentStatus === "running" ? "info" : sp.archived ? "neutral" : "success"} size={7} />
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{sp.title}</Text>
                      <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>{t("peek.openSpace")}</Text>
                      <Icon name="ArrowUpRight" size={12} color={toneColor(theme, "accent", "mark")} />
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </View>
          )}
        </View>

        {/* Body / Intent Markdown section */}
        <View style={sectionCard}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
            <Icon name="FileText" size={14} color={colors.foregroundMuted} />
            <Text style={{ flex: 1, minWidth: 80, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("peek.bodyTitle")}</Text>
            <PeekActionButton theme={theme} compact={layout.compact} icon="ArrowUpRight" label={t("cockpit.spinoffToSpace")} variant="ghost"
              onPress={() => setSheetState({ open: true, mode: "spinoff", draft: buildSpinoffDraft({ title: item.title, body: item.body, workType: item.workType ?? "requirement", priority: item.priority, poolId: item.poolId ?? null, repoId: item.repoId ?? null, autoSummary: item.autoSummary, snapshot: item.snapshot, designRefs: linkedDesigns.map(d => `${d.key}/${d.slug}`) }, item.poolId ?? null, item.repoId ?? null) })} />
            <PeekActionButton theme={theme} compact={layout.compact} icon="Pencil" label={t("detail.edit")} variant="secondary"
              onPress={() => setSheetState({ open: true, mode: "edit", editingItem: item })} />
          </View>
          {item.body.trim() ? (
            typeof HostMarkdown === "function" ? createElement(HostMarkdown, null, item.body) : <NoteBody theme={theme} body={readableBody(item.body)} hostId={hostId} />
          ) : (
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("detail.noBody")}</Text>
          )}
        </View>
      </ScrollView>

      <ReparentPicker itemId={item.id} currentParentId={item.parentId ?? null} items={reparentPoolItems} pools={pools} theme={theme} open={reparentOpen} busy={itemBusy}
        onClose={() => setReparentOpen(false)} onSelectParent={async nextParentId => { await mutations.reparent(item, nextParentId); setReparentOpen(false); }} />

      <TaskCreateSheet open={sheetState.open} onClose={() => setSheetState(prev => ({ ...prev, open: false }))} theme={theme} hostId={hostId} compact={layout.compact} pools={pools} repos={repos}
        workspaceId={sheetState.mode === "subtask" ? (linkedSpaces[0]?.workspaceId ?? null) : null} mode={sheetState.mode} editingItem={sheetState.editingItem} initialDraft={sheetState.draft}
        onCreated={() => { void queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, item.id) }); }}
        onOpenAgent={agentId => navigation?.openAgent?.({ agentId })} onOpenWorkspace={wsId => navigation?.openWorkspace?.({ workspaceId: wsId })} />
    </View>
  );
}
