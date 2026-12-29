import type { PluginChatFooterItemProps, PluginClientContext } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { readDashboardRpc, readTaskContextRpc } from "../shared/board";
import { designStatusRpc, workspaceNoteRpc, type DesignStatus, type SpaceDesignSummary } from "../shared/launch";
import { watchWorkspaceStateSub } from "../shared/workspace-state-sub";
import type { AgentDirectory } from "./agent-directory";
import type { CallRpc } from "./canvas/types";
import { BindPicker } from "./chat-footer/bind-modal";
import { chatNote, formatDesignPill, type FooterNote, type FooterServices } from "./chat-footer/design-pill";
import {
  BoundTaskBar,
  DialogQueryBoundary,
  UnboundFooterBar,
  disposeDialogQueryClient,
  useSpaceDialogOwnership,
} from "./chat-footer/task-bar";
import { DesignDialog, TaskDialog, closeOwnerDialog, openDesignDialog, openLatestDesignDialog, openTaskDialog, useSpaceDialog } from "./design-popover";
import { useI18n } from "./i18n-client";
import { space } from "./kit";
import { useForeground } from "./use-foreground";

/** Paseo 0.22 chat footer props (`PluginChatFooterItemProps`). */
export type ChatFooterProps = PluginChatFooterItemProps;
export { disposeDialogQueryClient };

/**
 * Clean 1-line Backlinks bar under every Paseo conversation, plus the resident DesignDialog / TaskDialog host.
 * Zero timer polling: refreshed solely by `watchWorkspaceStateSub` push events and foreground/dialog transitions.
 * Space Cockpit is opened solely from the top-right `project-notes-hub` header toggle (no duplicate footer button).
 */
