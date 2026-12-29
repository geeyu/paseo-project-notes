import type { PluginChatFooterItemProps, PluginClientContext } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { View } from "react-native";
import { readDashboardRpc, readTaskContextRpc } from "../shared/board";
import { designStatusRpc, workspaceNoteRpc, type DesignStatus, type SpaceDesignSummary } from "../shared/launch";
import { watchWorkspaceStateSub } from "../shared/workspace-state-sub";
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
import { space } from "./kit";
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

interface InlineDesignState {
  resolved: boolean;
  itemId: string | null;
  status: DesignStatus | null;
  count: number;
  targetMode: "design" | "latest";
}

const UNRESOLVED_INLINE_DESIGN: InlineDesignState = {
  resolved: false,
  itemId: null,
  status: null,
  count: 0,
  targetMode: "design",
};

/**
 * Clean 1-line Backlinks bar under every Paseo conversation, plus an on-demand dialog host.
 * Zero static imports of heavy modals (`DesignDialog`, `TaskDialog`, `BindPicker`): dialog components are
 * mounted strictly when `dialog !== null` or `picker === true`, keeping boot bundles lean.
 * Zero timer polling: refreshed by a single coalesced 250ms scheduler unifying `watchWorkspaceStateSub`
 * push events and agent turn-settlement transitions, plus immediate foreground/dialog-close refreshes.
 */
