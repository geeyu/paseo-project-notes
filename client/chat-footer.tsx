import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginChatFooterItemProps, PluginClientContext } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { QueryClient, QueryClientContext, QueryClientProvider } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, readDashboardRpc, type BoardItem, type TaskStatus } from "../shared/board";
import { bindNewNoteRpc, bindWorkspaceRpc, designStatusRpc, spaceDraftRpc, workspaceNoteRpc, type ChatNote, type DesignStatus, type SpaceDesignSummary } from "../shared/launch";
import { watchWorkspaceStateSub } from "../shared/reconcile";
import type { PagePeekParams } from "../shared/space-checklist";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { workTypeSchema } from "../shared/schema";
import { t } from "../shared/text";
import type { AgentDirectory } from "./agent-directory";
import type { NotesServices } from "./board-controller";
import { useI18n } from "./i18n-client";
import { Badge, Banner, Button, InlineInput, SearchField, hairline, radius, relativeTime, space, toneColor } from "./kit";
import type { CallRpc } from "./canvas/types";
import { DesignDialog, TaskDialog, closeOwnerDialog, openDesignDialog, openLatestDesignDialog, openTaskDialog, useSpaceDialog } from "./design-popover";
import { useForeground } from "./use-foreground";

/** Paseo 0.22 chat footer props (`PluginChatFooterItemProps`). */
export type ChatFooterProps = PluginChatFooterItemProps;
type WorkType = (typeof workTypeSchema.options)[number];
type FooterNote = ChatNote & { lastActor?: BoardItem["lastActor"] };
type FooterServices = NotesServices & {
  openPagePeek?: (workspaceId: string, params: PagePeekParams) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
};

const TYPE_LABEL = { requirement: "boot.chatFooterRequirement", bug: "boot.chatFooterBug", chore: "boot.chatFooterChore" } as const;
const TYPE_TONE = { requirement: "accent", bug: "warning", chore: "neutral" } as const;
const TYPE_ICON = { requirement: "Sparkles", bug: "Bug", chore: "Wrench" } as const;
const CANDIDATES = 200;
const FOOTER_HIT_SLOP = { top: 8, bottom: 8, left: 6, right: 6 };
const AvoidView = (KeyboardAvoidingView ?? View) as typeof KeyboardAvoidingView;

function statusFooterLabel(status: TaskStatus): string {
  if (status === "inbox") return t("boot.chatFooterInboxStatus");
  if (status === "doing") return t("boot.chatFooterDoing");
  if (status === "done") return t("boot.chatFooterDone");
  return t("boot.chatFooterTodo");
}

let sharedDialogQueryClient: QueryClient | null = null;
let sharedDialogRefs = 0;

// Single-owner coordination for Space-level (agentId-less) dialogs so multiple mounted tabs in the same Space
// never render overlapping DesignDialog overlays simultaneously.
const workspaceFooters = new Map<string, symbol[]>();
let spaceDialogOwner: { seq: number; token: symbol } | null = null;
let ownerVersion = 0;
const ownerListeners = new Set<() => void>();
const emitOwnerChange = () => { ownerVersion += 1; for (const listener of ownerListeners) listener(); };
const subscribeOwner = (listener: () => void) => { ownerListeners.add(listener); return () => { ownerListeners.delete(listener); }; };

function registerWorkspaceFooter(workspaceId: string, token: symbol): () => void {
  const list = workspaceFooters.get(workspaceId) ?? [];
  const next = [...list.filter(item => item !== token), token];
  workspaceFooters.set(workspaceId, next);
  return () => {
    const current = workspaceFooters.get(workspaceId);
    if (current) {
      const remaining = current.filter(item => item !== token);
      if (remaining.length) workspaceFooters.set(workspaceId, remaining);
      else workspaceFooters.delete(workspaceId);
    }
    if (spaceDialogOwner?.token === token) {
      spaceDialogOwner = null;
      emitOwnerChange();
    }
  };
}

function ownsSpaceLevelDialog(seq: number, workspaceId: string, token: symbol): boolean {
  if (spaceDialogOwner && spaceDialogOwner.seq === seq) return spaceDialogOwner.token === token;
  const list = workspaceFooters.get(workspaceId);
  if (list && list.length > 0 && list[list.length - 1] !== token) return false;
  spaceDialogOwner = { seq, token };
  return true;
}

function getSharedDialogQueryClient(): QueryClient {
  if (!sharedDialogQueryClient) {
    sharedDialogQueryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
  }
  return sharedDialogQueryClient;
}