export function ChatNoteFooter({
  agentId,
  openScreen,
  theme,
  host,
  layout,
  client,
  directory,
}: ChatFooterProps & { client: PluginClientContext; directory: AgentDirectory; services?: FooterServices }) {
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
  const [designStatus, setDesignStatus] = useState<DesignStatus | null>(null);
  const [noteRefreshTick, setNoteRefreshTick] = useState(0);
  const [designRefreshTick, setDesignRefreshTick] = useState(0);
  const [stateRevision, setStateRevision] = useState(0);

  const rawDialog = useSpaceDialog(agentId, workspaceId);
  const dialog = useSpaceDialogOwnership(agentId, workspaceId, rawDialog);

  const activeNoteRef = useRef<FooterNote | null>(null);
  const prevDialogKind = useRef<NonNullable<typeof dialog>["kind"] | null>(null);
  useEffect(() => {
    const previous = prevDialogKind.current;
    prevDialogKind.current = dialog ? dialog.kind : null;
    if (previous && !dialog) {
      setDesignRefreshTick(value => value + 1);
      if (previous === "latest-design" && !activeNoteRef.current) {
        setNoteRefreshTick(value => value + 1);
      }
    }
  }, [dialog]);

  // Refresh when this agent finishes a turn (busy -> settled), catching newly generated designs or auto-summaries.
  const prevAgentStatus = useRef<string | null>(agentStatus);
  useEffect(() => {
    const previous = prevAgentStatus.current;
    prevAgentStatus.current = agentStatus;
    const wasBusy = previous === "running" || previous === "waiting" || previous === "initializing";
    const isSettled = agentStatus === "idle" || agentStatus === "closed" || agentStatus === "error";
    if (wasBusy && isSettled) {
      setDesignRefreshTick(value => value + 1);
      setNoteRefreshTick(value => value + 1);
    }
  }, [agentStatus]);

  // Refresh once when the app returns to the foreground (pure RN AppState; no window/document/setInterval).
  const prevForeground = useRef(foreground);
  useEffect(() => {
    if (!prevForeground.current && foreground) {
      setDesignRefreshTick(value => value + 1);
      setNoteRefreshTick(value => value + 1);
    }
    prevForeground.current = foreground;
  }, [foreground]);

  useEffect(() => { setSelectedNoteId(null); }, [workspaceId, itemId]);

  const callRpc = useCallback<CallRpc>((contract, input) => client.rpc(contract, input), [client]);
  useEffect(() => () => closeOwnerDialog(agentId), [agentId]);

  // Live subscription: push-driven refresh with 250ms burst coalescing on any state change in this workspace.
  useEffect(() => {
    if (!workspaceId || typeof client.subscribe !== "function") return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let trailing = false;
    const bump = () => {
      if (active) setStateRevision(value => value + 1);
    };
    const onWorkspaceState = () => {
      if (!active) return;
      if (timer === null) {
        bump();
        timer = setTimeout(() => {
          timer = null;
          if (trailing) {
            trailing = false;
            bump();
          }
        }, 250);
      } else {
        trailing = true;
      }
    };
    const handle: unknown = client.subscribe(watchWorkspaceStateSub, { workspaceId }, onWorkspaceState);
    const maybeReady = handle && typeof handle === "object" ? (handle as { ready?: unknown }).ready : undefined;
    if (maybeReady && typeof (maybeReady as Promise<unknown>).catch === "function") {
      (maybeReady as Promise<unknown>).catch(() => undefined);
    }
    return () => {
      active = false;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        if (typeof handle === "function") (handle as () => void)();
        else if (handle && typeof handle === "object" && typeof (handle as { unsubscribe?: unknown }).unsubscribe === "function") {
          (handle as { unsubscribe: () => void }).unsubscribe();
        }
      } catch { /* ignore */ }
    };
  }, [client, workspaceId]);

  // Load workspace backlinks using focused `readTaskContextRpc` (~5 KB) when agent owns an itemId.
  useEffect(() => {
    if (!workspaceId) {
      setNote(null); setNotes([]); setSelectedNoteId(null); setSpaceDesign(null); setSpaceDesignCount(0);
      return;
    }
    let live = true;
    const readWorkspaceNote = () => client.rpc(workspaceNoteRpc, { workspaceId }).then(result => {
      if (!live) return;
      const list = result.notes?.length ? result.notes : (result.note ? [result.note] : []);
      setNotes(list);
      setNote(result.note ?? list[0] ?? null);
      setSpaceDesign(result.spaceDesign ?? null);
      setSpaceDesignCount(result.spaceDesignCount ?? (result.spaceDesign ? 1 : 0));
    }, () => {
      if (!live) return;
      setNote(null); setNotes([]); setSpaceDesign(null); setSpaceDesignCount(0);
    });

    if (itemId) {
      const loadOwnedItem = async () => {
        try {
          const ctx = await client.rpc(readTaskContextRpc, { itemId });
          if (!live) return;
          const found = ctx.task && ctx.task.deletedAt === null ? ctx.task : null;
          if (found) {
            const primary = chatNote(found);
            setNote(primary); setNotes([primary]); setSpaceDesign(null); setSpaceDesignCount(0);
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
              setNote(primary); setNotes([primary]); setSpaceDesign(null); setSpaceDesignCount(0);
            } else {
              await readWorkspaceNote();
            }
          } catch {
            if (live) setNote(null);
          }
        }
      };
      void loadOwnedItem();
    } else {
      void readWorkspaceNote();
    }
    return () => { live = false; };
  }, [client, workspaceId, itemId, stateRevision, noteRefreshTick]);

  const activeNote = useMemo(() => {
    if (selectedNoteId) {
      const picked = notes.find(n => n.itemId === selectedNoteId);
      if (picked) return picked;
    }
    return note ?? notes[0] ?? null;
  }, [note, notes, selectedNoteId]);
  activeNoteRef.current = activeNote;

  // Single event-driven fetch of task design status (zero interval polling).
  useEffect(() => {
    const noteId = activeNote?.itemId;
    if (!noteId) { setDesignStatus(null); return; }
    let live = true;
    void client.rpc(designStatusRpc, { itemIds: [noteId] }).then(
      result => { if (live) setDesignStatus(result[noteId] ?? null); },
      () => { if (live) setDesignStatus(null); },
    );
    return () => { live = false; };
  }, [client, activeNote?.itemId, designRefreshTick, stateRevision]);

  const compact = layout.compact === true;
  if (!workspaceId) return null;

  const dialogView = dialog ? (
    <DialogQueryBoundary>
      {dialog.kind === "design" ? (
        <DesignDialog theme={theme} host={host} layout={layout} itemId={dialog.itemId} slug={dialog.slug} designKey={dialog.designKey} currentAgentId={agentId} openScreen={openScreen} rpc={callRpc} />
      ) : null}
      {dialog.kind === "latest-design" ? (
        <DesignDialog theme={theme} host={host} layout={layout} itemId={dialog.itemId ?? activeNote?.itemId} mode="latest" workspaceId={dialog.workspaceId || workspaceId} currentAgentId={agentId} openScreen={openScreen} rpc={callRpc} />
      ) : null}
      {dialog.kind === "task" ? (
        <TaskDialog
          theme={theme} host={host} layout={layout} itemId={dialog.itemId} currentAgentId={agentId} openScreen={openScreen} rpc={callRpc}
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
          theme={theme} compact={compact} spaceDesignPill={formatDesignPill(spaceDesign, spaceDesignCount)}
          onOpenSpaceDesign={() => openLatestDesignDialog(workspaceId, agentId)}
          onOpenBindPicker={() => setPicker(true)}
        />
        <BindPicker
          theme={theme} client={client} agentId={agentId} workspaceId={workspaceId} compact={compact}
          spaceDesignCount={spaceDesignCount} open={picker} onOpenChange={setPicker}
          onBound={bound => {
            setNote(bound);
            setNotes(prev => (prev.some(n => n.itemId === bound.itemId) ? prev : [bound, ...prev]));
            setSelectedNoteId(bound.itemId);
            setDesignRefreshTick(value => value + 1);
          }}
        />
        {dialogView}
      </>
    );
  }

  const effectiveDesign = designStatus ?? spaceDesign;
  const designPill = formatDesignPill(effectiveDesign, designStatus ? 1 : spaceDesignCount);

  return (
    <View style={{ paddingHorizontal: space.md, paddingBottom: space.xs }}>
      <BoundTaskBar
        theme={theme} compact={compact} activeNote={activeNote} extraNotesCount={Math.max(0, notes.length - 1)} designPill={designPill}
        onOpenTask={target => openTaskDialog(target.itemId, agentId)}
        onCycleNextNote={() => {
          if (notes.length < 2) return;
          const idx = notes.findIndex(n => n.itemId === activeNote.itemId);
          const next = notes[(idx + 1) % notes.length];
          if (next) setSelectedNoteId(next.itemId);
        }}
        onOpenDesign={() => {
          if (designStatus) openDesignDialog(activeNote.itemId, agentId);
          else openLatestDesignDialog(workspaceId, agentId, activeNote.itemId);
        }}
      />
      {dialogView}
    </View>
  );
}
