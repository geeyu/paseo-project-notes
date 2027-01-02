import * as paseoClient from "@getpaseo/plugin/client";
import type { PluginChatFooterItemProps, PluginClientContext } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { View } from "react-native";
import { INBOX_PROJECT_ID, readDashboardRpc, readTaskContextRpc, writeBoardRpc } from "../shared/board";
import { bindWorkspaceRpc, designStatusRpc, workspaceNoteRpc, type DesignStatus, type SpaceDesignSummary } from "../shared/launch";
import type { AgentDirectory } from "./agent-directory";
import type { CallRpc } from "./canvas/types";
import type { BindPickerProps } from "./chat-footer/bind-modal";
import { chatNote, formatDesignPill, type FooterNote, type FooterServices } from "./chat-footer/design-pill";
import {
  BoundTaskBar,
  DialogQueryBoundary,
  UnboundFooterBar,
  disposeDialogQueryClient,
  useSpaceDialogOwnership,
} from "./chat-footer/task-bar";
import {
  closeDesignDialog,
  closeOwnerDialog,
  openDesignDialog,
  openLatestDesignDialog,
  openTaskDialog,
  useSpaceDialog,
} from "./design-popover-bus";
import type { DesignDialogProps, TaskDialogProps } from "./design-popover";
import { useI18n } from "./i18n-client";
import { hairline, radius, space } from "./tokens";
import { EmbeddedNativeModalHost } from "./platform/overlay-portal";
import { resolveHostId } from "./primitives/host-bridge";
import {
  queryKeys,
  subscribeWorkspaceStateShared,
  usePluginQueryClient,
  type ImperativeSubscribe,
} from "./queries/keys";
import { useForeground } from "./use-foreground";

/** Paseo 0.22 chat footer props (`PluginChatFooterItemProps`). */
export type ChatFooterProps = PluginChatFooterItemProps;
export { disposeDialogQueryClient };

/** Optional dialog surfaces injected lazily by `index.client.tsx` (or statically by `client/chat-footer.tsx`). */
export interface ChatFooterDialogs {
  DesignDialog: ComponentType<DesignDialogProps>;
  TaskDialog: ComponentType<TaskDialogProps>;
  BindPicker: ComponentType<BindPickerProps>;
}

export type ChatNoteFooterBaseProps = ChatFooterProps & {
  client: PluginClientContext;
  directory: AgentDirectory;
  services?: FooterServices;
  dialogs?: ChatFooterDialogs;
};

type LifecycleState = NonNullable<DesignStatus["lifecycleState"]>;
const VALID_LIFECYCLE_STATES = new Set<string>(["drafting", "in_review", "approved", "revising", "implementing", "delivered"]);

function toLifecycleState(value: string | undefined): LifecycleState | undefined {
  return value && VALID_LIFECYCLE_STATES.has(value) ? (value as LifecycleState) : undefined;
}

type TaskContextLinkedDesign = {
  key: string;
  slug: string;
  title: string;
  lifecycleState: string;
  openDecisions: number;
  needsDevSync?: boolean;
  activeBaseline?: string | null;
  workingVersion?: string | null;
};

function designStatusFromLinkedDesigns(designs: readonly TaskContextLinkedDesign[] | undefined): { status: DesignStatus | null; count: number } {
  const first = designs?.[0];
  if (!first) return { status: null, count: 0 };
  const lifecycleState = toLifecycleState(first.lifecycleState);
  return {
    count: designs.length,
    status: {
      branch: null,
      commit: null,
      updatedAt: null,
      key: first.key,
      slug: first.slug,
      title: first.title,
      ...(lifecycleState ? { lifecycleState } : {}),
      openDecisions: first.openDecisions,
      ...(first.needsDevSync !== undefined ? { needsDevSync: first.needsDevSync } : {}),
      ...(first.activeBaseline !== undefined ? { activeBaseline: first.activeBaseline } : {}),
      ...(first.workingVersion !== undefined ? { workingVersion: first.workingVersion } : {}),
    },
  };
}

