import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginChatFooterItemProps, PluginClientContext } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { QueryClient, QueryClientContext, QueryClientProvider } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, readDashboardRpc, readTaskContextRpc, type BoardItem } from "../shared/board";
import { bindNewNoteRpc, bindWorkspaceRpc, designStatusRpc, spaceDraftRpc, workspaceNoteRpc, type ChatNote, type DesignStatus, type SpaceDesignSummary } from "../shared/launch";
import { watchWorkspaceStateSub } from "../shared/reconcile";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { workTypeSchema } from "../shared/schema";
import { t } from "../shared/text";
import type { AgentDirectory } from "./agent-directory";
import type { NotesServices } from "./board-controller";
import { useI18n } from "./i18n-client";
import { Badge, Banner, Button, InlineInput, NO_WRAP_LABEL, SearchField, clampedPillLabel, control, errorMessage, fontSize, hairline, hoverable, iconSize, radius, relativeTime, space, toneColor } from "./kit";
import type { CallRpc } from "./canvas/types";
import { DesignDialog, TaskDialog, closeOwnerDialog, openDesignDialog, openLatestDesignDialog, openTaskDialog, useSpaceDialog } from "./design-popover";
import { statusColorToken, statusLabel } from "./primitives/task-status";
import { useForeground } from "./use-foreground";

/** Paseo 0.22 chat footer props (`PluginChatFooterItemProps`). */
export type ChatFooterProps = PluginChatFooterItemProps;
type WorkType = (typeof workTypeSchema.options)[number];
type FooterNote = ChatNote & { lastActor?: BoardItem["lastActor"] };
type FooterServices = NotesServices & {
  openTaskDialog?: (itemId: string, agentId?: string) => boolean;
  openCockpit?: (workspaceId: string, tab?: "space" | "global") => void;
};

const TYPE_LABEL = { requirement: "boot.chatFooterRequirement", bug: "boot.chatFooterBug", chore: "boot.chatFooterChore" } as const;
const TYPE_TONE = { requirement: "accent", bug: "warning", chore: "neutral" } as const;
const TYPE_ICON = { requirement: "Sparkles", bug: "Bug", chore: "Wrench" } as const;
const CANDIDATES = 200;
const FOOTER_HIT_SLOP = { top: 8, bottom: 8, left: 6, right: 6 };
const AvoidView = (KeyboardAvoidingView ?? View) as typeof KeyboardAvoidingView;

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

function isSpaceDialogOwner(seq: number, token: symbol): boolean {
  return spaceDialogOwner !== null && spaceDialogOwner.seq === seq && spaceDialogOwner.token === token;
}

