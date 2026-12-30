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
import { INBOX_PROJECT_ID, readDashboardRpc, readTaskContextRpc, writeBoardRpc, type BoardItem, type NoteFields } from "../shared/board";
import { NO_REPO_ID } from "../shared/launch";
import { readTaxonomyRpc, type Pool } from "../shared/taxonomy";
import { basename, fileReferences, type FileReference } from "../shared/files";
import { ancestorChain } from "../shared/tree";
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
import { TYPE_ICON, TYPE_LABEL, TYPE_TONE } from "./chat-footer/design-pill";
import { useI18n } from "./i18n-client";
import { AdaptiveModal, Badge, Banner, Button, Chip, IconButton, Spacer, TextField, clampedPillLabel, control, errorMessage, fontSize, hairline, hoverable, iconSize, radius, space, toneColor } from "./kit";
import { getTaskMutationService, writeBoardExecutorFromCallRpc } from "./mutations/task-mutation-service";
import { isSingleLayerModal, isWeb } from "./platform/capabilities";
import { TaskBreadcrumbs } from "./primitives/task-breadcrumbs";
import { TaskSnapshotCard, hasTaskSnapshotContent } from "./primitives/task-snapshot-card";
import { StatusSegmented, type Status } from "./primitives/task-status";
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
  /** Optional custom breadcrumb navigation handler (defaults to `openTaskDialog`). */
  onSelectTask?(itemId: string): void;
  /** Optional custom design opener when clicking a linked design (defaults to `openDesignDialog`). */
  onOpenDesign?(design: { key: string; slug: string; title: string }): void;
  /** Optional rich editor slot (e.g. full `EditorForm` in Space Cockpit) rendered directly inside the same `OverlayModalShell`. */
  renderEditor?(ctx: TaskDialogInlineEditorContext): ReactNode;
  /** Optional Paseo workspace layout for opening native file/commit diff panels beside the current pane. */
  wsLayout?: PluginWorkspaceLayout | null;
  /** Bound project/repo id of the hosting workspace (null when projectless); guards relative path routing to `wsLayout`. */
  workspaceProjectId?: string | null;
  /** RPC caller supplied by surfaces outside a contributed plugin surface (e.g. the chat footer). */
  rpc?: CallRpc;
};

type TaskDialogContextData = {
  task?: BoardItem | null;
  item?: BoardItem | null;
  ancestors: BoardItem[];
  descendants?: BoardItem[];
  linkedSpaces: Array<{ archived?: boolean; agentStatus?: string | null; poolId?: string | null; poolName?: string | null }>;
  linkedDesigns: Array<{ key: string; slug: string; title: string }>;
  fromFallback?: boolean;
};

const EDIT_WORK_TYPES: readonly NonNullable<NoteFields["workType"]>[] = ["requirement", "bug", "chore"];

/** Lightweight self-contained in-place edit form for surfaces without full EditorForm (e.g. ChatFooter). */
function TaskDialogInlineEditForm({
  theme,
  item,
  pools = [],
  compact,
  saving,
  error,
  onClearError,
  onCancel,
  onSubmit,
}: {
  theme: PluginHostProps["theme"];
  item: BoardItem;
  pools?: readonly Pool[];
  compact: boolean;
  saving: boolean;
  error: string | null;
  onClearError(): void;
  onCancel(): void;
  onSubmit(fields: Partial<NoteFields>): void;
}) {
  const colors = theme.colors;
  const [draft, setDraft] = useState(() => ({
    title: item.title,
    body: item.body ?? "",
    status: item.status as Status,
    workType: (item.workType ?? "requirement") as NonNullable<NoteFields["workType"]>,
    priority: item.priority,
    poolId: effectiveItemPoolId(item),
  }));
  const patch = (next: Partial<typeof draft>) => setDraft(prev => ({ ...prev, ...next }));
  const visibleStatuses: readonly Status[] = item.status === "inbox" || draft.status === "inbox"
    ? ["inbox", "todo", "doing", "done"]
    : ["todo", "doing", "done"];

  return (
    <View testID="task-dialog-inline-editor" style={{ gap: space.md }}>
      {error ? <Banner theme={theme} tone="danger" message={error} onDismiss={onClearError} /> : null}
      <TextField theme={theme} label={t("editor.title")} placeholder={t("boot.chatFooterNewPlaceholder")} value={draft.title} onChangeText={title => patch({ title })} editable={!saving} />
      <TextField theme={theme} label={t("editor.body")} placeholder={t("boot.chatFooterNewBodyPlaceholder")} value={draft.body} onChangeText={body => patch({ body })} multiline editable={!saving} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
        <StatusSegmented value={draft.status} theme={theme} disabled={saving} compact={compact} statuses={visibleStatuses} onChange={status => patch({ status })} />
        <Button theme={theme} label={t("ui.priority")} icon="Flag" size="sm" compact={compact} variant="secondary" tone={draft.priority === "high" ? "danger" : undefined} disabled={saving} onPress={() => patch({ priority: draft.priority === "high" ? "normal" : "high" })} />
      </View>
      <View style={{ gap: space.xs }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("boot.chatFooterNewType")}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
          {EDIT_WORK_TYPES.map(kind => (
            <Chip key={kind} theme={theme} compact={compact} icon={TYPE_ICON[kind]} label={t(TYPE_LABEL[kind])} tone={draft.workType === kind ? TYPE_TONE[kind] : undefined} selected={draft.workType === kind} onPress={() => { if (!saving) patch({ workType: kind }); }} />
          ))}
        </View>
      </View>
      {pools.length > 0 ? (
        <View style={{ gap: space.xs }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("boot.chatFooterNewPool")}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            <Chip theme={theme} compact={compact} label={t("boot.chatFooterInbox")} selected={draft.poolId === null} onPress={() => { if (!saving) patch({ poolId: null }); }} />
            {pools.map(pool => (
              <Chip key={pool.id} theme={theme} compact={compact} label={pool.name} selected={draft.poolId === pool.id} onPress={() => { if (!saving) patch({ poolId: pool.id }); }} />
            ))}
          </View>
        </View>
      ) : null}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm, paddingTop: space.xs, borderTopWidth: hairline, borderTopColor: colors.border }}>
        <Button theme={theme} compact={compact} label={t("board.cancel")} variant="secondary" disabled={saving} onPress={onCancel} />
        <Button testID="task-dialog-edit-save" theme={theme} compact={compact} label={t(`designLibrary.${"save"}`)} variant="primary" busy={saving} disabled={saving || !draft.title.trim()} onPress={() => onSubmit({ ...draft, title: draft.title.trim() })} />
      </View>
    </View>
  );
}

