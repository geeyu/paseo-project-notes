import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostProps, PluginOpenScreenInput, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import * as PaseoUi from "@getpaseo/plugin/client/ui";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { addDefaults, t as kitT } from "../shared/i18n";
import { kitLazy } from "../shared/locales/kit/zh-CN.json";
import { t } from "../shared/text";
import { effectiveItemPoolId, isRawInternalId, resolvePoolDisplayName, sanitizeDesignLabel, sanitizeDisplayTitle } from "../shared/display-labels";
import { designLibraryCreateBlankRpc, designLibraryListRpc, designLibraryStartDesignRpc, designLibraryUpdateMetaRpc } from "../shared/report-rpc";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { getClientChunk } from "../shared/ui-chunk";
import { readDashboardRpc, readMediaRpc, readTaskContextRpc, projectsRpc, uploadMediaPathRpc, uploadMediaRpc, writeBoardRpc, type BoardItem, type BoardProject, type NoteFields, type TaskStatus, type TaskSummaryEntry } from "../shared/board";
import { promptEnvironmentRpc } from "../shared/enhance";
import { launchOptionsRpc } from "../shared/launch";
import { undoTaskTransitionRpc } from "../shared/reconcile";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { ancestorChain, collectDescendantIds } from "../shared/tree";
import { repoOptionsOf } from "./board-selectors";
import { type MediaImage } from "./media";
import { DesignCanvasView } from "./design-canvas-view";
import { OverlayModalShell } from "./design-modal-shell";
import {
  closeDesignDialog, closeOwnerDialog, hasSpaceDialogHost, openDesignDialog, openLatestDesignDialog, openTaskDialog,
  registerSpaceDialogHost, useSpaceDialog,
  type DialogHostRegistration, type DialogRequest, type DialogTarget, type OpenDesignDialogTarget,
} from "./design-popover-bus";
import type { CallRpc } from "./canvas/types";
import { useI18n } from "./i18n-client";
import {
  AdaptiveModal, Badge, Banner, Button, IconButton, NO_WRAP_LABEL, Skeleton, Spacer, TextField,
  cardElevation, control, dcProps, errorMessage, fontSize, hairline, hoverable, iconSize, radius, space, toneColor, type Tone,
} from "./kit";
import { getTaskMutationService, nextMutationRequestId, writeBoardExecutorFromCallRpc } from "./mutations/task-mutation-service";
import { isSingleLayerModal } from "./platform/capabilities";
import { DesignLinkPickerModal, unlinkDesignFromTask } from "./primitives/design-link-picker";
import { ReparentPicker } from "./primitives/reparent-picker";
import {
  TaskActivityFoldFrame, TaskBodySection, TaskImagePreviewModal, TaskLinkedDesignsSection,
  TaskMovePoolModal, TaskNewDesignModal, buildDesignTitleMap, changeParentLabel, createSubtaskFields,
} from "./primitives/task-detail-shared";
import { TaskSnapshotCard, hasTaskSnapshotContent } from "./primitives/task-snapshot-card";
import { TaskSubtasksSection } from "./primitives/task-subtasks-section";
import { UnifiedTaskHeader } from "./primitives/unified-task-header";
import { UnifiedTaskInlineEditor } from "./primitives/unified-task-editor";
import { type Status } from "./primitives/task-status";
import { invalidateProjectNotesQueries, queryKeys, usePluginQueryClient } from "./queries/keys";
import { createRpcDispatcher, openTaskCommitDiff, resolveHostId } from "./primitives/host-bridge";
import { shouldConfirmMarkDone } from "./queries/use-task-mutations";

function hasHostMarkdown(): boolean {
  try {
    const candidate = (PaseoUi as { Markdown?: unknown }).Markdown;
    return typeof candidate === "function" || (typeof candidate === "object" && candidate !== null);
  } catch { return false; }
}

addDefaults({ kitLazy });

export {
  closeDesignDialog, closeOwnerDialog, hasSpaceDialogHost, openDesignDialog,
  openLatestDesignDialog, openTaskDialog, registerSpaceDialogHost, useSpaceDialog,
};
export type { DialogHostRegistration, DialogRequest, DialogTarget, OpenDesignDialogTarget };

type DesignPopoverProps = PluginHostProps & {
  itemId?: string; slug?: string; designKey?: string; mode?: "design" | "latest";
  workspaceId?: string; currentAgentId?: string | null; close(): void; onClose?: () => void;
  openScreen?(input: PluginOpenScreenInput): void; openAgent?(agentId: string): void;
  fill?: boolean; fullscreen?: boolean; onToggleFullscreen?(): void;
  onRenameOpenChange?(open: boolean): void; rpc?: CallRpc;
};

/** Shows this task's own design in place, large and without leaving the Space. */
export function DesignPopover(props: DesignPopoverProps) {
  return props.rpc ? <DesignPopoverBody {...props} callRpc={props.rpc} /> : <DesignPopoverWithHostRpc {...props} />;
}

function DesignPopoverWithHostRpc(props: DesignPopoverProps) {
  const load = useRpc(designLibraryListRpc);
  const loadChunk = useRpc(getClientChunk);
  const updateMeta = useRpc(designLibraryUpdateMetaRpc);
  const callRpc = useMemo<CallRpc>(
    () => createRpcDispatcher<CallRpc>([[designLibraryListRpc, load], [getClientChunk, loadChunk], [designLibraryUpdateMetaRpc, updateMeta]]),
    [load, loadChunk, updateMeta],
  );
  return <DesignPopoverBody {...props} callRpc={callRpc} />;
}