function designStatusFromSpaceSummary(summary: SpaceDesignSummary): DesignStatus {
  const lifecycleState = toLifecycleState(summary.lifecycleState);
  return {
    branch: null,
    commit: null,
    updatedAt: null,
    key: summary.key,
    slug: summary.slug,
    title: summary.title,
    ...(lifecycleState ? { lifecycleState } : {}),
    ...(summary.activeBaseline !== undefined ? { activeBaseline: summary.activeBaseline } : {}),
    ...(summary.workingVersion !== undefined ? { workingVersion: summary.workingVersion } : {}),
    ...(summary.openDecisions !== undefined ? { openDecisions: summary.openDecisions } : {}),
    ...(summary.openComments !== undefined ? { openComments: summary.openComments } : {}),
    ...(summary.needsDevSync !== undefined ? { needsDevSync: summary.needsDevSync } : {}),
    ...(summary.lastActor !== undefined ? { lastActor: summary.lastActor } : {}),
  };
}

/**
 * Merges and deduplicates a task's linked designs with Space-level standalone design summaries
 * so binding a task never hides Space-level designs in ChatFooter.
 */
export function mergeTaskAndSpaceDesigns(
  linkedDesigns: readonly TaskContextLinkedDesign[] | undefined,
  spaceDesign: SpaceDesignSummary | null,
  spaceDesignCount: number,
): { status: DesignStatus | null; count: number; targetMode: "design" | "latest" } {
  const derived = designStatusFromLinkedDesigns(linkedDesigns);
  const safeSpaceCount = spaceDesign ? Math.max(1, spaceDesignCount || 0) : 0;
  if (!spaceDesign) {
    return { status: derived.status, count: derived.count, targetMode: "design" };
  }
  if (!derived.status) {
    return {
      status: designStatusFromSpaceSummary(spaceDesign),
      count: safeSpaceCount,
      targetMode: "latest",
    };
  }
  const linkedRefs = new Set((linkedDesigns ?? []).map(d => `${d.key}/${d.slug}`));
  const spaceRef = `${spaceDesign.key}/${spaceDesign.slug}`;
  const spacePrimaryAlreadyLinked = linkedRefs.has(spaceRef);
  const mergedCount = spacePrimaryAlreadyLinked
    ? Math.max(derived.count, safeSpaceCount)
    : Math.max(derived.count + 1, safeSpaceCount);
  const hasStandaloneSpaceDesign = !spacePrimaryAlreadyLinked || safeSpaceCount > derived.count;
  return {
    status: derived.status,
    count: mergedCount,
    targetMode: hasStandaloneSpaceDesign ? "latest" : "design",
  };
}

const IGNORED_FOOTER_PUSH_REASONS = new Set<string>([
  "prompt",
  "design:comment",
  "design:tweak",
  "attention",
]);

interface InlineDesignState {
  resolved: boolean;
  itemId: string | null;
  status: DesignStatus | null;
  count: number;
  targetMode: "design" | "latest";
}

interface FooterQueryData {
  note: FooterNote | null;
  notes: FooterNote[];
  activePoolId?: string | null;
  spaceDesign: SpaceDesignSummary | null;
  spaceDesignCount: number;
  inlineDesign: InlineDesignState;
}

const UNRESOLVED_INLINE_DESIGN: InlineDesignState = {
  resolved: false,
  itemId: null,
  status: null,
  count: 0,
  targetMode: "design",
};

const EMPTY_FOOTER_DATA: FooterQueryData = {
  note: null,
  notes: [],
  spaceDesign: null,
  spaceDesignCount: 0,
  inlineDesign: UNRESOLVED_INLINE_DESIGN,
};

/**
 * Merges the agent's primary task with all active tasks linked to the same Space
 * (deduplicating by `itemId` while keeping `primary` first), so newly split subtasks
 * and `/subtask` tasks survive subsequent workspace refreshes.
 */
export function mergePrimaryAndWorkspaceNotes(
  primary: FooterNote,
  wsNotes: readonly FooterNote[] | undefined,
  wsPrimary: FooterNote | null | undefined,
): FooterNote[] {
  const candidates = wsNotes?.length ? wsNotes : (wsPrimary ? [wsPrimary] : []);
  const seen = new Set<string>([primary.itemId]);
  const merged: FooterNote[] = [primary];
  for (const candidate of candidates) {
    if (!seen.has(candidate.itemId)) {
      seen.add(candidate.itemId);
      merged.push(candidate);
    }
  }
  return merged;
}

