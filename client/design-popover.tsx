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
import { designLibraryListRpc, designLibraryUpdateMetaRpc } from "../shared/report-rpc";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { getClientChunk } from "../shared/ui-chunk";
import { INBOX_PROJECT_ID, projectsRpc, readDashboardRpc, readMediaRpc, readTaskContextRpc, uploadMediaPathRpc, uploadMediaRpc, writeBoardRpc, type BoardItem, type BoardProject, type NoteFields, type TaskStatus } from "../shared/board";
import { promptEnvironmentRpc } from "../shared/enhance";
import { launchOptionsRpc, NO_REPO_ID } from "../shared/launch";
import { undoTaskTransitionRpc } from "../shared/reconcile";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { basename, fileReferences, type FileReference } from "../shared/files";
import { ancestorChain, collectDescendantIds } from "../shared/tree";
import { repoOptionsOf } from "./board-selectors";
import { FilePreviewDialog, NoteFiles } from "./files";
import { MediaPicture, NoteBody, type MediaImage } from "./media";
import { DesignCanvasView } from "./design-canvas-view";
import { OverlayModalShell } from "./design-modal-shell";
import {
  closeDesignDialog,
  closeOwnerDialog,
  hasSpaceDialogHost,
  openDesignDialog,
  openLatestDesignDialog,
  openTaskDialog,
  registerSpaceDialogHost,
  useSpaceDialog,
  type DialogHostRegistration,
  type DialogRequest,
  type DialogTarget,
  type OpenDesignDialogTarget,
} from "./design-popover-bus";
import type { CallRpc } from "./canvas/types";
import { useI18n } from "./i18n-client";
import { AdaptiveModal, Banner, Button, IconButton, NO_WRAP_LABEL, Skeleton, Spacer, TextField, cardElevation, control, dcProps, errorMessage, fontSize, hairline, hoverable, iconSize, radius, space, toneColor, type Tone } from "./kit";
import { getTaskMutationService, nextMutationRequestId, writeBoardExecutorFromCallRpc } from "./mutations/task-mutation-service";
import { isSingleLayerModal } from "./platform/capabilities";
import { TaskSnapshotCard, hasTaskSnapshotContent } from "./primitives/task-snapshot-card";
import { TaskSubtasksSection } from "./primitives/task-subtasks-section";
import { UnifiedTaskHeader } from "./primitives/unified-task-header";
import { UnifiedTaskInlineEditor } from "./primitives/unified-task-editor";
import { type Status } from "./primitives/task-status";
import { invalidateProjectNotesQueries, queryKeys, usePluginQueryClient } from "./queries/keys";
import { createRpcDispatcher, openTaskAuthorityRef, openTaskCommitDiff, resolveHostId } from "./primitives/host-bridge";
import { shouldConfirmMarkDone } from "./queries/use-task-mutations";
import { readableBody } from "./readable-body";

function hasHostMarkdown(): boolean {
  try {
    const candidate = (PaseoUi as { Markdown?: unknown }).Markdown;
    return typeof candidate === "function" || (typeof candidate === "object" && candidate !== null);
  } catch {
    return false;
  }
}

addDefaults({ kitLazy });

export {
  closeDesignDialog,
  closeOwnerDialog,
  hasSpaceDialogHost,
  openDesignDialog,
  openLatestDesignDialog,
  openTaskDialog,
  registerSpaceDialogHost,
  useSpaceDialog,
};
export type { DialogHostRegistration, DialogRequest, DialogTarget, OpenDesignDialogTarget };

type DesignPopoverProps = PluginHostProps & {
  itemId?: string;
  /** Optional target design slug to focus immediately when a task/Space owns multiple designs. */
  slug?: string;
  /** Optional target design directory key paired with `slug` when disambiguating referenced designs. */
  designKey?: string;
  /** `latest` picks the newest design owned by this Space or its bound task; `design` stays strictly task-anchored. Neither crosses Spaces. */
  mode?: "design" | "latest";
  workspaceId?: string;
  /** The conversation currently open in front of the design dialog; takes precedence over a stale library agentId. */
  currentAgentId?: string | null;
  close(): void;
  /** Close handler for the mobile viewer toolbar X when the dialog has no header of its own. */
  onClose?: () => void;
  openScreen?(input: PluginOpenScreenInput): void;
  openAgent?(agentId: string): void;
  fill?: boolean;
  fullscreen?: boolean;
  onToggleFullscreen?(): void;
  /** Notifies the hosting modal shell when an inner rename modal is open so Esc/backdrop pause. */
  onRenameOpenChange?(open: boolean): void;
  /** RPC caller supplied by surfaces outside a contributed plugin surface (e.g. the chat footer). */
  rpc?: CallRpc;
};

/** Shows this task's own design in place, large and without leaving the Space. */
export function DesignPopover(props: DesignPopoverProps) {
  if (props.rpc) return <DesignPopoverBody {...props} callRpc={props.rpc} />;
  return <DesignPopoverWithHostRpc {...props} />;
}

function DesignPopoverWithHostRpc(props: DesignPopoverProps) {
  const load = useRpc(designLibraryListRpc);
  const loadChunk = useRpc(getClientChunk);
  const updateMeta = useRpc(designLibraryUpdateMetaRpc);
  const callRpc = useMemo<CallRpc>(
    () => createRpcDispatcher<CallRpc>([
      [designLibraryListRpc, load],
      [getClientChunk, loadChunk],
      [designLibraryUpdateMetaRpc, updateMeta],
    ]),
    [load, loadChunk, updateMeta],
  );
  return <DesignPopoverBody {...props} callRpc={callRpc} />;
}