/** In-place centered task detail dialog backed by `OverlayModalShell` and focused `readTaskContextRpc`. */
export function TaskDialog(props: TaskDialogProps) {
  if (props.rpc) return <TaskDialogBody {...props} callRpc={props.rpc} />;
  return <TaskDialogWithHostRpc {...props} />;
}

function TaskDialogWithHostRpc(props: TaskDialogProps) {
  const readContext = useRpc(readTaskContextRpc);
  const readDash = useRpc(readDashboardRpc);
  const write = useRpc(writeBoardRpc);
  const readTaxonomy = useRpc(readTaxonomyRpc);
  const callRpc = useMemo<CallRpc>(
    () => createRpcDispatcher<CallRpc>([
      [readTaskContextRpc, readContext],
      [readDashboardRpc, readDash],
      [writeBoardRpc, write],
      [readTaxonomyRpc, readTaxonomy],
    ]),
    [readContext, readDash, write, readTaxonomy],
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

  const query = useQuery<TaskDialogContextData>({
    queryKey: queryKeys.taskContext(hostId, itemId),
    queryFn: async () => {
      try {
        const ctx = await callRpc(readTaskContextRpc, { itemId });
        const resolvedItem = ctx.task && ctx.task.deletedAt === null ? ctx.task : null;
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
        const found = allItems.find(entry => entry.id === itemId && entry.deletedAt === null) ?? null;
        return {
          task: found,
          item: found,
          ancestors: found ? ancestorChain(allItems, found.id) : [],
          descendants: [],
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
  const rawItem = query.data
    ? ("task" in query.data ? (query.data.task ?? null) : (query.data.item ?? null))
    : null;
  const item = rawItem && rawItem.deletedAt === null ? rawItem : null;
  const ancestors = query.data?.ancestors ?? [];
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
  const [actionError, setActionError] = useState<string | null>(null);
  const [filePreview, setFilePreview] = useState<FileReference | null>(null);
  const [imagePreview, setImagePreview] = useState<MediaImage | null>(null);
  const [noteFilesPreviewOpen, setNoteFilesPreviewOpen] = useState(false);
  const [editorNestedOpen, setEditorNestedOpen] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  useEffect(() => { setEditing(Boolean(initialEdit)); setEditBusy(false); setEditorNestedOpen(false); }, [itemId, initialEdit]);
  useEffect(() => { setConfirmDone(false); setActionError(null); setFilePreview(null); setImagePreview(null); setNoteFilesPreviewOpen(false); }, [itemId, item?.status]);

  const rawPoolId = item ? effectiveItemPoolId(item) : null;
  const spacePoolName = useMemo(() => {
    if (!rawPoolId) return null;
    return linkedSpaces.find(sp => sp.poolId === rawPoolId && sp.poolName)?.poolName ?? null;
  }, [rawPoolId, linkedSpaces]);
  const taxonomyQuery = useQuery({
    queryKey: queryKeys.taxonomy(hostId),
    enabled: Boolean(rawPoolId && !spacePoolName) || editing,
    queryFn: () => callRpc(readTaxonomyRpc, {}).catch(() => ({ revision: 0, pools: [] as Pool[], filters: [] })),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const taxonomyPools = taxonomyQuery.data?.pools ?? [];
  const resolvedPoolName = useMemo(() => {
    if (!rawPoolId) return t("boot.chatFooterInbox");
    const matched = spacePoolName ?? taxonomyPools.find(pool => pool.id === rawPoolId)?.name ?? null;
    return resolvePoolDisplayName(rawPoolId, { poolName: matched, fallback: t("boot.chatFooterInbox") }) ?? t("boot.chatFooterInbox");
  }, [rawPoolId, spacePoolName, taxonomyPools]);

  const change = async (patch: Partial<NoteFields>, mode: "quick" | "edit" = "quick") => {
    if (!item || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await mutationService.writeBoard({
        queryClient,
        hostId,
        projectId: item.projectId,
        queueKey: item.id,
        requestPrefix: mode === "edit" ? "dialog-edit" : "dialog",
        compactResponse: true,
        execute: writeBoardExecutorFromCallRpc(callRpc),
        operation: { type: "update", id: item.id, expectedRevision: item.revision, fields: patch },
        optimisticPatch: { itemId: item.id, projectId: item.projectId, fields: patch },
        invalidate: { itemId: item.id, includeDashboard: mode === "edit" },
      });
      if (!mountedRef.current || !result) return;
      const updated: BoardItem = result.item ?? { ...item, ...patch, ...(mode === "edit" ? { revision: item.revision + 1 } : {}) };
      if (mode === "edit") {
        void invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id });
        toast?.show?.(t(`peek.${"savedNotice"}`), { variant: "success" });
        handleInlineSaved(updated);
      } else {
        onTaskUpdated?.(updated);
      }
    } catch (failure) {
      if (mountedRef.current) {
        setActionError(errorMessage(failure, t("board.operationFailed")));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const onPressStatus = (status: Status) => {
    if (!item || busy || status === item.status) return;
    if (status === "done" && shouldConfirmMarkDone({ activeSpaceCount, hasRunningAgent })) {
      setConfirmDone(true);
      return;
    }
    setConfirmDone(false);
    void change({ status });
  };

  const visibleStatuses: readonly Status[] = item?.status === "inbox"
    ? ["inbox", "todo", "doing", "done"]
    : ["todo", "doing", "done"];

  const itemProjectId = item ? (item.repoId ?? item.projectId) : null;
  const filePreviewPoolId = rawPoolId && rawPoolId !== itemProjectId ? rawPoolId : undefined;
  const workType = item?.workType ?? "requirement";
  const editModalTitle = t(`peek.${"editTaskTitle"}`);

  const headerActions = !editing && (item || openScreen) ? (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xxs }}>
      {item ? (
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
            openScreen({ screenId: "notes", params: { itemId } });
          }}
        />
      ) : null}
    </View>
  ) : undefined;

  const handleInlineSaved = (updated: BoardItem) => {
    queryClient.setQueryData<TaskDialogContextData>(queryKeys.taskContext(hostId, item!.id), current =>
      current ? { ...current, task: updated, item: updated } : current,
    );
    onTaskUpdated?.(updated);
    setEditorNestedOpen(false);
    setEditing(false);
  };

  return (
    <OverlayModalShell
      theme={theme}
      size="md"
      layer="MODAL"
      compact={singleLayer}
      scroll={!(editing && Boolean(renderEditor))}
      disabled={filePreview !== null || imagePreview !== null || noteFilesPreviewOpen || (editing && (editBusy || busy || editorNestedOpen))}
      open
      onClose={closeDialog}
      icon="ListTodo"
      title={editing ? editModalTitle : ((singleLayer && item ? sanitizeDisplayTitle(item.title) : null) ?? t("board.detail", { kind: t("board.taskNoun") }))}
      headerActions={headerActions}
    >
      {query.isPending ? (
        <View style={{ height: 160, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={colors.foregroundMuted} />
        </View>
      ) : !item ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body }}>{t("board.readFailed")}</Text>
      ) : editing ? (
        renderEditor ? (
          renderEditor({
            item,
            ancestors,
            pools: taxonomyQuery.data ? taxonomyPools : undefined,
            hostId,
            compact: singleLayer,
            callRpc,
            onBusyChange: setEditBusy,
            onNestedOpenChange: setEditorNestedOpen,
            onCancel: () => { setEditorNestedOpen(false); setEditing(false); },
            onSaved: handleInlineSaved,
          })
        ) : (
          <TaskDialogInlineEditForm
            key={`${item.id}-${item.revision}`}
            theme={theme}
            item={item}
            pools={taxonomyPools}
            compact={singleLayer}
            saving={busy}
            error={actionError}
            onClearError={() => setActionError(null)}
            onCancel={() => { setActionError(null); setEditing(false); }}
            onSubmit={fields => { void change(fields, "edit"); }}
          />
        )
      ) : (
        <View style={{ gap: space.md }}>
          <View style={{ gap: space.sm, paddingBottom: space.md, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
            {ancestors.length > 0 ? (
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                <TaskBreadcrumbs
                  ancestors={ancestors.map(a => ({ id: a.id, title: a.title, status: a.status }))}
                  currentTitle={item.title}
                  theme={theme}
                  compact={singleLayer}
                  onSelect={id => {
                    if (onSelectTask) onSelectTask(id);
                    else openTaskDialog(id, currentAgentId ?? undefined);
                  }}
                />
              </View>
            ) : null}

            <Text selectable style={{ color: colors.foreground, fontSize: fontSize.heading, lineHeight: 25, fontWeight: "600" }}>
              {item.title}
            </Text>

            <View testID="task-dialog-meta" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
              <Badge
                theme={theme}
                icon={TYPE_ICON[workType]}
                label={t(TYPE_LABEL[workType])}
                tone={TYPE_TONE[workType]}
              />
              <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 0, maxWidth: "100%", gap: 4, minHeight: singleLayer ? control.compactSm : 24, paddingHorizontal: 9, paddingVertical: 2, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
                <Icon name="Folder" size={iconSize.sm} color={colors.foregroundMuted} />
                <Text numberOfLines={isWeb() ? undefined : 1} style={{ ...clampedPillLabel(singleLayer ? 200 : 260), color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {resolvedPoolName}
                </Text>
              </View>
            </View>

            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
              <StatusSegmented
                value={item.status}
                theme={theme}
                disabled={busy}
                compact={singleLayer}
                statuses={visibleStatuses}
                onChange={onPressStatus}
              />
              <Button
                theme={theme}
                label={t("ui.priority")}
                icon="Flag"
                size="sm"
                compact={singleLayer}
                variant="secondary"
                tone={item.priority === "high" ? "danger" : undefined}
                disabled={busy}
                onPress={() => void change({ priority: item.priority === "high" ? "normal" : "high" })}
              />
            </View>

            {actionError ? <Banner theme={theme} tone="danger" message={actionError} onDismiss={() => setActionError(null)} /> : null}

            {confirmDone ? (
              <View testID="task-dialog-confirm-done" style={{ gap: space.sm, paddingTop: space.xs }}>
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
          </View>

          <TaskSnapshotCard
            snapshot={item.snapshot}
            autoSummary={item.autoSummary}
            designTitles={designTitles}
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

          {linkedDesigns.length > 0 ? (
            <View style={{ gap: space.xs + 2 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="Palette" size={iconSize.md} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("boot.designTitle")}
                </Text>
              </View>
              <View style={{ gap: space.xs }}>
                {linkedDesigns.map(design => {
                  const label = sanitizeDesignLabel({ title: design.title, slug: design.slug, key: design.key }, t("boot.designLabel"));
                  return (
                    <Pressable
                      key={`${design.key}/${design.slug}`}
                      accessibilityRole="button"
                      accessibilityLabel={label}
                      hitSlop={singleLayer ? { top: 6, bottom: 6 } : 4}
                      onPress={() => {
                        if (onOpenDesign) onOpenDesign(design);
                        else openDesignDialog(item.id, currentAgentId ?? undefined, { slug: design.slug, key: design.key });
                      }}
                      style={state => {
                        const { pressed, hovered } = hoverable(state);
                        return {
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.sm,
                          minHeight: singleLayer ? control.compactSm : control.md,
                          paddingHorizontal: space.md,
                          paddingVertical: space.xs + 2,
                          borderRadius: radius.md,
                          borderWidth: hairline,
                          borderColor: colors.border,
                          backgroundColor: pressed || hovered ? colors.surface2 : colors.surface1,
                        };
                      }}
                    >
                      <Icon name="Palette" size={iconSize.md} color={toneColor(theme, "accent", "mark")} />
                      <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>
                        {label}
                      </Text>
                      <Icon name="ArrowUpRight" size={iconSize.sm} color={colors.foregroundMuted} />
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {item.body?.trim() ? (
            <NoteBody theme={theme} body={hasHostMarkdown() ? item.body : readableBody(item.body)} hostId={hostId} onOpenImage={setImagePreview} />
          ) : !hasTaskSnapshotContent(item.snapshot, item.autoSummary) && linkedDesigns.length === 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body, lineHeight: 22 }}>
              {t("detail.noBody")}
            </Text>
          ) : null}

          {item.body?.trim() && fileReferences(item.body).length ? (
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