/** Releases the shared fallback QueryClient used by chat-footer dialogs on plugin unload. */
export function disposeDialogQueryClient(): void {
  sharedDialogRefs = 0;
  sharedDialogQueryClient?.clear();
  sharedDialogQueryClient = null;
  spaceDialogOwner = null;
  workspaceFooters.clear();
}

/** Reuses the ancestor QueryClient when present; otherwise shares one short-lived client cleared on dialog close. */
function DialogQueryBoundary({ children }: { children: ReactNode }) {
  const parent = useContext(QueryClientContext);
  const fallback = useMemo(() => (parent ? null : getSharedDialogQueryClient()), [parent]);
  useEffect(() => {
    if (!fallback) return;
    sharedDialogRefs += 1;
    return () => {
      sharedDialogRefs = Math.max(0, sharedDialogRefs - 1);
      if (sharedDialogRefs === 0) fallback.clear();
    };
  }, [fallback]);
  return fallback ? <QueryClientProvider client={fallback}>{children}</QueryClientProvider> : <>{children}</>;
}

/** A board item narrowed to what the footer shows; the active item is always kept, not just the latest launch. */
function chatNote(item: BoardItem): FooterNote {
  return {
    projectId: item.projectId,
    itemId: item.id,
    title: item.title,
    status: item.status,
    workType: item.workType ?? null,
    ...(item.origin ? { origin: item.origin } : {}),
    ...(item.lastActor ? { lastActor: item.lastActor } : {}),
  };
}

/**
 * Clean 1-line Backlinks bar under every Paseo conversation, plus the resident DesignDialog / TaskDialog host.
 * Zero timer polling: refreshed solely by `watchWorkspaceStateSub` push events and foreground/dialog transitions.
 */