function DesignPopoverBody({
  theme, host, layout, itemId, slug, designKey, mode = "design", workspaceId, currentAgentId, close,
  openScreen, openAgent, fill = false, fullscreen = false, onToggleFullscreen, onRenameOpenChange, onClose, callRpc, rpc,
}: DesignPopoverProps & { callRpc: CallRpc }) {
  useI18n({ full: true });
  const hostId = resolveHostId(host);
  const toast = useToast();
  const queryClient = usePluginQueryClient();
  const singleLayer = isSingleLayerModal(layout.compact);
  const targetSlug = slug?.trim() || null;
  const targetKey = designKey?.trim() || null;
  const isExplicitTarget = Boolean(targetKey || targetSlug);
  const listInput = useMemo(() => ({
    filter: "designs" as const,
    includeComments: false,
    ...(workspaceId && (mode === "latest" || !itemId) ? { workspaceId, ...(isExplicitTarget ? {} : { onlyWorkspace: true }) } : {}),
    ...(!isExplicitTarget && itemId ? { itemId } : {}),
  }), [mode, workspaceId, itemId, isExplicitTarget]);

  useEffect(() => {
    const registry = (globalThis as unknown as { __paseoDesignCanvasSlotsV1?: { prefetch?: (compact: boolean | undefined, rpc: CallRpc) => void } }).__paseoDesignCanvasSlotsV1;
    registry?.prefetch?.(singleLayer, callRpc);
  }, [singleLayer, callRpc]);

  const query = useQuery({
    queryKey: queryKeys.designLibrary(hostId, `${mode}:${workspaceId ?? ""}:${itemId ?? ""}:${isExplicitTarget ? "explicit" : "scoped"}`),
    queryFn: () => callRpc(designLibraryListRpc, listInput),
    staleTime: 10_000, refetchOnWindowFocus: false, retry: false,
  });

  const [pickedSlug, setPickedSlug] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ design: DesignLibraryEntryView; title: string } | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  useEffect(() => { setPickedSlug(null); setPicking(false); setRenameTarget(null); setRenameError(null); }, [itemId, workspaceId, slug, designKey]);
  useEffect(() => { onRenameOpenChange?.(renameTarget !== null); return () => { onRenameOpenChange?.(false); }; }, [renameTarget, onRenameOpenChange]);

  const workspaceDesignKey = query.data?.workspaceDesignKey ?? null;
  const designOnly = (query.data?.designs ?? [])
    .filter(d => d.kind !== "report" && d.key !== "reports")
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));
  const matchesTask = (d: DesignLibraryEntryView) =>
    Boolean(itemId) && (d.noteId === itemId || Boolean(d.taskIds?.includes(itemId!)) || d.key === itemId || d.key === `note-${itemId}`);
  const matchesSpace = (d: DesignLibraryEntryView) =>
    (Boolean(workspaceId) && (d.workspaceId === workspaceId || Boolean(d.workspaceIds?.includes(workspaceId!))))
    || (Boolean(workspaceDesignKey) && d.key === workspaceDesignKey);
  const linked = mode === "latest" ? designOnly.filter(d => matchesTask(d) || matchesSpace(d)) : designOnly.filter(matchesTask);
  const findTarget = (list: readonly DesignLibraryEntryView[]) =>
    targetSlug
      ? list.find(d => d.slug === targetSlug && (!targetKey || d.key === targetKey))
      : targetKey ? list.find(d => d.key === targetKey) : undefined;
  const resolvedExplicit: DesignLibraryEntryView | null = findTarget(linked) ?? findTarget(designOnly)
    ?? (targetKey && targetSlug
      ? { key: targetKey, slug: targetSlug, title: targetSlug, commit: "", createdAt: "", updatedAt: "", archived: false, artboards: [], artboardRefs: [], live: true }
      : null);
  const selectableDesigns = resolvedExplicit && !linked.some(d => d.key === resolvedExplicit.key && d.slug === resolvedExplicit.slug)
    ? [resolvedExplicit, ...linked] : linked;
  const matched = resolvedExplicit ?? (mode === "latest" ? designOnly.find(matchesTask) ?? designOnly.find(matchesSpace) : linked[0]);
  const entry = (pickedSlug ? selectableDesigns.find(d => `${d.key}/${d.slug}` === pickedSlug) : null) ?? matched ?? null;

  const colors = theme.colors;
  const frame = fill ? { flex: 1, minHeight: 0 } : { height: Math.min(layout.compact ? 420 : 520, 560), flexShrink: 0 };
  const closeDialog = onClose ?? close;

  const renderSafeFrame = (content: ReactNode, bar?: { title?: string; onBack?: () => void }, flexBody = true) => (
    <View style={flexBody ? [frame, { flex: 1 }] : frame}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: 44, paddingHorizontal: space.md, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
        {bar?.onBack ? <IconButton theme={theme} icon="ArrowLeft" compact={singleLayer} size="sm" label={t("designLibrary.close")} onPress={bar.onBack} /> : null}
        {bar?.title ? <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{bar.title}</Text> : <Spacer />}
        {!singleLayer && onToggleFullscreen ? (
          <IconButton theme={theme} icon={fullscreen ? "Minimize2" : "Maximize2"} size="sm"
            label={fullscreen ? t("spacePanelUi.exitFullscreen") : t("spacePanelUi.fullscreen")} onPress={onToggleFullscreen} />
        ) : null}
        <IconButton theme={theme} icon="X" compact={singleLayer} size="sm" label={t("spacePanelUi.close")} onPress={closeDialog} />
      </View>
      {content}
    </View>
  );

  if (query.isPending) return renderSafeFrame(<View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}><ActivityIndicator color={colors.foregroundMuted} /></View>);
  if (query.isError) {
    return renderSafeFrame(
      <View style={{ padding: space.md, gap: space.sm }}>
        <Banner theme={theme} tone="danger" message={t("designLibrary.loadFailed", { message: errorMessage(query.error) })} action={{ label: kitT("kitLazy.retry"), onPress: () => { void query.refetch(); } }} />
      </View>,
    );
  }
  if (!entry) {
    const spaceEmpty = mode === "latest" && !itemId;
    return renderSafeFrame(
      <View style={{ padding: space.lg, gap: space.md, alignItems: "flex-start" }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>{t(spaceEmpty ? "designLibrary.noSpaceDesignTitle" : "designLibrary.noTaskDesignTitle")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{t(spaceEmpty ? "designLibrary.noSpaceDesignBody" : "designLibrary.noTaskDesignBody")}</Text>
        {openScreen ? (
          <Button theme={theme} compact={singleLayer} label={t("designLibrary.openLibrary")} icon="Library" size="sm"
            onPress={() => { closeDialog(); openScreen({ screenId: "notes", params: mode === "latest" ? { view: "design" } : { view: "design", itemId: itemId ?? "" } }); }} />
        ) : null}
      </View>,
    );
  }
  const canSwitch = selectableDesigns.length > 1;
  if (picking) {
    return renderSafeFrame(
      <ScrollView contentContainerStyle={{ padding: space.md, gap: space.xs }}>
        {selectableDesigns.map(design => {
          const id = `${design.key}/${design.slug}`;
          const active = id === `${entry.key}/${entry.slug}`;
          const title = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("boot.designLabel"));
          const subtitleLabel = sanitizeDisplayTitle(design.folderTitle) ?? (isRawInternalId(design.key) ? null : design.key);
          return (
            <Pressable key={id} accessibilityRole="button" accessibilityLabel={title} onPress={() => { setPickedSlug(id); setPicking(false); }}
              hitSlop={singleLayer ? { top: 4, bottom: 4 } : undefined}
              style={state => ({
                minHeight: singleLayer ? control.compactMd : control.md, flexDirection: "row", alignItems: "center", gap: space.sm,
                paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.md, borderWidth: hairline,
                borderColor: active ? colors.accent : colors.border,
                backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface1,
              })}>
              <Icon name="Palette" size={iconSize.lg} color={toneColor(theme, "accent", "mark")} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{title}</Text>
                {subtitleLabel ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{subtitleLabel}{design.artboardRefs?.length ? ` · ${design.artboardRefs.length}` : ""}</Text> : null}
              </View>
              {active ? <Icon name="Check" size={iconSize.lg} color={toneColor(theme, "accent", "mark")} /> : null}
            </Pressable>
          );
        })}
      </ScrollView>,
      { title: t("designLibrary.switchDesign"), onBack: () => setPicking(false) },
      false,
    );
  }

  const entryTitle = sanitizeDesignLabel({ title: entry.title, slug: entry.slug, key: entry.key }, t("boot.designLabel"));
  const renameTitleLabel = t(`designLibrary.${"renameDesign"}`);
  const handleSaveRename = async () => {
    if (!renameTarget || renameBusy) return;
    const next = renameTarget.title.trim();
    if (!next) { setRenameError(t(`designLibrary.${"nameRequired"}`)); return; }
    setRenameBusy(true); setRenameError(null);
    try {
      await callRpc(designLibraryUpdateMetaRpc, { key: renameTarget.design.key, slug: renameTarget.design.slug, title: next });
      const resolvedHostId = hostId || "default";
      await Promise.all(["designs", "design", "canvas-design", "space-inbox"].map(scope => queryClient.invalidateQueries({ queryKey: ["project-notes", scope, resolvedHostId] })));
      toast?.show?.(t(`designLibrary.${"renamed"}`), { variant: "success" });
      setRenameTarget(null);
    } catch (failure) {
      setRenameError(errorMessage(failure, t(`designLibrary.${"renameFailed"}`)));
    } finally { setRenameBusy(false); }
  };

  return (
    <View style={frame}>
      {!singleLayer && canSwitch ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", paddingHorizontal: space.sm + 2, minHeight: 36, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
          <Button theme={theme} size="sm" variant="ghost" tone="accent" icon="ChevronDown" label={t("designLibrary.switchDesign")} onPress={() => setPicking(true)} />
        </View>
      ) : null}
      <View style={{ flex: 1, minHeight: 0 }}>
        <DesignCanvasView
          theme={theme} hostId={hostId} entry={entry} currentAgentId={currentAgentId} openAgent={openAgent}
          onEscape={closeDialog} compact={singleLayer} onClose={closeDialog} dialog={fill} fullscreen={fullscreen}
          onToggleFullscreen={onToggleFullscreen} rpc={rpc}
          onSwitchDesign={canSwitch ? () => setPicking(true) : undefined}
          onRenameDesign={entry.kind === "report" ? undefined : () => { setRenameError(null); setRenameTarget({ design: entry, title: entryTitle }); }}
        />
      </View>
      {renameTarget ? (
        <AdaptiveModal theme={theme} title={renameTitleLabel} open onOpenChange={v => { if (!v && !renameBusy) setRenameTarget(null); }} layer="CONFIRM" dismissible={!renameBusy} contentContainerStyle={{ padding: space.lg, gap: space.md }}>
          {renameError ? <Banner theme={theme} tone="danger" message={renameError} /> : null}
          <TextField theme={theme} label={renameTitleLabel} value={renameTarget.title} onChangeText={title => setRenameTarget(cur => cur ? { ...cur, title } : cur)} placeholder={renameTitleLabel} />
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <Button theme={theme} label={t("board.cancel")} grow disabled={renameBusy} onPress={() => setRenameTarget(null)} />
            <Button theme={theme} label={t(`designLibrary.${"save"}`)} grow variant="primary" busy={renameBusy} disabled={renameBusy} onPress={() => { void handleSaveRename(); }} />
          </View>
        </AdaptiveModal>
      ) : null}
    </View>
  );
}