async function fetchWorkspaceFooterData(
  client: PluginClientContext,
  workspaceId: string,
  itemId: string | null,
): Promise<FooterQueryData> {
  const readWorkspaceNote = async (): Promise<FooterQueryData> => {
    try {
      const result = await client.rpc(workspaceNoteRpc, { workspaceId });
      const list = result.notes?.length ? result.notes : (result.note ? [result.note] : []);
      const primary = result.note ?? list[0] ?? null;
      const nextSpaceDesign = result.spaceDesign ?? null;
      const nextSpaceDesignCount = result.spaceDesignCount ?? (nextSpaceDesign ? 1 : 0);
      return {
        note: primary,
        notes: list,
        spaceDesign: nextSpaceDesign,
        spaceDesignCount: nextSpaceDesignCount,
        inlineDesign: !primary && nextSpaceDesign
          ? {
              resolved: true,
              itemId: null,
              status: designStatusFromSpaceSummary(nextSpaceDesign),
              count: nextSpaceDesignCount,
              targetMode: "latest",
            }
          : UNRESOLVED_INLINE_DESIGN,
      };
    } catch {
      return EMPTY_FOOTER_DATA;
    }
  };

  if (!itemId) return readWorkspaceNote();

  try {
    const ctx = await client.rpc(readTaskContextRpc, { itemId });
    const found = ctx.task && ctx.task.deletedAt === null ? ctx.task : null;
    if (found) {
      const primary = chatNote(found);
      const wsResult = await client.rpc(workspaceNoteRpc, { workspaceId }).catch(() => null);
      const nextSpaceDesign = wsResult?.spaceDesign ?? null;
      const nextSpaceDesignCount = wsResult?.spaceDesignCount ?? (nextSpaceDesign ? 1 : 0);
      const merged = mergeTaskAndSpaceDesigns(ctx.linkedDesigns, nextSpaceDesign, nextSpaceDesignCount);
      const mergedNotes = mergePrimaryAndWorkspaceNotes(primary, wsResult?.notes, wsResult?.note);
      return {
        note: primary,
        notes: mergedNotes,
        activePoolId: found.poolId ?? (found.projectId !== INBOX_PROJECT_ID ? found.projectId : null),
        spaceDesign: nextSpaceDesign,
        spaceDesignCount: nextSpaceDesignCount,
        inlineDesign: {
          resolved: true,
          itemId: found.id,
          status: merged.status,
          count: merged.count,
          targetMode: merged.targetMode,
        },
      };
    }
    return readWorkspaceNote();
  } catch {
    // Graceful fallback ONLY if a legacy host or mock does not implement `project-notes.task-context`.
    try {
      const result = await client.rpc(readDashboardRpc, {});
      const found = result.unchanged
        ? undefined
        : result.boards.flatMap(board => board.items).find(candidate => candidate.id === itemId && candidate.deletedAt === null);
      if (found) {
        const primary = chatNote(found);
        return {
          note: primary,
          notes: [primary],
          activePoolId: found.poolId ?? (found.projectId !== INBOX_PROJECT_ID ? found.projectId : null),
          spaceDesign: null,
          spaceDesignCount: 0,
          inlineDesign: UNRESOLVED_INLINE_DESIGN,
        };
      }
      return readWorkspaceNote();
    } catch {
      return EMPTY_FOOTER_DATA;
    }
  }
}

/**
 * Clean 1-line Backlinks bar under every Paseo conversation, plus an on-demand dialog host.
 * Backed by TanStack Query (`usePluginQueryClient`) and `subscribeWorkspaceStateShared`:
 * zero static imports of heavy modals, zero timer polling, and a single coalesced 250ms refresh scheduler.
 */
export function ChatNoteFooterBase(props: ChatNoteFooterBaseProps) {
  return (
    <DialogQueryBoundary>
      <ChatNoteFooterInner {...props} />
    </DialogQueryBoundary>
  );
}

