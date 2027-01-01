import type {
  PluginButtonRegistration,
  PluginClientContext,
  PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import type * as paseoUi from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, useMemo, useState, type ComponentType } from "react";
import { onTextChange } from "../../shared/i18n";
import { WORKSPACE_META_KEYS, spaceInboxRpc, spaceTotalsRpc } from "../../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../../shared/taxonomy";
import { t } from "../../shared/text";
import { useI18n } from "../i18n-client";
import { isDocumentHidden, subscribeVisibility } from "../platform/capabilities";
import { getPluginQueryClient, queryKeys, subscribeWorkspaceStateShared, type ImperativeSubscribe } from "../queries/keys";
import {
  readNeedsYouMeta,
  readTaskStats,
  safeUiExport,
  toggleSpaceCockpit,
  useSafeNewWorkspace,
  useWorkspaceMetadata,
  type ExtendedHookServices,
} from "./cockpit-bridge";

const IGNORED_HEADER_PUSH_REASONS = new Set<string>([
  "prompt",
  "design:comment",
  "design:tweak",
]);

/**
 * Registers the single top-right workspace header toggle (`project-notes-hub`) across all active
 * workspaces with push-driven global count updates (`watchWorkspaceStateSub`, never startup polling).
 */
export function registerHeaderHubButton(
  client: PluginClientContext,
  services: ExtendedHookServices,
): () => void {
  const { directory } = services;
  const clientHostId = (client as unknown as { host?: { id?: string } }).host?.id ?? "default";
  const headerHandles = new Map<string, PluginButtonRegistration>();
  const lastRenderedByWs = new Map<string, string>();
  let remoteNeedsCount = 0;
  let remoteOnlyDecisions = false;
  let remoteActiveCount = 0;
  let stoppedHeaders = false;
  let pendingRefreshWhileHidden = false;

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
    const nextSignature = `${nextTitle}\0${nextLabel}`;

    for (const workspaceId of activeWorkspaces) {
      const existing = headerHandles.get(workspaceId);
      if (existing) {
        if (lastRenderedByWs.get(workspaceId) === nextSignature) continue;
        try {
          existing.update({ title: nextTitle, label: nextLabel });
          lastRenderedByWs.set(workspaceId, nextSignature);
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
          lastRenderedByWs.set(workspaceId, nextSignature);
        } catch (error) {
          console.error("[paseo-project-notes] header button skipped:", error);
        }
      }
    }
    for (const [workspaceId, handle] of [...headerHandles]) {
      if (!activeWorkspaces.has(workspaceId)) {
        handle.remove();
        headerHandles.delete(workspaceId);
        lastRenderedByWs.delete(workspaceId);
      }
    }
  };

  const refreshRemoteCounts = () => {
    if (stoppedHeaders) return;
    if (isDocumentHidden()) {
      pendingRefreshWhileHidden = true;
      return;
    }
    pendingRefreshWhileHidden = false;
    void getPluginQueryClient()
      .fetchQuery({
        queryKey: queryKeys.spaceTotals(clientHostId),
        staleTime: 500,
        queryFn: () => client.rpc(spaceTotalsRpc, {}),
      })
      .then(
        totals => {
          if (stoppedHeaders) return;
          remoteNeedsCount = totals.needsYouCount;
          remoteOnlyDecisions = totals.onlyDecisions;
          remoteActiveCount = totals.activeTasks;
          syncHeaderButtons();
        },
        () => {
          if (stoppedHeaders) return;
          void client.rpc(spaceInboxRpc, { includeBody: false }).then(
            snapshot => {
              if (stoppedHeaders) return;
              remoteNeedsCount = snapshot.totals.needsYouCount;
              remoteOnlyDecisions = snapshot.needsYou.length > 0 && snapshot.needsYou.every(item => item.kind === "decision" || item.kind === "design_review");
              remoteActiveCount = snapshot.totals.activeTasks || snapshot.totals.doingTasks;
              syncHeaderButtons();
            },
            () => undefined,
          );
        },
      );
  };

  const stopDir = directory.subscribe(() => syncHeaderButtons());
  const stopText = onTextChange(() => syncHeaderButtons());
  if (directory.ready()) syncHeaderButtons();

  const stopVisibility = subscribeVisibility(visible => {
    if (!stoppedHeaders && visible && pendingRefreshWhileHidden) {
      refreshRemoteCounts();
    }
  });

  // Push-driven updates only (never polls on startup): refresh lightweight counts when the server emits state bumps.
  let stopStateSub: (() => void) | null = null;
  if (typeof client.subscribe === "function") {
    try {
      let refreshTimer: ReturnType<typeof setTimeout> | null = null;
      const unsubscribe = subscribeWorkspaceStateShared(
        client.subscribe as unknown as ImperativeSubscribe,
        clientHostId,
        "*",
        ev => {
          if (stoppedHeaders) return;
          if (typeof ev?.reason === "string" && IGNORED_HEADER_PUSH_REASONS.has(ev.reason)) return;
          if (refreshTimer) clearTimeout(refreshTimer);
          refreshTimer = setTimeout(() => {
            refreshTimer = null;
            refreshRemoteCounts();
          }, 250);
        },
      );
      stopStateSub = () => {
        if (refreshTimer) {
          clearTimeout(refreshTimer);
          refreshTimer = null;
        }
        unsubscribe();
      };
    } catch {
      // Subscription API absent or unsupported on older host.
    }
  }

  return () => {
    stoppedHeaders = true;
    stopDir();
    stopText();
    stopVisibility?.();
    stopStateSub?.();
    for (const handle of headerHandles.values()) handle.remove();
    headerHandles.clear();
    lastRenderedByWs.clear();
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