export type DesignDialogProps = PluginHostProps & {
  itemId?: string; slug?: string; designKey?: string; mode?: "design" | "latest"; workspaceId?: string;
  currentAgentId?: string | null; openAgent?(agentId: string): void; openScreen?(input: PluginOpenScreenInput): void;
  onClose?(): void; rpc?: CallRpc;
};

/** Single-layer full-screen modal on native/compact; large centered canvas modal on desktop web via OverlayModalShell. */
export function DesignDialog(props: DesignDialogProps) {
  useI18n({ full: true });
  const singleLayer = isSingleLayerModal(props.layout.compact);
  const [fullscreen, setFullscreen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const handleClose = props.onClose ?? closeDesignDialog;
  return (
    <OverlayModalShell theme={props.theme} title={t("boot.designTitle")} size="canvas" layer="MODAL" bare compact={singleLayer} fullscreen={fullscreen} disabled={renameOpen} open onClose={handleClose}>
      <DesignPopover {...props} close={handleClose} onClose={handleClose} fill fullscreen={fullscreen}
        onToggleFullscreen={singleLayer ? undefined : () => setFullscreen(v => !v)} onRenameOpenChange={setRenameOpen} />
    </OverlayModalShell>
  );
}

export type TaskDialogInlineEditorContext = {
  item: BoardItem; ancestors: readonly BoardItem[]; pools: readonly Pool[] | undefined; hostId: string;
  compact: boolean; callRpc: CallRpc; onBusyChange(busy: boolean): void;
  onNestedOpenChange?(open: boolean): void; onCancel(): void; onSaved(updated: BoardItem): void;
};

export type TaskDialogProps = PluginHostProps & {
  itemId: string; initialEdit?: boolean; currentAgentId?: string | null;
  openScreen?(input: PluginOpenScreenInput): void; onTaskUpdated?(item: BoardItem): void; onClose?(): void;
  onSelectTask?(itemId: string): void; onOpenDesign?(design: { key: string; slug: string; title: string }): void;
  openAgent?(agentId: string): void; pools?: readonly Pool[]; repos?: readonly { id: string; name: string }[];
  allItems?: readonly BoardItem[]; renderEditor?(ctx: TaskDialogInlineEditorContext): ReactNode;
  wsLayout?: PluginWorkspaceLayout | null; workspaceProjectId?: string | null; rpc?: CallRpc;
};

type TaskDialogLinkedDesign = {
  key: string; slug: string; title: string; lifecycleState?: string; openDecisions?: number;
  artboardCount?: number; needsDevSync?: boolean; activeBaseline?: string | null; workingVersion?: string | null;
};

type TaskDialogLinkedSpace = {
  workspaceId?: string; title?: string; agentId?: string | null; archived?: boolean;
  agentStatus?: string | null; poolId?: string | null; poolName?: string | null;
};

type TaskDialogContextData = {
  task?: BoardItem | null; item?: BoardItem | null; ancestors: BoardItem[]; descendants?: BoardItem[];
  linkedSpaces: TaskDialogLinkedSpace[]; linkedDesigns: TaskDialogLinkedDesign[];
  summaries?: TaskSummaryEntry[]; fromFallback?: boolean;
};

const ACTIVE_AGENT_STATUSES = new Set(["running", "initializing", "waiting"]);
const isSpaceRunning = (sp: TaskDialogLinkedSpace) => !sp.archived && Boolean(sp.agentStatus && ACTIVE_AGENT_STATUSES.has(sp.agentStatus));

function designBadgeForLinked(d: TaskDialogLinkedDesign): { label: string; tone: Tone } | null {
  const s = d.lifecycleState;
  if (!s) return null;
  if ((s === "approved" || s === "implementing") && d.needsDevSync) return { label: t("designs.pillNeedsSync", { version: d.activeBaseline ?? d.workingVersion ?? "" }), tone: "info" };
  if (s === "in_review") return { label: (d.openDecisions ?? 0) > 0 ? t("designs.pillInReviewDecisions", { count: d.openDecisions! }) : t("designs.pillInReview"), tone: "warning" };
  if (s === "revising") return { label: t("designs.pillRevising", { version: d.workingVersion ?? "" }), tone: "info" };
  if (s === "delivered") return { label: t("designs.pillDelivered"), tone: "success" };
  if (s === "implementing") return { label: t("designs.pillImplementing"), tone: "accent" };
  if (s === "approved") return { label: t("designs.pillApproved", { version: d.activeBaseline ?? d.workingVersion ?? "" }), tone: "success" };
  return { label: t("designs.pillDrafting"), tone: "neutral" };
}

function TaskDialogDesignRow({
  theme, design, compact, canUnlink, disabled, onOpen, onUnlink,
}: {
  theme: PluginTheme; design: TaskDialogLinkedDesign; compact: boolean; canUnlink: boolean; disabled: boolean;
  onOpen(): void; onUnlink(): void;
}) {
  const { colors } = theme;
  const label = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("boot.designLabel"));
  const badge = designBadgeForLinked(design);
  const versionText = design.activeBaseline
    ? t("designs.cardActiveBaseline", { version: design.activeBaseline })
    : design.workingVersion ? t("designs.cardWorkingVersion", { version: design.workingVersion }) : null;
  const stats = [
    design.artboardCount && design.artboardCount > 0 ? t("designs.cardArtboards", { count: design.artboardCount }) : null,
    versionText,
    design.openDecisions && design.openDecisions > 0 ? t("designs.cardDecisions", { count: design.openDecisions }) : null,
  ].filter((entry): entry is string => entry !== null);
  const badgeColor = badge && badge.tone !== "neutral" ? toneColor(theme, badge.tone, "text") : colors.foregroundMuted;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
      <View style={[{ flex: 1, minWidth: 0, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }, cardElevation(theme)]}>
        <Pressable accessibilityRole="button" accessibilityLabel={label} hitSlop={compact ? { top: 4, bottom: 4 } : undefined} onPress={onOpen}
          style={state => ({ width: "100%", gap: space.xs + 2, padding: space.md, minHeight: compact ? 48 : 44, backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : "transparent" })}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Icon name="Palette" size={iconSize.lg} color={toneColor(theme, "accent", "mark")} />
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{label}</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0 }}>
              <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>{t("designs.viewCanvas")}</Text>
              <Icon name="ArrowUpRight" size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
            </View>
          </View>
          {badge || stats.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
              {badge ? (
                <View style={{
                  flexShrink: 0, minHeight: 24, justifyContent: "center", paddingHorizontal: 8, borderRadius: radius.full, borderWidth: hairline,
                  borderColor: badge.tone === "neutral" ? colors.border : toneColor(theme, badge.tone, "line"),
                  backgroundColor: badge.tone === "neutral" ? colors.surface2 : toneColor(theme, badge.tone, "soft"),
                }}>
                  <Text style={{ ...NO_WRAP_LABEL, color: badgeColor, fontSize: fontSize.meta, fontWeight: "600", lineHeight: 16 }}>{badge.label}</Text>
                </View>
              ) : null}
              {stats.length > 0 ? <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{stats.join(t("ui.metaSeparator"))}</Text> : null}
            </View>
          ) : null}
        </Pressable>
      </View>
      {canUnlink ? <IconButton testID={`task-dialog-unlink-design-${design.slug}`} theme={theme} icon="Unlink" size="sm" compact={compact} label={t("vNext.unlinkDesign")} disabled={disabled} onPress={onUnlink} /> : null}
    </View>
  );
}

