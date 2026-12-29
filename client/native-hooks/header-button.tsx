import type {
  PluginButtonRegistration,
  PluginClientContext,
  PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import type * as paseoUi from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, useMemo, useState, type ComponentType } from "react";
import { onTextChange } from "../../shared/i18n";
import { watchWorkspaceStateSub } from "../../shared/reconcile";
import { WORKSPACE_META_KEYS, spaceInboxRpc } from "../../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../../shared/taxonomy";
import { t } from "../../shared/text";
import { useI18n } from "../i18n-client";
import {
  readNeedsYouMeta,
  readTaskStats,
  safeUiExport,
  toggleSpaceCockpit,
  useSafeNewWorkspace,
  useWorkspaceMetadata,
  type ExtendedHookServices,
} from "./cockpit-bridge";

/**
 * Registers the single top-right workspace header toggle (`project-notes-hub`) across all active
 * workspaces with push-driven global count updates (`watchWorkspaceStateSub`, never startup polling).
 */
export function registerHeaderHubButton(
  client: PluginClientContext,
  services: ExtendedHookServices,
): () => void {
  const { directory } = services;
  const headerHandles = new Map<string, PluginButtonRegistration>();
  let remoteNeedsCount = 0;
  let remoteOnlyDecisions = false;
  let remoteActiveCount = 0;
  let stoppedHeaders = false;

  const currentDirNeedsCount = (): number => {
    const agents = directory.ready() ? directory.list() : [];
    return new Set(
      agents
        .filter(agent => agent.pending.length > 0 || agent.attention === "permission" || agent.attention === "error")
        .map(agent => agent.workspaceId ?? agent.id),
    ).size;
  };

  const computeHubLabel = (): string => {
    const dirNeeds = currentDirNeedsCount();
    const needs = Math.max(dirNeeds, remoteNeedsCount);
    if (needs > 0) {
      const isDecisionOnly = dirNeeds === 0 && remoteOnlyDecisions;
      return t(isDecisionOnly ? "boot.headerHubNeeds" : "boot.headerHubPending", { count: needs });
    }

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
            remoteOnlyDecisions = snapshot.needsYou.length > 0 && snapshot.needsYou.every(item => item.kind === "decision" || item.kind === "design_review");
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

  return () => {
    stoppedHeaders = true;
    stopDir();
    stopText();
    stopStateSub?.();
    for (const handle of headerHandles.values()) handle.remove();
    headerHandles.clear();
  };
}

/** Sidebar workspace row badge (`<= 1` badge with priority `needs > doing > activeTasks`). */
export function SpaceStatusBadges({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  useI18n();
  const BadgeComp = safeUiExport("WorkspaceRowBadge") as ComponentType<paseoUi.WorkspaceRowBadgeProps> | undefined;
  const meta = useWorkspaceMetadata(workspaceId);
  if (typeof BadgeComp !== "function" || !meta) return null;

  const needs = readNeedsYouMeta(meta[WORKSPACE_META_KEYS.NEEDS_YOU]);
  if (needs) {
    const isDecision = needs.reason === "decision" || needs.reason === "design_review";
    return createElement(BadgeComp, {
      icon: "AlertCircle",
      label: t(isDecision ? "boot.rowBadgeNeeds" : "boot.rowBadgePending", { count: needs.count }),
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

/** Creates the New Workspace project pool selector component bound to `client`. */
export function createNewWorkspaceProjectField(client: PluginClientContext) {
  return function NewWorkspaceProjectField() {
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
  };
}