export function ChatNoteFooterBase({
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

  const [note, setNote] = useState<FooterNote | null>(null);
  const [notes, setNotes] = useState<FooterNote[]>([]);
  const [picker, setPicker] = useState(false);
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null);
  const [spaceDesign, setSpaceDesign] = useState<SpaceDesignSummary | null>(null);
  const [spaceDesignCount, setSpaceDesignCount] = useState(0);
  const [inlineDesign, setInlineDesign] = useState<InlineDesignState>(UNRESOLVED_INLINE_DESIGN);
  const [designStatus, setDesignStatus] = useState<DesignStatus | null>(null);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [designFallbackTick, setDesignFallbackTick] = useState(0);

  const rawDialog = useSpaceDialog(agentId, workspaceId);
  const dialog = useSpaceDialogOwnership(agentId, workspaceId, rawDialog);

  // Unified 250ms leading+trailing refresh coalescer shared by agent turn-end and watchWorkspaceStateSub pushes.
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
      setRefreshRevision(value => value + 1);
      return;
    }
    if (sched.timer === null) {
      setRefreshRevision(value => value + 1);
      sched.timer = setTimeout(() => {
        sched.timer = null;
        if (sched.active && sched.trailing) {
          sched.trailing = false;
          setRefreshRevision(value => value + 1);
        }
      }, 250);
    } else {
      sched.trailing = true;
    }
  }, []);

  const activeNoteRef = useRef<FooterNote | null>(null);
  const inlineDesignRef = useRef<InlineDesignState>(inlineDesign);
  inlineDesignRef.current = inlineDesign;
  const prevDialogKind = useRef<NonNullable<typeof dialog>["kind"] | null>(null);
  useEffect(() => {
    const previous = prevDialogKind.current;
    prevDialogKind.current = dialog ? dialog.kind : null;
    if (previous && !dialog) {
      if (previous === "task") {
        // TaskDialog already syncs updated task fields via onTaskUpdated; only refresh fallback design status if needed.
        if (activeNoteRef.current && !inlineDesignRef.current.resolved) {
          setDesignFallbackTick(value => value + 1);
        }
      } else if (
        (previous === "latest-design" && !activeNoteRef.current)
        || inlineDesignRef.current.resolved
      ) {
        scheduleRefresh(true);
      } else {
        setDesignFallbackTick(value => value + 1);
      }
    }
  }, [dialog, scheduleRefresh]);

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

  const callRpc = useCallback<CallRpc>((contract, input) => client.rpc(contract, input), [client]);
  useEffect(() => () => closeOwnerDialog(agentId), [agentId]);

  // Live subscription: push-driven refresh routed through the unified 250ms coalescer.
  useEffect(() => {
    if (!workspaceId || typeof client.subscribe !== "function") return;
    let active = true;
    const onWorkspaceState = () => {
      if (active) scheduleRefresh(false);
    };
    const handle: unknown = client.subscribe(watchWorkspaceStateSub, { workspaceId }, onWorkspaceState);
    const maybeReady = handle && typeof handle === "object" ? (handle as { ready?: unknown }).ready : undefined;
    if (maybeReady && typeof (maybeReady as Promise<unknown>).catch === "function") {
      (maybeReady as Promise<unknown>).catch(() => undefined);
    }
    return () => {
      active = false;
      try {
        if (typeof handle === "function") (handle as () => void)();
        else if (handle && typeof handle === "object" && typeof (handle as { unsubscribe?: unknown }).unsubscribe === "function") {
          (handle as { unsubscribe: () => void }).unsubscribe();
        }
      } catch { /* ignore */ }
    };
  }, [client, workspaceId, scheduleRefresh]);

  // Single-hop load: derives design pill inline from `readTaskContextRpc.linkedDesigns` or `workspaceNoteRpc.spaceDesign`,
  // falling back to `designStatusRpc` only when a bound task has no inline design metadata on the first hop.
  useEffect(() => {
    if (!workspaceId) {
      setNote(null);
      setNotes([]);
      setSelectedNoteId(null);
      setSpaceDesign(null);
      setSpaceDesignCount(0);
      setInlineDesign(UNRESOLVED_INLINE_DESIGN);
      setDesignStatus(null);
      return;
    }
    let live = true;
    const readWorkspaceNote = () => client.rpc(workspaceNoteRpc, { workspaceId }).then(result => {
      if (!live) return;
      const list = result.notes?.length ? result.notes : (result.note ? [result.note] : []);
      const primary = result.note ?? list[0] ?? null;
      const nextSpaceDesign = result.spaceDesign ?? null;
      const nextSpaceDesignCount = result.spaceDesignCount ?? (nextSpaceDesign ? 1 : 0);
      setNotes(list);
      setNote(primary);
      setSpaceDesign(nextSpaceDesign);
      setSpaceDesignCount(nextSpaceDesignCount);
      if (nextSpaceDesign) {
        setInlineDesign({
          resolved: true,
          itemId: primary?.itemId ?? null,
          status: designStatusFromSpaceSummary(nextSpaceDesign),
          count: nextSpaceDesignCount,
          targetMode: "latest",
        });
        setDesignStatus(null);
      } else {
        setInlineDesign(UNRESOLVED_INLINE_DESIGN);
        if (primary) setDesignFallbackTick(value => value + 1);
      }
    }, () => {
      if (!live) return;
      setNote(null);
      setNotes([]);
      setSpaceDesign(null);
      setSpaceDesignCount(0);
      setInlineDesign(UNRESOLVED_INLINE_DESIGN);
      setDesignStatus(null);
    });

    if (itemId) {
      const loadOwnedItem = async () => {
        try {
          const ctx = await client.rpc(readTaskContextRpc, { itemId });
          if (!live) return;
          const found = ctx.task && ctx.task.deletedAt === null ? ctx.task : null;
          if (found) {
            const primary = chatNote(found);
            const derived = designStatusFromLinkedDesigns(ctx.linkedDesigns);
            setNote(primary);
            setNotes([primary]);
            setSpaceDesign(null);
            setSpaceDesignCount(0);
            setInlineDesign({
              resolved: true,
              itemId: found.id,
              status: derived.status,
              count: derived.count,
              targetMode: "design",
            });
            setDesignStatus(null);
            return;
          }
          await readWorkspaceNote();
        } catch {
          // Graceful fallback ONLY if a legacy host or mock does not implement `project-notes.task-context`.
          try {
            const result = await client.rpc(readDashboardRpc, {});
            if (!live) return;
            const found = result.unchanged
              ? undefined
              : result.boards.flatMap(board => board.items).find(candidate => candidate.id === itemId && candidate.deletedAt === null);
            if (found) {
              const primary = chatNote(found);
              setNote(primary);
              setNotes([primary]);
              setSpaceDesign(null);
              setSpaceDesignCount(0);
              setInlineDesign(UNRESOLVED_INLINE_DESIGN);
              setDesignFallbackTick(value => value + 1);
            } else {
              await readWorkspaceNote();
            }
          } catch {
            if (live) {
              setNote(null);
              setInlineDesign(UNRESOLVED_INLINE_DESIGN);
            }
          }
        }
      };
      void loadOwnedItem();
    } else {
      void readWorkspaceNote();
    }
    return () => { live = false; };
  }, [client, workspaceId, itemId, refreshRevision]);

  const activeNote = useMemo(() => {
    if (selectedNoteId) {
      const picked = notes.find(n => n.itemId === selectedNoteId);
      if (picked) return picked;
    }
    return note ?? notes[0] ?? null;
  }, [note, notes, selectedNoteId]);
  activeNoteRef.current = activeNote;

  const activeNoteId = activeNote?.itemId ?? null;
  const inlineCoversActiveNote = inlineDesign.resolved && inlineDesign.itemId === activeNoteId;

  // Fallback design-status fetch ONLY when the first hop did not already supply inline design status for `activeNoteId`.
  useEffect(() => {
    if (!activeNoteId || inlineCoversActiveNote) {
      setDesignStatus(null);
      return;
    }
    if (designFallbackTick === 0 && !selectedNoteId) return;
    let live = true;
    void client.rpc(designStatusRpc, { itemIds: [activeNoteId] }).then(
      result => { if (live) setDesignStatus(result[activeNoteId] ?? null); },
      () => { if (live) setDesignStatus(null); },
    );
    return () => { live = false; };
  }, [client, activeNoteId, inlineCoversActiveNote, designFallbackTick, selectedNoteId]);

  const compact = layout.compact === true;
  if (!workspaceId) return null;

  const DesignDialogComponent = dialogs?.DesignDialog;
  const TaskDialogComponent = dialogs?.TaskDialog;
  const BindPickerComponent = dialogs?.BindPicker;

  const dialogView = dialog ? (
    <DialogQueryBoundary>
      {dialog.kind === "design" && DesignDialogComponent ? (
        <DesignDialogComponent
          theme={theme}
          host={host}
          layout={layout}
          itemId={dialog.itemId}
          slug={dialog.slug}
          designKey={dialog.designKey}
          currentAgentId={agentId}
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
          mode="latest"
          workspaceId={dialog.workspaceId || workspaceId}
          currentAgentId={agentId}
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
          openScreen={openScreen}
          onClose={closeDesignDialog}
          rpc={callRpc}
          onTaskUpdated={updated => {
            const nextNote = chatNote(updated);
            setNote(current => (current && current.itemId === updated.id ? { ...current, ...nextNote } : current));
            setNotes(current => current.map(item => (item.itemId === updated.id ? { ...item, ...nextNote } : item)));
          }}
        />
      ) : null}
    </DialogQueryBoundary>
  ) : null;

  if (!activeNote) {
    return (
      <>
        <UnboundFooterBar
          theme={theme}
          compact={compact}
          spaceDesignPill={formatDesignPill(spaceDesign, spaceDesignCount)}
          onOpenSpaceDesign={() => openLatestDesignDialog(workspaceId, agentId)}
          onOpenBindPicker={() => setPicker(true)}
        />
        {picker && BindPickerComponent ? (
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
              setNote(bound);
              setNotes(prev => (prev.some(n => n.itemId === bound.itemId) ? prev : [bound, ...prev]));
              setSelectedNoteId(bound.itemId);
              setInlineDesign(UNRESOLVED_INLINE_DESIGN);
              setDesignFallbackTick(value => value + 1);
            }}
          />
        ) : null}
        {dialogView}
      </>
    );
  }

  const effectiveDesign = inlineCoversActiveNote ? inlineDesign.status : (designStatus ?? spaceDesign);
  const effectiveDesignCount = inlineCoversActiveNote
    ? inlineDesign.count
    : (designStatus ? (designStatus.designs?.length || 1) : spaceDesignCount);
  const designPill = formatDesignPill(effectiveDesign, effectiveDesignCount);

  return (
    <View style={{ paddingHorizontal: space.md, paddingBottom: space.xs }}>
      <BoundTaskBar
        theme={theme}
        compact={compact}
        activeNote={activeNote}
        extraNotesCount={Math.max(0, notes.length - 1)}
        designPill={designPill}
        onOpenTask={target => openTaskDialog(target.itemId, agentId)}
        onCycleNextNote={() => {
          if (notes.length < 2) return;
          const idx = notes.findIndex(n => n.itemId === activeNote.itemId);
          const next = notes[(idx + 1) % notes.length];
          if (next) setSelectedNoteId(next.itemId);
        }}
        onOpenDesign={() => {
          if ((inlineCoversActiveNote && inlineDesign.targetMode === "design" && inlineDesign.status) || designStatus) {
            openDesignDialog(activeNote.itemId, agentId);
          } else {
            openLatestDesignDialog(workspaceId, agentId, activeNote.itemId);
          }
        }}
      />
      {dialogView}
    </View>
  );
}