/** Thin floating modal shell backed by `OverlayModalShell` and the single unified task primitives (`d-unifysheet = unify-all`). */
export function TaskDialog(props: TaskDialogProps) {
  return props.rpc ? <TaskDialogBody {...props} callRpc={props.rpc} /> : <TaskDialogWithHostRpc {...props} />;
}

function TaskDialogWithHostRpc(props: TaskDialogProps) {
  const rContext = useRpc(readTaskContextRpc), rDash = useRpc(readDashboardRpc), write = useRpc(writeBoardRpc);
  const rTax = useRpc(readTaxonomyRpc), rProj = useRpc(projectsRpc), undoAuto = useRpc(undoTaskTransitionRpc);
  const rMedia = useRpc(readMediaRpc), uMedia = useRpc(uploadMediaRpc), uMediaPath = useRpc(uploadMediaPathRpc);
  const pEnv = useRpc(promptEnvironmentRpc), rLaunch = useRpc(launchOptionsRpc), lDesigns = useRpc(designLibraryListRpc);
  const uDesignMeta = useRpc(designLibraryUpdateMetaRpc), cBlank = useRpc(designLibraryCreateBlankRpc), sDesign = useRpc(designLibraryStartDesignRpc);
  const callRpc = useMemo<CallRpc>(
    () => createRpcDispatcher<CallRpc>([
      [readTaskContextRpc, rContext], [readDashboardRpc, rDash], [writeBoardRpc, write], [readTaxonomyRpc, rTax],
      [projectsRpc, rProj], [undoTaskTransitionRpc, undoAuto], [readMediaRpc, rMedia], [uploadMediaRpc, uMedia],
      [uploadMediaPathRpc, uMediaPath], [promptEnvironmentRpc, pEnv], [launchOptionsRpc, rLaunch], [designLibraryListRpc, lDesigns],
      [designLibraryUpdateMetaRpc, uDesignMeta], [designLibraryCreateBlankRpc, cBlank], [designLibraryStartDesignRpc, sDesign],
    ]),
    [rContext, rDash, write, rTax, rProj, undoAuto, rMedia, uMedia, uMediaPath, pEnv, rLaunch, lDesigns, uDesignMeta, cBlank, sDesign],
  );
  return <TaskDialogBody {...props} callRpc={callRpc} />;
}