function ChatNoteFooterInner({
  agentId,
  openScreen,
  theme,
  host,
  layout,
  client,
  directory,
  dialogs,
}: ChatNoteFooterBaseProps) {
  useI18n();
  const hostId = resolveHostId(host);
  const queryClient = usePluginQueryClient();

  const subscribeDirectory = useCallback(
    (listener: () => void) => directory.subscribe(changed => {
      if (changed === null || changed.has(agentId)) listener();
    }),
    [directory, agentId],
  );
  const getAgentSnapshot = useCallback(() => {
    if (!directory.ready()) return "";
    const current = directory.get(agentId);
    if (!current) return "none";
    return `${current.workspaceId ?? ""}\u0000${current.itemId ?? ""}\u0000${current.status ?? ""}`;
  }, [directory, agentId]);
  useSyncExternalStore(subscribeDirectory, getAgentSnapshot, getAgentSnapshot);
  const agent = directory.ready() ? directory.get(agentId) : undefined;
  const workspaceId = agent?.workspaceId ?? null;
  const itemId = agent?.itemId ?? null;
  const agentStatus = agent?.status ?? null;
  const foreground = useForeground();

  const [picker, setPicker] = useState(false);
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null);

  const rawDialog = useSpaceDialog(agentId, workspaceId);
  const dialog = useSpaceDialogOwnership(agentId, workspaceId, rawDialog);

  const footerQueryKey = useMemo(
    () => queryKeys.chatFooter(hostId, workspaceId ?? "__none__", itemId),
    [hostId, workspaceId, itemId],
  );

  const footerQuery = useQuery<FooterQueryData>({
    queryKey: footerQueryKey,
    enabled: Boolean(workspaceId),
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: () => fetchWorkspaceFooterData(client, workspaceId!, itemId),
  });

  const footerData = workspaceId ? (footerQuery.data ?? EMPTY_FOOTER_DATA) : EMPTY_FOOTER_DATA;
  const { note, notes, spaceDesign, spaceDesignCount, inlineDesign } = footerData;

  const activeNote = useMemo(() => {
    if (selectedNoteId) {
      const picked = notes.find(n => n.itemId === selectedNoteId);
      if (picked) return picked;
    }
    return note ?? notes[0] ?? null;
  }, [note, notes, selectedNoteId]);

  const activeNoteId = activeNote?.itemId ?? null;
  const inlineCoversActiveNote = inlineDesign.resolved && inlineDesign.itemId === activeNoteId;

  const designQueryKey = useMemo(
    () => queryKeys.chatFooterDesignStatus(hostId, activeNoteId ?? "__none__"),
    [hostId, activeNoteId],
  );

  const lastResolvedDesignRef = useRef<{ workspaceId: string; itemId: string | null; status: DesignStatus | null } | null>(null);

  // Fallback design-status query ONLY when the first hop did not already supply inline design status for `activeNoteId`.
  const fallbackDesignQuery = useQuery<DesignStatus | null>({
    queryKey: designQueryKey,
    enabled: Boolean(workspaceId && activeNoteId && !inlineCoversActiveNote),
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: () => (
      workspaceId
      && activeNoteId
      && lastResolvedDesignRef.current?.workspaceId === workspaceId
      && lastResolvedDesignRef.current?.itemId === activeNoteId
        ? lastResolvedDesignRef.current.status
        : undefined
    ),
    queryFn: async () => {
      try {
        const result = await client.rpc(designStatusRpc, { itemIds: [activeNoteId!] });
        return result[activeNoteId!] ?? null;
      } catch {
        return null;
      }
    },
  });

  const designStatus = inlineCoversActiveNote ? null : (fallbackDesignQuery.data ?? null);

  const footerKeyRef = useRef(footerQueryKey);
  footerKeyRef.current = footerQueryKey;
  const designKeyRef = useRef(designQueryKey);
  designKeyRef.current = designQueryKey;
  const activeNoteRef = useRef<FooterNote | null>(null);
  activeNoteRef.current = activeNote;
  const inlineDesignRef = useRef<InlineDesignState>(inlineDesign);
  inlineDesignRef.current = inlineDesign;
  const inlineCoversRef = useRef(inlineCoversActiveNote);
  inlineCoversRef.current = inlineCoversActiveNote;

  const refetchAll = useCallback(() => {
    void queryClient.refetchQueries({ queryKey: footerKeyRef.current, exact: true });
    if (activeNoteRef.current && !inlineCoversRef.current) {
      void queryClient.refetchQueries({ queryKey: designKeyRef.current, exact: true });
    }
  }, [queryClient]);

  const refetchFallbackDesign = useCallback(() => {
    if (activeNoteRef.current && !inlineCoversRef.current) {
      void queryClient.refetchQueries({ queryKey: designKeyRef.current, exact: true });
    }
  }, [queryClient]);

  // Unified 250ms leading+trailing refresh coalescer shared by agent turn-end and subscribeWorkspaceStateShared pushes.
  const refreshSchedulerRef = useRef<{ timer: ReturnType<typeof setTimeout> | null; trailing: boolean; active: boolean }>({
    timer: null,
    trailing: false,
    active: true,
  });
  useEffect(() => {
    refreshSchedulerRef.current.active = true;
    return () => {
      const sched = refreshSchedulerRef.current;
      sched.active = false;
      if (sched.timer !== null) {
        clearTimeout(sched.timer);
        sched.timer = null;
      }
      sched.trailing = false;
    };
  }, [workspaceId]);

  const scheduleRefresh = useCallback((immediate = false) => {
    const sched = refreshSchedulerRef.current;
    if (!sched.active) return;
    if (immediate) {
      if (sched.timer !== null) {
        clearTimeout(sched.timer);
        sched.timer = null;
      }
      sched.trailing = false;
      refetchAll();
      return;
    }
    if (sched.timer === null) {
      refetchAll();
      sched.timer = setTimeout(() => {
        sched.timer = null;
        if (sched.active && sched.trailing) {
          sched.trailing = false;
          refetchAll();
        }
      }, 250);
    } else {
      sched.trailing = true;
    }
  }, [refetchAll]);

  const prevDialogKind = useRef<NonNullable<typeof dialog>["kind"] | null>(null);
  useEffect(() => {
    const previous = prevDialogKind.current;
    prevDialogKind.current = dialog ? dialog.kind : null;
    if (previous && !dialog) {
      if (previous === "task") {
        // Refresh inline linked designs / fallback design status when TaskDialog closes (e.g. after link/unlink/new design).
        if (inlineDesignRef.current.resolved) {
          scheduleRefresh(true);
        } else if (activeNoteRef.current) {
          refetchFallbackDesign();
        }
      } else if (
        previous === "latest-design"
        || inlineDesignRef.current.resolved
      ) {
        scheduleRefresh(true);
      } else {
        refetchFallbackDesign();
      }
    }
  }, [dialog, scheduleRefresh, refetchFallbackDesign]);

  // Refresh when this agent finishes a turn (busy -> settled), coalesced with watchWorkspaceStateSub pushes.
  const prevAgentStatus = useRef<string | null>(agentStatus);
  useEffect(() => {
    const previous = prevAgentStatus.current;
    prevAgentStatus.current = agentStatus;
    const wasBusy = previous === "running" || previous === "waiting" || previous === "initializing";
    const isSettled = agentStatus === "idle" || agentStatus === "closed" || agentStatus === "error";
    if (wasBusy && isSettled) {
      scheduleRefresh(false);
    }
  }, [agentStatus, scheduleRefresh]);

  // Refresh once when the app returns to the foreground (pure RN AppState; no window/document/setInterval).
  const prevForeground = useRef(foreground);
  useEffect(() => {
    if (!prevForeground.current && foreground) {
      scheduleRefresh(true);
    }
    prevForeground.current = foreground;
  }, [foreground, scheduleRefresh]);

  useEffect(() => { setSelectedNoteId(null); }, [workspaceId, itemId]);
  useEffect(() => { if (activeNote && picker) setPicker(false); }, [activeNote, picker]);

  const callRpc = useCallback<CallRpc>((contract, input) => client.rpc(contract, input), [client]);
  const openAgentTab = useCallback((targetAgentId: string) => {
    if (!targetAgentId) return;
    closeDesignDialog();
    const fallbackToWorkspaceLayout = () => {
      const targetWorkspaceId = directory.get(targetAgentId)?.workspaceId ?? workspaceId;
      if (targetWorkspaceId && typeof client.workspaceLayout === "function") {
        try {
          const wsLayout = client.workspaceLayout(targetWorkspaceId);
          const state = typeof wsLayout.get === "function" ? wsLayout.get() : null;
          const existing = state?.tabs.find(tab => tab.params?.agentId === targetAgentId);
          if (existing && typeof wsLayout.focus === "function") {
            wsLayout.focus(existing.id);
            return;
          }
          wsLayout.open({ panelId: "paseo/agent", params: { agentId: targetAgentId } }, { placement: { type: "focused" }, intent: "reveal" });
        } catch {
          // Best-effort navigation fallback.
        }
      }
    };
    try {
      const openUrl = (paseoClient as { openExternalUrl?: (url: string) => Promise<void> | void }).openExternalUrl;
      if (typeof openUrl === "function" && hostId) {
        void Promise.resolve(openUrl(`paseo://h/${encodeURIComponent(hostId)}/agent/${encodeURIComponent(targetAgentId)}`)).catch(fallbackToWorkspaceLayout);
        return;
      }
    } catch {
      // Fall through to workspaceLayout tab focus when openExternalUrl throws synchronously.
    }
    fallbackToWorkspaceLayout();
  }, [client, directory, hostId, workspaceId]);
  useEffect(() => () => closeOwnerDialog(agentId), [agentId]);

  // Multiplexed host push subscription via `subscribeWorkspaceStateShared`, routed through the 250ms coalescer.
  useEffect(() => {
    if (!workspaceId || typeof client.subscribe !== "function") return;
    let active = true;
    const unsub = subscribeWorkspaceStateShared(
      client.subscribe as unknown as ImperativeSubscribe,
      hostId,
      workspaceId,
      ev => {
        if (!active) return;
        const reason = typeof (ev as { reason?: unknown } | undefined)?.reason === "string"
          ? ((ev as { reason: string }).reason).trim()
          : "";
        if (reason && IGNORED_FOOTER_PUSH_REASONS.has(reason)) return;
        scheduleRefresh(false);
      },
    );
    return () => {
      active = false;
      unsub();
    };
  }, [client, hostId, workspaceId, scheduleRefresh]);

  const handleQuickCreateSubtask = useCallback(async (rawTitle: string) => {
    const title = rawTitle.trim().slice(0, 160);
    const parent = activeNoteRef.current;
    if (!title || !workspaceId || !parent) return;
    const projectId = parent.projectId || INBOX_PROJECT_ID;
    const cachedCtx = queryClient.getQueryData<{ task?: { poolId?: string | null; repoId?: string | null; projectId?: string } | null }>(
      queryKeys.taskContext(hostId, parent.itemId),
    );
    const resolvedPoolId =
      cachedCtx?.task?.poolId !== undefined
        ? cachedCtx.task.poolId
        : footerData.activePoolId !== undefined
          ? footerData.activePoolId
          : (projectId !== INBOX_PROJECT_ID ? projectId : null);
    const resolvedRepoId = cachedCtx?.task?.repoId;
    const requestId = `footer-subtask-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const created = await client.rpc(writeBoardRpc, {
      projectId,
      requestId,
      compactResponse: true,
      operation: {
        type: "create",
        fields: {
          kind: "task",
          title,
          body: "",
          status: "todo",
          workType: "requirement",
          priority: "normal",
          pinned: false,
          parentId: parent.itemId,
          poolId: resolvedPoolId,
          ...(resolvedRepoId !== undefined ? { repoId: resolvedRepoId } : {}),
        },
      },
    });
    const targetProjectId = created.item?.projectId ?? projectId;
    await client.rpc(bindWorkspaceRpc, {
      itemId: created.itemId,
      sourceProjectId: targetProjectId,
      workspaceId,
      ...(agentId ? { agentId } : {}),
    });
    const createdNote: FooterNote = created.item
      ? chatNote(created.item)
      : {
          projectId: targetProjectId,
          itemId: created.itemId,
          title,
          status: "todo",
          workType: "requirement",
        };
    await queryClient.cancelQueries({ queryKey: footerQueryKey, exact: true });
    queryClient.setQueryData<FooterQueryData>(footerQueryKey, current => {
      const base = current ?? EMPTY_FOOTER_DATA;
      const existing = base.notes.filter(n => n.itemId !== createdNote.itemId);
      const hasParent = existing.some(n => n.itemId === parent.itemId);
      const nextNotes = hasParent ? [...existing, createdNote] : [parent, ...existing, createdNote];
      return {
        ...base,
        note: base.note ?? parent,
        notes: nextNotes,
        activePoolId: created.item?.poolId ?? resolvedPoolId,
      };
    });
    // Keep active focus pinned to the parent task so consecutive splits stay siblings under the same parent.
    if (footerKeyRef.current === footerQueryKey) {
      setSelectedNoteId(parent.itemId);
    }
    void queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, parent.itemId) });
  }, [agentId, client, footerData.activePoolId, footerQueryKey, hostId, queryClient, workspaceId]);

  const wsLayout = useMemo(() => {
    if (!workspaceId || typeof client.workspaceLayout !== "function") return null;
    try {
      return client.workspaceLayout(workspaceId) ?? null;
    } catch {
      return null;
    }
  }, [client, workspaceId]);
  const fallbackMerged = useMemo(() => {
    if (inlineCoversActiveNote) return null;
    if (!designStatus && !spaceDesign) {
      return { status: null as DesignStatus | null, count: 0, hasStandaloneSpace: false };
    }
    if (!designStatus) {
      return {
        status: designStatusFromSpaceSummary(spaceDesign!),
        count: Math.max(1, spaceDesignCount || 0),
        hasStandaloneSpace: true,
      };
    }
    if (!spaceDesign) {
      return {
        status: designStatus,
        count: designStatus.designs?.length || 1,
        hasStandaloneSpace: false,
      };
    }
    const taskRefs = new Set<string>();
    if (designStatus.key && designStatus.slug) taskRefs.add(`${designStatus.key}/${designStatus.slug}`);
    for (const d of designStatus.designs ?? []) {
      const entryKey = (d as { key?: string | null }).key ?? designStatus.key;
      if (entryKey && d.slug) taskRefs.add(`${entryKey}/${d.slug}`);
      else if (d.slug) taskRefs.add(d.slug);
    }
    const spaceRef = `${spaceDesign.key}/${spaceDesign.slug}`;
    const spaceMatched = taskRefs.has(spaceRef) || taskRefs.has(spaceDesign.slug);
    const taskCount = designStatus.designs?.length || 1;
    const safeSpaceCount = Math.max(1, spaceDesignCount || 0);
    const mergedCount = spaceMatched ? Math.max(taskCount, safeSpaceCount) : Math.max(taskCount + 1, safeSpaceCount);
    return {
      status: designStatus,
      count: mergedCount,
      hasStandaloneSpace: !spaceMatched || safeSpaceCount > taskCount,
    };
  }, [inlineCoversActiveNote, designStatus, spaceDesign, spaceDesignCount]);

  const effectiveDesign = inlineCoversActiveNote ? inlineDesign.status : (fallbackMerged?.status ?? null);
  const effectiveDesignCount = inlineCoversActiveNote ? inlineDesign.count : (fallbackMerged?.count ?? 0);

  useEffect(() => {
    if (!workspaceId) {
      lastResolvedDesignRef.current = null;
      return;
    }
    if (inlineCoversActiveNote) {
      lastResolvedDesignRef.current = { workspaceId, itemId: activeNoteId, status: inlineDesign.status };
      return;
    }
    if (!fallbackDesignQuery.isPending && !fallbackDesignQuery.isPlaceholderData) {
      lastResolvedDesignRef.current = { workspaceId, itemId: activeNoteId, status: fallbackDesignQuery.data ?? null };
    }
  }, [
    workspaceId,
    activeNoteId,
    inlineCoversActiveNote,
    inlineDesign.status,
    fallbackDesignQuery.isPending,
    fallbackDesignQuery.isPlaceholderData,
    fallbackDesignQuery.data,
  ]);

  const compact = layout.compact === true;
  if (!workspaceId) return null;

  const DesignDialogComponent = dialogs?.DesignDialog;
  const TaskDialogComponent = dialogs?.TaskDialog;
  const BindPickerComponent = dialogs?.BindPicker;

  const dialogView = dialog ? (
    <>
      {dialog.kind === "design" && DesignDialogComponent ? (
        <DesignDialogComponent
          theme={theme}
          host={host}
          layout={layout}
          itemId={dialog.itemId}
          slug={dialog.slug}
          designKey={dialog.designKey}
          currentAgentId={agentId}
          openAgent={openAgentTab}
          openScreen={openScreen}
          onClose={closeDesignDialog}
          rpc={callRpc}
        />
      ) : null}
      {dialog.kind === "latest-design" && DesignDialogComponent ? (
        <DesignDialogComponent
          theme={theme}
          host={host}
          layout={layout}
          itemId={dialog.itemId ?? activeNote?.itemId}
          slug={dialog.slug}
          designKey={dialog.designKey}
          mode="latest"
          workspaceId={dialog.workspaceId || workspaceId}
          currentAgentId={agentId}
          openAgent={openAgentTab}
          openScreen={openScreen}
          onClose={closeDesignDialog}
          rpc={callRpc}
        />
      ) : null}
      {dialog.kind === "task" && TaskDialogComponent ? (
        <TaskDialogComponent
          theme={theme}
          host={host}
          layout={layout}
          itemId={dialog.itemId}
          currentAgentId={agentId}
          wsLayout={wsLayout}
          openAgent={openAgentTab}
          openScreen={openScreen}
          onClose={closeDesignDialog}
          rpc={callRpc}
          onTaskUpdated={updated => {
            const nextNote = chatNote(updated);
            queryClient.setQueryData<FooterQueryData>(footerQueryKey, current => {
              const base = current ?? EMPTY_FOOTER_DATA;
              return {
                ...base,
                note: base.note && base.note.itemId === updated.id ? { ...base.note, ...nextNote } : base.note,
                notes: base.notes.map(item => (item.itemId === updated.id ? { ...item, ...nextNote } : item)),
              };
            });
          }}
        />
      ) : null}
    </>
  ) : null;

  const isInitialFooterLoading = footerQuery.isPending && footerQuery.data === undefined;
  const bindOpen = !isInitialFooterLoading && !activeNote && picker && Boolean(BindPickerComponent);
  const dialogActive = Boolean(
    dialog && (
      ((dialog.kind === "design" || dialog.kind === "latest-design") && Boolean(DesignDialogComponent))
      || (dialog.kind === "task" && Boolean(TaskDialogComponent))
    ),
  );
  const embeddedOverlayOpen = bindOpen || dialogActive;
  const closeEmbeddedOverlays = () => {
    if (picker) setPicker(false);
    if (dialog) closeDesignDialog();
  };

  const designPill = formatDesignPill(effectiveDesign, effectiveDesignCount);

  return (
    <>
      {isInitialFooterLoading ? (
        <View
          testID="chat-footer-loading"
          accessibilityRole="progressbar"
          style={{ paddingHorizontal: space.md, paddingBottom: space.xs }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.sm,
              minHeight: 36,
              paddingHorizontal: space.sm,
              borderRadius: radius.md,
              borderWidth: hairline,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <View style={{ width: 7, height: 7, borderRadius: radius.full, backgroundColor: theme.colors.surface2 }} />
            <View style={{ width: compact ? 120 : 180, height: 11, borderRadius: radius.sm, backgroundColor: theme.colors.surface2 }} />
          </View>
        </View>
      ) : !activeNote ? (
        <UnboundFooterBar
          theme={theme}
          compact={compact}
          spaceDesignPill={formatDesignPill(spaceDesign, spaceDesignCount)}
          onOpenSpaceDesign={() => openLatestDesignDialog(workspaceId, agentId)}
          onOpenBindPicker={() => setPicker(true)}
        />
      ) : (
        <View style={{ paddingHorizontal: space.md, paddingBottom: space.xs }}>
          <BoundTaskBar
            theme={theme}
            compact={compact}
            activeNote={activeNote}
            notes={notes}
            designPill={designPill}
            onOpenTask={target => openTaskDialog(target.itemId, agentId)}
            onQuickCreateSubtask={handleQuickCreateSubtask}
            onSelectNote={targetId => setSelectedNoteId(targetId)}
            onOpenDesign={() => {
              if (inlineCoversActiveNote) {
                if (inlineDesign.targetMode === "design" && inlineDesign.status) {
                  openDesignDialog(activeNote.itemId, agentId);
                } else {
                  openLatestDesignDialog(workspaceId, agentId, activeNote.itemId);
                }
                return;
              }
              if (designStatus && !fallbackMerged?.hasStandaloneSpace) {
                openDesignDialog(activeNote.itemId, agentId);
              } else {
                openLatestDesignDialog(workspaceId, agentId, activeNote.itemId);
              }
            }}
          />
        </View>
      )}
      <EmbeddedNativeModalHost open={embeddedOverlayOpen} onRequestClose={closeEmbeddedOverlays}>
        {bindOpen && BindPickerComponent ? (
          <BindPickerComponent
            theme={theme}
            client={client}
            agentId={agentId}
            workspaceId={workspaceId}
            compact={compact}
            spaceDesignCount={spaceDesignCount}
            open={picker}
            onOpenChange={setPicker}
            onBound={bound => {
              queryClient.setQueryData<FooterQueryData>(footerQueryKey, current => {
                const base = current ?? EMPTY_FOOTER_DATA;
                const nextNotes = base.notes.some(n => n.itemId === bound.itemId) ? base.notes : [bound, ...base.notes];
                return {
                  ...base,
                  note: bound,
                  notes: nextNotes,
                  inlineDesign: UNRESOLVED_INLINE_DESIGN,
                };
              });
              setSelectedNoteId(bound.itemId);
            }}
          />
        ) : null}
        {dialogView}
      </EmbeddedNativeModalHost>
    </>
  );
}
