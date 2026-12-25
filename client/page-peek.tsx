import type { PluginTheme } from "@getpaseo/plugin";
import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginWorkspaceLayout, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { Icon, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { createElement, useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  readDashboardRpc,
  writeBoardRpc,
  type BoardItem,
  type BoardProject,
  type TaskStatus,
} from "../shared/board";
import { designStatusRpc, type DesignStatus } from "../shared/launch";
import { watchWorkspaceStateSub } from "../shared/reconcile";
import {
  spaceInboxRpc,
  type PagePeekParams,
  type SpaceInboxDesign,
  type SpaceInboxEntry,
  type SpaceInboxSnapshot,
} from "../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { t } from "../shared/text";
import {
  ancestorChain,
  buildWorkTree,
  flattenWorkTree,
  type WorkTreeNode,
} from "../shared/tree";
import type { NotesServices } from "./board-controller";
import { repoOptionsOf } from "./board-selectors";
import { designStatusBadge } from "./design";
import { useI18n } from "./i18n-client";
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  IconButton,
  StatusDot,
  fontSize,
  hairline,
  radius,
  relativeTime,
  space,
  toneColor,
  type Tone,
} from "./kit";
import { TaskCreateSheet, buildSpinoffDraft, type TaskCreateDraft } from "./task-create-sheet";
import { WORK_TYPE_LABELS, WORK_TYPE_TONES } from "./ui";

export type ExtendedNotesServices = NotesServices & {
  openPagePeek?: (workspaceId: string, params: PagePeekParams) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
};

export type PagePeekPanelProps = PluginWorkspacePanelProps<PagePeekParams> & {
  services?: ExtendedNotesServices;
};

const ALL_STATUSES: readonly TaskStatus[] = ["inbox", "todo", "doing", "done"];

function safeClientExport<K extends keyof typeof paseoClient>(name: K): (typeof paseoClient)[K] | undefined {
  try {
    return paseoClient[name];
  } catch {
    return undefined;
  }
}

function safeUiExport<K extends keyof typeof paseoUi>(name: K): (typeof paseoUi)[K] | undefined {
  try {
    return paseoUi[name];
  } catch {
    return undefined;
  }
}

const rawUseSubscription = safeClientExport("useSubscription");
const rawUseWorkspaceLayout = safeClientExport("useWorkspaceLayout");
const rawOpenExternalUrl = safeClientExport("openExternalUrl");

function useSafeSubscription(onEvent: () => void): void {
  const input = useMemo(() => ({ workspaceId: "*" }), []);
  const cbRef = useRef(onEvent);
  cbRef.current = onEvent;
  const stable = useCallback(() => cbRef.current(), []);
  if (typeof rawUseSubscription === "function") {
    try {
      rawUseSubscription(watchWorkspaceStateSub, input, stable);
    } catch {
      // Safe no-op on hosts without subscription provider.
    }
  }
}

function useSafeWorkspaceLayout(workspaceId: string): PluginWorkspaceLayout | null {
  if (typeof rawUseWorkspaceLayout === "function") {
    try {
      return rawUseWorkspaceLayout(workspaceId);
    } catch {
      return null;
    }
  }
  return null;
}

function peekStatusLabel(status: TaskStatus): string {
  if (status === "inbox") return t("cockpit.statusInbox");
  if (status === "doing") return t("cockpit.statusDoing");
  if (status === "done") return t("cockpit.statusDone");
  return t("cockpit.statusTodo");
}

function peekStatusTone(status: TaskStatus): Tone {
  if (status === "doing") return "info";
  if (status === "done") return "success";
  if (status === "inbox") return "warning";
  return "neutral";
}

function peekStatusIcon(status: TaskStatus): string {
  if (status === "inbox") return "Inbox";
  if (status === "doing") return "Clock";
  if (status === "done") return "CheckCircle2";
  return "Circle";
}

function isLocalPathRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed) return false;
  if (/^(https?:|viking:|design:|paseo:|mailto:)/i.test(trimmed)) return false;
  return trimmed.includes("/") || /\.[a-z0-9]{1,8}$/i.test(trimmed);
}