function TaskDialogBody({
  theme, host, layout, itemId, initialEdit = false, currentAgentId, openScreen, openAgent, onTaskUpdated, onClose,
  onSelectTask, onOpenDesign, pools: propPools, repos: propRepos, allItems: propAllItems, renderEditor,
  wsLayout = null, workspaceProjectId: _workspaceProjectId, rpc, callRpc,
}: TaskDialogProps & { callRpc: CallRpc }) {
  useI18n({ full: true });
  const colors = theme.colors;
  const toast = useToast();
  const queryClient = usePluginQueryClient();
  const closeDialog = onClose ?? closeDesignDialog;
  const singleLayer = isSingleLayerModal(layout.compact);
  const hostId = resolveHostId(host);
  const mutationService = useMemo(() => getTaskMutationService(hostId, queryClient), [hostId, queryClient]);

  const [localItemId, setLocalItemId] = useState(itemId);
  useEffect(() => { setLocalItemId(itemId); }, [itemId]);
  const activeItemId = onSelectTask ? itemId : localItemId;
  const navigateToTask = (nextId: string) => {
    if (!nextId || nextId === activeItemId) return;
    if (onSelectTask) onSelectTask(nextId);
    else setLocalItemId(nextId);
  };

  const query = useQuery<TaskDialogContextData>({
    queryKey: queryKeys.taskContext(hostId, activeItemId),
    queryFn: async () => {
      try {
        const ctx = await callRpc(readTaskContextRpc, { itemId: activeItemId });
        const resolved = ctx.task ?? null;
        return {
          task: resolved, item: resolved, ancestors: ctx.ancestors ?? [], descendants: ctx.descendants ?? [],
          linkedSpaces: ctx.linkedSpaces ?? [], linkedDesigns: ctx.linkedDesigns ?? [], summaries: ctx.summaries ?? [], fromFallback: false,
        };
      } catch {
        // Fallback ONLY for legacy hosts / mock tests without `project-notes.task-context`.
        const dash = await callRpc(readDashboardRpc, {});
        const allItems = dash.unchanged ? [] : dash.boards.flatMap(b => b.items);
        const found = allItems.find(e => e.id === activeItemId) ?? null;
        const activePool = allItems.filter(e => e.deletedAt === null);
        const descIds = found ? collectDescendantIds(activePool, found.id) : new Set<string>();
        return {
          task: found, item: found, ancestors: found ? ancestorChain(allItems, found.id) : [],
          descendants: found ? activePool.filter(e => descIds.has(e.id)) : [],
          linkedSpaces: [], linkedDesigns: [], summaries: [], fromFallback: true,
        };
      }
    },
    staleTime: 5_000, refetchOnWindowFocus: false, retry: false,
  });

  const item = query.data ? ("task" in query.data ? (query.data.task ?? null) : (query.data.item ?? null)) : null;
  const trashed = Boolean(item && item.deletedAt !== null);
  const ancestors = query.data?.ancestors ?? [];
  const descendants = query.data?.descendants ?? [];
  const linkedSpaces = query.data?.linkedSpaces ?? [];
  const linkedDesigns = query.data?.linkedDesigns ?? [];
  const summaries = query.data?.summaries ?? [];
  const linkedDesignRefs = useMemo(() => linkedDesigns.map(d => `${d.key}/${d.slug}`), [linkedDesigns]);
  const designTitles = useMemo(() => buildDesignTitleMap(linkedDesigns), [linkedDesigns]);
  const activeSpaceCount = query.data?.fromFallback ? 1 : linkedSpaces.filter(sp => !sp.archived).length;
  const hasRunningAgent = linkedSpaces.some(sp => sp.agentStatus && ACTIVE_AGENT_STATUSES.has(sp.agentStatus));
  const activeLinkedSpace = useMemo(() => linkedSpaces.find(sp => !sp.archived && Boolean(sp.agentId)) ?? null, [linkedSpaces]);

  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(Boolean(initialEdit));
  const [editBusy, setEditBusy] = useState(false);
  const [confirmDone, setConfirmDone] = useState(false);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [addingSubtask, setAddingSubtask] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [imagePreview, setImagePreview] = useState<MediaImage | null>(null);
  const [editorNestedOpen, setEditorNestedOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [reparentOpen, setReparentOpen] = useState(false);
  const [linkDesignOpen, setLinkDesignOpen] = useState(false);
  const [newDesignOpen, setNewDesignOpen] = useState(false);
  const [unlinkingRef, setUnlinkingRef] = useState<string | null>(null);
  const [activityOpen, setActivityOpen] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => {
    setEditing(Boolean(initialEdit)); setEditBusy(false); setEditorNestedOpen(false); setAddingSubtask(false);
    setConfirmPurge(false); setMoveOpen(false); setReparentOpen(false); setLinkDesignOpen(false);
    setNewDesignOpen(false); setUnlinkingRef(null); setActivityOpen(false);
  }, [activeItemId, initialEdit]);
  useEffect(() => { setConfirmDone(false); setConfirmPurge(false); setActionError(null); setImagePreview(null); }, [activeItemId, item?.status]);

  const rawPoolId = item ? effectiveItemPoolId(item) : null;
  const spacePoolName = useMemo(() => (rawPoolId ? linkedSpaces.find(sp => sp.poolId === rawPoolId && sp.poolName)?.poolName ?? null : null), [rawPoolId, linkedSpaces]);
  const taxonomyQuery = useQuery({
    queryKey: queryKeys.taxonomy(hostId),
    enabled: propPools === undefined && (Boolean(rawPoolId && !spacePoolName) || editing || moveOpen),
    queryFn: () => callRpc(readTaxonomyRpc, {}).catch(() => ({ revision: 0, pools: [] as Pool[], filters: [] })),
    staleTime: 30_000, refetchOnWindowFocus: false, retry: false,
  });
  const projectsQuery = useQuery({
    queryKey: queryKeys.projects(hostId),
    enabled: propRepos === undefined && editing,
    queryFn: () => callRpc(projectsRpc, {}).catch(() => ({ projects: [] as BoardProject[] })),
    staleTime: 30_000, refetchOnWindowFocus: false, retry: false,
  });
  const reparentDashQuery = useQuery({
    queryKey: ["project-notes", "dialog-reparent-items", hostId],
    enabled: propAllItems === undefined && reparentOpen,
    queryFn: async () => {
      try {
        const res = await callRpc(readDashboardRpc, {});
        if (!res || ("unchanged" in res && res.unchanged)) return [] as BoardItem[];
        return (res.boards ?? []).flatMap(b => b?.items ?? []).filter((e): e is BoardItem => Boolean(e) && e.deletedAt === null);
      } catch { return [] as BoardItem[]; }
    },
    staleTime: 15_000, refetchOnWindowFocus: false, retry: false,
  });
  const reparentItems = useMemo<readonly BoardItem[]>(
    () => (propAllItems ? propAllItems.filter((e): e is BoardItem => Boolean(e) && e.deletedAt === null) : reparentDashQuery.data ?? []),
    [propAllItems, reparentDashQuery.data],
  );
  const effectivePools = propPools ?? taxonomyQuery.data?.pools ?? [];
  const effectiveRepos = useMemo(() => propRepos ?? repoOptionsOf(projectsQuery.data?.projects ?? []), [propRepos, projectsQuery.data?.projects]);
  const resolvedPoolName = useMemo(() => {
    if (!rawPoolId) return t("boot.chatFooterInbox");
    const matched = spacePoolName ?? effectivePools.find(p => p.id === rawPoolId)?.name ?? null;
    return resolvePoolDisplayName(rawPoolId, { poolName: matched, fallback: t("boot.chatFooterInbox") }) ?? t("boot.chatFooterInbox");
  }, [rawPoolId, spacePoolName, effectivePools]);

  const patchTaskContext = (targetId: string, updater: (cur: TaskDialogContextData) => TaskDialogContextData) => {
    queryClient.setQueryData<TaskDialogContextData>(queryKeys.taskContext(hostId, targetId), cur => (cur ? updater(cur) : cur));
  };
  const invalidateAncestorTaskContexts = (extraParentIds: readonly (string | null | undefined)[] = []) => {
    const ids = new Set<string>([item?.parentId, ...ancestors.map(a => a.id), ...extraParentIds].filter((id): id is string => Boolean(id)));
    ids.delete(activeItemId);
    for (const targetId of ids) void queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, targetId) });
  };
  const writeItemOp = (opts: {
    projectId: string; queueKey: string; operation: Parameters<typeof mutationService.writeBoard>[0]["operation"];
    requestPrefix?: string; requestId?: string;
    optimisticPatch?: { itemId: string; projectId: string; fields: Partial<NoteFields> };
    invalidate: { itemId: string; includeDashboard: boolean };
  }) => mutationService.writeBoard({
    queryClient, hostId, compactResponse: true, execute: writeBoardExecutorFromCallRpc(callRpc), ...opts,
  });

  const runBusyAction = async (allowTrashed: boolean, work: (current: BoardItem) => Promise<void>) => {
    if (!item || busy || (allowTrashed ? !trashed : trashed)) return;
    setBusy(true); setActionError(null);
    try { await work(item); }
    catch (failure) { if (mountedRef.current) setActionError(errorMessage(failure, t("board.operationFailed"))); }
    finally { if (mountedRef.current) setBusy(false); }
  };

  const change = (patch: Partial<NoteFields>) => runBusyAction(false, async cur => {
    const res = await writeItemOp({
      projectId: cur.projectId, queueKey: cur.id, requestPrefix: "dialog",
      operation: { type: "update", id: cur.id, expectedRevision: cur.revision, fields: patch },
      optimisticPatch: { itemId: cur.id, projectId: cur.projectId, fields: patch },
      invalidate: { itemId: cur.id, includeDashboard: false },
    });
    if (!mountedRef.current || !res) return;
    invalidateAncestorTaskContexts([patch.parentId]);
    onTaskUpdated?.(res.item ?? { ...cur, ...patch });
  });

  const handleUndoAutoTransition = () => runBusyAction(false, async cur => {
    const res = await callRpc(undoTaskTransitionRpc, { projectId: cur.projectId, itemId: cur.id });
    if (!mountedRef.current) return;
    const updated: BoardItem = { ...cur, status: res.restoredStatus, lastActor: "user", lastAutoTransition: null, revision: cur.revision + 1 };
    patchTaskContext(cur.id, prev => ({ ...prev, task: updated, item: updated }));
    void invalidateProjectNotesQueries(queryClient, hostId, { itemId: cur.id });
    invalidateAncestorTaskContexts();
    toast?.show?.(t("cockpit.undoAutoSuccess"), { variant: "success" });
    onTaskUpdated?.(updated);
  });

  const handleRestoreTrashed = () => runBusyAction(true, async cur => {
    const res = await writeItemOp({
      projectId: cur.projectId, queueKey: cur.id, requestPrefix: "dialog-restore",
      operation: { type: "restore", id: cur.id, expectedRevision: cur.revision },
      invalidate: { itemId: cur.id, includeDashboard: true },
    });
    if (!mountedRef.current || !res) return;
    const restored: BoardItem = res.item ?? { ...cur, deletedAt: null, revision: cur.revision + 1 };
    patchTaskContext(cur.id, prev => ({ ...prev, task: restored, item: restored }));
    void invalidateProjectNotesQueries(queryClient, hostId, { itemId: cur.id });
    invalidateAncestorTaskContexts();
    toast?.show?.(t("board.restoredKind", { kind: t("board.taskNoun") }), { variant: "success" });
    onTaskUpdated?.(restored);
  });

  const handlePurgeTrashed = () => runBusyAction(true, async cur => {
    await writeItemOp({
      projectId: cur.projectId, queueKey: cur.id, requestPrefix: "dialog-purge",
      operation: { type: "purge", id: cur.id, expectedRevision: cur.revision },
      invalidate: { itemId: cur.id, includeDashboard: true },
    });
    if (!mountedRef.current) return;
    void invalidateProjectNotesQueries(queryClient, hostId, { itemId: cur.id });
    invalidateAncestorTaskContexts();
    toast?.show?.(t("board.deleted"), { variant: "success" });
    closeDialog();
  });

  const handleToggleSubtaskStatus = async (subtask: BoardItem, nextStatus: TaskStatus) => {
    if (!item || busy || trashed) return;
    const nowIso = new Date().toISOString();
    const optimistic: BoardItem = { ...subtask, status: nextStatus, completedAt: nextStatus === "done" ? nowIso : null, updatedAt: nowIso };
    const replaceSub = (next: BoardItem) => patchTaskContext(activeItemId, prev => ({
      ...prev, descendants: (prev.descendants ?? []).map(e => (e.id === subtask.id ? next : e)),
    }));
    replaceSub(optimistic); setActionError(null);
    try {
      const res = await writeItemOp({
        projectId: subtask.projectId, queueKey: subtask.id, requestPrefix: "dialog-subtask",
        operation: { type: "update", id: subtask.id, expectedRevision: subtask.revision, fields: { status: nextStatus } },
        optimisticPatch: { itemId: subtask.id, projectId: subtask.projectId, fields: { status: nextStatus } },
        invalidate: { itemId: subtask.id, includeDashboard: true },
      });
      if (!mountedRef.current || !res) return;
      replaceSub(res.item ?? { ...optimistic, revision: subtask.revision + 1 });
      void invalidateProjectNotesQueries(queryClient, hostId, { itemId: activeItemId });
      invalidateAncestorTaskContexts();
    } catch (failure) {
      replaceSub(subtask);
      if (mountedRef.current) setActionError(errorMessage(failure, t("board.operationFailed")));
    }
  };

  const handleQuickCreateSubtask = async (title: string) => {
    if (!item || trashed) return;
    const nowIso = new Date().toISOString();
    const fields = createSubtaskFields(item, title);
    const created = await writeItemOp({
      projectId: item.projectId, queueKey: item.projectId, requestId: nextMutationRequestId("dialog-add-subtask"),
      operation: { type: "create", fields }, invalidate: { itemId: item.id, includeDashboard: true },
    });
    if (!mountedRef.current || !created) return;
    const createdItem: BoardItem = created.item ?? {
      id: created.itemId, projectId: item.projectId, kind: "task", title, body: "", status: "todo", priority: "normal",
      pinned: false, parentId: item.id, poolId: fields.poolId ?? null, repoId: fields.repoId ?? null,
      workType: "requirement", completedAt: null, revision: 1, createdAt: nowIso, updatedAt: nowIso, deletedAt: null,
    };
    patchTaskContext(activeItemId, prev => ({
      ...prev, descendants: [createdItem, ...(prev.descendants ?? []).filter(e => e.id !== createdItem.id)],
    }));
    void invalidateProjectNotesQueries(queryClient, hostId, { itemId: activeItemId });
    invalidateAncestorTaskContexts();
    toast?.show?.(t("cockpit.taskCreated"), { variant: "success" });
  };

  const onPressStatus = (status: Status) => {
    if (!item || busy || trashed || status === item.status) return;
    if (status === "done" && shouldConfirmMarkDone({ activeSpaceCount, hasRunningAgent })) { setConfirmDone(true); return; }
    setConfirmDone(false);
    void change(item.kind === "idea" && status !== "inbox" ? { kind: "task", status, workType: item.workType ?? "requirement" } : { status });
  };

  const handleUnlinkDesign = async (design: TaskDialogLinkedDesign) => {
    if (!item || trashed || unlinkingRef) return;
    setUnlinkingRef(`${design.key}/${design.slug}`); setActionError(null);
    try {
      await unlinkDesignFromTask({ callRpc, queryClient, hostId, taskId: item.id, design: { key: design.key, slug: design.slug } });
      if (!mountedRef.current) return;
      patchTaskContext(activeItemId, prev => ({ ...prev, linkedDesigns: prev.linkedDesigns.filter(d => !(d.key === design.key && d.slug === design.slug)) }));
      toast?.show?.(t("vNext.linkDesignSaved"), { variant: "success" });
    } catch (failure) {
      if (mountedRef.current) setActionError(errorMessage(failure, t("board.operationFailed")));
    } finally { if (mountedRef.current) setUnlinkingRef(null); }
  };

  const handleStartAiDesign = async (brief: string) => {
    if (!item || trashed) return;
    const result = await callRpc(designLibraryStartDesignRpc, { brief, poolId: rawPoolId, noteId: item.id });
    if (!mountedRef.current) return;
    await invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id, includeDesigns: true, includeTaskContext: true, includeSpaceInbox: true, includeDashboard: false });
    toast?.show?.(t(`designGallery.${"startedToast"}`), { variant: "success" });
    if (result.agentId && openAgent) { closeDialog(); openAgent(result.agentId); }
  };

  const editModalTitle = t(`peek.${"editTaskTitle"}`);
  const isWorkNode = Boolean(item && (item.kind === "task" || item.kind === "idea"));
  const canCreateDesign = Boolean(item && item.kind === "task" && !trashed);
  const canMovePool = Boolean(item && !trashed && isWorkNode && (effectivePools.length > 0 || rawPoolId !== null));
  const currentParent = ancestors.length > 0 ? ancestors[ancestors.length - 1]! : null;
  const dialogTitle = editing ? editModalTitle
    : trashed ? t("board.trashDetail", { kind: t("board.taskNoun") })
    : (singleLayer && item ? sanitizeDisplayTitle(item.title) : null) ?? (ancestors.length > 0 ? t("detail.subtaskTitle") : t("board.detail", { kind: t("board.taskNoun") }));

  const handleInlineSaved = (updated: BoardItem) => {
    const previousParentId = item?.parentId ?? null;
    patchTaskContext(item!.id, prev => ({ ...prev, task: updated, item: updated }));
    invalidateAncestorTaskContexts([previousParentId, updated.parentId]);
    onTaskUpdated?.(updated); setEditorNestedOpen(false); setEditing(false);
  };

  const headerActions = !editing && (item || openScreen) ? (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xxs }}>
      {item && !trashed && isWorkNode && ancestors.length === 0 ? (
        <IconButton testID="task-dialog-set-parent" theme={theme} icon="CornerDownRight" size="sm" compact={singleLayer} label={changeParentLabel()} disabled={busy} onPress={() => setReparentOpen(true)} />
      ) : null}
      {item && !trashed ? (
        <IconButton testID="task-dialog-edit" theme={theme} icon="Pencil" size="sm" compact={singleLayer} label={editModalTitle} disabled={busy} onPress={() => { setImagePreview(null); setEditing(true); }} />
      ) : null}
      {openScreen ? (
        <Button theme={theme} label={t("boot.openNotes")} accessibilityLabel={t("boot.backToNotesLabel")} icon="ArrowUpRight" size="sm" variant="ghost" compact={singleLayer}
          onPress={() => { closeDialog(); openScreen({ screenId: "notes", params: { itemId: activeItemId } }); }} />
      ) : null}
    </View>
  ) : undefined;

  return (
    <OverlayModalShell
      theme={theme} size="md" layer="MODAL" compact={singleLayer} scroll={!editing} open onClose={closeDialog}
      disabled={imagePreview !== null || moveOpen || reparentOpen || linkDesignOpen || newDesignOpen || (editing && (editBusy || busy || editorNestedOpen))}
      icon="ListTodo" title={dialogTitle} headerActions={headerActions}
    >
      {query.isPending ? (
        <View testID="task-dialog-loading" style={{ paddingVertical: space.sm }}><Skeleton theme={theme} rows={3} /></View>
      ) : !item ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body }}>{t("board.readFailed")}</Text>
      ) : editing && !trashed ? (
        renderEditor ? renderEditor({
          item, ancestors, pools: effectivePools.length ? effectivePools : undefined, hostId, compact: singleLayer, callRpc,
          onBusyChange: setEditBusy, onNestedOpenChange: setEditorNestedOpen,
          onCancel: () => { setEditorNestedOpen(false); setEditing(false); }, onSaved: handleInlineSaved,
        }) : (
          <UnifiedTaskInlineEditor
            theme={theme} hostId={hostId} compact={singleLayer} item={item} ancestors={ancestors}
            pools={effectivePools} repos={effectiveRepos} allItems={propAllItems} callRpc={callRpc} rpc={rpc}
            submitTestID="task-dialog-edit-save" onBusyChange={setEditBusy} onNestedOpenChange={setEditorNestedOpen}
            onCancel={() => { setEditorNestedOpen(false); setEditing(false); }} onSaved={handleInlineSaved}
          />
        )
      ) : (
        <View {...dcProps("unified-task-sheet")} style={{ gap: space.md }}>
          {/* 1. Header & Actions */}
          <UnifiedTaskHeader
            theme={theme} item={item} ancestors={ancestors.map(a => ({ id: a.id, title: a.title, status: a.status }))}
            projectLabel={resolvedPoolName} parentTitle={currentParent?.title ?? null} compact={singleLayer} busy={busy}
            canMove={canMovePool} metaTestID="task-dialog-meta" bordered showTrashedBanner={trashed}
            onSelectAncestor={navigateToTask} onChangeStatus={!trashed ? onPressStatus : undefined}
            onOpenMove={canMovePool ? () => setMoveOpen(true) : undefined}
            onOpenReparent={!trashed && isWorkNode ? () => setReparentOpen(true) : undefined}
            onUndoAutoTransition={!trashed ? () => { void handleUndoAutoTransition(); } : undefined}
          />

          {actionError ? <Banner theme={theme} tone="danger" message={actionError} onDismiss={() => setActionError(null)} /> : null}

          {confirmDone && !trashed ? (
            <View testID="task-dialog-confirm-done" style={{ gap: space.sm }}>
              <Banner theme={theme} tone="warning" message={t("board.confirmDoneWarning", { title: item.title })} />
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
                <Button theme={theme} label={t("board.cancel")} size="sm" compact={singleLayer} disabled={busy} onPress={() => setConfirmDone(false)} testID="confirm-done-cancel" />
                <Button theme={theme} label={t("board.confirmDoneAction")} icon="Check" size="sm" compact={singleLayer} tone="warning" variant="secondary" busy={busy}
                  onPress={() => { setConfirmDone(false); void change({ status: "done" }); }} testID="confirm-done-submit" />
              </View>
            </View>
          ) : null}

          {/* 2. Task Description */}
          <View {...dcProps("section-body")}>
            <TaskBodySection theme={theme} body={item.body} hostId={hostId} rpc={rpc} compact={singleLayer} busy={busy} trashed={trashed}
              hasMarkdown={hasHostMarkdown()} testID="task-dialog-body" emptyTestID="task-dialog-empty-body-btn"
              onOpenImage={setImagePreview} onEditBody={() => setEditing(true)} />
          </View>

          {/* 3. Subtasks Tree */}
          <TaskSubtasksSection
            theme={theme} parentId={item.id} descendants={descendants} compact={singleLayer} busy={busy} readOnly={trashed}
            addingOpen={addingSubtask} onAddingOpenChange={setAddingSubtask} compactEmpty
            onSelectSubtask={sub => navigateToTask(sub.id)}
            onToggleStatus={!trashed ? (sub, nextStatus) => { void handleToggleSubtaskStatus(sub, nextStatus); } : undefined}
            onQuickCreateSubtask={!trashed ? handleQuickCreateSubtask : undefined}
          />

          {/* 4. Linked Designs */}
          {canCreateDesign || linkedDesigns.length > 0 ? (
            <TaskLinkedDesignsSection
              theme={theme} count={linkedDesigns.length} compact={singleLayer} busy={busy} canManage={canCreateDesign}
              sectionTestID="task-dialog-designs" linkTestID="task-dialog-link-design-btn" newTestID="task-dialog-new-design-btn" gap={space.xs + 2}
              onLinkExisting={() => setLinkDesignOpen(true)} onNewDesign={() => setNewDesignOpen(true)}
            >
              {linkedDesigns.length > 0 ? (
                <View style={{ gap: space.xs + 2 }}>
                  {linkedDesigns.map(design => {
                    const ref = `${design.key}/${design.slug}`;
                    return (
                      <TaskDialogDesignRow
                        key={ref} theme={theme} design={design} compact={singleLayer} canUnlink={canCreateDesign} disabled={busy || unlinkingRef === ref}
                        onOpen={() => { if (onOpenDesign) onOpenDesign(design); else openDesignDialog(item.id, currentAgentId ?? undefined, { slug: design.slug, key: design.key }); }}
                        onUnlink={() => { void handleUnlinkDesign(design); }}
                      />
                    );
                  })}
                </View>
              ) : null}
            </TaskLinkedDesignsSection>
          ) : null}

          {/* 5. AI Session Summary Stream */}
          {hasTaskSnapshotContent(item.snapshot, item.autoSummary, undefined, summaries) ? (
            <View testID="task-dialog-snapshot">
              <TaskSnapshotCard
                snapshot={item.snapshot} autoSummary={item.autoSummary} summaries={summaries} designTitles={designTitles}
                theme={theme} compact={singleLayer}
                onOpenCommit={sha => openTaskCommitDiff(sha, { wsLayout, toast, copiedMessage: short => `${t("board.copied")} ${short}` })}
              />
            </View>
          ) : null}

          {/* L2 Folded Activity: Linked Sessions */}
          {linkedSpaces.length > 0 ? (
            <TaskActivityFoldFrame
              theme={theme} open={activityOpen} compact={singleLayer} summary={t("vNext.activityFoldSummary", { sessions: linkedSpaces.length })}
              foldTestID="task-dialog-activity-fold" toggleTestID="task-dialog-activity-fold-toggle" bodyTestID="task-dialog-activity-fold-body"
              bodyPadding={space.sm + 2} bodyGap={space.xs + 2} onToggle={() => setActivityOpen(v => !v)}
              headerRight={activeLinkedSpace?.agentId && openAgent ? (
                <Button testID="task-dialog-open-active-session" theme={theme} size="sm" compact={singleLayer} variant="secondary" tone="info" icon="ArrowUpRight"
                  label={t("detailUi.openSession")} onPress={() => { closeDialog(); openAgent(activeLinkedSpace.agentId!); }} />
              ) : undefined}
            >
              {linkedSpaces.map((sp, idx) => {
                const spaceTitle = sanitizeDisplayTitle(sp.title, { allowPlaceholder: true }) ?? t("launchStatus.sessionFallback");
                const isActive = isSpaceRunning(sp);
                const statusBadgeLabel = sp.archived ? t("launchStatus.sessionArchived") : isActive ? t("launchStatus.sessionRunning") : t("launchStatus.sessionWaiting");
                return (
                  <View key={sp.workspaceId ?? `${idx}-${spaceTitle}`} style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.sm + 2, paddingVertical: space.xs + 3, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                    <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{spaceTitle}</Text>
                    <Badge theme={theme} label={statusBadgeLabel} tone={isActive ? "info" : "neutral"} />
                    {sp.agentId && openAgent && !sp.archived ? (
                      <Button theme={theme} size="sm" compact={singleLayer} variant="ghost" icon="ArrowUpRight" label={t("detailUi.openSession")}
                        onPress={() => { closeDialog(); openAgent(sp.agentId!); }} />
                    ) : null}
                  </View>
                );
              })}
            </TaskActivityFoldFrame>
          ) : null}

          {trashed ? (
            <View testID="task-dialog-trash-actions" style={{ gap: space.sm, paddingTop: space.md, borderTopWidth: hairline, borderTopColor: colors.border }}>
              {confirmPurge ? (
                <View testID="task-dialog-confirm-purge" style={{ gap: space.sm }}>
                  <Banner theme={theme} tone="danger" message={t("board.purgeWarning", { title: item.title })} />
                  <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
                    <Button theme={theme} size="sm" compact={singleLayer} label={t("board.cancel")} disabled={busy} onPress={() => setConfirmPurge(false)} />
                    <Button testID="confirm-purge-submit" theme={theme} size="sm" compact={singleLayer} variant="danger" icon="Trash2" label={t("board.confirmPurge")} busy={busy} onPress={() => { void handlePurgeTrashed(); }} />
                  </View>
                </View>
              ) : (
                <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm }}>
                  <Button testID="task-dialog-purge" theme={theme} size="sm" compact={singleLayer} variant="danger" icon="Trash2" label={t("detail.purge")} disabled={busy} onPress={() => setConfirmPurge(true)} />
                  <Button testID="task-dialog-restore" theme={theme} size="sm" compact={singleLayer} variant="primary" icon="RotateCcw" label={t("detail.restore")} busy={busy} onPress={() => { void handleRestoreTrashed(); }} />
                </View>
              )}
            </View>
          ) : null}

          <TaskMovePoolModal theme={theme} open={moveOpen && canMovePool} compact={singleLayer} currentPoolId={rawPoolId} pools={effectivePools} unassignedTestID="task-dialog-move-unassigned" onClose={() => setMoveOpen(false)} onSelectPool={poolId => { void change({ poolId }); }} />
          <ReparentPicker itemId={item.id} currentParentId={item.parentId ?? null} items={reparentItems} pools={effectivePools} theme={theme} open={reparentOpen} compact={singleLayer} busy={busy}
            onClose={() => setReparentOpen(false)} onSelectParent={nextParentId => { setReparentOpen(false); void change({ parentId: nextParentId }); }} />
          <DesignLinkPickerModal theme={theme} hostId={hostId} taskId={item.id} open={linkDesignOpen && canCreateDesign} compact={singleLayer} initialLinkedRefs={linkedDesignRefs} callRpc={callRpc} onClose={() => setLinkDesignOpen(false)} />
          <TaskNewDesignModal theme={theme} hostId={hostId} item={item} poolId={rawPoolId} open={newDesignOpen && canCreateDesign} compact={singleLayer} defaultMode="manual" callRpc={callRpc}
            onSubmitAiBrief={handleStartAiDesign}
            onCreatedBlank={created => {
              if (onOpenDesign) onOpenDesign({ key: created.key, slug: created.slug, title: created.title });
              else openDesignDialog(item.id, currentAgentId ?? undefined, { slug: created.slug, key: created.key });
            }}
            onClose={() => setNewDesignOpen(false)} />
          <TaskImagePreviewModal theme={theme} image={imagePreview} compact={singleLayer} onClose={() => setImagePreview(null)} />
        </View>
      )}
    </OverlayModalShell>
  );
}