function DesignPopoverBody({ theme, host, layout, itemId, slug, designKey, mode = "design", workspaceId, currentAgentId, close, openScreen, openAgent, fill = false, fullscreen = false, onToggleFullscreen, onRenameOpenChange, onClose, callRpc, rpc }: DesignPopoverProps & { callRpc: CallRpc }) {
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
    ...(workspaceId && (mode === "latest" || !itemId)
      ? { workspaceId, ...(isExplicitTarget ? {} : { onlyWorkspace: true }) }
      : {}),
    ...(!isExplicitTarget && itemId ? { itemId } : {}),
  }), [mode, workspaceId, itemId, isExplicitTarget]);
  useEffect(() => {
    const registry = (globalThis as unknown as {
      __paseoDesignCanvasSlotsV1?: { prefetch?: (compact: boolean | undefined, rpc: CallRpc) => void };
    }).__paseoDesignCanvasSlotsV1;
    registry?.prefetch?.(singleLayer, callRpc);
  }, [singleLayer, callRpc]);
  const query = useQuery({
    queryKey: queryKeys.designLibrary(
      hostId,
      `${mode}:${workspaceId ?? ""}:${itemId ?? ""}:${isExplicitTarget ? "explicit" : "scoped"}`,
    ),
    queryFn: () => callRpc(designLibraryListRpc, listInput),
    staleTime: 10_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const [pickedSlug, setPickedSlug] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ design: DesignLibraryEntryView; title: string } | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  useEffect(() => {
    setPickedSlug(null);
    setPicking(false);
    setRenameTarget(null);
    setRenameError(null);
  }, [itemId, workspaceId, slug, designKey]);
  useEffect(() => {
    onRenameOpenChange?.(renameTarget !== null);
    return () => { onRenameOpenChange?.(false); };
  }, [renameTarget, onRenameOpenChange]);
  const all = query.data?.designs ?? [];
  const workspaceDesignKey = query.data?.workspaceDesignKey ?? null;
  const designOnly = all.filter(design => design.kind !== "report" && design.key !== "reports")
    .sort((a, b) => (b.updatedAt ?? b.createdAt ?? "").localeCompare(a.updatedAt ?? a.createdAt ?? ""));
  const matchesTask = (design: (typeof designOnly)[number]) =>
    Boolean(itemId) && (design.noteId === itemId || Boolean(design.taskIds?.includes(itemId!)) || design.key === itemId || design.key === `note-${itemId}`);
  const matchesSpace = (design: (typeof designOnly)[number]) =>
    (Boolean(workspaceId) && (design.workspaceId === workspaceId || Boolean(design.workspaceIds?.includes(workspaceId!))))
    || (Boolean(workspaceDesignKey) && design.key === workspaceDesignKey);
  const linked = mode === "latest"
    ? designOnly.filter(design => matchesTask(design) || matchesSpace(design))
    : designOnly.filter(matchesTask);
  const explicitMatch = targetSlug
    ? (targetKey
        ? (linked.find(design => design.key === targetKey && design.slug === targetSlug)
          ?? designOnly.find(design => design.key === targetKey && design.slug === targetSlug))
        : (linked.find(design => design.slug === targetSlug)
          ?? designOnly.find(design => design.slug === targetSlug)))
    : (targetKey
        ? (linked.find(design => design.key === targetKey)
          ?? designOnly.find(design => design.key === targetKey))
        : null);
  const syntheticMatch: DesignLibraryEntryView | null = !explicitMatch && targetKey && targetSlug
    ? {
        key: targetKey,
        slug: targetSlug,
        title: targetSlug,
        commit: "",
        createdAt: "",
        updatedAt: "",
        archived: false,
        artboards: [],
        artboardRefs: [],
        live: true,
      }
    : null;
  const resolvedExplicit = explicitMatch ?? syntheticMatch;
  const selectableDesigns = resolvedExplicit && !linked.some(design => design.key === resolvedExplicit.key && design.slug === resolvedExplicit.slug)
    ? [resolvedExplicit, ...linked]
    : linked;
  const matched = resolvedExplicit
    ?? (mode === "latest"
      ? designOnly.find(matchesTask) ?? designOnly.find(matchesSpace)
      : linked[0]);
  const picked = pickedSlug ? selectableDesigns.find(design => `${design.key}/${design.slug}` === pickedSlug) ?? null : null;
  const entry = picked ?? matched ?? null;
  const colors = theme.colors;
  const frame = fill ? { flex: 1, minHeight: 0 } : { height: Math.min(layout.compact ? 420 : 520, 560), flexShrink: 0 };
  const closeDialog = onClose ?? close;

  // Always render a safe dismissible bar for loading/error/empty/picker views — especially on singleLayer where the outer modal shell is bare.
  const renderSafeBar = (options?: { title?: string; onBack?: () => void }) => (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        minHeight: 44,
        paddingHorizontal: space.md,
        borderBottomWidth: hairline,
        borderBottomColor: colors.border,
        backgroundColor: colors.surface0,
      }}
    >
      {options?.onBack ? (
        <IconButton
          theme={theme}
          icon="ArrowLeft"
          compact={singleLayer}
          size="sm"
          label={t("designLibrary.close")}
          onPress={options.onBack}
        />
      ) : null}
      {options?.title ? (
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
          {options.title}
        </Text>
      ) : (
        <Spacer />
      )}
      {!singleLayer && onToggleFullscreen ? (
        <IconButton
          theme={theme}
          icon={fullscreen ? "Minimize2" : "Maximize2"}
          size="sm"
          label={fullscreen ? t("spacePanelUi.exitFullscreen") : t("spacePanelUi.fullscreen")}
          onPress={onToggleFullscreen}
        />
      ) : null}
      <IconButton
        theme={theme}
        icon="X"
        compact={singleLayer}
        size="sm"
        label={t("spacePanelUi.close")}
        onPress={closeDialog}
      />
    </View>
  );

  if (query.isPending) {
    return (
      <View style={[frame, { flex: 1 }]}>
        {renderSafeBar()}
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={colors.foregroundMuted} />
        </View>
      </View>
    );
  }
  if (query.isError) {
    return (
      <View style={[frame, { flex: 1 }]}>
        {renderSafeBar()}
        <View style={{ padding: space.md, gap: space.sm }}>
          <Banner
            theme={theme}
            tone="danger"
            message={t("designLibrary.loadFailed", { message: errorMessage(query.error) })}
            action={{ label: kitT("kitLazy.retry"), onPress: () => { void query.refetch(); } }}
          />
        </View>
      </View>
    );
  }
  if (!entry) {
    return (
      <View style={[frame, { flex: 1 }]}>
        {renderSafeBar()}
        <View style={{ padding: space.lg, gap: space.md, alignItems: "flex-start" }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>
            {t(mode === "latest" && !itemId ? "designLibrary.noSpaceDesignTitle" : "designLibrary.noTaskDesignTitle")}
          </Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>
            {t(mode === "latest" && !itemId ? "designLibrary.noSpaceDesignBody" : "designLibrary.noTaskDesignBody")}
          </Text>
          {openScreen ? (
            <Button
              theme={theme}
              compact={singleLayer}
              label={t("designLibrary.openLibrary")}
              icon="Library"
              size="sm"
              onPress={() => {
                closeDialog();
                openScreen({ screenId: "notes", params: mode === "latest" ? { view: "design" } : { view: "design", itemId: itemId ?? "" } });
              }}
            />
          ) : null}
        </View>
      </View>
    );
  }
  const canSwitch = selectableDesigns.length > 1;
  if (picking) {
    return (
      <View style={frame}>
        {renderSafeBar({ title: t("designLibrary.switchDesign"), onBack: () => setPicking(false) })}
        <ScrollView contentContainerStyle={{ padding: space.md, gap: space.xs }}>
          {selectableDesigns.map(design => {
            const id = `${design.key}/${design.slug}`;
            const active = entry !== null && id === `${entry.key}/${entry.slug}`;
            const title = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("boot.designLabel"));
            const subtitleLabel = sanitizeDisplayTitle(design.folderTitle) ?? (isRawInternalId(design.key) ? null : design.key);
            return (
              <Pressable
                key={id}
                accessibilityRole="button"
                accessibilityLabel={title}
                onPress={() => { setPickedSlug(id); setPicking(false); }}
                hitSlop={singleLayer ? { top: 4, bottom: 4 } : undefined}
                style={state => {
                  const { pressed, hovered } = hoverable(state);
                  return {
                    minHeight: singleLayer ? control.compactMd : control.md,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.sm,
                    paddingHorizontal: space.md,
                    paddingVertical: space.sm,
                    borderRadius: radius.md,
                    borderWidth: hairline,
                    borderColor: active ? colors.accent : colors.border,
                    backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
                  };
                }}
              >
                <Icon name="Palette" size={iconSize.lg} color={toneColor(theme, "accent", "mark")} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{title}</Text>
                  {subtitleLabel ? (
                    <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                      {subtitleLabel}
                      {design.artboardRefs?.length ? ` · ${design.artboardRefs.length}` : ""}
                    </Text>
                  ) : null}
                </View>
                {active ? <Icon name="Check" size={iconSize.lg} color={toneColor(theme, "accent", "mark")} /> : null}
              </Pressable>
            );
          })}
        </ScrollView>
      </View>
    );
  }
  const switchLabel = t("designLibrary.switchDesign");
  const entryTitle = sanitizeDesignLabel({ title: entry.title, slug: entry.slug, key: entry.key }, t("boot.designLabel"));
  const renameTitleLabel = t(`designLibrary.${"renameDesign"}`);
  const handleSaveRename = async () => {
    if (!renameTarget || renameBusy) return;
    const next = renameTarget.title.trim();
    if (!next) { setRenameError(t(`designLibrary.${"nameRequired"}`)); return; }
    setRenameBusy(true);
    setRenameError(null);
    try {
      await callRpc(designLibraryUpdateMetaRpc, { key: renameTarget.design.key, slug: renameTarget.design.slug, title: next });
      const resolvedHostId = hostId || "default";
      await Promise.all(["designs", "design", "canvas-design", "space-inbox"].map(scope =>
        queryClient.invalidateQueries({ queryKey: ["project-notes", scope, resolvedHostId] }),
      ));
      toast?.show?.(t(`designLibrary.${"renamed"}`), { variant: "success" });
      setRenameTarget(null);
    } catch (failure) {
      setRenameError(errorMessage(failure, t(`designLibrary.${"renameFailed"}`)));
    } finally {
      setRenameBusy(false);
    }
  };
  return (
    <View style={frame}>
      {!singleLayer && canSwitch ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", paddingHorizontal: space.sm + 2, minHeight: 36, borderBottomWidth: hairline, borderBottomColor: colors.border, backgroundColor: colors.surface0 }}>
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            tone="accent"
            icon="ChevronDown"
            label={switchLabel}
            onPress={() => setPicking(true)}
          />
        </View>
      ) : null}
      <View style={{ flex: 1, minHeight: 0 }}>
        <DesignCanvasView
          theme={theme}
          hostId={hostId}
          entry={entry}
          currentAgentId={currentAgentId}
          openAgent={openAgent}
          onEscape={closeDialog}
          compact={singleLayer}
          onClose={closeDialog}
          dialog={fill}
          fullscreen={fullscreen}
          onToggleFullscreen={onToggleFullscreen}
          rpc={rpc}
          onSwitchDesign={canSwitch ? () => setPicking(true) : undefined}
          onRenameDesign={entry.kind === "report" ? undefined : () => {
            setRenameError(null);
            setRenameTarget({ design: entry, title: entryTitle });
          }}
        />
      </View>
      {renameTarget ? (
        <AdaptiveModal
          theme={theme}
          title={renameTitleLabel}
          open
          onOpenChange={value => { if (!value && !renameBusy) setRenameTarget(null); }}
          layer="CONFIRM"
          dismissible={!renameBusy}
          contentContainerStyle={{ padding: space.lg, gap: space.md }}
        >
          {renameError ? <Banner theme={theme} tone="danger" message={renameError} /> : null}
          <TextField
            theme={theme}
            label={renameTitleLabel}
            value={renameTarget.title}
            onChangeText={title => setRenameTarget(current => (current ? { ...current, title } : current))}
            placeholder={renameTitleLabel}
          />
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
  itemId?: string;
  slug?: string;
  designKey?: string;
  mode?: "design" | "latest";
  workspaceId?: string;
  currentAgentId?: string | null;
  openAgent?(agentId: string): void;
  openScreen?(input: PluginOpenScreenInput): void;
  onClose?(): void;
  rpc?: CallRpc;
};

/** Single-layer full-screen modal on native/compact; large centered canvas modal on desktop web via OverlayModalShell. */
export function DesignDialog({ theme, host, layout, itemId, slug, designKey, mode = "design", workspaceId, currentAgentId, openAgent, openScreen, onClose, rpc }: DesignDialogProps) {
  useI18n({ full: true });
  const singleLayer = isSingleLayerModal(layout.compact);
  const [fullscreen, setFullscreen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const toggleFullscreen = () => setFullscreen(value => !value);
  const handleClose = onClose ?? closeDesignDialog;
  return (
    <OverlayModalShell
      theme={theme}
      title={t("boot.designTitle")}
      size="canvas"
      layer="MODAL"
      bare
      compact={singleLayer}
      fullscreen={fullscreen}
      disabled={renameOpen}
      open
      onClose={handleClose}
    >
      <DesignPopover
        theme={theme}
        host={host}
        layout={layout}
        itemId={itemId}
        slug={slug}
        designKey={designKey}
        mode={mode}
        workspaceId={workspaceId}
        currentAgentId={currentAgentId}
        close={handleClose}
        openScreen={openScreen}
        openAgent={openAgent}
        fill
        fullscreen={fullscreen}
        onToggleFullscreen={singleLayer ? undefined : toggleFullscreen}
        onRenameOpenChange={setRenameOpen}
        onClose={handleClose}
        rpc={rpc}
      />
    </OverlayModalShell>
  );
}

export type TaskDialogInlineEditorContext = {
  item: BoardItem;
  ancestors: readonly BoardItem[];
  pools: readonly Pool[] | undefined;
  hostId: string;
  compact: boolean;
  callRpc: CallRpc;
  onBusyChange(busy: boolean): void;
  onNestedOpenChange?(open: boolean): void;
  onCancel(): void;
  onSaved(updated: BoardItem): void;
};

export type TaskDialogProps = PluginHostProps & {
  itemId: string;
  /** Opens directly in in-place edit mode when true. */
  initialEdit?: boolean;
  /** The conversation currently hosting the task dialog; preserves multi-Space dialog ownership on retarget. */
  currentAgentId?: string | null;
  openScreen?(input: PluginOpenScreenInput): void;
  /** Notifies the hosting surface immediately when status or priority changes succeed. */
  onTaskUpdated?(item: BoardItem): void;
  /** Optional custom close handler (defaults to `closeDesignDialog` for resident host usage). */
  onClose?(): void;
  /** Optional custom breadcrumb/subtask navigation handler (defaults to in-place drill-down inside TaskDialog). */
  onSelectTask?(itemId: string): void;
  /** Optional custom design opener when clicking a linked design (defaults to `openDesignDialog`). */
  onOpenDesign?(design: { key: string; slug: string; title: string }): void;
  /** Optional pre-loaded pools from the hosting surface (e.g. Space Cockpit). */
  pools?: readonly Pool[];
  /** Optional pre-loaded repositories from the hosting surface (e.g. Space Cockpit). */
  repos?: readonly { id: string; name: string }[];
  /** Optional pre-loaded board items for parent picking in unified edit mode. */
  allItems?: readonly BoardItem[];
  /** Optional custom editor slot; defaults to the single unified `UnifiedTaskInlineEditor`. */
  renderEditor?(ctx: TaskDialogInlineEditorContext): ReactNode;
  /** Optional Paseo workspace layout for opening native file/commit diff panels beside the current pane. */
  wsLayout?: PluginWorkspaceLayout | null;
  /** Bound project/repo id of the hosting workspace (null when projectless); guards relative path routing to `wsLayout`. */
  workspaceProjectId?: string | null;
  /** RPC caller supplied by surfaces outside a contributed plugin surface (e.g. the chat footer). */
  rpc?: CallRpc;
};

type TaskDialogLinkedDesign = {
  key: string;
  slug: string;
  title: string;
  lifecycleState?: string;
  openDecisions?: number;
  artboardCount?: number;
  needsDevSync?: boolean;
  activeBaseline?: string | null;
  workingVersion?: string | null;
};

type TaskDialogContextData = {
  task?: BoardItem | null;
  item?: BoardItem | null;
  ancestors: BoardItem[];
  descendants?: BoardItem[];
  linkedSpaces: Array<{ archived?: boolean; agentStatus?: string | null; poolId?: string | null; poolName?: string | null }>;
  linkedDesigns: TaskDialogLinkedDesign[];
  fromFallback?: boolean;
};

function designBadgeForLinked(design: TaskDialogLinkedDesign): { label: string; tone: Tone } | null {
  const state = design.lifecycleState;
  if (!state) return null;
  if ((state === "approved" || state === "implementing") && design.needsDevSync) {
    return { label: t("designs.pillNeedsSync", { version: design.activeBaseline ?? design.workingVersion ?? "" }), tone: "info" };
  }
  if (state === "in_review") {
    const count = design.openDecisions ?? 0;
    return { label: count > 0 ? t("designs.pillInReviewDecisions", { count }) : t("designs.pillInReview"), tone: "warning" };
  }
  if (state === "revising") {
    return { label: t("designs.pillRevising", { version: design.workingVersion ?? "" }), tone: "info" };
  }
  if (state === "delivered") return { label: t("designs.pillDelivered"), tone: "success" };
  if (state === "implementing") return { label: t("designs.pillImplementing"), tone: "accent" };
  if (state === "approved") {
    return { label: t("designs.pillApproved", { version: design.activeBaseline ?? design.workingVersion ?? "" }), tone: "success" };
  }
  return { label: t("designs.pillDrafting"), tone: "neutral" };
}

/** Thin floating modal shell backed by `OverlayModalShell` and the single unified task primitives (`d-unifysheet = unify-all`). */
export function TaskDialog(props: TaskDialogProps) {
  if (props.rpc) return <TaskDialogBody {...props} callRpc={props.rpc} />;
  return <TaskDialogWithHostRpc {...props} />;
}

function TaskDialogWithHostRpc(props: TaskDialogProps) {
  const readContext = useRpc(readTaskContextRpc);
  const readDash = useRpc(readDashboardRpc);
  const write = useRpc(writeBoardRpc);
  const readTaxonomy = useRpc(readTaxonomyRpc);
  const readProjects = useRpc(projectsRpc);
  const undoAuto = useRpc(undoTaskTransitionRpc);
  const readMedia = useRpc(readMediaRpc);
  const uploadMedia = useRpc(uploadMediaRpc);
  const uploadMediaPath = useRpc(uploadMediaPathRpc);
  const probePromptEnv = useRpc(promptEnvironmentRpc);
  const readLaunchOptions = useRpc(launchOptionsRpc);
  const callRpc = useMemo<CallRpc>(
    () => createRpcDispatcher<CallRpc>([
      [readTaskContextRpc, readContext],
      [readDashboardRpc, readDash],
      [writeBoardRpc, write],
      [readTaxonomyRpc, readTaxonomy],
      [projectsRpc, readProjects],
      [undoTaskTransitionRpc, undoAuto],
      [readMediaRpc, readMedia],
      [uploadMediaRpc, uploadMedia],
      [uploadMediaPathRpc, uploadMediaPath],
      [promptEnvironmentRpc, probePromptEnv],
      [launchOptionsRpc, readLaunchOptions],
    ]),
    [readContext, readDash, write, readTaxonomy, readProjects, undoAuto, readMedia, uploadMedia, uploadMediaPath, probePromptEnv, readLaunchOptions],
  );
  return <TaskDialogBody {...props} callRpc={callRpc} />;
}

function TaskDialogBody({
  theme,
  host,
  layout,
  itemId,
  initialEdit = false,
  currentAgentId,
  openScreen,
  onTaskUpdated,
  onClose,
  onSelectTask,
  onOpenDesign,
  pools: propPools,
  repos: propRepos,
  allItems: propAllItems,
  renderEditor,
  wsLayout = null,
  workspaceProjectId,
  rpc,
  callRpc,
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
        const resolvedItem = ctx.task ?? null;
        return {
          task: resolvedItem,
          item: resolvedItem,
          ancestors: ctx.ancestors ?? [],
          descendants: ctx.descendants ?? [],
          linkedSpaces: ctx.linkedSpaces ?? [],
          linkedDesigns: ctx.linkedDesigns ?? [],
          fromFallback: false,
        };
      } catch {
        // Fallback ONLY for legacy hosts / mock tests that do not implement `project-notes.task-context`.
        const dash = await callRpc(readDashboardRpc, {});
        const allItems = dash.unchanged ? [] : dash.boards.flatMap(board => board.items);
        const found = allItems.find(entry => entry.id === activeItemId) ?? null;
        const activePool = allItems.filter(entry => entry.deletedAt === null);
        const descIds = found ? collectDescendantIds(activePool, found.id) : new Set<string>();
        return {
          task: found,
          item: found,
          ancestors: found ? ancestorChain(allItems, found.id) : [],
          descendants: found ? activePool.filter(entry => descIds.has(entry.id)) : [],
          linkedSpaces: [],
          linkedDesigns: [],
          fromFallback: true,
        };
      }
    },
    staleTime: 5_000,
    refetchOnWindowFocus: false,
    retry: false,
  });

  // Prefer `.task` whenever present so TaskMutationService patches and NoteDetail/EditorForm cache hits stay 100% consistent.
  const item = query.data
    ? ("task" in query.data ? (query.data.task ?? null) : (query.data.item ?? null))
    : null;
  const trashed = Boolean(item && item.deletedAt !== null);
  const ancestors = query.data?.ancestors ?? [];
  const descendants = query.data?.descendants ?? [];
  const linkedSpaces = query.data?.linkedSpaces ?? [];
  const linkedDesigns = query.data?.linkedDesigns ?? [];
  const designTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of linkedDesigns) {
      const label = sanitizeDesignLabel({ title: d.title, slug: d.slug, key: d.key }, "");
      if (!label) continue;
      map.set(`${d.key}/${d.slug}`, label);
      if (d.slug && !map.has(d.slug)) map.set(d.slug, label);
    }
    return map;
  }, [linkedDesigns]);
  const activeSpaceCount = query.data?.fromFallback
    ? 1
    : linkedSpaces.filter(sp => !sp.archived).length;
  const hasRunningAgent = linkedSpaces.some(
    sp => sp.agentStatus === "running" || sp.agentStatus === "initializing" || sp.agentStatus === "waiting",
  );

  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(Boolean(initialEdit));
  const [editBusy, setEditBusy] = useState(false);
  const [confirmDone, setConfirmDone] = useState(false);
  const [confirmPurge, setConfirmPurge] = useState(false);
  const [addingSubtask, setAddingSubtask] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [filePreview, setFilePreview] = useState<FileReference | null>(null);
  const [imagePreview, setImagePreview] = useState<MediaImage | null>(null);
  const [noteFilesPreviewOpen, setNoteFilesPreviewOpen] = useState(false);
  const [editorNestedOpen, setEditorNestedOpen] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => {
    setEditing(Boolean(initialEdit));
    setEditBusy(false);
    setEditorNestedOpen(false);
    setAddingSubtask(false);
    setConfirmPurge(false);
  }, [activeItemId, initialEdit]);
  useEffect(() => {
    setConfirmDone(false);
    setConfirmPurge(false);
    setActionError(null);
    setFilePreview(null);
    setImagePreview(null);
    setNoteFilesPreviewOpen(false);
  }, [activeItemId, item?.status]);

  const rawPoolId = item ? effectiveItemPoolId(item) : null;
  const spacePoolName = useMemo(() => {
    if (!rawPoolId) return null;
    return linkedSpaces.find(sp => sp.poolId === rawPoolId && sp.poolName)?.poolName ?? null;
  }, [rawPoolId, linkedSpaces]);
  const taxonomyQuery = useQuery({
    queryKey: queryKeys.taxonomy(hostId),
    enabled: propPools === undefined && (Boolean(rawPoolId && !spacePoolName) || editing),
    queryFn: () => callRpc(readTaxonomyRpc, {}).catch(() => ({ revision: 0, pools: [] as Pool[], filters: [] })),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const boundRepoId = useMemo(() => {
    if (!item) return null;
    return item.repoId === NO_REPO_ID
      ? null
      : item.repoId && item.repoId !== INBOX_PROJECT_ID
        ? item.repoId
        : item.projectId !== INBOX_PROJECT_ID
          ? item.projectId
          : null;
  }, [item]);
  const projectsQuery = useQuery({
    queryKey: queryKeys.projects(hostId),
    enabled: propRepos === undefined && (editing || Boolean(boundRepoId && /^prj_/i.test(boundRepoId))),
    queryFn: () => callRpc(projectsRpc, {}).catch(() => ({ projects: [] as BoardProject[] })),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const effectivePools = propPools ?? taxonomyQuery.data?.pools ?? [];
  const effectiveRepos = useMemo(
    () => propRepos ?? repoOptionsOf(projectsQuery.data?.projects ?? []),
    [propRepos, projectsQuery.data?.projects],
  );
  const resolvedPoolName = useMemo(() => {
    if (!rawPoolId) return t("boot.chatFooterInbox");
    const matched = spacePoolName ?? effectivePools.find(pool => pool.id === rawPoolId)?.name ?? null;
    return resolvePoolDisplayName(rawPoolId, { poolName: matched, fallback: t("boot.chatFooterInbox") }) ?? t("boot.chatFooterInbox");
  }, [rawPoolId, spacePoolName, effectivePools]);
  const resolvedRepoLabel = useMemo(() => {
    if (!boundRepoId) return null;
    const repoMatch = effectiveRepos.find(repo => repo.id === boundRepoId)?.name;
    if (repoMatch) return sanitizeDisplayTitle(repoMatch);
    if (/^prj_/i.test(boundRepoId)) return null;
    return sanitizeDisplayTitle(boundRepoId);
  }, [boundRepoId, effectiveRepos]);

  const invalidateAncestorTaskContexts = (extraParentIds: readonly (string | null | undefined)[] = []) => {
    const ids = new Set<string>();
    if (item?.parentId) ids.add(item.parentId);
    for (const anc of ancestors) if (anc.id) ids.add(anc.id);
    for (const extra of extraParentIds) if (extra) ids.add(extra);
    ids.delete(activeItemId);
    for (const targetId of ids) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.taskContext(hostId, targetId) });
    }
  };

  const change = async (patch: Partial<NoteFields>) => {
    if (!item || busy || trashed) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await mutationService.writeBoard({
        queryClient,
        hostId,
        projectId: item.projectId,
        queueKey: item.id,
        requestPrefix: "dialog",
        compactResponse: true,
        execute: writeBoardExecutorFromCallRpc(callRpc),
        operation: { type: "update", id: item.id, expectedRevision: item.revision, fields: patch },
        optimisticPatch: { itemId: item.id, projectId: item.projectId, fields: patch },
        invalidate: { itemId: item.id, includeDashboard: false },
      });
      if (!mountedRef.current || !result) return;
      const updated: BoardItem = result.item ?? { ...item, ...patch };
      invalidateAncestorTaskContexts([patch.parentId]);
      onTaskUpdated?.(updated);
    } catch (failure) {
      if (mountedRef.current) {
        setActionError(errorMessage(failure, t("board.operationFailed")));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleUndoAutoTransition = async () => {
    if (!item || busy || trashed) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await callRpc(undoTaskTransitionRpc, { projectId: item.projectId, itemId: item.id });
      if (!mountedRef.current) return;
      const updated: BoardItem = {
        ...item,
        status: res.restoredStatus,
        lastActor: "user",
        lastAutoTransition: null,
        revision: item.revision + 1,
      };
      queryClient.setQueryData<TaskDialogContextData>(queryKeys.taskContext(hostId, item.id), current =>
        current ? { ...current, task: updated, item: updated } : current,
      );
      void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id });
      invalidateAncestorTaskContexts();
      toast?.show?.(t("cockpit.undoAutoSuccess"), { variant: "success" });
      onTaskUpdated?.(updated);
    } catch (failure) {
      if (mountedRef.current) setActionError(errorMessage(failure, t("board.operationFailed")));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleRestoreTrashed = async () => {
    if (!item || busy || !trashed) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await mutationService.writeBoard({
        queryClient,
        hostId,
        projectId: item.projectId,
        queueKey: item.id,
        requestPrefix: "dialog-restore",
        compactResponse: true,
        execute: writeBoardExecutorFromCallRpc(callRpc),
        operation: { type: "restore", id: item.id, expectedRevision: item.revision },
        invalidate: { itemId: item.id, includeDashboard: true },
      });
      if (!mountedRef.current || !result) return;
      const restored: BoardItem = result.item ?? { ...item, deletedAt: null, revision: item.revision + 1 };
      queryClient.setQueryData<TaskDialogContextData>(queryKeys.taskContext(hostId, item.id), current =>
        current ? { ...current, task: restored, item: restored } : current,
      );
      void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id });
      invalidateAncestorTaskContexts();
      toast?.show?.(t("board.restoredKind", { kind: t("board.taskNoun") }), { variant: "success" });
      onTaskUpdated?.(restored);
    } catch (failure) {
      if (mountedRef.current) setActionError(errorMessage(failure, t("board.operationFailed")));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handlePurgeTrashed = async () => {
    if (!item || busy || !trashed) return;
    setBusy(true);
    setActionError(null);
    try {
      await mutationService.writeBoard({
        queryClient,
        hostId,
        projectId: item.projectId,
        queueKey: item.id,
        requestPrefix: "dialog-purge",
        compactResponse: true,
        execute: writeBoardExecutorFromCallRpc(callRpc),
        operation: { type: "purge", id: item.id, expectedRevision: item.revision },
        invalidate: { itemId: item.id, includeDashboard: true },
      });
      if (!mountedRef.current) return;
      void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id });
      invalidateAncestorTaskContexts();
      toast?.show?.(t("board.deleted"), { variant: "success" });
      closeDialog();
    } catch (failure) {
      if (mountedRef.current) setActionError(errorMessage(failure, t("board.operationFailed")));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const handleToggleSubtaskStatus = async (subtask: BoardItem, nextStatus: TaskStatus) => {
    if (!item || busy || trashed) return;
    const contextKey = queryKeys.taskContext(hostId, activeItemId);
    const optimisticSubtask: BoardItem = {
      ...subtask,
      status: nextStatus,
      completedAt: nextStatus === "done" ? new Date().toISOString() : null,
      updatedAt: new Date().toISOString(),
    };
    queryClient.setQueryData<TaskDialogContextData>(contextKey, current =>
      current
        ? {
            ...current,
            descendants: (current.descendants ?? []).map(entry =>
              entry.id === subtask.id ? optimisticSubtask : entry,
            ),
          }
        : current,
    );
    setActionError(null);
    try {
      const result = await mutationService.writeBoard({
        queryClient,
        hostId,
        projectId: subtask.projectId,
        queueKey: subtask.id,
        requestPrefix: "dialog-subtask",
        compactResponse: true,
        execute: writeBoardExecutorFromCallRpc(callRpc),
        operation: { type: "update", id: subtask.id, expectedRevision: subtask.revision, fields: { status: nextStatus } },
        optimisticPatch: { itemId: subtask.id, projectId: subtask.projectId, fields: { status: nextStatus } },
        invalidate: { itemId: subtask.id, includeDashboard: true },
      });
      if (!mountedRef.current || !result) return;
      const savedSubtask: BoardItem = result.item ?? { ...optimisticSubtask, revision: subtask.revision + 1 };
      queryClient.setQueryData<TaskDialogContextData>(contextKey, current =>
        current
          ? {
              ...current,
              descendants: (current.descendants ?? []).map(entry =>
                entry.id === subtask.id ? savedSubtask : entry,
              ),
            }
          : current,
      );
      void invalidateProjectNotesQueries(queryClient, hostId, { itemId: activeItemId });
      invalidateAncestorTaskContexts();
    } catch (failure) {
      queryClient.setQueryData<TaskDialogContextData>(contextKey, current =>
        current
          ? {
              ...current,
              descendants: (current.descendants ?? []).map(entry =>
                entry.id === subtask.id ? subtask : entry,
              ),
            }
          : current,
      );
      if (mountedRef.current) setActionError(errorMessage(failure, t("board.operationFailed")));
    }
  };

  const handleQuickCreateSubtask = async (title: string) => {
    if (!item || trashed) return;
    const nowIso = new Date().toISOString();
    const createFields: NoteFields = {
      kind: "task",
      title,
      body: "",
      status: "todo",
      workType: "requirement",
      priority: "normal",
      pinned: false,
      poolId: effectiveItemPoolId(item),
      repoId: item.repoId ?? null,
      parentId: item.id,
    };
    const created = await mutationService.writeBoard({
      queryClient,
      hostId,
      projectId: item.projectId,
      queueKey: item.projectId,
      requestId: nextMutationRequestId("dialog-add-subtask"),
      compactResponse: true,
      execute: writeBoardExecutorFromCallRpc(callRpc),
      operation: { type: "create", fields: createFields },
      invalidate: { itemId: item.id, includeDashboard: true },
    });
    if (!mountedRef.current || !created) return;
    const createdItem: BoardItem = created.item ?? {
      id: created.itemId,
      projectId: item.projectId,
      kind: "task",
      title,
      body: "",
      status: "todo",
      priority: "normal",
      pinned: false,
      parentId: item.id,
      poolId: createFields.poolId ?? null,
      repoId: createFields.repoId ?? null,
      workType: "requirement",
      completedAt: null,
      revision: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      deletedAt: null,
    };
    queryClient.setQueryData<TaskDialogContextData>(queryKeys.taskContext(hostId, activeItemId), current =>
      current
        ? {
            ...current,
            descendants: [createdItem, ...(current.descendants ?? []).filter(entry => entry.id !== createdItem.id)],
          }
        : current,
    );
    void invalidateProjectNotesQueries(queryClient, hostId, { itemId: activeItemId });
    invalidateAncestorTaskContexts();
    toast?.show?.(t("cockpit.taskCreated"), { variant: "success" });
  };

  const onPressStatus = (status: Status) => {
    if (!item || busy || trashed || status === item.status) return;
    if (status === "done" && shouldConfirmMarkDone({ activeSpaceCount, hasRunningAgent })) {
      setConfirmDone(true);
      return;
    }
    setConfirmDone(false);
    if (item.kind === "idea" && status !== "inbox") {
      void change({ kind: "task", status, workType: item.workType ?? "requirement" });
      return;
    }
    void change({ status });
  };

  const itemProjectId = item ? (item.repoId ?? item.projectId) : null;
  const filePreviewPoolId = rawPoolId && rawPoolId !== itemProjectId ? rawPoolId : undefined;
  const editModalTitle = t(`peek.${"editTaskTitle"}`);

  const headerActions = !editing && (item || openScreen) ? (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xxs }}>
      {item && !trashed ? (
        <IconButton
          testID="task-dialog-edit"
          theme={theme}
          icon="Pencil"
          size="sm"
          compact={singleLayer}
          label={editModalTitle}
          disabled={busy}
          onPress={() => {
            setFilePreview(null);
            setImagePreview(null);
            setNoteFilesPreviewOpen(false);
            setEditing(true);
          }}
        />
      ) : null}
      {openScreen ? (
        <Button
          theme={theme}
          label={t("boot.openNotes")}
          accessibilityLabel={t("boot.backToNotesLabel")}
          icon="ArrowUpRight"
          size="sm"
          variant="ghost"
          compact={singleLayer}
          onPress={() => {
            closeDialog();
            openScreen({ screenId: "notes", params: { itemId: activeItemId } });
          }}
        />
      ) : null}
    </View>
  ) : undefined;

  const handleInlineSaved = (updated: BoardItem) => {
    const previousParentId = item?.parentId ?? null;
    queryClient.setQueryData<TaskDialogContextData>(queryKeys.taskContext(hostId, item!.id), current =>
      current ? { ...current, task: updated, item: updated } : current,
    );
    invalidateAncestorTaskContexts([previousParentId, updated.parentId]);
    onTaskUpdated?.(updated);
    setEditorNestedOpen(false);
    setEditing(false);
  };

  const hasBody = Boolean(item?.body?.trim());
  const hasSnapshot = Boolean(item && hasTaskSnapshotContent(item.snapshot, item.autoSummary, linkedDesigns));
  const hasRichContent = Boolean(hasSnapshot || linkedDesigns.length > 0 || descendants.length > 0);
  const isPureBlankTask = Boolean(item && !trashed && !hasBody && !hasRichContent && !addingSubtask);
  const dialogTitle = editing
    ? editModalTitle
    : trashed
      ? t("board.trashDetail", { kind: t("board.taskNoun") })
      : (singleLayer && item ? sanitizeDisplayTitle(item.title) : null)
        ?? (ancestors.length > 0 ? t("detail.subtaskTitle") : t("board.detail", { kind: t("board.taskNoun") }));

  return (
    <OverlayModalShell
      theme={theme}
      size="md"
      layer="MODAL"
      compact={singleLayer}
      scroll={!editing}
      disabled={filePreview !== null || imagePreview !== null || noteFilesPreviewOpen || (editing && (editBusy || busy || editorNestedOpen))}
      open
      onClose={closeDialog}
      icon="ListTodo"
      title={dialogTitle}
      headerActions={headerActions}
    >
      {query.isPending ? (
        <View testID="task-dialog-loading" style={{ paddingVertical: space.sm }}>
          <Skeleton theme={theme} rows={3} />
        </View>
      ) : !item ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body }}>{t("board.readFailed")}</Text>
      ) : editing && !trashed ? (
        renderEditor ? (
          renderEditor({
            item,
            ancestors,
            pools: effectivePools.length ? effectivePools : undefined,
            hostId,
            compact: singleLayer,
            callRpc,
            onBusyChange: setEditBusy,
            onNestedOpenChange: setEditorNestedOpen,
            onCancel: () => { setEditorNestedOpen(false); setEditing(false); },
            onSaved: handleInlineSaved,
          })
        ) : (
          <UnifiedTaskInlineEditor
            theme={theme}
            hostId={hostId}
            compact={singleLayer}
            item={item}
            ancestors={ancestors}
            pools={effectivePools}
            repos={effectiveRepos}
            allItems={propAllItems}
            callRpc={callRpc}
            rpc={rpc}
            submitTestID="task-dialog-edit-save"
            onBusyChange={setEditBusy}
            onNestedOpenChange={setEditorNestedOpen}
            onCancel={() => { setEditorNestedOpen(false); setEditing(false); }}
            onSaved={handleInlineSaved}
          />
        )
      ) : (
        <View {...dcProps("unified-task-sheet")} style={{ gap: space.md }}>
          <UnifiedTaskHeader
            theme={theme}
            item={item}
            ancestors={ancestors.map(a => ({ id: a.id, title: a.title, status: a.status }))}
            projectLabel={resolvedPoolName}
            repoLabel={resolvedRepoLabel}
            compact={singleLayer}
            busy={busy}
            metaTestID="task-dialog-meta"
            bordered
            showPriorityToggle={!trashed}
            showTrashedBanner={trashed}
            onSelectAncestor={navigateToTask}
            onChangeStatus={!trashed ? onPressStatus : undefined}
            onTogglePriority={!trashed ? () => void change({ priority: item.priority === "high" ? "normal" : "high" }) : undefined}
            onUndoAutoTransition={!trashed ? () => { void handleUndoAutoTransition(); } : undefined}
          />

          {actionError ? <Banner theme={theme} tone="danger" message={actionError} onDismiss={() => setActionError(null)} /> : null}

          {confirmDone && !trashed ? (
            <View testID="task-dialog-confirm-done" style={{ gap: space.sm }}>
              <Banner theme={theme} tone="warning" message={t("board.confirmDoneWarning", { title: item.title })} />
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
                <Button theme={theme} label={t("board.cancel")} size="sm" compact={singleLayer} disabled={busy} onPress={() => setConfirmDone(false)} testID="confirm-done-cancel" />
                <Button
                  theme={theme}
                  label={t("board.confirmDoneAction")}
                  icon="Check"
                  size="sm"
                  compact={singleLayer}
                  tone="warning"
                  variant="secondary"
                  busy={busy}
                  onPress={() => { setConfirmDone(false); void change({ status: "done" }); }}
                  testID="confirm-done-submit"
                />
              </View>
            </View>
          ) : null}

          {linkedDesigns.length > 0 ? (
            <View testID="task-dialog-designs" {...dcProps("section-designs")} style={{ gap: space.xs + 2 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="Palette" size={iconSize.md} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("detail.designsTitle", { count: linkedDesigns.length })}
                </Text>
              </View>
              <View style={{ gap: space.xs + 2 }}>
                {linkedDesigns.map(design => {
                  const label = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("boot.designLabel"));
                  const badge = designBadgeForLinked(design);
                  const versionText = design.activeBaseline
                    ? t("designs.cardActiveBaseline", { version: design.activeBaseline })
                    : design.workingVersion
                      ? t("designs.cardWorkingVersion", { version: design.workingVersion })
                      : null;
                  const stats = [
                    design.artboardCount && design.artboardCount > 0 ? t("designs.cardArtboards", { count: design.artboardCount }) : null,
                    versionText,
                    design.openDecisions && design.openDecisions > 0 ? t("designs.cardDecisions", { count: design.openDecisions }) : null,
                  ].filter((entry): entry is string => entry !== null);
                  const badgeColor = badge
                    ? (badge.tone === "neutral" ? colors.foregroundMuted : toneColor(theme, badge.tone, "text"))
                    : colors.foregroundMuted;
                  return (
                    <View
                      key={`${design.key}/${design.slug}`}
                      style={[{
                        borderRadius: radius.md,
                        borderWidth: hairline,
                        borderColor: colors.border,
                        backgroundColor: colors.surface1,
                        overflow: "hidden",
                      }, cardElevation(theme)]}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={label}
                        hitSlop={singleLayer ? { top: 4, bottom: 4 } : undefined}
                        onPress={() => {
                          if (onOpenDesign) onOpenDesign(design);
                          else openDesignDialog(item.id, currentAgentId ?? undefined, { slug: design.slug, key: design.key });
                        }}
                        style={state => {
                          const { pressed, hovered } = hoverable(state);
                          return {
                            width: "100%",
                            gap: space.xs + 2,
                            padding: space.md,
                            minHeight: singleLayer ? 48 : 44,
                            backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
                          };
                        }}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                          <Icon name="Palette" size={iconSize.lg} color={toneColor(theme, "accent", "mark")} />
                          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
                            {label}
                          </Text>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 0 }}>
                            <Text style={{ ...NO_WRAP_LABEL, color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "500" }}>
                              {t("designs.viewCanvas")}
                            </Text>
                            <Icon name="ArrowUpRight" size={iconSize.sm} color={toneColor(theme, "accent", "mark")} />
                          </View>
                        </View>
                        {badge || stats.length > 0 ? (
                          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
                            {badge ? (
                              <View
                                style={{
                                  flexShrink: 0,
                                  minHeight: 24,
                                  justifyContent: "center",
                                  paddingHorizontal: 8,
                                  borderRadius: radius.full,
                                  borderWidth: hairline,
                                  borderColor: badge.tone === "neutral" ? colors.border : toneColor(theme, badge.tone, "line"),
                                  backgroundColor: badge.tone === "neutral" ? colors.surface2 : toneColor(theme, badge.tone, "soft"),
                                }}
                              >
                                <Text style={{ ...NO_WRAP_LABEL, color: badgeColor, fontSize: fontSize.meta, fontWeight: "600", lineHeight: 16 }}>
                                  {badge.label}
                                </Text>
                              </View>
                            ) : null}
                            {stats.length > 0 ? (
                              <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                                {stats.join(t("ui.metaSeparator"))}
                              </Text>
                            ) : null}
                          </View>
                        ) : null}
                      </Pressable>
                    </View>
                  );
                })}
              </View>
            </View>
          ) : null}

          <TaskSnapshotCard
            snapshot={item.snapshot}
            autoSummary={item.autoSummary}
            designTitles={designTitles}
            linkedDesigns={linkedDesigns}
            theme={theme}
            compact={singleLayer}
            onOpenRef={ref => {
              const trimmedRef = ref.trim();
              const isRelativeRef =
                Boolean(trimmedRef)
                && !trimmedRef.startsWith("/")
                && !trimmedRef.startsWith("~/")
                && !/^[a-zA-Z]:[\\/]/.test(trimmedRef)
                && !/^(?:https?|file|design):/i.test(trimmedRef);
              const rawTaskRepo = item.repoId === NO_REPO_ID ? null : (item.repoId ?? item.projectId);
              const taskRepoId = rawTaskRepo && rawTaskRepo !== NO_REPO_ID && rawTaskRepo !== INBOX_PROJECT_ID ? rawTaskRepo : null;
              const spaceRepoId = workspaceProjectId && workspaceProjectId !== NO_REPO_ID && workspaceProjectId !== INBOX_PROJECT_ID ? workspaceProjectId : null;
              const allowWsLayout = workspaceProjectId === undefined
                ? Boolean(wsLayout)
                : Boolean(wsLayout && (!isRelativeRef || (Boolean(spaceRepoId) && (!taskRepoId || taskRepoId === spaceRepoId))));
              openTaskAuthorityRef(ref, {
                designs: linkedDesigns,
                onOpenDesign: target => {
                  if (onOpenDesign) {
                    onOpenDesign({
                      key: target.key ?? target.matched?.key ?? "",
                      slug: target.slug,
                      title: target.matched?.title ?? target.slug,
                    });
                  } else {
                    openDesignDialog(item.id, currentAgentId ?? undefined, {
                      slug: target.slug,
                      key: target.key ?? target.matched?.key ?? undefined,
                    });
                  }
                },
                ...(allowWsLayout ? { wsLayout } : {}),
                onPreviewFile: filePath => setFilePreview({ label: basename(filePath), path: filePath }),
                toast,
                copiedMessage: t("board.copied"),
              });
            }}
            onOpenCommit={sha => {
              openTaskCommitDiff(sha, {
                wsLayout,
                toast,
                copiedMessage: short => `${t("board.copied")} ${short}`,
              });
            }}
          />

          <TaskSubtasksSection
            theme={theme}
            parentId={item.id}
            descendants={descendants}
            compact={singleLayer}
            busy={busy}
            readOnly={trashed}
            addingOpen={addingSubtask}
            onAddingOpenChange={setAddingSubtask}
            hideWhenEmpty={isPureBlankTask}
            compactEmpty={!isPureBlankTask}
            onSelectSubtask={sub => navigateToTask(sub.id)}
            onToggleStatus={!trashed ? (sub, nextStatus) => { void handleToggleSubtaskStatus(sub, nextStatus); } : undefined}
            onQuickCreateSubtask={!trashed ? handleQuickCreateSubtask : undefined}
          />

          {hasBody ? (
            <View {...dcProps("section-body")} style={{ gap: space.sm }}>
              <NoteBody theme={theme} body={hasHostMarkdown() ? item.body : readableBody(item.body)} hostId={hostId} rpc={rpc} onOpenImage={setImagePreview} />
              {fileReferences(item.body).length ? (
                <NoteFiles
                  theme={theme}
                  body={item.body}
                  hostId={hostId}
                  projectId={itemProjectId}
                  poolId={filePreviewPoolId}
                  rpc={rpc}
                  onPreviewOpenChange={setNoteFilesPreviewOpen}
                />
              ) : null}
            </View>
          ) : isPureBlankTask ? (
            <View
              testID="task-empty-guide"
              {...dcProps("empty-task-guide")}
              style={{
                padding: space.md,
                gap: space.sm,
                borderRadius: radius.lg,
                borderWidth: hairline,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 20 }}>
                {t("detail.emptyTaskGuide")}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
                <Button
                  theme={theme}
                  size="sm"
                  compact={singleLayer}
                  variant="secondary"
                  icon="Pencil"
                  label={t("detail.editBodyAction")}
                  disabled={busy}
                  onPress={() => setEditing(true)}
                />
                <Button
                  testID="empty-guide-add-subtask"
                  theme={theme}
                  size="sm"
                  compact={singleLayer}
                  variant="secondary"
                  icon="Plus"
                  label={t("detail.addSubtask")}
                  disabled={busy}
                  onPress={() => setAddingSubtask(true)}
                />
              </View>
            </View>
          ) : null}

          {trashed ? (
            <View
              testID="task-dialog-trash-actions"
              style={{
                gap: space.sm,
                paddingTop: space.md,
                borderTopWidth: hairline,
                borderTopColor: colors.border,
              }}
            >
              {confirmPurge ? (
                <View testID="task-dialog-confirm-purge" style={{ gap: space.sm }}>
                  <Banner theme={theme} tone="danger" message={t("board.purgeWarning", { title: item.title })} />
                  <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
                    <Button theme={theme} size="sm" compact={singleLayer} label={t("board.cancel")} disabled={busy} onPress={() => setConfirmPurge(false)} />
                    <Button
                      testID="confirm-purge-submit"
                      theme={theme}
                      size="sm"
                      compact={singleLayer}
                      variant="danger"
                      icon="Trash2"
                      label={t("board.confirmPurge")}
                      busy={busy}
                      onPress={() => { void handlePurgeTrashed(); }}
                    />
                  </View>
                </View>
              ) : (
                <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.sm }}>
                  <Button
                    testID="task-dialog-purge"
                    theme={theme}
                    size="sm"
                    compact={singleLayer}
                    variant="danger"
                    icon="Trash2"
                    label={t("detail.purge")}
                    disabled={busy}
                    onPress={() => setConfirmPurge(true)}
                  />
                  <Button
                    testID="task-dialog-restore"
                    theme={theme}
                    size="sm"
                    compact={singleLayer}
                    variant="primary"
                    icon="RotateCcw"
                    label={t("detail.restore")}
                    busy={busy}
                    onPress={() => { void handleRestoreTrashed(); }}
                  />
                </View>
              )}
            </View>
          ) : null}

          {filePreview ? (
            <FilePreviewDialog
              theme={theme}
              hostId={hostId}
              file={filePreview}
              projectId={itemProjectId}
              poolId={filePreviewPoolId}
              rpc={rpc}
              onClose={() => setFilePreview(null)}
            />
          ) : null}
          <AdaptiveModal
            theme={theme}
            title={imagePreview ? t("files.preview") : ""}
            open={imagePreview !== null}
            onOpenChange={open => { if (!open) setImagePreview(null); }}
            layer="CONFIRM"
            contentContainerStyle={{ padding: space.md, gap: space.md }}
          >
            {imagePreview ? <MediaPicture image={imagePreview} /> : null}
            <Button theme={theme} compact={singleLayer} label={t("files.close")} onPress={() => setImagePreview(null)} />
          </AdaptiveModal>
        </View>
      )}
    </OverlayModalShell>
  );
}
