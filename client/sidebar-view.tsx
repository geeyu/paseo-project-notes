import type { PluginTheme } from "@getpaseo/plugin";
import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginClientContext, PluginSidebarViewProps, WorkspaceRef } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { QueryClient, QueryClientContext, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID } from "../shared/board";
import { resolvePoolDisplayName, resolveSpaceDisplayTitle } from "../shared/display-labels";
import { NO_REPO_ID } from "../shared/launch";
import { spaceInboxRpc, type SpaceInboxEntry } from "../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { t } from "../shared/text";
import type { AgentDirectory } from "./agent-directory";
import { useI18n } from "./i18n-client";
import { StatusDot, fontSize, hairline, hue, radius, space, toneColor, type Hue, type Tone } from "./kit";
import { openSpaceCockpit, openSpaceWorkspace, resolveHostId } from "./primitives/host-bridge";
import { queryKeys, useWorkspaceStateInvalidation } from "./queries/keys";

function safeClientExport<K extends keyof typeof paseoClient>(name: K): (typeof paseoClient)[K] | undefined {
  try {
    return paseoClient[name];
  } catch {
    return undefined;
  }
}

const EMPTY_REFS: readonly WorkspaceRef[] = [];
const exportedUseWorkspaces = safeClientExport("useWorkspaces");
const rawUseWorkspaces = typeof exportedUseWorkspaces === "function" ? exportedUseWorkspaces : null;

const useWorkspaceRefs: () => readonly WorkspaceRef[] = rawUseWorkspaces
  ? () => {
      const result = rawUseWorkspaces();
      return Array.isArray(result) ? (result as readonly WorkspaceRef[]) : EMPTY_REFS;
    }
  : () => EMPTY_REFS;

function poolColorToHue(color?: Pool["color"]): Hue {
  switch (color) {
    case "blue":
      return "blue";
    case "violet":
      return "violet";
    case "green":
      return "green";
    case "amber":
      return "amber";
    case "rose":
      return "pink";
    case "cyan":
      return "cyan";
    default:
      return "gray";
  }
}

function spaceTone(entry: SpaceInboxEntry): Tone {
  if (entry.attention === "error") return "danger";
  if (entry.attention === "permission") return "warning";
  if (entry.agentStatus === "running" || entry.agentStatus === "initializing" || entry.agentStatus === "waiting") {
    return "info";
  }
  if (entry.archived) return "neutral";
  return "success";
}

interface PoolGroup {
  id: string;
  name: string;
  color: Hue | null;
  spaces: SpaceInboxEntry[];
  activeTasks: number;
  needsAlert: "danger" | "warning" | null;
}

export type ProjectTreeSidebarViewProps = PluginSidebarViewProps & {
  client: PluginClientContext;
  directory: AgentDirectory;
};

function SidebarQueryBoundary({ children }: { children: ReactNode }) {
  const existing = useContext(QueryClientContext);
  const localRef = useRef<QueryClient | null>(null);
  if (!existing && !localRef.current) {
    localRef.current = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
  }
  useEffect(() => () => {
    localRef.current?.clear();
    localRef.current = null;
  }, []);
  return existing ? <>{children}</> : <QueryClientProvider client={localRef.current!}>{children}</QueryClientProvider>;
}

/**
 * Optional Notion-style Project Tree sidebar view (`project-tree`).
 * Never takes over the default sidebar automatically; toggled via Settings > Sidebar or Command Center.
 */
export function ProjectTreeSidebarView(props: ProjectTreeSidebarViewProps) {
  return (
    <SidebarQueryBoundary>
      <ProjectTreeSidebarBody {...props} />
    </SidebarQueryBoundary>
  );
}