function claimSpaceLevelDialog(seq: number, workspaceId: string, token: symbol): void {
  if (spaceDialogOwner && spaceDialogOwner.seq === seq) return;
  const list = workspaceFooters.get(workspaceId);
  if (list && list.length > 0 && list[list.length - 1] !== token) return;
  spaceDialogOwner = { seq, token };
  emitOwnerChange();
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

  const [ownerToken] = useState(() => Symbol(`chat-footer:${agentId}`));
  const ownerSnap = useSyncExternalStore(subscribeOwner, () => ownerVersion, () => ownerVersion);
  useEffect(() => (workspaceId ? registerWorkspaceFooter(workspaceId, ownerToken) : undefined), [workspaceId, ownerToken]);
  useEffect(() => () => {
    if (spaceDialogOwner?.token === ownerToken) {
      spaceDialogOwner = null;
      emitOwnerChange();
    }
  }, [ownerToken]);

  const rawDialog = useSpaceDialog(agentId, workspaceId);
  const isSpaceLevelDialog = Boolean(rawDialog && !rawDialog.agentId && workspaceId);
  const dialog = isSpaceLevelDialog && rawDialog
    ? (isSpaceDialogOwner(rawDialog.seq, ownerToken) ? rawDialog : null)
    : rawDialog;
  useEffect(() => {
    if (isSpaceLevelDialog && rawDialog && workspaceId) {
      claimSpaceLevelDialog(rawDialog.seq, workspaceId, ownerToken);
      return;
    }
    if (!rawDialog && spaceDialogOwner?.token === ownerToken) {
      spaceDialogOwner = null;
      emitOwnerChange();
    }
  }, [isSpaceLevelDialog, rawDialog, workspaceId, ownerToken, ownerSnap]);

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

  // Load workspace backlinks using focused `readTaskContextRpc` (~5 KB) when agent owns an itemId.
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
      const loadOwnedItem = async () => {
        try {
          const ctx = await client.rpc(readTaskContextRpc, { itemId });
          if (!live) return;
          const found = ctx.task && ctx.task.deletedAt === null ? ctx.task : null;
          if (found) {
            const primary = chatNote(found);
            setNote(primary);
            setNotes([primary]);
            setSpaceDesign(null);
            setSpaceDesignCount(0);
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
  const compact = layout.compact === true;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  if (!workspaceId) return null;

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
          currentAgentId={agentId}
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

  const openTaskPrimary = (target: FooterNote) => {
    openTaskDialog(target.itemId, agentId);
  };

  const shell = { paddingHorizontal: space.md, paddingBottom: space.xs };
  const spaceDesignPill = formatDesignPill(spaceDesign, spaceDesignCount);

  // Unbound state: ultra-light 1-line whisper (no duplicate Cockpit button).
  if (!activeNote) {
    return (
      <>
        <View style={shell}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2, minHeight: control.sm }}>
            {spaceDesignPill ? (
              <Pressable
                testID="space-design-pill"
                accessibilityRole="button"
                accessibilityLabel={spaceDesignPill}
                onPress={() => openLatestDesignDialog(workspaceId, agentId)}
                hitSlop={FOOTER_HIT_SLOP}
                style={state => {
                  const { pressed, hovered } = hoverable(state);
                  return {
                    flexDirection: "row",
                    alignItems: "center",
                    flexShrink: 0,
                    gap: space.xs,
                    minHeight: control.sm - 2,
                    maxWidth: "100%",
                    paddingHorizontal: space.sm,
                    borderRadius: radius.full,
                    borderWidth: hairline,
                    borderColor: colors.border,
                    backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
                  };
                }}
              >
                <Icon name="Palette" size={iconSize.sm} color={accentMark} />
                <Text numberOfLines={Platform?.OS === "web" ? undefined : 1} style={{ ...clampedPillLabel(compact ? 160 : 220), fontSize: fontSize.meta, fontWeight: "500", color: accentText }}>{spaceDesignPill}</Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("boot.chatFooterBind")}
              onPress={() => setPicker(true)}
              hitSlop={FOOTER_HIT_SLOP}
              style={state => {
                const { pressed, hovered } = hoverable(state);
                return {
                  flexDirection: "row",
                  alignItems: "center",
                  flexShrink: 0,
                  gap: space.xs,
                  minHeight: control.sm - 2,
                  paddingHorizontal: space.xs + 2,
                  borderRadius: radius.md,
                  backgroundColor: pressed || hovered ? colors.surface1 : "transparent",
                };
              }}
            >
              <Icon name="Link2" size={iconSize.sm} color={colors.foregroundMuted} />
              <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, color: colors.foregroundMuted }}>{t("boot.chatFooterBind")}</Text>
            </Pressable>
          </View>
        </View>
        <BindPicker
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
            setDesignRefreshTick(value => value + 1);
          }}
        />
        {dialogView}
      </>
    );
  }

  const type = activeNote.workType ?? "requirement";
  const typeColor = type === "bug" ? toneColor(theme, "warning", "text") : type === "chore" ? colors.foregroundMuted : accentText;
  const statusDotColor = statusColorToken(activeNote.status, theme);
  const effectiveDesign = designStatus ?? spaceDesign;
  const designPill = formatDesignPill(effectiveDesign, designStatus ? 1 : spaceDesignCount);
  const extraNotesCount = Math.max(0, notes.length - 1);

  const cycleNextNote = () => {
    if (notes.length < 2) return;
    const idx = notes.findIndex(n => n.itemId === activeNote.itemId);
    const next = notes[(idx + 1) % notes.length];
    if (next) setSelectedNoteId(next.itemId);
  };

  // Bound state: clean 1-line Backlinks bar (task pill -> centered TaskDialog + optional design pill).
  // In compact mode (390px), secondary type/status/auto badges hide so the title always keeps >= 55% width.
  return (
    <View style={shell}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs + 2,
          minHeight: compact ? control.compactSm : control.sm,
          paddingHorizontal: space.sm,
          borderRadius: radius.md,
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
            gap: space.xs + 2,
            paddingVertical: space.xs,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          <View style={{ width: 7, height: 7, borderRadius: radius.full, backgroundColor: statusDotColor, flexShrink: 0 }} />
          {!compact ? (
            <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: "600", color: typeColor }}>{t(TYPE_LABEL[type])}</Text>
          ) : null}
          {!compact && (activeNote.origin === "auto" || activeNote.lastActor === "reconciler") ? (
            <View testID="chat-footer-auto-badge" style={{ paddingHorizontal: space.xs + 1, paddingVertical: 1, borderRadius: radius.md, backgroundColor: colors.surface2, flexShrink: 0 }}>
              <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: "500", color: colors.foregroundMuted }}>{t("boot.chatFooterAutoBadge")}</Text>
            </View>
          ) : null}
          <Text numberOfLines={1} style={{ flex: 1, flexShrink: 1, minWidth: 0, fontSize: fontSize.small, fontWeight: "500", color: colors.foreground }}>
            {activeNote.title}
          </Text>
          {!compact ? (
            <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, color: colors.foregroundMuted }}>{statusLabel(activeNote.status)}</Text>
          ) : null}
        </Pressable>

        {extraNotesCount > 0 ? (
          <Pressable
            testID="chat-footer-task-switcher"
            accessibilityRole="button"
            accessibilityLabel={t("boot.chatFooterSwitchTask")}
            hitSlop={FOOTER_HIT_SLOP}
            onPress={cycleNextNote}
            style={({ pressed }) => ({
              flexShrink: 0,
              paddingHorizontal: space.xs + 2,
              paddingVertical: 2,
              borderRadius: radius.full,
              borderWidth: hairline,
              borderColor: colors.border,
              backgroundColor: colors.surface2,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: "600", color: accentText, fontVariant: ["tabular-nums"] }}>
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
              flexShrink: 0,
              maxWidth: compact ? 132 : 200,
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              paddingHorizontal: space.sm - 1,
              paddingVertical: 2,
              borderRadius: radius.full,
              borderWidth: hairline,
              borderColor: colors.border,
              backgroundColor: colors.surface2,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <Icon name="Palette" size={iconSize.sm} color={accentMark} />
            <Text numberOfLines={Platform?.OS === "web" ? undefined : 1} style={{ ...clampedPillLabel(compact ? 104 : 168), fontSize: fontSize.meta, fontWeight: "600", color: accentText }}>{designPill}</Text>
          </Pressable>
        ) : null}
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
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const chipHeight = compact ? control.compactSm : control.sm;
  const chipHitSlop = { top: Math.max(6, Math.ceil((44 - chipHeight) / 2)), bottom: Math.max(6, Math.ceil((44 - chipHeight) / 2)), left: 4, right: 4 };
  const tabHeight = compact ? control.compactMd : control.md;
  const tabHitSlop = { top: Math.max(4, Math.ceil((44 - tabHeight) / 2)), bottom: Math.max(4, Math.ceil((44 - tabHeight) / 2)), left: 4, right: 4 };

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
  const mountedRef = useRef(true);
  const poolsRef = useRef<Pool[]>([]);
  const poolsLoadedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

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
    poolsRef.current = [];
    poolsLoadedRef.current = false;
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
      if (live) setError(errorMessage(failure));
    }).finally(() => {
      if (live) setLoadingItems(false);
    });
    client.rpc(readTaxonomyRpc, {}).then(value => {
      if (!live) return;
      poolsRef.current = value.pools;
      poolsLoadedRef.current = true;
      setPools(value.pools);
      if (!dirtyRef.current.pool) {
        setPoolId(current => (current && value.pools.some(pool => pool.id === current) ? current : null));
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
      if (!dirtyRef.current.pool && value.poolId) {
        const validPool = !poolsLoadedRef.current || poolsRef.current.some(pool => pool.id === value.poolId);
        setPoolId(validPool ? value.poolId : null);
      }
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
  const poolOptions = useMemo(
    () => [
      { id: null as string | null, name: t("boot.chatFooterInbox") },
      ...pools.map(pool => ({ id: pool.id as string | null, name: pool.name })),
    ],
    [pools],
  );
  const selectedPoolName = poolId ? (poolNames.get(poolId) ?? t("boot.chatFooterInbox")) : t("boot.chatFooterInbox");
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
      await client.rpc(bindWorkspaceRpc, {
        itemId: item.id,
        sourceProjectId: item.projectId,
        workspaceId,
        ...(agentId ? { agentId } : {}),
        ...(spaceDesignCount > 0 ? { syncDesigns: true } : {}),
      });
      if (!mountedRef.current) return;
      onBound({ projectId: item.projectId, itemId: item.id, title: item.title, status: item.status, workType: item.workType ?? null });
      onOpenChange(false);
    } catch (failure) {
      if (mountedRef.current) setError(errorMessage(failure));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const create = async () => {
    const title = draftTitle.trim();
    if (!title || busy) return;
    setBusy(true); setError(null);
    try {
      const validPoolId = poolId && (!poolsLoadedRef.current || poolsRef.current.some(pool => pool.id === poolId))
        ? poolId
        : null;
      const record = await client.rpc(bindNewNoteRpc, {
        workspaceId,
        ...(agentId ? { agentId } : {}),
        title,
        body: draftBody,
        workType,
        poolId: validPoolId,
        ...(spaceDesignCount > 0 ? { syncDesigns: true } : {}),
      });
      if (!mountedRef.current) return;
      if (!record.itemId) throw new Error(t("launchUi.requestFailed"));
      onBound({ projectId: INBOX_PROJECT_ID, itemId: record.itemId, title, status: "doing", workType });
      onOpenChange(false);
    } catch (failure) {
      if (mountedRef.current) setError(errorMessage(failure));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const fieldStyle = {
    paddingHorizontal: space.md,
    paddingVertical: space.sm + 1,
    borderRadius: radius.md,
    borderWidth: hairline,
    borderColor: colors.border,
    backgroundColor: colors.surface2,
    color: colors.foreground,
    fontSize: 16,
    lineHeight: 20,
  };

  return (
    <Modal open={open} title={t("boot.chatFooterBindTitle")} onOpenChange={next => { if (!next && busy) return; onOpenChange(next); }}>
      <Modal.Content>
        <AvoidView behavior={Platform?.OS === "ios" ? "padding" : undefined} style={{ gap: space.md, paddingBottom: space.sm }}>
          <View accessibilityRole="tablist" style={{ flexDirection: "row", padding: 3, gap: space.xs, borderRadius: radius.md, backgroundColor: colors.surface2 }}>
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
                  hitSlop={tabHitSlop}
                  style={state => {
                    const { pressed, hovered } = hoverable(state);
                    return {
                      flex: 1,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 6,
                      minHeight: tabHeight,
                      paddingHorizontal: space.sm,
                      borderRadius: radius.sm,
                      backgroundColor: active ? colors.surface0 : pressed || hovered ? colors.surface1 : "transparent",
                      borderWidth: active ? hairline : 0,
                      borderColor: colors.border,
                    };
                  }}
                >
                  <Icon name={option.icon} size={iconSize.md} color={active ? accentMark : colors.foregroundMuted} />
                  <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: active ? "600" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>
                    {option.count !== null ? `${option.label} (${option.count})` : option.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
          {spaceDesignCount > 0 ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: space.md, paddingVertical: space.xs + 2, borderRadius: radius.md, borderWidth: hairline, borderColor: accentLine, backgroundColor: accentSoft }}>
              <Icon name="Palette" size={iconSize.md} color={accentMark} />
              <Text style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "500", flex: 1, minWidth: 0 }}>{t("boot.chatFooterSyncDesigns", { count: spaceDesignCount })}</Text>
            </View>
          ) : null}

          {tab === "new" ? (
            <View style={{ gap: space.md }}>
              {loadingDraft ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, backgroundColor: colors.surface2 }}>
                  <ActivityIndicator size="small" color={accentMark} />
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, flex: 1, minWidth: 0 }}>{t("boot.chatFooterNewDrafting")}</Text>
                </View>
              ) : refiningDraft ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: accentLine, backgroundColor: accentSoft }}>
                  <ActivityIndicator size="small" color={accentMark} />
                  <Text style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "500", flex: 1, minWidth: 0 }}>{t("boot.chatFooterNewRefining")}</Text>
                </View>
              ) : draftReady ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 2 }}>
                  <Icon name="Sparkles" size={iconSize.md} color={accentMark} />
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, flex: 1, minWidth: 0 }}>{t("boot.chatFooterNewHint")}</Text>
                </View>
              ) : null}

              <View style={{ gap: 6 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("editor.title")}</Text>
                <InlineInput theme={theme} value={draftTitle} onChangeText={value => { dirtyRef.current.title = true; setDraftTitle(value); }}
                  accessibilityLabel={t("boot.chatFooterNewPlaceholder")} placeholder={t("boot.chatFooterNewPlaceholder")} minHeight={40} style={fieldStyle} />
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("editor.body")}</Text>
                <InlineInput theme={theme} value={draftBody} onChangeText={value => { dirtyRef.current.body = true; setDraftBody(value); }}
                  accessibilityLabel={t("boot.chatFooterNewBody")} multiline maxHeight={200} minHeight={104}
                  placeholder={t("boot.chatFooterNewBodyPlaceholder")} style={fieldStyle} />
              </View>

              <View style={{ borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
                <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: space.sm }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                    <Icon name="Folder" size={iconSize.md} color={colors.foregroundMuted} />
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("boot.chatFooterNewPool")}</Text>
                    <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, textAlign: "right", color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{selectedPoolName}</Text>
                  </View>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {poolOptions.map(option => {
                      const selected = poolId === option.id;
                      return (
                        <Pressable
                          key={option.id ?? "__unassigned__"}
                          accessibilityRole="button"
                          accessibilityLabel={option.name}
                          accessibilityState={{ selected }}
                          onPress={() => { dirtyRef.current.pool = true; setPoolId(option.id); }}
                          hitSlop={chipHitSlop}
                          style={state => {
                            const { pressed, hovered } = hoverable(state);
                            return {
                              flexDirection: "row",
                              alignItems: "center",
                              flexShrink: 0,
                              gap: 5,
                              minHeight: chipHeight,
                              paddingHorizontal: 10,
                              borderRadius: radius.md,
                              borderWidth: hairline,
                              borderColor: selected ? accentLine : colors.border,
                              backgroundColor: selected ? accentSoft : pressed || hovered ? colors.surface2 : colors.surface0,
                            };
                          }}
                        >
                          {selected ? <Icon name="Check" size={iconSize.sm} color={accentMark} /> : null}
                          <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: selected ? "600" : "400", color: selected ? accentText : colors.foregroundMuted }}>{option.name}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                <View style={{ height: hairline, backgroundColor: colors.border }} />

                <View style={{ paddingHorizontal: space.md, paddingVertical: space.sm + 2, gap: space.sm }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                    <Icon name="Tag" size={iconSize.md} color={colors.foregroundMuted} />
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("boot.chatFooterNewType")}</Text>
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
                          hitSlop={chipHitSlop}
                          style={state => {
                            const { pressed, hovered } = hoverable(state);
                            return {
                              flex: 1,
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "center",
                              gap: 5,
                              minHeight: chipHeight,
                              paddingHorizontal: space.sm,
                              borderRadius: radius.md,
                              borderWidth: hairline,
                              borderColor: selected ? activeLine : colors.border,
                              backgroundColor: selected ? activeBg : pressed || hovered ? colors.surface2 : colors.surface0,
                            };
                          }}
                        >
                          <Icon name={TYPE_ICON[option]} size={iconSize.md} color={selected ? activeMark : colors.foregroundMuted} />
                          <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, fontWeight: selected ? "600" : "400", color: selected ? activeFg : colors.foregroundMuted }}>{t(TYPE_LABEL[option])}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              </View>

              <View style={{ flexDirection: "row", paddingTop: space.sm, borderTopWidth: hairline, borderTopColor: colors.border }}>
                <Button theme={theme} compact={compact} label={t("boot.chatFooterNewAction")} icon="Link2" variant="primary" size="lg" grow busy={busy} disabled={!draftTitle.trim()} onPress={() => void create()} />
              </View>
            </View>
          ) : (
            <View style={{ gap: space.sm + 2 }}>
              <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={t("boot.chatFooterBindSearch")} accessibilityLabel={t("boot.chatFooterBindSearch")} grow={false} />
              <ScrollView nestedScrollEnabled style={{ maxHeight: 380 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: space.sm, paddingBottom: space.xs }}>
                {loadingItems && items === null && !error ? (
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space.sm, paddingVertical: space.xl }}>
                    <ActivityIndicator size="small" color={colors.foregroundMuted} />
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("boot.chatFooterBindLoading")}</Text>
                  </View>
                ) : null}
                {items !== null && !rows.length ? (
                  <View style={{ alignItems: "center", gap: space.md, paddingVertical: space.xl, paddingHorizontal: space.md, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                    <Icon name="NotebookPen" size={20} color={colors.foregroundMuted} />
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("boot.chatFooterBindEmpty")}</Text>
                    <Button theme={theme} compact={compact} label={t("boot.chatFooterTabNew")} icon="Sparkles" tone="accent" size="sm" onPress={() => setTab("new")} />
                  </View>
                ) : null}
                {rows.map(item => {
                  const itemType = item.workType ?? "requirement";
                  const statusDot = statusColorToken(item.status, theme);
                  const poolLabel = item.poolId ? poolNames.get(item.poolId) : null;
                  const updated = relativeTime(item.updatedAt);
                  return (
                    <Pressable
                      key={item.id}
                      accessibilityRole="button"
                      accessibilityLabel={t("boot.chatFooterBindTo", { title: item.title })}
                      disabled={busy}
                      onPress={() => void bind(item)}
                      style={state => {
                        const { pressed, hovered } = hoverable(state);
                        return {
                          width: "100%",
                          alignSelf: "stretch",
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.sm + 2,
                          paddingHorizontal: space.md,
                          paddingVertical: space.sm + 2,
                          borderRadius: radius.lg,
                          borderWidth: hairline,
                          borderColor: colors.border,
                          backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
                          opacity: busy ? 0.55 : 1,
                        };
                      }}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
                        <Text numberOfLines={2} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600", lineHeight: 20 }}>{item.title}</Text>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <Badge theme={theme} label={t(TYPE_LABEL[itemType])} tone={TYPE_TONE[itemType]} />
                          {poolLabel ? <Text numberOfLines={1} style={{ fontSize: fontSize.meta, color: colors.foregroundMuted, flexShrink: 1, minWidth: 0 }}>{poolLabel}</Text> : null}
                          <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, gap: 4 }}>
                            <View style={{ width: 6, height: 6, flexShrink: 0, borderRadius: radius.full, backgroundColor: statusDot }} />
                            <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, color: colors.foregroundMuted }}>{statusLabel(item.status)}</Text>
                          </View>
                          {updated ? <Text style={{ ...NO_WRAP_LABEL, fontSize: fontSize.meta, color: colors.foregroundMuted }}>{`· ${updated}`}</Text> : null}
                        </View>
                      </View>
                      <Icon name="Link2" size={iconSize.lg} color={accentMark} />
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
