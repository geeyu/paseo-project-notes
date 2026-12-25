import type { PluginTheme } from "@getpaseo/plugin";
import * as paseoClient from "@getpaseo/plugin/client";
import type {
  PluginButtonRegistration,
  PluginClientContext,
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
  PluginNewWorkspace,
  PluginTimelineItemProps,
  PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import * as paseoUi from "@getpaseo/plugin/client/ui";
import { createElement, Fragment, useEffect, useMemo, useState, type ComponentType } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { onTextChange } from "../shared/i18n";
import {
  reconcileNowRpc,
  undoReconcileDesignRpc,
  undoTaskTransitionRpc,
  watchWorkspaceStateSub,
} from "../shared/reconcile";
import {
  TURN_DIGEST_TIMELINE_KIND,
  WORKSPACE_META_KEYS,
  spaceChecklistMutateRpc,
  spaceChecklistReadRpc,
  spaceInboxRpc,
  turnDigestTimelineSchema,
  type TurnDigestTimelineData,
} from "../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { t } from "../shared/text";
import type { NotesServices } from "./board-controller";
import { showComposerNotice } from "./composer-notice";
import { useI18n } from "./i18n-client";
import { fontSize, toneColor } from "./kit";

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

function readChecklistStats(raw: unknown): { open: number; done: number; suggested: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const open = typeof obj.open === "number" && Number.isFinite(obj.open) ? Math.max(0, Math.floor(obj.open)) : 0;
  const done = typeof obj.done === "number" && Number.isFinite(obj.done) ? Math.max(0, Math.floor(obj.done)) : 0;
  const suggested = typeof obj.suggested === "number" && Number.isFinite(obj.suggested) ? Math.max(0, Math.floor(obj.suggested)) : 0;
  return { open, done, suggested };
}

function readNeedsYouMeta(raw: unknown): { count: number; reason: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const count = typeof obj.count === "number" && Number.isFinite(obj.count) ? Math.max(0, Math.floor(obj.count)) : 0;
  if (count <= 0) return null;
  const reason = typeof obj.reason === "string" ? obj.reason : "decision";
  return { count, reason };
}

function useWorkspaceMetadata(workspaceId: string): Readonly<Record<string, unknown>> | null {
  if (typeof rawUseWorkspace === "function") {
    try {
      const meta = rawUseWorkspace(workspaceId, w => w.metadata);
      return meta && typeof meta === "object" ? (meta as Readonly<Record<string, unknown>>) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function useSafeNewWorkspace(): PluginNewWorkspace | null {
  if (typeof rawUseNewWorkspace === "function") {
    try {
      return rawUseNewWorkspace();
    } catch {
      return null;
    }
  }
  return null;
}

function openSpaceCockpit(client: PluginClientContext, workspaceId?: string | null): void {
  if (workspaceId && typeof client.workspaceLayout === "function") {
    try {
      client.workspaceLayout(workspaceId).open({ panelId: "project-notes" }, { placement: { type: "beside" } });
      return;
    } catch {
      // Fallback to fullscreen screen when workspace layout is unavailable.
    }
  }
  client.openScreen({ screenId: "notes" });
}

function statusBootLabel(status: "todo" | "doing" | "done"): string {
  if (status === "doing") return t("boot.chatFooterDoing");
  if (status === "done") return t("boot.chatFooterDone");
  return t("boot.chatFooterTodo");
}

function hairlineWidth(): number {
  return Platform?.OS === "web" ? 1 : 0.5;
}

export interface NativeHooksDeps {
  services: NotesServices;
  SpacePopover: ComponentType<PluginComposerPillPopoverProps>;
  /** Optional localized helper from `createClientI18n`; falls back to `onTextChange` when omitted. */
  localized?: (register: () => (() => void) | readonly (() => void)[]) => () => void;
}

/**
 * Registers all Paseo-native Zero-Burden Flow hooks in the resident boot bundle:
 * 1. Top-right workspace header hub button (dynamic needs/active counter + right-split cockpit)
 * 2. Composer checklist pill item (zero-polling metadata read + lightweight popover)
 * 3. Sidebar workspace row badges (zero-polling metadata read, <= 2 badges)
 * 4. New workspace project pool selector
 * 5. Turn-digest timeline renderer with 1-click auto-transition undo
 * 6. Five high-frequency workspace slash commands + `toggle-space-cockpit` action & `Mod+Shift+L` keybinding
 *
 * Uses strictly `boot.*` keys from `BOOT_RESOURCES` and never imports full locale catalogs.
 */
export function contributeNativeHooks(client: PluginClientContext, deps: NativeHooksDeps): () => void {
  const { services, SpacePopover } = deps;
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

  // ---- 1. Top-right Header Button (`project-notes-hub`) -----------------------------------
  if (typeof client.addHeaderButton === "function") {
    const headerHandles = new Map<string, PluginButtonRegistration>();
    let remoteNeedsCount = 0;
    let remoteOpenChecklistCount = 0;
    let stoppedHeaders = false;

    const computeHubLabel = (): string => {
      const agents = directory.ready() ? directory.list() : [];
      const dirNeeds = new Set(
        agents
          .filter(agent => agent.pending.length > 0 || agent.attention === "permission" || agent.attention === "error")
          .map(agent => agent.workspaceId ?? agent.id),
      ).size;
      const needs = Math.max(dirNeeds, remoteNeedsCount);
      if (needs > 0) return t("boot.headerHubNeeds", { count: needs });

      const activeTasks = new Set(
        agents
          .filter(agent => agent.itemId && (agent.status === "running" || agent.status === "initializing" || agent.status === "waiting"))
          .map(agent => agent.itemId!),
      ).size;
      const activeCount = Math.max(activeTasks, remoteOpenChecklistCount);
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
                  onPress: () => openSpaceCockpit(client, workspaceId),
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
              remoteOpenChecklistCount = snapshot.totals.openChecklistItems + snapshot.totals.doingTasks;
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

  // ---- 2. Composer Checklist Pill Item (`addComposerPillItem`) ----------------------------
  if (typeof client.addComposerPillItem === "function") {
    function SpaceChecklistPill({ workspaceId, openPopover }: PluginComposerPillItemProps) {
      useI18n();
      const ComposerPillComp = safeUiExport("ComposerPill") as ComponentType<paseoUi.ComposerPillProps> | undefined;
      const meta = useWorkspaceMetadata(workspaceId);
      if (typeof ComposerPillComp !== "function") return null;
      const stats = readChecklistStats(meta?.[WORKSPACE_META_KEYS.CHECKLIST_STATS]);
      const open = stats?.open ?? 0;
      const total = stats ? stats.open + stats.done : 0;
      const label = total > 0
        ? t("boot.checklistPillLabel", { open, total })
        : t("boot.checklistPillEmpty");
      return createElement(ComposerPillComp, {
        icon: total > 0 ? "ListChecks" : "Sparkles",
        title: t("boot.checklistPillTitle"),
        label,
        onPress: () => openPopover(SpacePopover),
      });
    }

    safeRun("composer-pill-item", () =>
      registerLocalized(() =>
        client.addComposerPillItem({
          id: "space-checklist",
          title: t("boot.checklistPillTitle"),
          Component: SpaceChecklistPill,
        }),
      ),
    );
  }

  // ---- 3. Sidebar Workspace Row Badges (`addWorkspaceRowBadgeItem`) -----------------------
  if (typeof client.addWorkspaceRowBadgeItem === "function") {
    function SpaceStatusBadges({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
      useI18n();
      const BadgeComp = safeUiExport("WorkspaceRowBadge") as ComponentType<paseoUi.WorkspaceRowBadgeProps> | undefined;
      const meta = useWorkspaceMetadata(workspaceId);
      if (typeof BadgeComp !== "function" || !meta) return null;

      const needs = readNeedsYouMeta(meta[WORKSPACE_META_KEYS.NEEDS_YOU]);
      const stats = readChecklistStats(meta[WORKSPACE_META_KEYS.CHECKLIST_STATS]);
      const total = stats ? stats.open + stats.done : 0;
      const hasChecklist = Boolean(stats && total > 0);
      if (!needs && !hasChecklist) return null;

      const badges = [];
      if (needs) {
        badges.push(
          createElement(BadgeComp, {
            key: "needs",
            icon: "AlertCircle",
            label: t("boot.rowBadgeNeeds", { count: needs.count }),
            tone: "warning",
          }),
        );
      }
      if (hasChecklist && stats) {
        badges.push(
          createElement(BadgeComp, {
            key: "checklist",
            icon: "ListChecks",
            label: t("boot.rowBadgeChecklist", { open: stats.open, total }),
            tone: stats.open === 0 ? "success" : "muted",
          }),
        );
      }
      if (badges.length === 1) return badges[0]!;
      return createElement(Fragment, null, ...badges);
    }

    safeRun("workspace-row-badge", () =>
      registerLocalized(() =>
        client.addWorkspaceRowBadgeItem({
          id: "space-status",
          title: t("boot.checklistPillTitle"),
          icon: "ListChecks",
          Component: SpaceStatusBadges,
        }),
      ),
    );
  }

  // ---- 4. New Workspace Project Pool Selector (`addNewWorkspaceItem`) ---------------------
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

      const autoLabel = t("boot.newWorkspaceProjectAuto");
      const options = useMemo(
        () => [
          { value: "", label: autoLabel },
          ...pools.map(pool => ({ value: pool.id, label: pool.name })),
        ],
        [pools, autoLabel],
      );

      if (typeof HostSelect !== "function" || !newWorkspace) return null;
      const rawPoolId = newWorkspace.metadata?.[WORKSPACE_META_KEYS.POOL_ID];
      const currentValue = typeof rawPoolId === "string" ? rawPoolId : "";

      return createElement(HostSelect, {
        title: t("boot.newWorkspaceProjectLabel"),
        icon: "FolderKanban",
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

  // ---- 5. Timeline Turn-Digest Renderer (`addTimelineRenderer`) ---------------------------
  if (typeof client.addTimelineRenderer === "function") {
    function TurnDigestCard({ theme, layout, agentId, item }: PluginTimelineItemProps<TurnDigestTimelineData>) {
      useI18n();
      const { colors } = theme;
      const HostIcon = safeUiExport("Icon") as ComponentType<paseoUi.IconProps> | undefined;
      const data = item.data;
      const [undoneMap, setUndoneMap] = useState<Record<string, boolean>>({});
      const [busyKey, setBusyKey] = useState<string | null>(null);
      const baseFont = theme.fontSize?.base ?? 14;
      const metaFont = fontSize?.meta ?? 12;
      const minTouch = layout.compact ? 44 : 28;
      const totalChecklist = data.checklistOpenCount + data.checklistDoneCount;

      const handleUndoTask = async (projectId: string, itemId: string) => {
        const key = `task:${projectId}:${itemId}`;
        if (busyKey) return;
        setBusyKey(key);
        try {
          await client.rpc(undoTaskTransitionRpc, { projectId, itemId });
          setUndoneMap(prev => ({ ...prev, [key]: true }));
          showComposerNotice(client.paseo, t("boot.digestUndone"));
        } catch {
          // Ignore transient undo failure; button remains retryable.
        } finally {
          setBusyKey(null);
        }
      };

      const handleUndoDesign = async (wsId: string, slug: string) => {
        const key = `design:${wsId}:${slug}`;
        if (busyKey) return;
        setBusyKey(key);
        try {
          await client.rpc(undoReconcileDesignRpc, { workspaceId: wsId, slug, reopenDecisions: true });
          setUndoneMap(prev => ({ ...prev, [key]: true }));
          showComposerNotice(client.paseo, t("boot.digestUndone"));
        } catch {
          // Ignore transient undo failure.
        } finally {
          setBusyKey(null);
        }
      };

      const handleOpenHub = () => {
        const wsId = directory.get(agentId)?.workspaceId ?? null;
        openSpaceCockpit(client, wsId);
      };

      return (
        <View
          style={{
            padding: 12,
            gap: 8,
            borderRadius: 10,
            borderWidth: hairlineWidth(),
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          {/* Card header */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {typeof HostIcon === "function"
              ? createElement(HostIcon, { name: "Sparkles", size: 14, color: toneColor(theme as PluginTheme, "accent", "mark") })
              : null}
            <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: metaFont + 1, fontWeight: "600" }}>
              {t("boot.digestTitle")}
            </Text>
            {data.headCommit ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: metaFont, fontVariant: ["tabular-nums"] }}>
                {data.headCommit.slice(0, 7)}
              </Text>
            ) : null}
            {totalChecklist > 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: metaFont, fontVariant: ["tabular-nums"] }}>
                {t("boot.rowBadgeChecklist", { open: data.checklistOpenCount, total: totalChecklist })}
              </Text>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("boot.digestOpenHub")}
              onPress={handleOpenHub}
              hitSlop={6}
              style={({ pressed }) => ({
                minHeight: minTouch,
                paddingHorizontal: 8,
                justifyContent: "center",
                borderRadius: 6,
                backgroundColor: pressed ? colors.surface2 : colors.surface0,
                borderWidth: hairlineWidth(),
                borderColor: colors.border,
              })}
            >
              <Text style={{ color: toneColor(theme as PluginTheme, "accent", "text"), fontSize: metaFont, fontWeight: "500" }}>
                {t("boot.digestOpenHub")}
              </Text>
            </Pressable>
          </View>

          {/* Summary line */}
          <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: baseFont, lineHeight: 20 }}>
            {data.summary}
          </Text>

          {/* Task transition rows */}
          {data.taskTransitions.map(tr => {
            const key = `task:${tr.projectId}:${tr.itemId}`;
            const undone = Boolean(undoneMap[key]);
            return (
              <View
                key={key}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                  borderRadius: 6,
                  backgroundColor: colors.surface0,
                  borderWidth: hairlineWidth(),
                  borderColor: colors.border,
                }}
              >
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: metaFont + 1 }}>
                  {`${tr.title} · ${statusBootLabel(tr.from)} → ${statusBootLabel(tr.to)}`}
                </Text>
                {undone ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: metaFont }}>{t("boot.digestUndone")}</Text>
                ) : tr.undoable ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("boot.digestUndo")}
                    disabled={busyKey !== null}
                    onPress={() => void handleUndoTask(tr.projectId, tr.itemId)}
                    hitSlop={6}
                    style={({ pressed }) => ({
                      minHeight: minTouch,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                      borderRadius: 6,
                      backgroundColor: pressed ? colors.surface2 : colors.surface1,
                      borderWidth: hairlineWidth(),
                      borderColor: colors.border,
                    })}
                  >
                    <Text style={{ color: toneColor(theme as PluginTheme, "warning", "text"), fontSize: metaFont, fontWeight: "500" }}>
                      {t("boot.digestUndo")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}

          {/* Design transition rows */}
          {data.designTransitions.map(tr => {
            const key = `design:${tr.workspaceId}:${tr.slug}`;
            const undone = Boolean(undoneMap[key]);
            return (
              <View
                key={key}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                  borderRadius: 6,
                  backgroundColor: colors.surface0,
                  borderWidth: hairlineWidth(),
                  borderColor: colors.border,
                }}
              >
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: metaFont + 1 }}>
                  {`${tr.title} · ${tr.from} → ${tr.to}`}
                </Text>
                {undone ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: metaFont }}>{t("boot.digestUndone")}</Text>
                ) : tr.undoable ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("boot.digestUndo")}
                    disabled={busyKey !== null}
                    onPress={() => void handleUndoDesign(tr.workspaceId, tr.slug)}
                    hitSlop={6}
                    style={({ pressed }) => ({
                      minHeight: minTouch,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                      borderRadius: 6,
                      backgroundColor: pressed ? colors.surface2 : colors.surface1,
                      borderWidth: hairlineWidth(),
                      borderColor: colors.border,
                    })}
                  >
                    <Text style={{ color: toneColor(theme as PluginTheme, "warning", "text"), fontSize: metaFont, fontWeight: "500" }}>
                      {t("boot.digestUndo")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            );
          })}
        </View>
      );
    }

    safeRun("timeline-renderer", () =>
      own(
        client.addTimelineRenderer({
          kind: TURN_DIGEST_TIMELINE_KIND,
          version: 1,
          schema: turnDigestTimelineSchema,
          Component: TurnDigestCard,
        }),
      ),
    );
  }

  // ---- 6. Five High-Frequency Slash Commands + Toggle Cockpit Action & Keybinding ---------
  if (typeof client.addSlashCommand === "function") {
    safeRun("slash-commands", () =>
      registerLocalized(() => [
      client.addSlashCommand({
        name: "todo",
        description: t("boot.todoDescription"),
        argumentHint: t("boot.todoArgument"),
        context: "workspace",
        async onSubmit(context) {
          const text = context.args.trim();
          if (!text) {
            context.workspaceLayout.open({ panelId: "project-notes" }, { placement: { type: "beside" } });
            return;
          }
          await context.rpc(spaceChecklistMutateRpc, {
            workspaceId: context.workspace.id,
            op: { type: "add", text, source: "user" },
          });
          showComposerNotice(context.paseo, t("boot.todoSaved"));
        },
      }),
      client.addSlashCommand({
        name: "done",
        description: t("boot.doneDescription"),
        argumentHint: t("boot.doneArgument"),
        context: "workspace",
        async onSubmit(context) {
          const file = await context.rpc(spaceChecklistReadRpc, { workspaceId: context.workspace.id });
          const openItems = file.items.filter(item => item.kind !== "suggested" && !item.done);
          const needle = context.args.trim().toLowerCase();
          const target = needle
            ? [...openItems].reverse().find(item => item.text.toLowerCase().includes(needle))
            : openItems[openItems.length - 1];
          if (!target) {
            context.workspaceLayout.open({ panelId: "project-notes" }, { placement: { type: "beside" } });
            return;
          }
          await context.rpc(spaceChecklistMutateRpc, {
            workspaceId: context.workspace.id,
            expectedRevision: file.revision,
            op: { type: "toggle", id: target.id, done: true },
          });
          showComposerNotice(context.paseo, t("boot.doneSaved"));
        },
      }),
      client.addSlashCommand({
        name: "summary",
        description: t("boot.summaryDescription"),
        argumentHint: "",
        context: "workspace",
        async onSubmit(context) {
          await context.rpc(reconcileNowRpc, {
            scope: "workspace",
            workspaceId: context.workspace.id,
            dryRun: false,
          });
          showComposerNotice(context.paseo, t("boot.summaryDone"));
        },
      }),
      client.addSlashCommand({
        name: "promote",
        description: t("boot.promoteDescription"),
        argumentHint: "",
        context: "workspace",
        async onSubmit(context) {
          const file = await context.rpc(spaceChecklistReadRpc, { workspaceId: context.workspace.id });
          const openItems = file.items.filter(item => item.kind !== "suggested" && !item.done);
          const target = openItems.find(item => !item.promotedTaskId) ?? openItems[0];
          if (!target) {
            context.workspaceLayout.open({ panelId: "project-notes" }, { placement: { type: "beside" } });
            return;
          }
          await context.rpc(spaceChecklistMutateRpc, {
            workspaceId: context.workspace.id,
            expectedRevision: file.revision,
            op: { type: "promote_task", id: target.id },
          });
          showComposerNotice(context.paseo, t("boot.promoteDone"));
        },
      }),
      client.addSlashCommand({
        name: "design",
        description: t("boot.designCmdDescription"),
        argumentHint: "",
        context: "workspace",
        onSubmit(context) {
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

  if (typeof client.addAction === "function") {
    safeRun("toggle-cockpit-action", () => {
      registerLocalized(() =>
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
      );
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
    removers.length = 0;
    if (failures.length) throw new AggregateError(failures, t("boot.unloadFailed"));
  };
}