let peekReqSeq = 0;
function nextPeekRequestId(): string {
  return `peek-${Date.now().toString(36)}-${(++peekReqSeq).toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function findTreeNode<T extends { id: string }>(
  roots: readonly WorkTreeNode<T & { status: TaskStatus }>[],
  targetId: string,
): WorkTreeNode<T & { status: TaskStatus }> | null {
  for (const node of roots) {
    if (node.item.id === targetId) return node;
    const found = findTreeNode(node.children, targetId);
    if (found) return found;
  }
  return null;
}

function PeekActionButton({
  theme,
  compact,
  label,
  icon,
  onPress,
  variant = "secondary",
  size = "sm",
  disabled = false,
  tone,
  accessibilityLabel,
  testID,
}: {
  theme: PluginTheme;
  compact: boolean;
  label: string;
  icon?: string;
  onPress: () => void;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
  disabled?: boolean;
  tone?: Tone;
  accessibilityLabel?: string;
  testID?: string;
}) {
  if (!compact) {
    return (
      <Button
        theme={theme}
        testID={testID}
        label={label}
        icon={icon}
        onPress={onPress}
        variant={variant}
        size={size}
        disabled={disabled}
        tone={tone}
        accessibilityLabel={accessibilityLabel}
      />
    );
  }
  const { colors } = theme;
  const tint = variant === "danger" ? ("danger" as const) : tone && tone !== "neutral" && variant !== "primary" ? tone : null;
  const background = variant === "primary"
    ? colors.accent
    : tint
      ? toneColor(theme, tint, "soft")
      : variant === "secondary"
        ? colors.surface2
        : "transparent";
  const foreground = variant === "primary"
    ? colors.accentForeground
    : tint
      ? toneColor(theme, tint, "text")
      : variant === "ghost"
        ? colors.foregroundMuted
        : colors.foreground;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        minHeight: 44,
        paddingHorizontal: space.md,
        borderRadius: radius.md,
        backgroundColor: background,
        borderWidth: tint ? hairline : 0,
        borderColor: tint ? toneColor(theme, tint, "line") : colors.border,
        opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
      })}
    >
      {icon ? <Icon name={icon} size={15} color={foreground} /> : null}
      <Text numberOfLines={1} style={{ color: foreground, fontSize: fontSize.small, fontWeight: variant === "primary" ? "600" : "500" }}>
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * Paseo 0.22 native single-slot Side Peek workspace panel (`page-peek`).
 * Registered without `identity` so repeated opens reuse one tab in place with updated `params` and `revision`.
 */
export function PagePeekPanel({
  theme,
  host,
  layout,
  workspaceId,
  params,
  revision,
  tab,
  navigation,
  openScreen,
  services,
}: PagePeekPanelProps) {
  useI18n({ full: true });
  const { colors } = theme;
  const minTouch = layout.compact ? 44 : 30;
  const wsLayout = useSafeWorkspaceLayout(workspaceId);
  const toast = useToast();

  const readDashboard = paseoClient.useRpc(readDashboardRpc);
  const writeBoard = paseoClient.useRpc(writeBoardRpc);
  const readTaxonomy = paseoClient.useRpc(readTaxonomyRpc);
  const readInbox = paseoClient.useRpc(spaceInboxRpc);
  const readDesignStatus = paseoClient.useRpc(designStatusRpc);

  const [allTasks, setAllTasks] = useState<BoardItem[]>([]);
  const [projects, setProjects] = useState<BoardProject[]>([]);
  const [pools, setPools] = useState<Pool[]>([]);
  const [inbox, setInbox] = useState<SpaceInboxSnapshot | null>(null);
  const [designStatus, setDesignStatus] = useState<DesignStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyTag, setBusyTag] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [collapsedSubIds, setCollapsedSubIds] = useState<Set<string>>(() => new Set());
  const [subtasksExpanded, setSubtasksExpanded] = useState(true);
  const [sheetState, setSheetState] = useState<{
    open: boolean;
    mode: "subtask" | "spinoff" | "edit";
    draft?: TaskCreateDraft;
    editingItem?: BoardItem | null;
  }>({ open: false, mode: "subtask" });

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [dashRes, taxRes, inboxRes] = await Promise.all([
        readDashboard({}),
        readTaxonomy({}).catch(() => ({ revision: 0, pools: [] as Pool[], filters: [] })),
        readInbox({}).catch(() => null),
      ]);
      if (!mountedRef.current) return;
      if (!dashRes.unchanged) {
        const items = dashRes.boards
          .flatMap(board => board.items)
          .filter(candidate => candidate.kind === "task" && candidate.deletedAt === null);
        setAllTasks(items);
        if (dashRes.projects) setProjects(dashRes.projects);
      }
      setPools(taxRes.pools ?? []);
      if (inboxRes) setInbox(inboxRes);
      setError(null);
    } catch (err) {
      if (!mountedRef.current) return;
      if (!silent) setError(err instanceof Error ? err.message : t("board.readFailed"));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [readDashboard, readTaxonomy, readInbox]);

  useEffect(() => {
    void loadData(false);
  }, [loadData, params.entityType, params.entityId, revision]);

  useEffect(() => {
    if (params.entityType !== "task" || !params.entityId) {
      setDesignStatus(null);
      return;
    }
    let live = true;
    void readDesignStatus({ itemIds: [params.entityId] }).then(
      res => {
        if (live) setDesignStatus(res[params.entityId] ?? null);
      },
      () => {
        if (live) setDesignStatus(null);
      },
    );
    return () => {
      live = false;
    };
  }, [readDesignStatus, params.entityType, params.entityId, revision]);

  useSafeSubscription(() => {
    void loadData(true);
  });

  const item = useMemo(
    () => (params.entityType === "task" ? allTasks.find(candidate => candidate.id === params.entityId) ?? null : null),
    [allTasks, params.entityType, params.entityId],
  );

  // Sync panel tab title using stable destructured `setTitle`.
  const { setTitle } = tab ?? {};
  useEffect(() => {
    if (typeof setTitle !== "function") return;
    if (params.entityType === "design") {
      setTitle(params.slug || params.entityId || t("peek.designRedirectTitle"));
      return;
    }
    setTitle(item?.title ?? t("boot.pagePeekTitle"));
  }, [setTitle, item?.title, params.entityType, params.slug, params.entityId]);

  const poolMap = useMemo(() => new Map(pools.map(p => [p.id, p])), [pools]);
  const poolName = item?.poolId ? (poolMap.get(item.poolId)?.name ?? null) : null;
  const repos = useMemo(
    () => repoOptionsOf(projects),
    [projects],
  );

  const ancestors = useMemo(
    () => (item ? ancestorChain(allTasks, item.id) : []),
    [allTasks, item],
  );

  const treeNode = useMemo(() => {
    if (!item) return null;
    const roots = buildWorkTree(allTasks);
    return findTreeNode(roots, item.id);
  }, [allTasks, item]);

  const flatDescendants = useMemo(() => {
    if (!treeNode || treeNode.children.length === 0) return [];
    return flattenWorkTree(treeNode.children, collapsedSubIds);
  }, [treeNode, collapsedSubIds]);

  const linkedSpaces = useMemo<SpaceInboxEntry[]>(() => {
    if (!item || !inbox) return [];
    return inbox.spaces.filter(spaceEntry =>
      spaceEntry.linkedTasks.some(linked => linked.itemId === item.id),
    );
  }, [item, inbox]);

  const linkedDesigns = useMemo<SpaceInboxDesign[]>(() => {
    if (!item) return [];
    const seen = new Map<string, SpaceInboxDesign>();
    if (inbox) {
      for (const spaceEntry of inbox.spaces) {
        for (const design of spaceEntry.linkedDesigns) {
          if (design.taskIds.includes(item.id)) {
            seen.set(`${design.key}/${design.slug}`, design);
          }
        }
      }
    }
    if (designStatus?.designs?.length && designStatus.key) {
      for (const d of designStatus.designs) {
        if (!d.slug) continue;
        const ref = `${designStatus.key}/${d.slug}`;
        if (!seen.has(ref)) {
          seen.set(ref, {
            key: designStatus.key,
            slug: d.slug,
            title: d.title ?? d.slug,
            lifecycleState: d.lifecycleState ?? "drafting",
            openDecisions: d.openDecisions ?? 0,
            needsDevSync: Boolean(d.needsDevSync),
            activeBaseline: d.activeBaseline ?? null,
            workingVersion: d.workingVersion ?? null,
            taskIds: [item.id],
          });
        }
      }
    } else if (designStatus?.key && designStatus.slug) {
      const ref = `${designStatus.key}/${designStatus.slug}`;
      if (!seen.has(ref)) {
        seen.set(ref, {
          key: designStatus.key,
          slug: designStatus.slug,
          title: designStatus.title ?? designStatus.slug,
          lifecycleState: designStatus.lifecycleState ?? "drafting",
          openDecisions: designStatus.openDecisions ?? 0,
          needsDevSync: Boolean(designStatus.needsDevSync),
          activeBaseline: designStatus.activeBaseline ?? null,
          workingVersion: designStatus.workingVersion ?? null,
          taskIds: [item.id],
        });
      }
    }
    return [...seen.values()];
  }, [item, inbox, designStatus]);

  const retargetPeek = useCallback((nextParams: PagePeekParams) => {
    if (wsLayout) {
      try {
        wsLayout.open({ panelId: "page-peek", params: nextParams }, { placement: { type: "focused" }, intent: "reveal" });
        return;
      } catch {
        // Fall through to injected service or screen fallback.
      }
    }
    if (services?.openPagePeek?.(workspaceId, nextParams)) return;
    if (nextParams.entityType === "task") {
      openScreen({ screenId: "notes", params: { itemId: nextParams.entityId, ...(nextParams.projectId ? { projectId: nextParams.projectId } : {}) } });
    }
  }, [wsLayout, services, workspaceId, openScreen]);

  const openCommitDiff = useCallback((sha: string) => {
    if (wsLayout) {
      try {
        wsLayout.open({ panelId: "paseo/commit-diff", params: { sha } }, { placement: { type: "beside" } });
        return;
      } catch {
        // Fallback to copying commit hash.
      }
    }
    void copyText(sha).then(
      () => toast.show(sha.slice(0, 7), { variant: "info" }),
      () => undefined,
    );
  }, [wsLayout, toast]);

  const openFileRef = useCallback((path: string) => {
    if (wsLayout) {
      try {
        wsLayout.open({ panelId: "paseo/file", params: { path } }, { placement: { type: "beside" } });
        return;
      } catch {
        // Fallback to copying path.
      }
    }
    void copyText(path).then(
      () => toast.show(path, { variant: "info" }),
      () => undefined,
    );
  }, [wsLayout, toast]);

  const openAuthorityRef = useCallback((ref: string) => {
    const trimmed = ref.trim();
    if (!trimmed) return;
    if (/^https?:\/\//i.test(trimmed) && typeof rawOpenExternalUrl === "function") {
      void rawOpenExternalUrl(trimmed).catch(() => undefined);
      return;
    }
    if (isLocalPathRef(trimmed)) {
      openFileRef(trimmed);
      return;
    }
    void copyText(trimmed).then(
      () => toast.show(trimmed, { variant: "info" }),
      () => undefined,
    );
  }, [openFileRef, toast]);

  const openDesignTarget = useCallback((design: { key: string; slug: string; taskId?: string | null; exact?: boolean }) => {
    if (design.exact && typeof openScreen === "function") {
      openScreen({
        screenId: "notes",
        params: {
          view: "design",
          design: `${design.key}/${design.slug}`,
          slug: design.slug,
          ...(design.taskId ? { itemId: design.taskId } : {}),
        },
      });
      return;
    }
    if (design.taskId && services?.openDesignDialog?.(design.taskId)) return;
    if (services?.openLatestDesignDialog?.(workspaceId, undefined, design.taskId ?? undefined)) return;
    openScreen({
      screenId: "notes",
      params: {
        view: "design",
        design: `${design.key}/${design.slug}`,
        slug: design.slug,
        ...(design.taskId ? { itemId: design.taskId } : {}),
      },
    });
  }, [services, workspaceId, openScreen]);

  const openSpaceTarget = useCallback((spaceEntry: SpaceInboxEntry) => {
    if (spaceEntry.agentId && spaceEntry.workspaceId === workspaceId && wsLayout) {
      try {
        wsLayout.open({ panelId: "paseo/agent", params: { agentId: spaceEntry.agentId } }, { placement: { type: "focused" } });
        return;
      } catch {
        // Fall through to navigation actions.
      }
    }
    if (spaceEntry.agentId && navigation?.openAgent) {
      navigation.openAgent({ agentId: spaceEntry.agentId });
      return;
    }
    if (navigation?.openWorkspace) {
      navigation.openWorkspace({ workspaceId: spaceEntry.workspaceId });
      return;
    }
    services?.openWorkspace?.(spaceEntry.workspaceId);
  }, [workspaceId, wsLayout, navigation, services]);

  const patchTask = useCallback(async (target: BoardItem, fields: Partial<BoardItem>, tag: string) => {
    if (busyTag) return;
    setBusyTag(tag);
    setError(null);
    setAllTasks(prev => prev.map(entry => (entry.id === target.id ? { ...entry, ...fields } : entry)));
    try {
      await writeBoard({
        projectId: target.projectId,
        requestId: nextPeekRequestId(),
        operation: {
          type: "update",
          id: target.id,
          expectedRevision: target.revision,
          fields: {
            ...(fields.status !== undefined ? { status: fields.status } : {}),
            ...(fields.priority !== undefined ? { priority: fields.priority } : {}),
          },
        },
      });
      if (mountedRef.current) void loadData(true);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : t("board.operationFailed"));
        void loadData(true);
      }
    } finally {
      if (mountedRef.current) setBusyTag(null);
    }
  }, [busyTag, writeBoard, loadData]);

  const toggleSubCollapse = (id: string) => {
    setCollapsedSubIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // Design quick-redirect mode
  if (params.entityType === "design") {
    const [keyPart, slugPart] = params.entityId.includes("/")
      ? params.entityId.split("/", 2)
      : [params.entityId, params.slug ?? ""];
    const resolvedSlug = params.slug || slugPart || "";
    const openExactDesign = () => {
      if (typeof openScreen === "function") {
        openScreen({
          screenId: "notes",
          params: {
            view: "design",
            design: params.entityId,
            ...(params.slug ? { slug: params.slug } : {}),
          },
        });
        return;
      }
      openDesignTarget({ key: keyPart || params.entityId, slug: resolvedSlug });
    };
    return (
      <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0, justifyContent: "center", padding: space.xl }}>
        <EmptyState
          theme={theme}
          icon="Palette"
          tone="accent"
          title={resolvedSlug || t("peek.designRedirectTitle")}
          message={t("peek.designRedirectHint")}
          action={{
            label: t("cockpit.openCanvas"),
            icon: "ExternalLink",
            onPress: openExactDesign,
          }}
        />
      </View>
    );
  }

  const HostMarkdown = safeUiExport("Markdown") as ComponentType<paseoUi.MarkdownProps> | undefined;

  if (loading && !item) {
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
        <EmptyState
          theme={theme}
          icon="FileSearch"
          tone="neutral"
          title={t("peek.notFound")}
          action={{ label: t("cockpit.openFullscreen"), icon: "Maximize2", onPress: () => openScreen({ screenId: "notes" }) }}
        />
      </View>
    );
  }

  const snap = item.snapshot;
  const rollup = treeNode?.rollup;
  const workType = item.workType ?? "requirement";
  const hasTelemetry = Boolean(item.autoSummary?.trim() || snap);

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {/* Top Notion breadcrumb bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          paddingHorizontal: space.md,
          paddingVertical: space.xs + 2,
          borderBottomWidth: hairline,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface0,
        }}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{ flex: 1, minWidth: 0 }}
          contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 4 }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Icon name="FolderKanban" size={12} color={colors.foregroundMuted} />
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, maxWidth: 120 }}>
              {poolName ?? t("peek.unassignedPool")}
            </Text>
          </View>
          {ancestors.map(anc => (
            <View key={anc.id} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>/</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={anc.title}
                onPress={() => retargetPeek({ entityType: "task", entityId: anc.id, projectId: anc.projectId })}
                hitSlop={6}
                style={({ pressed }) => ({
                  minHeight: layout.compact ? 44 : 24,
                  justifyContent: "center",
                  paddingHorizontal: layout.compact ? 8 : 5,
                  borderRadius: radius.sm,
                  backgroundColor: pressed ? colors.surface2 : "transparent",
                })}
              >
                <Text numberOfLines={1} style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500", maxWidth: 140 }}>
                  {anc.title}
                </Text>
              </Pressable>
            </View>
          ))}
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>/</Text>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600", maxWidth: 160 }}>
            {item.title}
          </Text>
        </ScrollView>

        <IconButton
          theme={theme}
          icon="Maximize2"
          size="sm"
          label={t("peek.openFullscreen")}
          onPress={() => openScreen({ screenId: "notes", params: { itemId: item.id, projectId: item.projectId } })}
        />
      </View>

      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space.md, gap: space.md, paddingBottom: space.xxl }}
      >
        {error ? <Banner theme={theme} tone="danger" message={error} onDismiss={() => setError(null)} /> : null}

        {/* Title + Pinned Properties */}
        <View style={{ gap: space.sm }}>
          <Text selectable style={{ color: colors.foreground, fontSize: fontSize.heading, fontWeight: "700", lineHeight: 24 }}>
            {item.title}
          </Text>

          {/* Status switcher row */}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {ALL_STATUSES.map(status => {
              const selected = item.status === status;
              const tone = peekStatusTone(status);
              return (
                <Pressable
                  key={status}
                  accessibilityRole="button"
                  accessibilityLabel={peekStatusLabel(status)}
                  accessibilityState={{ selected }}
                  disabled={busyTag !== null}
                  onPress={() => {
                    if (!selected) void patchTask(item, { status }, `status:${status}`);
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    minHeight: minTouch,
                    paddingHorizontal: 10,
                    borderRadius: radius.full,
                    borderWidth: hairline,
                    borderColor: selected ? toneColor(theme, tone, "line") : colors.border,
                    backgroundColor: selected
                      ? tone === "neutral"
                        ? colors.surface2
                        : toneColor(theme, tone, "soft")
                      : pressed
                        ? colors.surface1
                        : colors.surface0,
                  })}
                >
                  <Icon
                    name={peekStatusIcon(status)}
                    size={13}
                    color={selected ? (tone === "neutral" ? colors.foreground : toneColor(theme, tone, "mark")) : colors.foregroundMuted}
                  />
                  <Text
                    style={{
                      color: selected ? (tone === "neutral" ? colors.foreground : toneColor(theme, tone, "text")) : colors.foregroundMuted,
                      fontSize: fontSize.meta,
                      fontWeight: selected ? "600" : "400",
                    }}
                  >
                    {peekStatusLabel(status)}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Compact Pinned Properties strip */}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <Badge theme={theme} icon="FolderKanban" label={poolName ?? t("peek.unassignedPool")} tone={poolName ? "accent" : "neutral"} />
            <Badge theme={theme} label={WORK_TYPE_LABELS[workType]} tone={WORK_TYPE_TONES[workType]} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={item.priority === "high" ? t("peek.priorityHigh") : t("peek.priorityNormal")}
              disabled={busyTag !== null}
              onPress={() => void patchTask(item, { priority: item.priority === "high" ? "normal" : "high" }, "priority")}
              hitSlop={6}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                minHeight: layout.compact ? 44 : 22,
                paddingHorizontal: layout.compact ? 10 : 8,
                borderRadius: radius.sm,
                borderWidth: hairline,
                borderColor: item.priority === "high" ? toneColor(theme, "danger", "line") : colors.border,
                backgroundColor: item.priority === "high" ? toneColor(theme, "danger", "soft") : pressed ? colors.surface2 : colors.surface1,
              })}
            >
              <Icon name="Flag" size={11} color={item.priority === "high" ? toneColor(theme, "danger", "mark") : colors.foregroundMuted} />
              <Text style={{ color: item.priority === "high" ? toneColor(theme, "danger", "text") : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>
                {item.priority === "high" ? t("peek.priorityHigh") : t("peek.priorityNormal")}
              </Text>
            </Pressable>
            {item.updatedAt ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                {relativeTime(item.updatedAt)}
              </Text>
            ) : null}
          </View>
        </View>

        {/* AI Live Telemetry Card */}
        {hasTelemetry ? (
          <View
            style={{
              padding: space.md,
              gap: space.sm,
              borderRadius: radius.lg,
              borderWidth: hairline,
              borderColor: toneColor(theme, "accent", "line"),
              backgroundColor: colors.surface1,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon name="Sparkles" size={14} color={toneColor(theme, "accent", "mark")} />
              <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                {t("peek.telemetryTitle")}
              </Text>
              {snap?.updatedAt ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                  {relativeTime(snap.updatedAt)}
                </Text>
              ) : null}
            </View>

            {item.autoSummary?.trim() ? (
              <View
                style={{
                  paddingHorizontal: space.sm + 2,
                  paddingVertical: space.xs + 2,
                  borderRadius: radius.md,
                  backgroundColor: toneColor(theme, "accent", "soft"),
                }}
              >
                <Text selectable style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 20, fontWeight: "500" }}>
                  {item.autoSummary.trim()}
                </Text>
              </View>
            ) : null}

            {snap?.goal?.trim() ? (
              <View style={{ gap: 2 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("cockpit.snapshotGoal")}
                </Text>
                <Text selectable style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
                  {snap.goal.trim()}
                </Text>
              </View>
            ) : null}

            {/* Branch + clickable Commit diff */}
            {(snap?.branch || snap?.headCommit) ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                {snap.branch ? (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 8,
                      paddingVertical: 3,
                      borderRadius: radius.sm,
                      backgroundColor: colors.surface2,
                    }}
                  >
                    <Icon name="GitBranch" size={12} color={colors.foregroundMuted} />
                    <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.meta }}>
                      {snap.branch}
                    </Text>
                  </View>
                ) : null}
                {snap.headCommit ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("peek.commitOpenDiff", { sha: snap.headCommit.slice(0, 7) })}
                    onPress={() => openCommitDiff(snap.headCommit!)}
                    hitSlop={6}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      minHeight: layout.compact ? 44 : 24,
                      paddingHorizontal: layout.compact ? 10 : 8,
                      borderRadius: radius.sm,
                      borderWidth: hairline,
                      borderColor: toneColor(theme, "info", "line"),
                      backgroundColor: pressed ? colors.surface2 : toneColor(theme, "info", "soft"),
                    })}
                  >
                    <Icon name="GitCommitHorizontal" size={12} color={toneColor(theme, "info", "mark")} />
                    <Text style={{ color: toneColor(theme, "info", "text"), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                      {snap.headCommit.slice(0, 7)}
                    </Text>
                    <Icon name="ArrowUpRight" size={11} color={toneColor(theme, "info", "mark")} />
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            {/* Completed items */}
            {snap?.completed?.length ? (
              <View style={{ gap: 4 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("detail.snapshotCompleted")}
                </Text>
                {snap.completed.map((entry, idx) => (
                  <View key={`${idx}-${entry}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                    <Icon name="Check" size={13} color={toneColor(theme, "success", "mark")} />
                    <Text selectable style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
                      {entry}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {/* Verified */}
            {snap?.verified?.trim() ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: 6,
                  paddingHorizontal: space.sm,
                  paddingVertical: space.xs + 2,
                  borderRadius: radius.md,
                  backgroundColor: toneColor(theme, "success", "soft"),
                  borderWidth: hairline,
                  borderColor: toneColor(theme, "success", "line"),
                }}
              >
                <Icon name="ShieldCheck" size={14} color={toneColor(theme, "success", "mark")} />
                <Text selectable style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, lineHeight: 18 }}>
                  {snap.verified.trim()}
                </Text>
              </View>
            ) : null}

            {/* Next steps */}
            {snap?.nextSteps?.length ? (
              <View style={{ gap: 4 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("detail.snapshotNext")}
                </Text>
                {snap.nextSteps.map((step, idx) => (
                  <View key={`${idx}-${step}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                    <Icon name="ArrowRight" size={12} color={toneColor(theme, "info", "mark")} />
                    <Text selectable style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
                      {step}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {/* Pitfalls */}
            {snap?.pitfalls?.length ? (
              <View style={{ gap: 4 }}>
                <Text style={{ color: toneColor(theme, "warning", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("detail.snapshotPitfalls")}
                </Text>
                {snap.pitfalls.map((pitfall, idx) => (
                  <Text key={`${idx}-${pitfall}`} selectable style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 18 }}>
                    {`• ${pitfall}`}
                  </Text>
                ))}
              </View>
            ) : null}

            {/* Authority Refs (clickable local files -> paseo/file) */}
            {snap?.authorityRefs?.length ? (
              <View style={{ gap: 4 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("detail.snapshotRefs")}
                </Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {snap.authorityRefs.map(ref => {
                    const local = isLocalPathRef(ref);
                    return (
                      <Pressable
                        key={ref}
                        accessibilityRole="button"
                        accessibilityLabel={local ? t("peek.openFileRef", { path: ref }) : ref}
                        onPress={() => openAuthorityRef(ref)}
                        hitSlop={6}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          minHeight: layout.compact ? 44 : 24,
                          maxWidth: "100%",
                          paddingHorizontal: layout.compact ? 10 : 8,
                          borderRadius: radius.sm,
                          borderWidth: hairline,
                          borderColor: colors.border,
                          backgroundColor: pressed ? colors.surface2 : colors.surface0,
                        })}
                      >
                        <Icon name={local ? "FileCode2" : "Link2"} size={12} color={toneColor(theme, "accent", "mark")} />
                        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.meta }}>
                          {ref}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Subtasks Tree (collapsible with Rollup progress bar) */}
        <View
          style={{
            borderRadius: radius.lg,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              paddingHorizontal: space.md,
              paddingVertical: space.sm,
              borderBottomWidth: subtasksExpanded ? hairline : 0,
              borderBottomColor: colors.border,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("peek.subtasksTitle")}
              onPress={() => setSubtasksExpanded(prev => !prev)}
              hitSlop={6}
              style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minHeight: layout.compact ? 44 : 26 }}
            >
              <Icon name={subtasksExpanded ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                {t("peek.subtasksTitle")}
              </Text>
              {rollup && rollup.totalDescendants > 0 ? (
                <Badge
                  theme={theme}
                  tone={rollup.progressPct === 100 ? "success" : "info"}
                  label={t("cockpit.rollupProgress", {
                    done: rollup.doneDescendants,
                    total: rollup.totalDescendants,
                    pct: rollup.progressPct,
                  })}
                />
              ) : null}
            </Pressable>
            <PeekActionButton
              theme={theme}
              compact={layout.compact}
              icon="Plus"
              label={t("cockpit.addSubtask")}
              size="sm"
              variant="ghost"
              onPress={() =>
                setSheetState({
                  open: true,
                  mode: "subtask",
                  draft: {
                    parentId: item.id,
                    parentTitle: item.title,
                    parentProjectId: item.projectId,
                    poolId: item.poolId ?? null,
                    repoId: item.repoId ?? null,
                  },
                })
              }
            />
          </View>

          {rollup && rollup.totalDescendants > 0 ? (
            <View style={{ height: 3, backgroundColor: colors.surface2 }}>
              <View
                style={{
                  height: 3,
                  width: `${Math.min(100, Math.max(0, rollup.progressPct))}%`,
                  backgroundColor: toneColor(theme, rollup.progressPct === 100 ? "success" : "info", "mark"),
                }}
              />
            </View>
          ) : null}

          {subtasksExpanded ? (
            flatDescendants.length === 0 ? (
              <View style={{ paddingHorizontal: space.md, paddingVertical: space.md }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                  {t("peek.noSubtasks")}
                </Text>
              </View>
            ) : (
              <View style={{ paddingVertical: space.xs }}>
                {flatDescendants.map(node => {
                  const relDepth = Math.max(0, node.depth - (treeNode?.depth ?? 0) - 1);
                  const indent = Math.min(relDepth, 4) * 14;
                  const hasKids = node.children.length > 0;
                  const collapsed = collapsedSubIds.has(node.item.id);
                  const tone = peekStatusTone(node.item.status);
                  const nextStatus: TaskStatus = node.item.status === "done" ? "todo" : "done";
                  return (
                    <View
                      key={node.item.id}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        paddingLeft: space.sm + indent,
                        paddingRight: space.sm,
                        minHeight: layout.compact ? 44 : 34,
                      }}
                    >
                      {hasKids ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={node.item.title}
                          onPress={() => toggleSubCollapse(node.item.id)}
                          hitSlop={8}
                          style={{
                            width: layout.compact ? 44 : 20,
                            height: layout.compact ? 44 : 24,
                            minWidth: layout.compact ? 44 : 20,
                            minHeight: layout.compact ? 44 : 24,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={13} color={colors.foregroundMuted} />
                        </Pressable>
                      ) : (
                        <View style={{ width: 20 }} />
                      )}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={peekStatusLabel(node.item.status)}
                        onPress={() => void patchTask(node.item, { status: nextStatus }, `sub:${node.item.id}`)}
                        hitSlop={8}
                        style={{
                          width: layout.compact ? 44 : 22,
                          height: layout.compact ? 44 : 24,
                          minWidth: layout.compact ? 44 : 22,
                          minHeight: layout.compact ? 44 : 24,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Icon
                          name={peekStatusIcon(node.item.status)}
                          size={14}
                          color={tone === "neutral" ? colors.foregroundMuted : toneColor(theme, tone, "mark")}
                        />
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={node.item.title}
                        onPress={() => retargetPeek({ entityType: "task", entityId: node.item.id, projectId: node.item.projectId })}
                        style={({ pressed }) => ({
                          flex: 1,
                          minWidth: 0,
                          minHeight: layout.compact ? 44 : 32,
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 6,
                          paddingVertical: 4,
                          paddingHorizontal: 4,
                          borderRadius: radius.sm,
                          backgroundColor: pressed ? colors.surface2 : "transparent",
                        })}
                      >
                        <Text
                          numberOfLines={1}
                          style={{
                            flex: 1,
                            minWidth: 0,
                            color: node.item.status === "done" ? colors.foregroundMuted : colors.foreground,
                            fontSize: fontSize.small,
                          }}
                        >
                          {node.item.title}
                        </Text>
                        {node.rollup.totalDescendants > 0 ? (
                          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                            {`${node.rollup.doneDescendants}/${node.rollup.totalDescendants}`}
                          </Text>
                        ) : null}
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
        <View
          style={{
            padding: space.md,
            gap: space.sm,
            borderRadius: radius.lg,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="Link2" size={14} color={colors.foregroundMuted} />
            <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
              {t("peek.backlinksTitle")}
            </Text>
          </View>

          {linkedDesigns.length === 0 && linkedSpaces.length === 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
              {t("peek.noBacklinks")}
            </Text>
          ) : (
            <View style={{ gap: space.sm }}>
              {linkedDesigns.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>
                    {t("peek.backlinksDesigns")}
                  </Text>
                  {linkedDesigns.map(design => {
                    const badge = designStatusBadge({
                      branch: null,
                      commit: null,
                      updatedAt: null,
                      lifecycleState: design.lifecycleState as DesignStatus["lifecycleState"],
                      openDecisions: design.openDecisions,
                      needsDevSync: design.needsDevSync,
                      activeBaseline: design.activeBaseline ?? null,
                      workingVersion: design.workingVersion ?? undefined,
                    });
                    return (
                      <Pressable
                        key={`${design.key}/${design.slug}`}
                        accessibilityRole="button"
                        accessibilityLabel={design.title}
                        onPress={() =>
                          openDesignTarget({
                            key: design.key,
                            slug: design.slug,
                            taskId: item.id,
                            exact: linkedDesigns.length > 1,
                          })
                        }
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.sm,
                          minHeight: minTouch,
                          paddingHorizontal: space.sm + 2,
                          paddingVertical: space.xs + 2,
                          borderRadius: radius.md,
                          borderWidth: hairline,
                          borderColor: colors.border,
                          backgroundColor: pressed ? colors.surface2 : colors.surface0,
                        })}
                      >
                        <Icon name="Palette" size={14} color={toneColor(theme, "accent", "mark")} />
                        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
                          {design.title}
                        </Text>
                        {badge ? <Badge theme={theme} label={badge.label} tone={badge.tone} /> : null}
                        <Icon name="ExternalLink" size={13} color={colors.foregroundMuted} />
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              {linkedSpaces.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>
                    {t("peek.backlinksSpaces")}
                  </Text>
                  {linkedSpaces.map(sp => (
                    <Pressable
                      key={sp.workspaceId}
                      accessibilityRole="button"
                      accessibilityLabel={`${t("peek.openSpace")}: ${sp.title}`}
                      onPress={() => openSpaceTarget(sp)}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: space.sm,
                        minHeight: minTouch,
                        paddingHorizontal: space.sm + 2,
                        paddingVertical: space.xs + 2,
                        borderRadius: radius.md,
                        borderWidth: hairline,
                        borderColor: colors.border,
                        backgroundColor: pressed ? colors.surface2 : colors.surface0,
                      })}
                    >
                      <StatusDot
                        theme={theme}
                        tone={sp.agentStatus === "running" ? "info" : sp.archived ? "neutral" : "success"}
                        size={7}
                      />
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
                        {sp.title}
                      </Text>
                      <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>
                        {t("peek.openSpace")}
                      </Text>
                      <Icon name="ArrowUpRight" size={12} color={toneColor(theme, "accent", "mark")} />
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </View>
          )}
        </View>

        {/* Body / Intent Markdown section */}
        <View
          style={{
            padding: space.md,
            gap: space.sm,
            borderRadius: radius.lg,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
            <Icon name="FileText" size={14} color={colors.foregroundMuted} />
            <Text style={{ flex: 1, minWidth: 80, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
              {t("peek.bodyTitle")}
            </Text>
            <PeekActionButton
              theme={theme}
              compact={layout.compact}
              icon="ArrowUpRight"
              label={t("cockpit.spinoffToSpace")}
              size="sm"
              variant="ghost"
              onPress={() =>
                setSheetState({
                  open: true,
                  mode: "spinoff",
                  draft: buildSpinoffDraft(
                    {
                      title: item.title,
                      body: item.body,
                      workType: item.workType ?? "requirement",
                      priority: item.priority,
                      poolId: item.poolId ?? null,
                      repoId: item.repoId ?? null,
                      autoSummary: item.autoSummary,
                      snapshot: item.snapshot,
                      designRefs: linkedDesigns.map(d => `${d.key}/${d.slug}`),
                    },
                    item.poolId ?? null,
                    item.repoId ?? null,
                  ),
                })
              }
            />
            <PeekActionButton
              theme={theme}
              compact={layout.compact}
              icon="Pencil"
              label={t("detail.edit")}
              size="sm"
              variant="secondary"
              onPress={() =>
                setSheetState({
                  open: true,
                  mode: "edit",
                  editingItem: item,
                })
              }
            />
          </View>

          {item.body.trim() ? (
            typeof HostMarkdown === "function" ? (
              createElement(HostMarkdown, null, item.body)
            ) : (
              <Text selectable style={{ color: colors.foreground, fontSize: fontSize.body, lineHeight: 21 }}>
                {item.body}
              </Text>
            )
          ) : (
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>
              {t("detail.noBody")}
            </Text>
          )}
        </View>
      </ScrollView>

      {/* Shared Sheet for subtask / spinoff / edit */}
      <TaskCreateSheet
        open={sheetState.open}
        onClose={() => setSheetState(prev => ({ ...prev, open: false }))}
        theme={theme}
        hostId={host.id}
        compact={layout.compact}
        pools={pools}
        repos={repos}
        workspaceId={sheetState.mode === "subtask" ? (linkedSpaces[0]?.workspaceId ?? null) : null}
        mode={sheetState.mode}
        editingItem={sheetState.editingItem}
        initialDraft={sheetState.draft}
        onCreated={() => { void loadData(true); }}
        onOpenAgent={agentId => navigation?.openAgent?.({ agentId })}
        onOpenWorkspace={wsId => navigation?.openWorkspace?.({ workspaceId: wsId })}
      />
    </View>
  );
}