function ProjectTreeSidebarBody({
  theme,
  layout,
  active,
  navigation,
  dismiss,
  client,
}: ProjectTreeSidebarViewProps) {
  useI18n();
  const { colors } = theme;
  const minTouch = layout.compact ? 44 : 32;
  const queryClient = useQueryClient();
  const workspaceRefs = useWorkspaceRefs();
  const hostId = resolveHostId(active.workspace?.hostId ?? workspaceRefs[0]?.hostId ?? "default");

  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());

  const taxonomyQuery = useQuery({
    queryKey: queryKeys.taxonomy(hostId),
    queryFn: () => client.rpc(readTaxonomyRpc, {}).catch(() => ({ revision: 0, pools: [] as Pool[], filters: [] })),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const inboxQuery = useQuery({
    queryKey: queryKeys.spaceInbox(hostId),
    queryFn: () => client.rpc(spaceInboxRpc, {}),
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  useWorkspaceStateInvalidation({
    queryClient,
    hostId,
    workspaceId: "*",
    subscribe: client.subscribe,
    debounceMs: 250,
  });

  const pools = taxonomyQuery.data?.pools ?? [];
  const inbox = inboxQuery.data ?? null;
  const loading = inboxQuery.isPending;

  const refById = useMemo(() => {
    const map = new Map<string, WorkspaceRef>();
    for (const ref of workspaceRefs) map.set(ref.id, ref);
    return map;
  }, [workspaceRefs]);

  const needsByWorkspace = useMemo(() => {
    const map = new Map<string, "danger" | "warning">();
    for (const item of inbox?.needsYou ?? []) {
      if (!item.workspaceId) continue;
      const prev = map.get(item.workspaceId);
      if (item.kind === "error" || prev !== "danger") {
        map.set(item.workspaceId, item.kind === "error" ? "danger" : "warning");
      }
    }
    return map;
  }, [inbox]);

  const groups = useMemo<PoolGroup[]>(() => {
    const activeSpaces = (inbox?.spaces ?? []).filter(entry => !entry.archived);
    const byPool = new Map<string, SpaceInboxEntry[]>();
    const unassigned: SpaceInboxEntry[] = [];

    for (const entry of activeSpaces) {
      const normalizedPoolId = entry.poolId && entry.poolId !== INBOX_PROJECT_ID && entry.poolId !== NO_REPO_ID ? entry.poolId : null;
      if (normalizedPoolId) {
        const list = byPool.get(normalizedPoolId);
        if (list) list.push(entry);
        else byPool.set(normalizedPoolId, [entry]);
      } else {
        unassigned.push(entry);
      }
    }

    const computeGroupMeta = (entries: SpaceInboxEntry[]) => {
      let activeTasks = 0;
      let needsAlert: "danger" | "warning" | null = null;
      for (const sp of entries) {
        activeTasks += sp.linkedTasks.filter(task => task.status !== "done").length;
        const wsAlert = needsByWorkspace.get(sp.workspaceId)
          ?? (sp.attention === "error" ? "danger" : sp.attention === "permission" ? "warning" : null);
        if (wsAlert === "danger") needsAlert = "danger";
        else if (wsAlert === "warning" && !needsAlert) needsAlert = "warning";
      }
      return { activeTasks, needsAlert };
    };

    const orderedPools = [...pools].sort((a, b) => a.order - b.order);
    const result: PoolGroup[] = [];
    const consumedPoolIds = new Set<string>();

    for (const pool of orderedPools) {
      const entries = byPool.get(pool.id) ?? [];
      if (!entries.length) continue;
      consumedPoolIds.add(pool.id);
      const { activeTasks, needsAlert } = computeGroupMeta(entries);
      result.push({
        id: pool.id,
        name: resolvePoolDisplayName(pool.id, { poolName: pool.name, fallback: t("boot.chatFooterInbox") }) ?? t("boot.chatFooterInbox"),
        color: poolColorToHue(pool.color),
        spaces: entries,
        activeTasks,
        needsAlert,
      });
    }

    for (const [poolId, entries] of byPool) {
      if (consumedPoolIds.has(poolId)) continue;
      const { activeTasks, needsAlert } = computeGroupMeta(entries);
      const rawPoolName = entries[0]?.poolName;
      const safeName = resolvePoolDisplayName(poolId, {
        poolName: rawPoolName && rawPoolName !== INBOX_PROJECT_ID && rawPoolName !== NO_REPO_ID ? rawPoolName : null,
        fallback: t("boot.chatFooterInbox"),
      }) ?? t("boot.chatFooterInbox");
      result.push({
        id: poolId,
        name: safeName,
        color: "blue",
        spaces: entries,
        activeTasks,
        needsAlert,
      });
    }

    if (unassigned.length > 0) {
      const { activeTasks, needsAlert } = computeGroupMeta(unassigned);
      result.push({
        id: "__unassigned__",
        name: t("boot.sidebarTreeUnassigned"),
        color: null,
        spaces: unassigned,
        activeTasks,
        needsAlert,
      });
    }

    return result;
  }, [inbox, pools, needsByWorkspace]);

  const toggleGroup = (id: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleOpenSpace = (entry: SpaceInboxEntry) => {
    const ref = refById.get(entry.workspaceId) ?? (active.workspace?.hostId
      ? ({
          kind: "workspace",
          hostId: active.workspace.hostId,
          id: entry.workspaceId,
          key: `${active.workspace.hostId}:${entry.workspaceId}`,
        } as WorkspaceRef)
      : null);
    if (ref) {
      openSpaceWorkspace({ navigation, openScreen: client.openScreen }, entry.workspaceId, { workspaceRef: ref });
    } else {
      openSpaceCockpit(client, { workspaceId: entry.workspaceId, tab: "space" });
    }
    if (layout.compact) dismiss();
  };

  const handleOpenOverview = () => {
    openSpaceCockpit({ openScreen: client.openScreen });
    if (layout.compact) dismiss();
  };

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
          borderBottomWidth: hairline,
          borderBottomColor: colors.border,
          backgroundColor: colors.surface0,
        }}
      >
        <Icon name="FolderTree" size={15} color={toneColor(theme as PluginTheme, "accent", "mark")} />
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
          {t("boot.sidebarTreeTitle")}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("boot.sidebarTreeOpenOverview")}
          onPress={handleOpenOverview}
          hitSlop={6}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            minHeight: layout.compact ? 44 : 28,
            paddingHorizontal: 8,
            borderRadius: radius.md,
            borderWidth: hairline,
            borderColor: colors.border,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
          })}
        >
          <Icon name="LayoutGrid" size={13} color={toneColor(theme as PluginTheme, "accent", "mark")} />
          <Text style={{ color: toneColor(theme as PluginTheme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("boot.sidebarTreeOpenOverview")}
          </Text>
        </Pressable>
      </View>

      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space.sm, gap: space.sm, paddingBottom: space.xl }}
      >
        {loading && !inbox ? (
          <View style={{ alignItems: "center", paddingVertical: space.xl }}>
            <ActivityIndicator size="small" color={colors.foregroundMuted} />
          </View>
        ) : groups.length === 0 ? (
          <View style={{ alignItems: "center", gap: space.sm, paddingVertical: space.xl, paddingHorizontal: space.md }}>
            <Icon name="Inbox" size={20} color={colors.foregroundMuted} />
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, textAlign: "center" }}>
              {t("boot.sidebarTreeEmpty")}
            </Text>
          </View>
        ) : (
          groups.map(group => {
            const collapsed = collapsedGroups.has(group.id);
            return (
              <View key={group.id} style={{ gap: 2 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={group.name}
                  accessibilityState={{ expanded: !collapsed }}
                  onPress={() => toggleGroup(group.id)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    minHeight: minTouch,
                    paddingHorizontal: space.sm,
                    borderRadius: radius.md,
                    backgroundColor: pressed ? colors.surface1 : "transparent",
                  })}
                >
                  <Icon name={collapsed ? "ChevronRight" : "ChevronDown"} size={13} color={colors.foregroundMuted} />
                  <View
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: group.color ? hue(theme as PluginTheme, group.color) : colors.foregroundMuted,
                    }}
                  />
                  <Text
                    numberOfLines={1}
                    style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}
                  >
                    {group.name}
                  </Text>
                  {group.activeTasks > 0 ? (
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                      {t("boot.sidebarTreeTasksCount", { count: group.activeTasks })}
                    </Text>
                  ) : null}
                  {group.needsAlert ? (
                    <StatusDot theme={theme as PluginTheme} tone={group.needsAlert} size={7} />
                  ) : null}
                </Pressable>

                {!collapsed ? (
                  <View style={{ paddingLeft: space.md, gap: 2 }}>
                    {group.spaces.map(sp => {
                      const selected = active.workspace?.id === sp.workspaceId;
                      const activeCount = sp.linkedTasks.filter(task => task.status !== "done").length;
                      const alertTone = needsByWorkspace.get(sp.workspaceId);
                      const spaceTitle = resolveSpaceDisplayTitle({
                        wsTitle: sp.title,
                        taskTitles: sp.linkedTasks.map(task => task.title),
                        archived: sp.archived,
                        formatMultiTask: (first, count) => t("boot.spaceMultiTaskTitle", { title: first, count }),
                        untitledFallback: t("boot.spaceUntitled"),
                        archivedFallback: t("boot.spaceArchivedUntitled"),
                      });
                      return (
                        <Pressable
                          key={sp.workspaceId}
                          accessibilityRole="button"
                          accessibilityLabel={spaceTitle}
                          accessibilityState={{ selected }}
                          onPress={() => handleOpenSpace(sp)}
                          style={({ pressed }) => ({
                            flexDirection: "row",
                            alignItems: "center",
                            gap: space.sm,
                            minHeight: minTouch,
                            paddingHorizontal: space.sm + 2,
                            borderRadius: radius.md,
                            backgroundColor: selected
                              ? colors.surface2
                              : pressed
                                ? colors.surface1
                                : "transparent",
                            borderWidth: selected ? hairline : 0,
                            borderColor: colors.border,
                          })}
                        >
                          <StatusDot theme={theme as PluginTheme} tone={spaceTone(sp)} size={7} />
                          <Text
                            numberOfLines={1}
                            style={{
                              flex: 1,
                              minWidth: 0,
                              color: colors.foreground,
                              fontSize: fontSize.small,
                              fontWeight: selected ? "600" : "400",
                            }}
                          >
                            {spaceTitle}
                          </Text>
                          {activeCount > 0 ? (
                            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                              {activeCount}
                            </Text>
                          ) : null}
                          {alertTone ? <StatusDot theme={theme as PluginTheme} tone={alertTone} size={6} /> : null}
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </ScrollView>
    </View>
  );
}