export function ChatNoteFooter({
  agentId,
  openScreen,
  theme,
  host,
  layout,
  client,
  directory,
  services,
}: ChatFooterProps & { client: PluginClientContext; directory: AgentDirectory; services?: FooterServices }) {
  useI18n();
  useSyncExternalStore(listener => directory.subscribe(listener), () => directory.version(), () => directory.version());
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

  const footerToken = useRef<symbol | null>(null);
  if (!footerToken.current) footerToken.current = Symbol(`chat-footer:${agentId}`);
  const ownerToken = footerToken.current;
  useSyncExternalStore(subscribeOwner, () => ownerVersion, () => ownerVersion);
  useEffect(() => (workspaceId ? registerWorkspaceFooter(workspaceId, ownerToken) : undefined), [workspaceId, ownerToken]);

  const rawDialog = useSpaceDialog(agentId, workspaceId);
  const dialog = rawDialog && !rawDialog.agentId && workspaceId
    ? (ownsSpaceLevelDialog(rawDialog.seq, workspaceId, ownerToken) ? rawDialog : null)
    : rawDialog;
  useEffect(() => {
    if (!rawDialog && spaceDialogOwner?.token === ownerToken) spaceDialogOwner = null;
  }, [rawDialog, ownerToken]);

  const activeNoteRef = useRef<FooterNote | null>(null);
  const prevDialogKind = useRef<NonNullable<typeof dialog>["kind"] | null>(null);
  useEffect(() => {
    const previous = prevDialogKind.current;
    prevDialogKind.current = dialog ? dialog.kind : null;
    if (previous && !dialog) {
      setDesignRefreshTick(value => value + 1);
      // Only reload Space-level bindings when closing a Space-scoped design dialog on an unbound Space;
      // TaskDialog already pushes exact updated items via `onTaskUpdated`.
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

  useEffect(() => {
    setSelectedNoteId(null);
  }, [workspaceId, itemId]);

  const callRpc = useCallback<CallRpc>((contract, input) => client.rpc(contract, input), [client]);
  useEffect(() => () => closeOwnerDialog(agentId), [agentId]);

  // Live subscription: push-driven refresh on any task/link/design state change in this workspace.
  useEffect(() => {
    if (!workspaceId || typeof client.subscribe !== "function") return;
    let active = true;
    const handle: unknown = client.subscribe(watchWorkspaceStateSub, { workspaceId }, () => {
      if (!active) return;
      setStateRevision(value => value + 1);
    });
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
  }, [client, workspaceId]);

  // Load workspace backlinks (bound tasks + Space design) on mount, push revision, or foreground resume.
  useEffect(() => {
    if (!workspaceId) {
      setNote(null);
      setNotes([]);
      setSelectedNoteId(null);
      setSpaceDesign(null);
      setSpaceDesignCount(0);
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
      setNote(null);
      setNotes([]);
      setSpaceDesign(null);
      setSpaceDesignCount(0);
    });

    if (itemId) {
      client.rpc(readDashboardRpc, {}).then(result => {
        if (!live) return;
        const item = result.unchanged ? undefined : result.boards.flatMap(board => board.items).find(candidate => candidate.id === itemId && candidate.deletedAt === null);
        if (item) {
          // Agent explicitly owns a task via `project-notes.item-id`: anchor solely to its own task
          // without issuing a redundant `workspaceNoteRpc` or mixing in sibling tasks in a shared Space.
          const primary = chatNote(item);
          setNote(primary);
          setNotes([primary]);
          setSpaceDesign(null);
          setSpaceDesignCount(0);
        } else {
          void readWorkspaceNote();
        }
      }, () => { if (live) setNote(null); });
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
    if (!noteId) {
      setDesignStatus(null);
      return;
    }
    let live = true;
    void client.rpc(designStatusRpc, { itemIds: [noteId] }).then(
      result => {
        if (live) setDesignStatus(result[noteId] ?? null);
      },
      () => {
        if (live) setDesignStatus(null);
      },
    );
    return () => { live = false; };
  }, [client, activeNote?.itemId, designRefreshTick, stateRevision]);

  const { colors } = theme;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const sized = theme.fontSize;
  const small = Math.max(12, sized?.sm ?? 12);
  const base = Math.max(13, sized?.base ?? 13);
  if (!workspaceId) return null;

  // Resident dialog host stays mounted for both bound and unbound Spaces so cross-chunk design dialogs always work.
  const dialogView = dialog ? (
    <DialogQueryBoundary>
      {dialog.kind === "design" ? (
        <DesignDialog theme={theme} host={host} layout={layout} itemId={dialog.itemId} currentAgentId={agentId} openScreen={openScreen} rpc={callRpc} />
      ) : null}
      {dialog.kind === "latest-design" ? (
        <DesignDialog theme={theme} host={host} layout={layout} itemId={dialog.itemId ?? activeNote?.itemId} mode="latest" workspaceId={dialog.workspaceId || workspaceId} currentAgentId={agentId} openScreen={openScreen} rpc={callRpc} />
      ) : null}
      {dialog.kind === "task" ? (
        <TaskDialog
          theme={theme}
          host={host}
          layout={layout}
          itemId={dialog.itemId}
          openScreen={openScreen}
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

  const formatDesignPill = (
    status: Pick<DesignStatus, "lifecycleState" | "activeBaseline" | "workingVersion" | "needsDevSync"> | null,
    count = 1,
  ) => {
    if (!status) return null;
    const label = status.needsDevSync
      ? t("boot.designPillNeedsSync")
      : status.lifecycleState === "delivered"
        ? t("boot.designPillDelivered")
        : status.lifecycleState === "implementing"
          ? t("boot.designPillImplementing")
          : status.lifecycleState === "revising"
            ? t("boot.designPillRevising", { version: status.workingVersion ?? "" })
            : status.lifecycleState === "in_review"
              ? t("boot.designPillInReview")
              : status.lifecycleState === "approved"
                ? t("boot.designPillApproved", { version: status.activeBaseline ?? status.workingVersion ?? "" })
                : status.lifecycleState === "drafting"
                  ? t("boot.designPillDraft")
                  : t("boot.designLabel");
    return count > 1 ? `${label} · ${count}` : label;
  };

  const openCockpitSplit = () => {
    if (services?.openCockpit) {
      services.openCockpit(workspaceId, "space");
      return;
    }
    try {
      if (typeof client.workspaceLayout === "function") {
        client.workspaceLayout(workspaceId).open({ panelId: "project-notes" }, { placement: { type: "beside" } });
        return;
      }
    } catch {
      // Fall back to full screen.
    }
    openScreen({ screenId: "notes" });
  };

  const openTaskPrimary = (target: FooterNote) => {
    if (services?.openPagePeek?.(workspaceId, { entityType: "task", entityId: target.itemId, projectId: target.projectId })) {
      return;
    }
    openTaskDialog(target.itemId, agentId);
  };

  const shell = { paddingHorizontal: 12, paddingBottom: 4 };
  const spaceDesignPill = formatDesignPill(spaceDesign, spaceDesignCount);

  // Unbound state: ultra-light 1-line whisper (never a loud banner).
  if (!activeNote) {
    return (
      <>
        <View style={shell}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 26 }}>
            {spaceDesignPill ? (
              <Pressable
                testID="space-design-pill"
                accessibilityRole="button"
                accessibilityLabel={spaceDesignPill}
                onPress={() => openLatestDesignDialog(workspaceId, agentId)}
                hitSlop={FOOTER_HIT_SLOP}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: radius.full,
                  borderWidth: hairline,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface1,
                })}
              >
                <Icon name="Palette" size={11} color={accentMark} />
                <Text style={{ fontSize: small, fontWeight: "500", color: accentText }}>{spaceDesignPill}</Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("boot.chatFooterBind")}
              onPress={() => setPicker(true)}
              hitSlop={FOOTER_HIT_SLOP}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 6,
                paddingVertical: 3,
                borderRadius: radius.sm,
                backgroundColor: pressed ? colors.surface1 : "transparent",
              })}
            >
              <Icon name="Link2" size={11} color={colors.foregroundMuted} />
              <Text style={{ fontSize: small, color: colors.foregroundMuted }}>{t("boot.chatFooterBind")}</Text>
            </Pressable>

            <View style={{ flex: 1 }} />

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("boot.chatFooterOpenCockpit")}
              onPress={openCockpitSplit}
              hitSlop={FOOTER_HIT_SLOP}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 6,
                paddingVertical: 3,
                borderRadius: radius.sm,
                backgroundColor: pressed ? colors.surface1 : "transparent",
              })}
            >
              <Icon name="PanelRightOpen" size={12} color={colors.foregroundMuted} />
              <Text style={{ fontSize: small, color: colors.foregroundMuted }}>{t("boot.chatFooterOpenCockpit")}</Text>
            </Pressable>
          </View>
        </View>
        <BindPicker
          theme={theme}
          client={client}
          agentId={agentId}
          workspaceId={workspaceId}
          compact={layout.compact}
          spaceDesignCount={spaceDesignCount}
          open={picker}
          onOpenChange={setPicker}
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

  const type = activeNote.workType ?? "requirement";
  const typeColor = type === "bug" ? colors.statusWarning : type === "chore" ? colors.foregroundMuted : accentText;
  const statusDotColor = activeNote.status === "done"
    ? colors.statusSuccess
    : activeNote.status === "doing"
      ? accentMark
      : activeNote.status === "inbox"
        ? colors.statusWarning
        : colors.foregroundMuted;
  const effectiveDesign = designStatus ?? spaceDesign;
  const designPill = formatDesignPill(effectiveDesign, designStatus ? 1 : spaceDesignCount);
  const extraNotesCount = Math.max(0, notes.length - 1);

  const cycleNextNote = () => {
    if (notes.length < 2) return;
    const idx = notes.findIndex(n => n.itemId === activeNote.itemId);
    const next = notes[(idx + 1) % notes.length];
    if (next) setSelectedNoteId(next.itemId);
  };

  // Bound state: clean 1-line Backlinks bar (task pill -> PagePeek + design pill -> DesignDialog + Cockpit icon).
  return (
    <View style={shell}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          minHeight: 28,
          paddingHorizontal: 8,
          borderRadius: 8,
          borderWidth: hairline,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("boot.chatFooterOpen", { title: activeNote.title })}
          onPress={() => openTaskPrimary(activeNote)}
          hitSlop={{ top: 6, bottom: 6 }}
          style={({ pressed }) => ({
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingVertical: 3,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusDotColor }} />
          <Text style={{ fontSize: small, fontWeight: "600", color: typeColor }}>{t(TYPE_LABEL[type])}</Text>
          {(activeNote.origin === "auto" || activeNote.lastActor === "reconciler") ? (
            <View testID="chat-footer-auto-badge" style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: colors.surface2 }}>
              <Text style={{ fontSize: small - 1, fontWeight: "600", color: colors.foregroundMuted }}>{t("boot.chatFooterAutoBadge")}</Text>
            </View>
          ) : null}
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: base, color: colors.foreground }}>
            {activeNote.title}
          </Text>
          <Text style={{ fontSize: small, color: colors.foregroundMuted }}>{statusFooterLabel(activeNote.status)}</Text>
        </Pressable>

        {extraNotesCount > 0 ? (
          <Pressable
            testID="chat-footer-task-switcher"
            accessibilityRole="button"
            accessibilityLabel={t("boot.chatFooterSwitchTask")}
            hitSlop={FOOTER_HIT_SLOP}
            onPress={cycleNextNote}
            style={({ pressed }) => ({
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: radius.full,
              borderWidth: hairline,
              borderColor: colors.border,
              backgroundColor: colors.surface2,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <Text style={{ fontSize: small, fontWeight: "600", color: accentText }}>
              {t("boot.chatFooterMoreTasks", { count: extraNotesCount })}
            </Text>
          </Pressable>
        ) : null}

        {designPill ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={designPill}
            hitSlop={FOOTER_HIT_SLOP}
            onPress={() => {
              if (designStatus) openDesignDialog(activeNote.itemId, agentId);
              else openLatestDesignDialog(workspaceId, agentId, activeNote.itemId);
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: radius.full,
              borderWidth: hairline,
              borderColor: colors.border,
              backgroundColor: colors.surface2,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <Icon name="Palette" size={11} color={accentMark} />
            <Text style={{ fontSize: small, fontWeight: "600", color: accentText }}>{designPill}</Text>
          </Pressable>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("boot.chatFooterOpenCockpit")}
          onPress={openCockpitSplit}
          hitSlop={FOOTER_HIT_SLOP}
          style={({ pressed }) => ({
            paddingHorizontal: 4,
            paddingVertical: 3,
            borderRadius: radius.sm,
            opacity: pressed ? 0.65 : 1,
          })}
        >
          <Icon name="PanelRightOpen" size={13} color={colors.foregroundMuted} />
        </Pressable>
      </View>
      {dialogView}
    </View>
  );
}

/**
 * Links this Space to a note: defaults to creating a task directly from the auto-extracted conversation draft
 * with a secondary tab to link an existing task.
 */
function BindPicker({ theme, client, agentId, workspaceId, compact = false, spaceDesignCount = 0, open, onOpenChange, onBound }: {
  theme: PluginTheme; client: PluginClientContext; agentId: string; workspaceId: string; compact?: boolean; spaceDesignCount?: number; open: boolean;
  onOpenChange(open: boolean): void; onBound(note: FooterNote): void;
}) {
  useI18n({ full: open });
  const { colors } = theme;
  const sized = theme.fontSize;
  const meta = Math.max(12, sized?.sm ?? 12), base = Math.max(13, sized?.base ?? 14);
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const [tab, setTab] = useState<"new" | "existing">("new");
  const [items, setItems] = useState<BoardItem[] | null>(null);
  const [loadingItems, setLoadingItems] = useState(false);
  const [search, setSearch] = useState("");
  const [pools, setPools] = useState<Pool[]>([]);
  const [poolId, setPoolId] = useState<string | null>(null);
  const [workType, setWorkType] = useState<WorkType>("requirement");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftBody, setDraftBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadingDraft, setLoadingDraft] = useState(false);
  const [refiningDraft, setRefiningDraft] = useState(false);
  const [draftReady, setDraftReady] = useState(false);
  const dirtyRef = useRef({ title: false, body: false, pool: false, type: false });

  useEffect(() => {
    if (open) return;
    setTab("new");
    setSearch("");
    setError(null);
    setLoadingDraft(false);
    setRefiningDraft(false);
    setDraftReady(false);
    setDraftTitle("");
    setDraftBody("");
    setPoolId(null);
    setWorkType("requirement");
    dirtyRef.current = { title: false, body: false, pool: false, type: false };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoadingItems(true);
    setError(null);
    client.rpc(readDashboardRpc, {}).then(result => {
      if (!live || result.unchanged) return;
      setItems(result.boards
        .flatMap(board => board.items)
        .filter(item => item.kind === "task" && item.deletedAt === null)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    }, failure => {
      if (live) setError(failure instanceof Error ? failure.message : String(failure));
    }).finally(() => {
      if (live) setLoadingItems(false);
    });
    client.rpc(readTaxonomyRpc, {}).then(value => {
      if (!live) return;
      setPools(value.pools);
      if (!dirtyRef.current.pool && value.pools.length) {
        setPoolId(current => (current && value.pools.some(pool => pool.id === current) ? current : value.pools[0]!.id));
      }
    }, () => undefined);
    return () => { live = false; };
  }, [client, open]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoadingDraft(true);
    setRefiningDraft(false);
    setDraftReady(false);
    const applyDraft = (value: { title: string; body: string; workType: WorkType; poolId?: string | null }) => {
      if (!dirtyRef.current.type) setWorkType(value.workType);
      if (!dirtyRef.current.title) setDraftTitle(value.title);
      if (!dirtyRef.current.body) setDraftBody(value.body);
      if (!dirtyRef.current.pool && value.poolId) setPoolId(value.poolId);
    };
    client.rpc(spaceDraftRpc, { agentId, refine: false }).then(fast => {
      if (!live) return;
      applyDraft(fast);
      setLoadingDraft(false);
      setDraftReady(true);
      if (!fast.body.trim()) return;
      setRefiningDraft(true);
      return client.rpc(spaceDraftRpc, { agentId, refine: true }).then(refined => {
        if (!live) return;
        applyDraft(refined);
      }, () => undefined).finally(() => {
        if (live) setRefiningDraft(false);
      });
    }, () => {
      if (live) setLoadingDraft(false);
    });
    return () => { live = false; };
  }, [client, open, agentId]);

  const poolNames = useMemo(() => new Map(pools.map(pool => [pool.id, pool.name])), [pools]);
  const poolOptions = useMemo(() => (pools.length
    ? pools.map(pool => ({ id: pool.id as string | null, name: pool.name }))
    : [{ id: null as string | null, name: t("boot.chatFooterInbox") }]), [pools]);
  const selectedPoolName = (poolId ? poolNames.get(poolId) : null) ?? poolOptions[0]?.name ?? t("boot.chatFooterInbox");
  const needle = search.trim().toLowerCase();
  const rows = useMemo(() => (items ?? []).filter(item => {
    if (!needle) return true;
    const pool = item.poolId ? poolNames.get(item.poolId) ?? "" : "";
    return `${item.title} ${pool} ${item.tags?.join(" ") ?? ""}`.toLowerCase().includes(needle);
  }).slice(0, CANDIDATES), [items, needle, poolNames]);

  const bind = async (item: BoardItem) => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      await client.rpc(bindWorkspaceRpc, { itemId: item.id, sourceProjectId: item.projectId, workspaceId, ...(spaceDesignCount > 0 ? { syncDesigns: true } : {}) });
      onBound({ projectId: item.projectId, itemId: item.id, title: item.title, status: item.status, workType: item.workType ?? null });
      onOpenChange(false);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };

  const create = async () => {
    const title = draftTitle.trim();
    if (!title || busy) return;
    setBusy(true); setError(null);
    try {
      const targetPoolId = poolId ?? poolOptions[0]?.id ?? undefined;
      const record = await client.rpc(bindNewNoteRpc, {
        workspaceId, title, body: draftBody, workType,
        poolId: targetPoolId,
        ...(spaceDesignCount > 0 ? { syncDesigns: true } : {}),
      });
      if (!record.itemId) throw new Error(t("launchUi.requestFailed"));
      onBound({ projectId: INBOX_PROJECT_ID, itemId: record.itemId, title, status: "doing", workType });
      onOpenChange(false);
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setBusy(false); }
  };

  const fieldStyle = {
    paddingHorizontal: space.md,
    paddingVertical: space.sm + 1,
    borderRadius: radius.md,
    borderWidth: hairline,
    borderColor: colors.border,
    backgroundColor: colors.surface2,
    color: colors.foreground,
    fontSize: compact || Platform?.OS !== "web" ? Math.max(16, base) : base,
    lineHeight: 20,
  };

  return (
    <Modal open={open} title={t("boot.chatFooterBindTitle")} onOpenChange={onOpenChange}>
      <Modal.Content>
        <AvoidView behavior={Platform?.OS === "ios" ? "padding" : undefined} style={{ gap: space.md, paddingBottom: space.sm }}>
          <View accessibilityRole="tablist" style={{ flexDirection: "row", padding: 3, gap: space.xs, borderRadius: radius.lg, backgroundColor: colors.surface2 }}>
            {([
              { id: "new", label: t("boot.chatFooterTabNew"), icon: "Sparkles", count: null },
              { id: "existing", label: t("boot.chatFooterTabExisting"), icon: "Link2", count: items ? items.length : null },
            ] as const).map(option => {
              const active = tab === option.id;
              return (
                <Pressable
                  key={option.id}
                  accessibilityRole="tab"
                  accessibilityLabel={option.label}
                  accessibilityState={{ selected: active }}
                  onPress={() => setTab(option.id)}
                  style={({ pressed }) => ({
                    flex: 1,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 6,
                    minHeight: compact ? 44 : 36,
                    paddingHorizontal: space.sm,
                    borderRadius: radius.md,
                    backgroundColor: active ? colors.surface0 : pressed ? colors.surface1 : "transparent",
                    borderWidth: active ? hairline : 0,
                    borderColor: colors.border,
                  })}
                >
                  <Icon name={option.icon} size={13} color={active ? accentMark : colors.foregroundMuted} />
                  <Text numberOfLines={1} style={{ fontSize: meta, fontWeight: active ? "600" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>
                    {option.count !== null ? `${option.label} (${option.count})` : option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
          {spaceDesignCount > 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: accentLine, backgroundColor: accentSoft }}>
              <Icon name="Palette" size={13} color={accentMark} />
              <Text style={{ color: accentText, fontSize: meta, fontWeight: "500", flex: 1 }}>{t("boot.chatFooterSyncDesigns", { count: spaceDesignCount })}</Text>
            </View>
          ) : null}

          {tab === "new" ? (
            <View style={{ gap: space.md }}>
              {loadingDraft ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, backgroundColor: colors.surface2 }}>
                  <ActivityIndicator size="small" color={accentMark} />
                  <Text style={{ color: colors.foregroundMuted, fontSize: meta, flex: 1 }}>{t("boot.chatFooterNewDrafting")}</Text>
                </View>
              ) : refiningDraft ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: accentLine, backgroundColor: accentSoft }}>
                  <ActivityIndicator size="small" color={accentMark} />
                  <Text style={{ color: accentText, fontSize: meta, fontWeight: "500", flex: 1 }}>{t("boot.chatFooterNewRefining")}</Text>
                </View>
              ) : draftReady ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 2 }}>
                  <Icon name="Sparkles" size={13} color={accentMark} />
                  <Text style={{ color: colors.foregroundMuted, fontSize: meta, flex: 1 }}>{t("boot.chatFooterNewHint")}</Text>
                </View>
              ) : null}

              <View style={{ gap: 6 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: meta, fontWeight: "600" }}>{t("editor.title")}</Text>
                <InlineInput theme={theme} value={draftTitle} onChangeText={value => { dirtyRef.current.title = true; setDraftTitle(value); }}
                  accessibilityLabel={t("boot.chatFooterNewPlaceholder")} placeholder={t("boot.chatFooterNewPlaceholder")} minHeight={40} style={fieldStyle} />
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: meta, fontWeight: "600" }}>{t("editor.body")}</Text>
                <InlineInput theme={theme} value={draftBody} onChangeText={value => { dirtyRef.current.body = true; setDraftBody(value); }}
                  accessibilityLabel={t("boot.chatFooterNewBody")} multiline maxHeight={200} minHeight={104}
                  placeholder={t("boot.chatFooterNewBodyPlaceholder")} style={fieldStyle} />
              </View>

              <View style={{ borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
                <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: space.sm }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                    <Icon name="FolderTree" size={14} color={colors.foregroundMuted} />
                    <Text style={{ color: colors.foregroundMuted, fontSize: meta }}>{t("boot.chatFooterNewPool")}</Text>
                    <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, textAlign: "right", color: colors.foreground, fontSize: meta, fontWeight: "600" }}>{selectedPoolName}</Text>
                  </View>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }} contentContainerStyle={{ flexDirection: "row", gap: 6 }}>
                    {poolOptions.map(option => {
                      const selected = poolId === option.id || (poolId === null && option.id === poolOptions[0]?.id);
                      return (
                        <Pressable
                          key={option.id ?? "__inbox__"}
                          accessibilityRole="button"
                          accessibilityLabel={option.name}
                          accessibilityState={{ selected }}
                          onPress={() => { dirtyRef.current.pool = true; setPoolId(option.id); }}
                          style={({ pressed }) => ({
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 5,
                            minHeight: 30,
                            paddingHorizontal: 10,
                            borderRadius: radius.md,
                            borderWidth: hairline,
                            borderColor: selected ? accentLine : colors.border,
                            backgroundColor: selected ? accentSoft : pressed ? colors.surface2 : colors.surface0,
                          })}
                        >
                          {selected ? <Icon name="Check" size={12} color={accentMark} /> : null}
                          <Text style={{ fontSize: meta, fontWeight: selected ? "600" : "400", color: selected ? accentText : colors.foregroundMuted }}>{option.name}</Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                </View>

                <View style={{ height: hairline, backgroundColor: colors.border }} />

                <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: space.sm }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                    <Icon name="Tag" size={14} color={colors.foregroundMuted} />
                    <Text style={{ color: colors.foregroundMuted, fontSize: meta }}>{t("boot.chatFooterNewType")}</Text>
                  </View>
                  <View style={{ flexDirection: "row", gap: 6 }}>
                    {workTypeSchema.options.map(option => {
                      const selected = workType === option;
                      const tone = TYPE_TONE[option];
                      const activeBg = tone === "neutral" ? colors.surface2 : toneColor(theme, tone, "soft");
                      const activeLine = tone === "neutral" ? colors.border : toneColor(theme, tone, "line");
                      const activeFg = tone === "neutral" ? colors.foreground : toneColor(theme, tone, "text");
                      const activeMark = tone === "neutral" ? colors.foreground : toneColor(theme, tone, "mark");
                      return (
                        <Pressable
                          key={option}
                          accessibilityRole="button"
                          accessibilityLabel={t(TYPE_LABEL[option])}
                          accessibilityState={{ selected }}
                          onPress={() => { dirtyRef.current.type = true; setWorkType(option); }}
                          style={({ pressed }) => ({
                            flex: 1,
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "center",
                            gap: 5,
                            minHeight: 34,
                            paddingHorizontal: space.sm,
                            borderRadius: radius.md,
                            borderWidth: hairline,
                            borderColor: selected ? activeLine : colors.border,
                            backgroundColor: selected ? activeBg : pressed ? colors.surface2 : colors.surface0,
                          })}
                        >
                          <Icon name={TYPE_ICON[option]} size={13} color={selected ? activeMark : colors.foregroundMuted} />
                          <Text style={{ fontSize: meta, fontWeight: selected ? "600" : "400", color: selected ? activeFg : colors.foregroundMuted }}>{t(TYPE_LABEL[option])}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              </View>

              <View style={{ paddingTop: space.sm, borderTopWidth: hairline, borderTopColor: colors.border }}>
                <Button theme={theme} label={t("boot.chatFooterNewAction")} icon="Link2" variant="primary" size="lg" grow busy={busy} disabled={!draftTitle.trim()} onPress={() => void create()} />
              </View>
            </View>
          ) : (
            <View style={{ gap: space.sm + 2 }}>
              <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={t("boot.chatFooterBindSearch")} accessibilityLabel={t("boot.chatFooterBindSearch")} grow={false} />
              <ScrollView nestedScrollEnabled style={{ maxHeight: 380 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: space.sm, paddingBottom: space.xs }}>
                {loadingItems && items === null && !error ? (
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm, paddingVertical: space.xl }}>
                    <ActivityIndicator size="small" color={colors.foregroundMuted} />
                    <Text style={{ color: colors.foregroundMuted, fontSize: meta }}>{t("boot.chatFooterBindLoading")}</Text>
                  </View>
                ) : null}
                {items !== null && !rows.length ? (
                  <View style={{ alignItems: "center", gap: space.md, paddingVertical: space.xl, paddingHorizontal: space.md, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                    <Icon name="NotebookPen" size={20} color={colors.foregroundMuted} />
                    <Text style={{ color: colors.foregroundMuted, fontSize: meta }}>{t("boot.chatFooterBindEmpty")}</Text>
                    <Button theme={theme} label={t("boot.chatFooterTabNew")} icon="Sparkles" tone="accent" size="sm" onPress={() => setTab("new")} />
                  </View>
                ) : null}
                {rows.map(item => {
                  const itemType = item.workType ?? "requirement";
                  const statusDot = item.status === "done" ? colors.statusSuccess : item.status === "doing" ? accentMark : colors.foregroundMuted;
                  const poolLabel = item.poolId ? poolNames.get(item.poolId) : null;
                  const updated = relativeTime(item.updatedAt);
                  return (
                    <Pressable
                      key={item.id}
                      accessibilityRole="button"
                      accessibilityLabel={t("boot.chatFooterBindTo", { title: item.title })}
                      disabled={busy}
                      onPress={() => void bind(item)}
                      style={state => ({
                        flexDirection: "row",
                        alignItems: "center",
                        gap: space.sm + 2,
                        paddingHorizontal: space.md,
                        paddingVertical: 11,
                        borderRadius: radius.lg,
                        borderWidth: hairline,
                        borderColor: colors.border,
                        backgroundColor: state.pressed ? colors.surface2 : colors.surface1,
                        opacity: busy ? 0.55 : 1,
                      })}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
                        <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: base, fontWeight: "600", lineHeight: 20 }}>{item.title}</Text>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <Badge theme={theme} label={t(TYPE_LABEL[itemType])} tone={TYPE_TONE[itemType]} />
                          {poolLabel ? <Text numberOfLines={1} style={{ fontSize: meta, color: colors.foregroundMuted, flexShrink: 1 }}>{poolLabel}</Text> : null}
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusDot }} />
                            <Text style={{ fontSize: meta, color: colors.foregroundMuted }}>{statusFooterLabel(item.status)}</Text>
                          </View>
                          {updated ? <Text style={{ fontSize: meta, color: colors.foregroundMuted }}>{`· ${updated}`}</Text> : null}
                        </View>
                      </View>
                      <Icon name="Link2" size={15} color={accentMark} />
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          )}
        </AvoidView>
      </Modal.Content>
    </Modal>
  );
}
