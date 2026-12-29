import type { PluginTheme } from "@getpaseo/plugin";
import * as paseoClient from "@getpaseo/plugin/client";
import type {
  PluginButtonRegistration,
  PluginClientContext,
  PluginNewWorkspace,
  PluginTimelineItemProps,
  PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { onTextChange } from "../shared/i18n";
import { sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import {
  reconcileNowRpc,
  undoReconcileDesignRpc,
  undoTaskTransitionRpc,
  watchWorkspaceStateSub,
} from "../shared/reconcile";
import {
  PROJECT_ACTION_TIMELINE_KIND,
  TURN_DIGEST_TIMELINE_KIND,
  WORKSPACE_META_KEYS,
  projectActionTimelineSchema,
  spaceInboxRpc,
  spaceResolveProjectActionRpc,
  turnDigestTimelineSchema,
  type ProjectActionTimelineData,
  type TurnDigestTimelineData,
} from "../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { t } from "../shared/text";
import type { NotesServices } from "./board-controller";
import { showComposerNotice } from "./composer-notice";
import { useI18n } from "./i18n-client";
import { Badge, Banner, Button, NO_WRAP_LABEL, control, errorMessage, fontSize, hairline, hoverable, iconSize, radius, space, toneColor } from "./kit";
import { openSpaceCockpit as openCockpitBridge, openTaskPeek } from "./primitives/host-bridge";
import { statusLabel } from "./primitives/task-status";

type ExtendedHookServices = NotesServices & {
  openTaskDialog?: (itemId: string, agentId?: string) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
};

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

const rawUseWorkspace = safeClientExport("useWorkspace");
const rawUseNewWorkspace = safeClientExport("useNewWorkspace");

const useWorkspaceMetadata: (workspaceId: string) => Readonly<Record<string, unknown>> | null =
  typeof rawUseWorkspace === "function"
    ? workspaceId => {
        const meta = rawUseWorkspace(workspaceId, w => w.metadata);
        return meta && typeof meta === "object" ? (meta as Readonly<Record<string, unknown>>) : null;
      }
    : () => null;

const useSafeNewWorkspace: () => PluginNewWorkspace | null =
  typeof rawUseNewWorkspace === "function" ? () => rawUseNewWorkspace() : () => null;

function readTaskStats(raw: unknown): { active: number; doing: number; done: number; inbox: number; designs: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const num = (key: string) => {
    const value = obj[key];
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  };
  if (typeof obj.active !== "number" && typeof obj.doing !== "number" && typeof obj.designs !== "number") return null;
  return {
    active: num("active"),
    doing: num("doing"),
    done: num("done"),
    inbox: num("inbox"),
    designs: num("designs"),
  };
}

function readNeedsYouMeta(raw: unknown): { count: number; reason: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const count = typeof obj.count === "number" && Number.isFinite(obj.count) ? Math.max(0, Math.floor(obj.count)) : 0;
  if (count <= 0) return null;
  const reason = typeof obj.reason === "string" ? obj.reason : "decision";
  return { count, reason };
}

function openSpaceCockpit(
  client: PluginClientContext,
  services: ExtendedHookServices,
  workspaceId?: string | null,
  tab?: "space" | "global",
): void {
  openCockpitBridge(
    { services, workspaceLayout: client.workspaceLayout, openScreen: client.openScreen },
    { workspaceId, tab },
  );
}

/**
 * Unconditionally closes the right-split `project-notes` panel when it is already open
 * (even while blockers exist), otherwise opens the Current Space panel.
 */
function toggleSpaceCockpit(
  client: PluginClientContext,
  services: ExtendedHookServices,
  workspaceId: string,
): void {
  if (workspaceId && typeof client.workspaceLayout === "function") {
    try {
      const layout = client.workspaceLayout(workspaceId);
      const state = typeof layout.get === "function" ? layout.get() : null;
      const existing = state?.tabs.find(
        tab => tab.panelId === "project-notes" || tab.panelId.endsWith("/project-notes"),
      );
      if (existing && typeof layout.close === "function") {
        layout.close(existing.id);
        return;
      }
    } catch {
      // Fall through to open when layout inspection is unavailable.
    }
  }
  openSpaceCockpit(client, services, workspaceId, "space");
}

function stripDesignPrefix(pill: string): string {
  const prefix = `${t("boot.designLabel")} · `;
  return (pill.startsWith(prefix) ? pill.slice(prefix.length) : pill).trim();
}

function designLifecycleLabel(state: string): string {
  switch (state.trim().toLowerCase()) {
    case "drafting":
      return stripDesignPrefix(t("boot.designPillDraft"));
    case "in_review":
      return stripDesignPrefix(t("boot.designPillInReview"));
    case "approved":
      return t("boot.designStatusApproved");
    case "revising":
      return stripDesignPrefix(t("boot.designPillRevising", { version: "" }));
    case "implementing":
      return stripDesignPrefix(t("boot.designPillImplementing"));
    case "delivered":
      return stripDesignPrefix(t("boot.designPillDelivered"));
    case "needs_sync":
      return stripDesignPrefix(t("boot.designPillNeedsSync"));
    default:
      return state;
  }
}

export interface NativeHooksDeps {
  services: ExtendedHookServices;
  /** Optional localized helper from `createClientI18n`; falls back to `onTextChange` when omitted. */
  localized?: (register: () => (() => void) | readonly (() => void)[]) => () => void;
}

/**
 * Registers Paseo-native hooks in the resident boot bundle with minimalist chat chrome:
 * 1. Single top-right workspace header toggle (`project-notes-hub`, unified `"ListChecks"` icon): toggles Current Space panel cleanly
 * 2. Sidebar workspace row badge (`space-status`): strictly <= 1 badge with priority `needs > doing > activeTasks`
 * 3. New workspace project pool selector (`space-project-pool`)
 * 4. Timeline renderers: `turn-digest` (1-line summary when 0 transitions, 1-click undo card otherwise) & `project-action`
 * 5. Streamlined slash commands (`/summary`, `/design`) + `toggle-space-cockpit` & `toggle-project-sidebar` actions
 */
export function contributeNativeHooks(client: PluginClientContext, deps: NativeHooksDeps): () => void {
  const { services } = deps;
  const { directory } = services;
  const removers: (() => void)[] = [];
  const own = (remove: (() => void) | void) => {
    if (typeof remove === "function") removers.push(remove);
  };
  const safeRun = (label: string, fn: () => void) => {
    try {
      fn();
    } catch (error) {
      // Never let a single optional native hook abort the entire plugin boot on an older or stricter client.
      console.error(`[paseo-project-notes] ${label} registration skipped:`, error);
    }
  };

  const registerLocalized = (register: () => (() => void) | readonly (() => void)[]) => {
    if (deps.localized) {
      own(deps.localized(register));
      return;
    }
    const runCleanup = (val: (() => void) | readonly (() => void)[]) => {
      if (typeof val === "function") val();
      else val.forEach(fn => fn());
    };
    let current = register();
    const stopText = onTextChange(() => {
      runCleanup(current);
      current = register();
    });
    own(() => {
      stopText();
      runCleanup(current);
    });
  };

  // ---- 1. Single Top-Right Header Toggle (`project-notes-hub`) ----------------------------
  if (typeof client.addHeaderButton === "function") {
    const headerHandles = new Map<string, PluginButtonRegistration>();
    let remoteNeedsCount = 0;
    let remoteActiveCount = 0;
    let stoppedHeaders = false;

    const currentNeedsCount = (): number => {
      const agents = directory.ready() ? directory.list() : [];
      const dirNeeds = new Set(
        agents
          .filter(agent => agent.pending.length > 0 || agent.attention === "permission" || agent.attention === "error")
          .map(agent => agent.workspaceId ?? agent.id),
      ).size;
      return Math.max(dirNeeds, remoteNeedsCount);
    };

    const computeHubLabel = (): string => {
      const needs = currentNeedsCount();
      if (needs > 0) return t("boot.headerHubNeeds", { count: needs });

      const agents = directory.ready() ? directory.list() : [];
      const runningTasks = new Set(
        agents
          .filter(agent => agent.itemId && (agent.status === "running" || agent.status === "initializing" || agent.status === "waiting"))
          .map(agent => agent.itemId!),
      ).size;
      const activeCount = Math.max(runningTasks, remoteActiveCount);
      if (activeCount > 0) return t("boot.headerHubLabel", { count: activeCount });
      return t("boot.name");
    };

    const syncHeaderButtons = () => {
      if (stoppedHeaders) return;
      const agents = directory.ready() ? directory.list() : [];
      const activeWorkspaces = new Set<string>();
      for (const agent of agents) {
        if (agent.workspaceId) activeWorkspaces.add(agent.workspaceId);
      }
      const nextLabel = computeHubLabel();
      const nextTitle = t("boot.headerHubTitle");

      for (const workspaceId of activeWorkspaces) {
        const existing = headerHandles.get(workspaceId);
        if (existing) {
          try {
            existing.update({ title: nextTitle, label: nextLabel });
          } catch {
            // Host removed or rejected button update; ignore.
          }
        } else {
          try {
            const handle = client.addHeaderButton({
              id: "project-notes-hub",
              workspaceId,
              button: {
                title: nextTitle,
                label: nextLabel,
                icon: "ListChecks",
                behavior: {
                  kind: "action",
                  onPress: () => toggleSpaceCockpit(client, services, workspaceId),
                },
              },
            });
            headerHandles.set(workspaceId, handle);
          } catch (error) {
            console.error("[paseo-project-notes] header button skipped:", error);
          }
        }
      }
      for (const [workspaceId, handle] of [...headerHandles]) {
        if (!activeWorkspaces.has(workspaceId)) {
          handle.remove();
          headerHandles.delete(workspaceId);
        }
      }
    };

    const stopDir = directory.subscribe(() => syncHeaderButtons());
    const stopText = onTextChange(() => syncHeaderButtons());
    if (directory.ready()) syncHeaderButtons();

    // Push-driven updates only (never polls on startup): refresh global counts when the server emits state bumps.
    let stopStateSub: (() => void) | null = null;
    if (typeof client.subscribe === "function") {
      try {
        let refreshTimer: ReturnType<typeof setTimeout> | null = null;
        const handle: unknown = client.subscribe(watchWorkspaceStateSub, { workspaceId: "*" }, () => {
          if (stoppedHeaders) return;
          if (refreshTimer) clearTimeout(refreshTimer);
          refreshTimer = setTimeout(() => {
            refreshTimer = null;
            if (stoppedHeaders) return;
            void client.rpc(spaceInboxRpc, {}).then(snapshot => {
              if (stoppedHeaders) return;
              remoteNeedsCount = snapshot.totals.needsYouCount;
              remoteActiveCount = snapshot.totals.activeTasks || snapshot.totals.doingTasks;
              syncHeaderButtons();
            }, () => undefined);
          }, 250);
        });
        const maybeReady = handle && typeof handle === "object" ? (handle as { ready?: unknown }).ready : undefined;
        if (maybeReady && typeof (maybeReady as Promise<unknown>).catch === "function") {
          (maybeReady as Promise<unknown>).catch(() => undefined);
        }
        stopStateSub = () => {
          if (refreshTimer) {
            clearTimeout(refreshTimer);
            refreshTimer = null;
          }
          if (typeof handle === "function") (handle as () => void)();
          else if (handle && typeof handle === "object" && typeof (handle as { unsubscribe?: unknown }).unsubscribe === "function") {
            (handle as { unsubscribe: () => void }).unsubscribe();
          }
        };
      } catch {
        // Subscription API absent or unsupported on older host.
      }
    }

    own(() => {
      stoppedHeaders = true;
      stopDir();
      stopText();
      stopStateSub?.();
      for (const handle of headerHandles.values()) handle.remove();
      headerHandles.clear();
    });
  }

  // ---- 2. Sidebar Workspace Row Badge (`<= 1` badge: needs > doing > activeTasks) ---------
  if (typeof client.addWorkspaceRowBadgeItem === "function") {
    function SpaceStatusBadges({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
      useI18n();
      const BadgeComp = safeUiExport("WorkspaceRowBadge") as ComponentType<paseoUi.WorkspaceRowBadgeProps> | undefined;
      const meta = useWorkspaceMetadata(workspaceId);
      if (typeof BadgeComp !== "function" || !meta) return null;

      const needs = readNeedsYouMeta(meta[WORKSPACE_META_KEYS.NEEDS_YOU]);
      if (needs) {
        return createElement(BadgeComp, {
          icon: "AlertCircle",
          label: t("boot.rowBadgeNeeds", { count: needs.count }),
          tone: "warning",
        });
      }

      const taskStats = readTaskStats(meta[WORKSPACE_META_KEYS.TASK_STATS]);
      if (!taskStats) return null;

      if (taskStats.doing > 0) {
        return createElement(BadgeComp, {
          icon: "ListChecks",
          label: t("boot.rowBadgeDoing", { count: taskStats.doing }),
          tone: "info",
        });
      }
      if (taskStats.active > 0) {
        return createElement(BadgeComp, {
          icon: "ListChecks",
          label: t("boot.rowBadgeTasks", { count: taskStats.active }),
          tone: "muted",
        });
      }
      return null;
    }

    safeRun("workspace-row-badge", () =>
      registerLocalized(() =>
        client.addWorkspaceRowBadgeItem({
          id: "space-status",
          title: t("boot.headerHubTitle"),
          icon: "ListChecks",
          Component: SpaceStatusBadges,
        }),
      ),
    );
  }

  // ---- 3. New Workspace Project Pool Selector (`addNewWorkspaceItem`) ---------------------
  if (typeof client.addNewWorkspaceItem === "function") {
    function NewWorkspaceProjectField() {
      useI18n();
      const HostSelect = safeUiExport("Select") as ComponentType<paseoUi.SelectProps<string>> | undefined;
      const newWorkspace = useSafeNewWorkspace();
      const [pools, setPools] = useState<Pool[]>([]);

      useEffect(() => {
        let live = true;
        void client.rpc(readTaxonomyRpc, {}).then(
          taxonomy => {
            if (live) setPools(taxonomy.pools ?? []);
          },
          () => undefined,
        );
        return () => {
          live = false;
        };
      }, []);

      const defaultLabel = newWorkspace?.project == null
        ? t("boot.newWorkspaceProjectNone")
        : t("boot.newWorkspaceProjectAuto");
      const options = useMemo(
        () => [
          { value: "", label: defaultLabel },
          ...pools.map(pool => ({ value: pool.id, label: pool.name })),
        ],
        [pools, defaultLabel],
      );

      if (typeof HostSelect !== "function" || !newWorkspace) return null;
      const rawPoolId = newWorkspace.metadata?.[WORKSPACE_META_KEYS.POOL_ID];
      const currentValue = typeof rawPoolId === "string" ? rawPoolId : "";

      return createElement(HostSelect, {
        title: t("boot.newWorkspaceProjectLabel"),
        icon: "Folder",
        value: currentValue,
        options,
        onValueChange: ({ value }) =>
          newWorkspace.setMetadata({ [WORKSPACE_META_KEYS.POOL_ID]: value || null }),
      });
    }

    safeRun("new-workspace-item", () =>
      own(
        client.addNewWorkspaceItem({
          id: "space-project-pool",
          Component: NewWorkspaceProjectField,
        }),
      ),
    );
  }

  // ---- 4. Timeline Renderers (`turn-digest` + interactive `project-action`) ---------------
  if (typeof client.addTimelineRenderer === "function") {
    function TurnDigestCard({ theme, layout, agentId, item }: PluginTimelineItemProps<TurnDigestTimelineData>) {
      useI18n();
      const { colors } = theme;
      const HostIcon = safeUiExport("Icon") as ComponentType<paseoUi.IconProps> | undefined;
      const data = item.data;
      const [undoneMap, setUndoneMap] = useState<Record<string, boolean>>({});
      const [busyKey, setBusyKey] = useState<string | null>(null);
      const mountedRef = useRef(true);
      useEffect(() => {
        mountedRef.current = true;
        return () => {
          mountedRef.current = false;
        };
      }, []);

      const handleUndoTask = async (projectId: string, itemId: string) => {
        const key = `task:${projectId}:${itemId}`;
        if (busyKey) return;
        setBusyKey(key);
        try {
          await client.rpc(undoTaskTransitionRpc, { projectId, itemId });
          if (!mountedRef.current) return;
          setUndoneMap(prev => ({ ...prev, [key]: true }));
          showComposerNotice(client.paseo, t("boot.digestUndone"));
        } catch {
          // Ignore transient undo failure; button remains retryable.
        } finally {
          if (mountedRef.current) setBusyKey(null);
        }
      };

      const handleUndoDesign = async (wsId: string, slug: string) => {
        const key = `design:${wsId}:${slug}`;
        if (busyKey) return;
        setBusyKey(key);
        try {
          await client.rpc(undoReconcileDesignRpc, { workspaceId: wsId, slug, reopenDecisions: true });
          if (!mountedRef.current) return;
          setUndoneMap(prev => ({ ...prev, [key]: true }));
          showComposerNotice(client.paseo, t("boot.digestUndone"));
        } catch {
          // Ignore transient undo failure.
        } finally {
          if (mountedRef.current) setBusyKey(null);
        }
      };

      const handleOpenGlobalWorkbench = () => {
        client.openScreen({ screenId: "notes", params: { view: "spaces" } });
      };

      const handleOpenTask = (itemId: string, projectId: string) => {
        openTaskPeek({ services, openScreen: client.openScreen }, itemId, { agentId, projectId });
      };

      // Collapse transition-less turn digests into a sleek 1-line summary bar.
      const hasTransitions = data.taskTransitions.length > 0 || data.designTransitions.length > 0;
      if (!hasTransitions) {
        return (
          <View
            testID="turn-digest-compact"
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs + 2,
              paddingHorizontal: space.sm + 2,
              paddingVertical: space.xs + 2,
              borderRadius: radius.md,
              borderWidth: hairline,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            {typeof HostIcon === "function"
              ? createElement(HostIcon, { name: "Sparkles", size: iconSize.md, color: colors.foregroundMuted })
              : null}
            <Text numberOfLines={1} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small }}>
              {data.summary}
            </Text>
            {data.headCommit ? (
              <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                {data.headCommit.slice(0, 7)}
              </Text>
            ) : null}
            <Button
              theme={theme as PluginTheme}
              size="sm"
              variant="ghost"
              compact={layout.compact}
              label={t("boot.digestOpenHub")}
              onPress={handleOpenGlobalWorkbench}
            />
          </View>
        );
      }

      return (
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
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
            {typeof HostIcon === "function"
              ? createElement(HostIcon, { name: "Sparkles", size: iconSize.md, color: colors.foregroundMuted })
              : null}
            <Text numberOfLines={1} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
              {t("boot.digestTitle")}
            </Text>
            {data.headCommit ? (
              <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                {data.headCommit.slice(0, 7)}
              </Text>
            ) : null}
            <Button
              theme={theme as PluginTheme}
              size="sm"
              variant="ghost"
              compact={layout.compact}
              label={t("boot.digestOpenHub")}
              onPress={handleOpenGlobalWorkbench}
            />
          </View>

          <Text numberOfLines={2} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, lineHeight: 20 }}>
            {data.summary}
          </Text>

          {data.taskTransitions.map(tr => {
            const key = `task:${tr.projectId}:${tr.itemId}`;
            const undone = Boolean(undoneMap[key]);
            return (
              <View
                key={key}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingHorizontal: space.sm,
                  paddingVertical: space.xs + 2,
                  borderRadius: radius.sm,
                  backgroundColor: colors.surface0,
                  borderWidth: hairline,
                  borderColor: colors.border,
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={tr.title}
                  onPress={() => handleOpenTask(tr.itemId, tr.projectId)}
                  hitSlop={6}
                  style={({ pressed }) => ({ flex: 1, minWidth: 0, opacity: pressed ? 0.7 : 1 })}
                >
                  <Text numberOfLines={2} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
                    {`${tr.title} · ${statusLabel(tr.from)} → ${statusLabel(tr.to)}`}
                  </Text>
                </Pressable>
                {undone ? (
                  <Badge theme={theme as PluginTheme} tone="neutral" label={t("boot.digestUndone")} />
                ) : tr.undoable ? (
                  <Button
                    theme={theme as PluginTheme}
                    size="sm"
                    variant="secondary"
                    tone="warning"
                    compact={layout.compact}
                    disabled={busyKey !== null}
                    busy={busyKey === key}
                    label={t("boot.digestUndo")}
                    onPress={() => void handleUndoTask(tr.projectId, tr.itemId)}
                  />
                ) : null}
              </View>
            );
          })}

          {data.designTransitions.map(tr => {
            const key = `design:${tr.workspaceId}:${tr.slug}`;
            const undone = Boolean(undoneMap[key]);
            return (
              <View
                key={key}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingHorizontal: space.sm,
                  paddingVertical: space.xs + 2,
                  borderRadius: radius.sm,
                  backgroundColor: colors.surface0,
                  borderWidth: hairline,
                  borderColor: colors.border,
                }}
              >
                <Text numberOfLines={2} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
                  {`${sanitizeDesignLabel({ title: tr.title, slug: tr.slug }, t("boot.designLabel"))} · ${designLifecycleLabel(tr.from)} → ${designLifecycleLabel(tr.to)}`}
                </Text>
                {undone ? (
                  <Badge theme={theme as PluginTheme} tone="neutral" label={t("boot.digestUndone")} />
                ) : tr.undoable ? (
                  <Button
                    theme={theme as PluginTheme}
                    size="sm"
                    variant="secondary"
                    tone="warning"
                    compact={layout.compact}
                    disabled={busyKey !== null}
                    busy={busyKey === key}
                    label={t("boot.digestUndo")}
                    onPress={() => void handleUndoDesign(tr.workspaceId, tr.slug)}
                  />
                ) : null}
              </View>
            );
          })}
        </View>
      );
    }

    function ProjectActionCard({ theme, layout, item }: PluginTimelineItemProps<ProjectActionTimelineData>) {
      useI18n();
      const { colors } = theme;
      const HostIcon = safeUiExport("Icon") as ComponentType<paseoUi.IconProps> | undefined;
      const data = item.data;
      const rowHeight = layout.compact ? control.compactMd : control.md;

      const [busy, setBusy] = useState(false);
      const [pickerOpen, setPickerOpen] = useState(false);
      const [loadingPools, setLoadingPools] = useState(false);
      const [pools, setPools] = useState<Pool[]>([]);
      const [resolvedLabel, setResolvedLabel] = useState<string | null>(null);
      const [actionError, setActionError] = useState<string | null>(null);
      const mountedRef = useRef(true);

      useEffect(() => {
        mountedRef.current = true;
        return () => {
          mountedRef.current = false;
        };
      }, []);

      const loadPools = async () => {
        if (pools.length > 0 || loadingPools) return;
        setLoadingPools(true);
        try {
          const tax = await client.rpc(readTaxonomyRpc, {});
          if (mountedRef.current) setPools(tax.pools ?? []);
        } catch {
          // Ignore transient failure; unassigned remains available.
        } finally {
          if (mountedRef.current) setLoadingPools(false);
        }
      };

      const togglePicker = () => {
        const next = !pickerOpen;
        setPickerOpen(next);
        if (next) void loadPools();
      };

      const runAction = async (
        operation: "confirm" | "undo" | "switch" | "dismiss",
        overrides?: { targetPoolId?: string | null; targetPoolName?: string },
      ) => {
        if (busy) return;
        setBusy(true);
        setActionError(null);
        try {
          const res = await client.rpc(spaceResolveProjectActionRpc, {
            workspaceId: data.workspaceId,
            operation,
            ...(operation === "confirm"
              ? {
                  targetPoolId: data.targetPoolId ?? null,
                  targetPoolName: data.targetPoolName,
                  repoId: data.repoId ?? null,
                  migrateSpaceTasks: data.migrateSpaceTasks,
                }
              : operation === "undo"
                ? {
                    previousPoolId: data.previousPoolId ?? null,
                    migrateSpaceTasks: data.migrateSpaceTasks,
                  }
                : operation === "switch"
                  ? {
                      targetPoolId: overrides?.targetPoolId ?? null,
                      ...(!overrides?.targetPoolId && overrides?.targetPoolName ? { targetPoolName: overrides.targetPoolName } : {}),
                      migrateSpaceTasks: true,
                    }
                  : {}),
          });
          if (!mountedRef.current) return;
          setPickerOpen(false);
          if (operation === "undo") {
            setResolvedLabel(t("boot.projectActionDoneUndone"));
          } else if (operation === "dismiss") {
            setResolvedLabel(t("boot.projectActionDoneDismissed"));
          } else if (operation === "confirm") {
            const confirmedName = sanitizeDisplayTitle(res.poolName) ?? sanitizeDisplayTitle(data.targetPoolName) ?? t("boot.projectActionUnassigned");
            setResolvedLabel(t("boot.projectActionDoneConfirmed", { name: confirmedName }));
          } else {
            const labelName = sanitizeDisplayTitle(res.poolName) ?? sanitizeDisplayTitle(overrides?.targetPoolName) ?? t("boot.projectActionUnassigned");
            setResolvedLabel(t("boot.projectActionDoneSwitched", { name: labelName }));
          }
        } catch (err) {
          if (mountedRef.current) {
            setActionError(errorMessage(err, t("board.operationFailed")));
          }
        } finally {
          if (mountedRef.current) setBusy(false);
        }
      };

      if (resolvedLabel) {
        return (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              paddingHorizontal: space.md,
              paddingVertical: space.sm,
              borderRadius: radius.lg,
              borderWidth: hairline,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            {typeof HostIcon === "function"
              ? createElement(HostIcon, { name: "CheckCircle2", size: iconSize.md, color: toneColor(theme as PluginTheme, "success", "mark") })
              : null}
            <Text numberOfLines={2} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small }}>
              {resolvedLabel}
            </Text>
          </View>
        );
      }

      const isApplied = data.mode === "applied";
      const badgeTone = isApplied ? "accent" : "warning";

      return (
        <View
          style={{
            padding: space.md,
            gap: space.sm,
            borderRadius: radius.lg,
            borderWidth: hairline,
            borderColor: toneColor(theme as PluginTheme, badgeTone, "line"),
            backgroundColor: colors.surface1,
          }}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
            {typeof HostIcon === "function"
              ? createElement(HostIcon, { name: "Folder", size: iconSize.md, color: toneColor(theme as PluginTheme, badgeTone, "mark") })
              : null}
            <Badge
              theme={theme as PluginTheme}
              tone={badgeTone}
              label={isApplied ? t("boot.projectActionBadgeApplied") : t("boot.projectActionBadgeProposal")}
            />
            <Text numberOfLines={2} style={{ flexGrow: 1, flexShrink: 1, minWidth: 120, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
              {data.title}
            </Text>
          </View>

          {data.reason?.trim() ? (
            <Text style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>
              {data.reason.trim()}
            </Text>
          ) : null}

          {isApplied && data.migratedTasks > 0 ? (
            <Text style={{ flexShrink: 1, minWidth: 0, color: toneColor(theme as PluginTheme, "accent", "text"), fontSize: fontSize.meta }}>
              {t("boot.projectActionMigrated", { count: data.migratedTasks })}
            </Text>
          ) : null}

          {actionError ? (
            <Banner theme={theme as PluginTheme} tone="danger" message={actionError} onDismiss={() => setActionError(null)} />
          ) : null}

          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
            {isApplied ? (
              <>
                <Button
                  theme={theme as PluginTheme}
                  size="sm"
                  variant="secondary"
                  tone="warning"
                  compact={layout.compact}
                  disabled={busy}
                  busy={busy}
                  label={t("boot.projectActionUndo")}
                  onPress={() => void runAction("undo")}
                />
                <Button
                  theme={theme as PluginTheme}
                  size="sm"
                  variant="secondary"
                  compact={layout.compact}
                  disabled={busy}
                  label={t("boot.projectActionSwitch")}
                  onPress={togglePicker}
                />
              </>
            ) : (
              <>
                <Button
                  theme={theme as PluginTheme}
                  size="sm"
                  variant="primary"
                  compact={layout.compact}
                  disabled={busy}
                  busy={busy}
                  label={t("boot.projectActionConfirm")}
                  onPress={() => void runAction("confirm")}
                />
                <Button
                  theme={theme as PluginTheme}
                  size="sm"
                  variant="secondary"
                  compact={layout.compact}
                  disabled={busy}
                  label={t("boot.projectActionChooseExisting")}
                  onPress={togglePicker}
                />
                <Button
                  theme={theme as PluginTheme}
                  size="sm"
                  variant="ghost"
                  compact={layout.compact}
                  disabled={busy}
                  label={t("boot.projectActionDismiss")}
                  onPress={() => void runAction("dismiss")}
                />
              </>
            )}
          </View>

          {pickerOpen ? (
            <View
              style={{
                marginTop: space.xxs,
                padding: space.sm,
                gap: space.xs,
                borderRadius: radius.md,
                borderWidth: hairline,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600", marginBottom: space.xxs }}>
                {t("boot.projectActionPickPrompt")}
              </Text>
              {loadingPools ? (
                <ActivityIndicator size="small" color={colors.foregroundMuted} />
              ) : (
                <>
                  {pools.map(pool => (
                    <Pressable
                      key={pool.id}
                      accessibilityRole="button"
                      accessibilityLabel={pool.name}
                      disabled={busy}
                      onPress={() => void runAction("switch", { targetPoolId: pool.id, targetPoolName: pool.name })}
                      hitSlop={layout.compact ? { top: 4, bottom: 4 } : undefined}
                      style={state => {
                        const { pressed, hovered } = hoverable(state);
                        return {
                          width: "100%",
                          alignSelf: "stretch",
                          minHeight: rowHeight,
                          paddingHorizontal: space.sm,
                          justifyContent: "center",
                          borderRadius: radius.sm,
                          backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
                        };
                      }}
                    >
                      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, textAlign: "left" }}>
                        {pool.name}
                      </Text>
                    </Pressable>
                  ))}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("boot.projectActionUnassigned")}
                    disabled={busy}
                    onPress={() => void runAction("switch", { targetPoolId: null })}
                    hitSlop={layout.compact ? { top: 4, bottom: 4 } : undefined}
                    style={state => {
                      const { pressed, hovered } = hoverable(state);
                      return {
                        width: "100%",
                        alignSelf: "stretch",
                        minHeight: rowHeight,
                        paddingHorizontal: space.sm,
                        justifyContent: "center",
                        borderRadius: radius.sm,
                        backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
                      };
                    }}
                  >
                    <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.small, textAlign: "left" }}>
                      {t("boot.projectActionUnassigned")}
                    </Text>
                  </Pressable>
                </>
              )}
            </View>
          ) : null}
        </View>
      );
    }

    safeRun("timeline-renderer-turn-digest", () =>
      own(
        client.addTimelineRenderer({
          kind: TURN_DIGEST_TIMELINE_KIND,
          version: 1,
          schema: turnDigestTimelineSchema,
          Component: TurnDigestCard,
        }),
      ),
    );

    safeRun("timeline-renderer-project-action", () =>
      own(
        client.addTimelineRenderer({
          kind: PROJECT_ACTION_TIMELINE_KIND,
          version: 1,
          schema: projectActionTimelineSchema,
          Component: ProjectActionCard,
        }),
      ),
    );
  }

  // ---- 5. Streamlined Slash Commands (`/summary`, `/design`) ------------------------------
  if (typeof client.addSlashCommand === "function") {
    safeRun("slash-commands", () =>
      registerLocalized(() => [
        client.addSlashCommand({
          name: "summary",
          description: t("boot.summaryDescription"),
          argumentHint: "",
          context: "workspace",
          async onSubmit(context) {
            const res = await context.rpc(reconcileNowRpc, {
              scope: "workspace",
              workspaceId: context.workspace.id,
              dryRun: false,
            });
            if (res.aiStatus === "unavailable" || res.aiStatus === "failed") {
              showComposerNotice(
                context.paseo,
                t("boot.summaryUnavailable", { error: res.error || res.skippedReason || t("board.operationFailed") }),
              );
              return;
            }
            showComposerNotice(context.paseo, t("boot.summaryDone"));
          },
        }),
        client.addSlashCommand({
          name: "design",
          description: t("boot.designCmdDescription"),
          argumentHint: "",
          context: "workspace",
          onSubmit(context) {
            if (services.openLatestDesignDialog?.(context.workspace.id)) return;
            try {
              context.workspaceLayout.open({ panelId: "project-notes" }, { placement: { type: "beside" } });
            } catch {
              context.openScreen({ screenId: "notes", params: { view: "design" } });
            }
          },
        }),
      ]),
    );
  }

  // ---- 6. Actions, Keybinding & Command Center (`toggle-space-cockpit`, `toggle-project-sidebar`)
  if (typeof client.addAction === "function") {
    safeRun("toggle-cockpit-action", () => {
      registerLocalized(() => {
        const cleanups: (() => void)[] = [
          client.addAction({
            id: "toggle-space-cockpit",
            title: t("boot.headerHubTitle"),
            icon: "ListChecks",
            context: "workspace",
            run({ workspaceLayout }) {
              try {
                const state = typeof workspaceLayout.get === "function" ? workspaceLayout.get() : null;
                const existing = state?.tabs.find(
                  tab => tab.panelId === "project-notes" || tab.panelId.endsWith("/project-notes"),
                );
                if (existing && typeof workspaceLayout.close === "function") {
                  workspaceLayout.close(existing.id);
                  return;
                }
              } catch {
                // Fall through to open when layout inspection is unavailable.
              }
              workspaceLayout.open({ panelId: "project-notes" }, { placement: { type: "beside" } });
            },
          }),
          client.addAction({
            id: "toggle-project-sidebar",
            title: t("boot.sidebarTreeToggle"),
            icon: "Folder",
            context: "global",
            run() {
              if (typeof client.sidebarView?.toggle === "function") {
                void client.sidebarView.toggle("project-tree");
              }
            },
          }),
        ];
        if (typeof client.addCommandCenterItem === "function") {
          cleanups.push(
            client.addCommandCenterItem({
              id: "toggle-project-sidebar",
              action: "toggle-project-sidebar",
              keywords: ["sidebar", "tree", "project", t("boot.sidebarTreeTitle"), t("boot.keywordProjects")],
            }),
          );
        }
        return cleanups;
      });
      if (typeof client.addKeybinding === "function") {
        safeRun("toggle-cockpit-keybinding", () =>
          own(
            client.addKeybinding({
              action: "toggle-space-cockpit",
              combo: "Mod+Shift+L",
            }),
          ),
        );
      }
    });
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const failures: unknown[] = [];
    for (const remove of [...removers].reverse()) {
      try {
        remove();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      throw new AggregateError(failures, t("boot.unloadFailed"));
    }
  };
}
