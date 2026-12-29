import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, type RefObject } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type { Anchor, Comment, CommentStatus, DesignWorkflowFile } from "../../shared/canvas/design";
import { getReport, type DesignView, type RunDesignGateOutput } from "../../shared/canvas/rpc";
import type { Tweak, TweakValue, TweakValues } from "../../shared/canvas/tweaks";
import { groupArtboardsByStage, isRevisionSnapshotId, type RevisionRound } from "../../shared/canvas/view";
import { toneColor } from "../kit";
import { DesktopCommandPalette, type CommandPaletteItem } from "./desktop-command-palette";
import { DesktopCompare } from "./desktop-compare";
import { DesktopDemo } from "./desktop-demo";
import { DesktopDrawer, type DesktopCommentFilter, type DesktopDrawerTab } from "./desktop-drawer";
import { DesktopOverview } from "./desktop-overview";
import { DesktopPresent } from "./desktop-present";
import { DesktopReport, FONT } from "./desktop-report";
import { DesktopSidebar } from "./desktop-sidebar";
import { DesktopConfirmCard, DesktopTopbar, type DesktopMoreItem } from "./desktop-topbar";
import { canPickFiles } from "./files";
import { describeError, type CallRpc } from "./types";
import { formatShortTime, type WorkflowTranslate } from "./use-design-workflow";

const WEB_NOWRAP_TEXT = Platform?.OS === "web" ? ({ whiteSpace: "nowrap" } as object) : {};
const WEB_SCROLL_Y = Platform?.OS === "web" ? ({ overflowY: "auto", overflowX: "hidden" } as object) : {};

export type DesktopWorkspaceMode =
  | { kind: "overview" }
  | { kind: "present" }
  | { kind: "board" }
  | { kind: "demo" }
  | { kind: "compare"; baselineVersion: string; returnTo: "overview" | "present" | "board" }
  | { kind: "report"; id: string };

export type DesktopConfirmKind = "approve" | "sync" | "discard";

/** Registers strict capture + bubble Escape layering and Cmd/Ctrl+K command palette trigger on Web. */
export function useWorkspaceKeyboardLayers(params: {
  baselineMenuOpen: boolean;
  moreOpen: boolean;
  commandPaletteOpen: boolean;
  confirm: DesktopConfirmKind | null;
  drawerOpen: boolean;
  mode: DesktopWorkspaceMode;
  lightboxCloseRef: RefObject<(() => void) | null>;
  stageEscapeRef: RefObject<(() => boolean) | null>;
  onCloseMenus(): void;
  onSetCommandPaletteOpen(next: boolean | ((prev: boolean) => boolean)): void;
  onCancelConfirm(): void;
  onSetMode(next: DesktopWorkspaceMode): void;
  onCloseDrawer(): void;
}): void {
  const {
    baselineMenuOpen, moreOpen, commandPaletteOpen, confirm, drawerOpen, mode,
    lightboxCloseRef, stageEscapeRef, onCloseMenus, onSetCommandPaletteOpen,
    onCancelConfirm, onSetMode, onCloseDrawer,
  } = params;

  // Capture tier: headerMenu -> commandPalette -> confirmCard.
  useEffect(() => {
    if (Platform?.OS !== "web" || (!baselineMenuOpen && !moreOpen && !commandPaletteOpen && !confirm)) return;
    const target = typeof document !== "undefined" && typeof document.addEventListener === "function"
      ? document
      : typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : null;
    if (!target) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
      if (baselineMenuOpen || moreOpen) onCloseMenus();
      else if (commandPaletteOpen) onSetCommandPaletteOpen(false);
      else if (confirm) onCancelConfirm();
    };
    target.addEventListener("keydown", onKeyDown as EventListener, true);
    return () => target.removeEventListener("keydown", onKeyDown as EventListener, true);
  }, [baselineMenuOpen, moreOpen, commandPaletteOpen, confirm, onCloseMenus, onSetCommandPaletteOpen, onCancelConfirm]);

  // Bubble tier: lightbox -> stageEscape (presentPopover / annotate) -> compare -> drawer, plus Cmd/Ctrl+K.
  useEffect(() => {
    if (Platform?.OS !== "web") return;
    const target = typeof document !== "undefined" && typeof document.addEventListener === "function"
      ? document
      : typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : null;
    if (!target) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "k") {
        event.preventDefault(); event.stopPropagation();
        onCloseMenus(); onSetCommandPaletteOpen(v => !v);
        return;
      }
      if (event.key !== "Escape") return;
      if (lightboxCloseRef.current) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        lightboxCloseRef.current();
        return;
      }
      if (stageEscapeRef.current?.()) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        return;
      }
      if (mode.kind === "compare") {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        onSetMode({ kind: mode.returnTo });
        return;
      }
      if (drawerOpen) {
        event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation?.();
        onCloseDrawer();
      }
    };
    target.addEventListener("keydown", onKeyDown as EventListener, false);
    return () => target.removeEventListener("keydown", onKeyDown as EventListener, false);
  }, [drawerOpen, mode, lightboxCloseRef, stageEscapeRef, onCloseMenus, onSetCommandPaletteOpen, onSetMode, onCloseDrawer]);
}

export interface BuildCommandItemsParams {
  t: WorkflowTranslate;
  view: DesignView | null;
  displayedView: DesignView | null;
  workflow: DesignWorkflowFile | null;
  manifest: DesignView["manifest"] | null;
  totalArtboards: number;
  selectedArtboard: string | null;
  availableBaselines: string[];
  openByArtboard: ReadonlyMap<string, number>;
  reports: DesignView["reports"];
  primary: { key: string; label: string; disabled: boolean; onPress(): void };
  fullscreen: boolean;
  onToggleFullscreen?(): void;
  openOverview(): void;
  openPresent(artboardId?: string | null): void;
  openBoard(artboardId?: string | null): void;
  openDemo(artboardId?: string | null): void;
  openCompare(version: string): void;
  selectCatalogArtboard(artboardId: string): void;
  openReport(reportId: string): void;
  openDecisionsDrawer(): void;
  locateCommentInDrawer(commentId: string, artboardId: string): void;
  runGate(): void;
  toggleDrawer(): void;
  publish(): void;
}

export function buildDesktopCommandItems(p: BuildCommandItemsParams): CommandPaletteItem[] {
  const { t, view, displayedView, workflow, manifest, totalArtboards, selectedArtboard, availableBaselines, openByArtboard, reports, primary, fullscreen, onToggleFullscreen } = p;
  const list: CommandPaletteItem[] = [
    { id: "mode-overview", group: "mode", title: t("modeOverviewShort"), subtitle: t("catalogOverview"), icon: "FileText", onSelect: p.openOverview },
    { id: "mode-present", group: "mode", title: t("modePresentShort"), subtitle: t("desktopPresentMode"), icon: "Presentation", onSelect: () => p.openPresent() },
    { id: "mode-board", group: "mode", title: t("modeBoardShort"), subtitle: t("desktopAllArtboards"), icon: "LayoutGrid", onSelect: () => p.openBoard(null) },
  ];
  if (displayedView && totalArtboards > 0) {
    list.push({ id: "mode-demo", group: "mode", title: t("desktopDemoShort"), subtitle: t("demoModeLabel"), icon: "Play", onSelect: () => p.openDemo(selectedArtboard) });
  }
  for (const ver of availableBaselines) {
    list.push({ id: `compare-${ver}`, group: "mode", title: t("compareSelectBaseline", { version: ver }), subtitle: t("compareTitle"), badge: ver, icon: "GitCompare", onSelect: () => p.openCompare(ver) });
  }
  const stageById = new Map((view?.stages ?? []).map(s => [s.id, s]));
  const boardTitleById = new Map((view?.artboards ?? []).map(a => [a.id, a.title]));
  for (const board of view?.artboards ?? []) {
    const stage = board.stageId ? stageById.get(board.stageId) : undefined;
    const openCount = openByArtboard.get(board.id) ?? 0;
    list.push({
      id: `board-${board.id}`, group: "artboard", title: board.title,
      ...(stage ? { subtitle: stage.title } : {}),
      ...(openCount > 0 ? { badge: t("desktopCommentBadge", { count: openCount }) } : {}),
      keywords: `${board.id} ${board.file}`, icon: "Frame", onSelect: () => p.selectCatalogArtboard(board.id),
    });
  }
  for (const report of reports) {
    list.push({ id: `report-${report.id}`, group: "report", title: report.title, badge: t("directoryReport"), icon: "FileCheck2", onSelect: () => p.openReport(report.id) });
  }
  for (const decision of workflow?.decisions ?? []) {
    list.push({
      id: `decision-${decision.id}`, group: "decision", title: decision.title, subtitle: decision.context,
      badge: decision.status === "open" ? t("overviewDecisionOpen") : t("overviewDecisionResolved"),
      keywords: decision.id, icon: "CheckSquare", onSelect: p.openDecisionsDrawer,
    });
  }
  for (const comment of view?.comments ?? []) {
    const boardTitle = boardTitleById.get(comment.anchor.artboardId) ?? comment.anchor.artboardId;
    list.push({
      id: `comment-${comment.id}`, group: "comment", title: `#${comment.number ?? "?"} ${comment.body}`, subtitle: boardTitle,
      badge: comment.status === "resolved" ? t("status_resolved") : t("status_pending"),
      icon: "MessageSquare", onSelect: () => p.locateCommentInDrawer(comment.id, comment.anchor.artboardId),
    });
  }
  if (manifest) {
    list.push(
      { id: "act-gate", group: "action", title: t("desktopGateShort"), subtitle: t("gateReportTitle"), icon: "ShieldCheck", onSelect: p.runGate },
      { id: "act-drawer", group: "action", title: t("desktopDrawerToggle"), icon: "PanelRight", onSelect: p.toggleDrawer },
      { id: "act-share", group: "action", title: t("desktopShare"), icon: "Share2", onSelect: p.publish },
    );
  }
  if (workflow && !primary.disabled) {
    list.push({ id: `act-primary-${primary.key}`, group: "action", title: primary.label, icon: "Sparkles", onSelect: () => primary.onPress() });
  }
  if (onToggleFullscreen) {
    list.push({ id: "act-fullscreen", group: "action", title: fullscreen ? t("desktopExitFullscreen") : t("desktopFullscreen"), icon: fullscreen ? "Minimize2" : "Maximize2", onSelect: onToggleFullscreen });
  }
  return list;
}

export interface DesktopChromeMetaParams {
  t: WorkflowTranslate;
  isReadOnly: boolean;
  manifest: DesignView["manifest"] | null;
  workflow: DesignWorkflowFile | null;
  starter: boolean;
  view: DesignView | null;
  needsSync: boolean;
  baselineVersion: string | null;
  activeRevisionRound: RevisionRound | null;
  confirm: DesktopConfirmKind | null;
  activeBaseline: string | null;
  workingVersion: string;
  actionBusy: string | null;
  onRenameDesign?(): void;
  onPublish(): void;
  onAskAgentDraft(): void;
  onOpenConfirm(kind: DesktopConfirmKind): void;
  onStartImplementation(): void;
  onOpenDevPage(): void;
  onRefresh(): void;
  onExportZip(): void;
  onStartRevision(): void;
}

export function resolveDesktopChromeMeta(p: DesktopChromeMetaParams): {
  primary: { key: string; label: string; disabled: boolean; onPress(): void };
  baselineLabel: string;
  confirmTitle: string;
  statusTone: "neutral" | "warning" | "success" | "accent";
  moreItems: DesktopMoreItem[];
} {
  const { t, isReadOnly, manifest, workflow, starter, view, needsSync, baselineVersion, activeRevisionRound, confirm, activeBaseline, workingVersion, actionBusy, onRenameDesign } = p;

  const primary = (() => {
    if (isReadOnly || !manifest) return { key: "share", label: t("actionShare"), disabled: actionBusy !== null, onPress: p.onPublish };
    if (workflow?.state === "drafting" && starter) return { key: "ask-agent-draft", label: t("actionAskAgentDraft"), disabled: actionBusy !== null, onPress: p.onAskAgentDraft };
    if (workflow?.state === "drafting" || workflow?.state === "in_review") return { key: "confirm-design", label: t("actionConfirmDesign"), disabled: actionBusy !== null, onPress: () => p.onOpenConfirm("approve") };
    if (workflow?.state === "revising") return { key: "confirm-revision", label: t("actionConfirmRevision"), disabled: actionBusy !== null, onPress: () => p.onOpenConfirm("approve") };
    if (workflow?.state === "delivered") return { key: "share", label: t("actionShare"), disabled: actionBusy !== null, onPress: p.onPublish };
    if ((view?.devAgents.length ?? 0) === 0) return { key: "start-implementation", label: t("actionStartImplementation"), disabled: actionBusy !== null, onPress: p.onStartImplementation };
    if (needsSync) return { key: "sync-dev", label: t("actionSyncToDev"), disabled: actionBusy !== null, onPress: () => p.onOpenConfirm("sync") };
    return { key: "open-dev", label: t("actionOpenDevPage"), disabled: false, onPress: p.onOpenDevPage };
  })();

  const baselineLabel = (() => {
    if (baselineVersion) {
      return isRevisionSnapshotId(baselineVersion)
        ? t("desktopViewingRevision", { round: activeRevisionRound?.round ?? 1 })
        : t("desktopViewingBaseline", { version: baselineVersion });
    }
    if (!workflow) return "";
    if (workflow.state === "approved" || workflow.state === "implementing" || workflow.state === "delivered") return t("desktopCurrentBaseline", { version: workflow.activeBaseline ?? workflow.workingVersion });
    if (workflow.state === "revising") return t("desktopWorkingRevision", { version: workflow.workingVersion });
    if (workflow.state === "in_review") return t("desktopWorkingReview", { version: workflow.workingVersion });
    return t("desktopWorkingDraft", { version: workflow.workingVersion });
  })();

  const confirmTitle = confirm === "sync" ? t("syncTitle", { version: activeBaseline ?? workingVersion })
    : confirm === "discard" ? t("discardTitle")
      : workflow?.state === "revising" ? t("confirmRevisionTitle", { version: workingVersion }) : t("confirmDesignTitle", { version: workingVersion });

  const statusTone = isReadOnly ? "neutral" : workflow?.state === "in_review" ? "warning" : workflow?.state === "approved" || workflow?.state === "delivered" ? "success" : "accent";

  const moreItems: DesktopMoreItem[] = [
    { key: "refresh", label: t("menuRefresh"), icon: "RefreshCw", danger: false, disabled: actionBusy !== null, onPress: p.onRefresh },
    ...(!isReadOnly && workflow?.state === "drafting" && starter ? [{ key: "confirm-design", label: t("actionConfirmDesign"), icon: "CheckCircle2" as const, danger: false, disabled: actionBusy !== null, onPress: () => p.onOpenConfirm("approve") }] : []),
    ...(manifest && canPickFiles ? [{ key: "export-zip", label: t("deliverExportZip"), icon: "Download" as const, danger: false, disabled: actionBusy !== null, onPress: p.onExportZip }] : []),
    ...(onRenameDesign ? [{ key: "rename", label: t("renameDesign"), icon: "Pencil" as const, danger: false, disabled: false, onPress: onRenameDesign }] : []),
    ...(!isReadOnly && (workflow?.state === "approved" || workflow?.state === "implementing" || workflow?.state === "delivered") ? [{ key: "start-revision", label: t("desktopStartRevision"), icon: "GitBranch" as const, danger: false, disabled: actionBusy !== null, onPress: p.onStartRevision }] : []),
    ...(!isReadOnly && workflow?.state === "revising" ? [{ key: "discard-revision", label: t("menuDiscardRevision"), icon: "RotateCcw" as const, danger: true, disabled: actionBusy !== null, onPress: () => p.onOpenConfirm("discard") }] : []),
  ];

  return { primary, baselineLabel, confirmTitle, statusTone, moreItems };
}

export interface DesktopWorkspacePanesProps {
  theme: PluginTheme;
  t: WorkflowTranslate;
  resolvedHostId: string;
  workspaceId: string;
  slug: string;
  title: string;
  statusLabel: string | null;
  statusTone: "neutral" | "warning" | "success" | "accent";
  hasManifest: boolean;
  baselineLabel: string;
  baselineMenuOpen: boolean;
  moreOpen: boolean;
  moreItems: DesktopMoreItem[];
  primary: { key: string; label: string; disabled: boolean; onPress(): void };
  notice: string | null;
  publishedUrl: string | null;
  publishedDemoUrl: string | null;
  fullscreen: boolean;
  onToggleFullscreen?(): void;
  onClose?(): void;
  callRpc: CallRpc;
  hostRef: RefObject<View | null>;
  mode: DesktopWorkspaceMode;
  showCanvas: boolean;
  isReadOnly: boolean;
  sendDisabledReason: string | null;
  view: DesignView | null;
  displayedView: DesignView | null;
  workflow: DesignWorkflowFile | null;
  sessionState: { isVersionError: boolean; versionError: unknown; isError: boolean; error: unknown; isPending: boolean; isVersionPending: boolean };
  canvasStatus?: { state: "idle" | "loading" | "ready" | "error"; error?: string };
  onRetryCanvas?(): void;
  leftOpen: boolean;
  drawerOpen: boolean;
  drawerTabs: DesktopDrawerTab[];
  drawerTab: DesktopDrawerTab;
  baselineVersion: string | null;
  activeBaseline: string | null;
  activeBaselineRecord: DesignWorkflowFile["baselines"][number] | null;
  availableBaselines: string[];
  activeRevisionRound: RevisionRound | null;
  selectedArtboard: string | null;
  presentFocusSeq: number;
  selectedReport: DesignView["reports"][number] | null;
  totalArtboards: number;
  groups: ReturnType<typeof groupArtboardsByStage>["groups"];
  other: ReturnType<typeof groupArtboardsByStage>["other"];
  reports: DesignView["reports"];
  openDecisionCount: number;
  blockingDecisions: DesignWorkflowFile["decisions"];
  openByArtboard: Map<string, number>;
  commentFilter: DesktopCommentFilter;
  openComments: Comment[];
  resolvedComments: Comment[];
  shownComments: Comment[];
  pendingComments: Comment[];
  tweaks: Tweak[];
  tweakDraft: TweakValues;
  changedTweaks: number;
  revisionRounds: RevisionRound[];
  snapshotRounds: RevisionRound[];
  roundExpanded: Record<string, boolean>;
  confirm: DesktopConfirmKind | null;
  confirmTitle: string;
  actionBusy: string | null;
  actionError: string | null;
  canSendPending: boolean;
  gateResult: RunDesignGateOutput | null;
  commandPaletteOpen: boolean;
  commandItems: CommandPaletteItem[];
  onCloseMenus(): void;
  onToggleBaselineMenu(): void;
  onToggleMore(): void;
  onToggleDrawer(): void;
  onToggleGate(): void;
  onShare(): void;
  onCopyUrl(url: string, demo?: boolean): void;
  onOpenShareUrl(url: string): void;
  onDismissNotice(): void;
  onToggleLeft(): void;
  onSetMode(next: DesktopWorkspaceMode): void;
  onSetBaselineVersion(version: string | null): void;
  onSetSelectedArtboard(artboardId: string | null): void;
  onOpenOverview(): void;
  onOpenPresent(artboardId?: string | null): void;
  onOpenBoard(artboardId?: string | null): void;
  onOpenDemo(artboardId?: string | null): void;
  onSelectCatalogArtboard(artboardId: string): void;
  onOpenReport(reportId: string): void;
  onOpenCompare(version: string): void;
  onPublishDemoLink(): void;
  onAddComment(artboardId: string, body: string, anchor: Anchor): Promise<Comment>;
  onUpdateComment(id: string, patch: { body?: string; status?: CommentStatus }): Promise<Comment>;
  onDeleteComment(id: string): Promise<void>;
  onResolveDecision(decisionId: string, chosenOptionId: string | null): Promise<void>;
  onReopenDecision(decisionId: string): Promise<void>;
  onUndoReconcile(): Promise<void>;
  registerLightboxClose(closer: (() => void) | null): void;
  registerStageEscape(handler: (() => boolean) | null): void;
  onOpenCommandPalette(): void;
  onCloseCommandPalette(): void;
  onCancelConfirm(): void;
  onConfirmAction(): void;
  onSelectDrawerTab(tab: DesktopDrawerTab): void;
  onCloseDrawer(): void;
  onSelectCommentFilter(filter: DesktopCommentFilter): void;
  onLocateComment(commentId: string, artboardId: string): void;
  onMutateComment(id: string, action: "resolve" | "reopen" | "delete"): void;
  onSendPendingComments(): void;
  onSummaryCopied(): void;
  onRunGate(attachReport: boolean): void;
  onChangeTweakDraft(id: string, value: TweakValue): void;
  onCommitTweak(tweak: Tweak, raw: TweakValue): void;
  onResetTweaks(): void;
  onToggleRound(roundId: string, nextExpanded: boolean): void;
}

/** Assembles the top bar glue, left catalogue, center stage/overlays, right review drawer, and command palette. */
export function DesktopWorkspacePanes(props: DesktopWorkspacePanesProps) {
  const {
    theme, t, resolvedHostId, workspaceId, slug, title, statusLabel, statusTone, hasManifest,
    baselineLabel, baselineMenuOpen, moreOpen, moreItems, primary, notice, publishedUrl, publishedDemoUrl,
    fullscreen, onToggleFullscreen, onClose, callRpc, hostRef, mode, showCanvas, isReadOnly, sendDisabledReason,
    view, displayedView, workflow, sessionState, canvasStatus, onRetryCanvas, leftOpen, drawerOpen,
    drawerTabs, drawerTab, baselineVersion, activeBaseline, activeBaselineRecord, availableBaselines,
    activeRevisionRound, selectedArtboard, presentFocusSeq, selectedReport, totalArtboards, groups,
    other, reports, openDecisionCount, blockingDecisions, openByArtboard, commentFilter, openComments,
    resolvedComments, shownComments, pendingComments, tweaks, tweakDraft, changedTweaks, revisionRounds,
    snapshotRounds, roundExpanded, confirm, confirmTitle, actionBusy, actionError, canSendPending,
    gateResult, commandPaletteOpen, commandItems,
  } = props;
  const colors = theme.colors;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const danger = colors.statusDanger ?? accentText;

  const isDemoMode = mode.kind === "demo" && Boolean(displayedView) && !baselineVersion;

  return (
    <View style={{ flex: 1, minHeight: 0, position: "relative" as never, backgroundColor: colors.surface0 }}>
      <DesktopTopbar
        theme={theme} t={t} title={title} statusLabel={statusLabel} statusTone={statusTone}
        workflow={workflow} hasManifest={hasManifest} hasArtboards={Boolean(displayedView && totalArtboards > 0)} isReadOnly={isReadOnly}
        modeKind={mode.kind} baselineVersion={baselineVersion} baselineLabel={baselineLabel} baselineMenuOpen={baselineMenuOpen}
        snapshotRounds={snapshotRounds} drawerOpen={drawerOpen} drawerGateActive={drawerOpen && drawerTab === "gate"}
        openCommentsCount={openComments.length} moreOpen={moreOpen} moreItems={moreItems}
        primary={primary} actionBusy={actionBusy} actionError={actionError} notice={notice} publishedUrl={publishedUrl} publishedDemoUrl={publishedDemoUrl}
        gateResult={gateResult} fullscreen={fullscreen} onToggleFullscreen={onToggleFullscreen} onClose={onClose}
        onCloseMenus={props.onCloseMenus}
        onToggleBaselineMenu={props.onToggleBaselineMenu}
        onSelectBaseline={(version, openInPresent) => {
          props.onSetBaselineVersion(version);
          if (openInPresent) props.onSetMode({ kind: "present" });
          else if (mode.kind === "compare") props.onSetMode({ kind: mode.returnTo });
          props.onCloseMenus();
        }}
        onCompareBaseline={props.onOpenCompare}
        onSelectMode={next => {
          if (next === "overview") props.onOpenOverview();
          else if (next === "present") props.onOpenPresent();
          else if (next === "board") props.onOpenBoard(selectedArtboard);
          else props.onOpenDemo(selectedArtboard);
        }}
        onOpenCommandPalette={props.onOpenCommandPalette}
        onToggleGate={props.onToggleGate}
        onToggleDrawer={props.onToggleDrawer}
        onShare={props.onShare}
        onToggleMore={props.onToggleMore}
        onCopyUrl={props.onCopyUrl}
        onOpenShareUrl={props.onOpenShareUrl}
        onDismissNotice={props.onDismissNotice}
      />

      {isDemoMode && displayedView ? (
        <DesktopDemo
          theme={theme} view={displayedView} t={t} initialArtboardId={selectedArtboard}
          busy={actionBusy === "publish-demo"} onCopyDemoLink={props.onPublishDemoLink}
          onExit={() => props.onSetMode({ kind: "present" })}
        />
      ) : null}
      <View style={{ flex: 1, minHeight: 0, flexDirection: "row", display: isDemoMode ? "none" : "flex" }}>
        <DesktopSidebar
          theme={theme} t={t} leftOpen={leftOpen} modeKind={mode.kind} activeReportId={mode.kind === "report" ? mode.id : null}
          baselineVersion={baselineVersion} selectedArtboard={selectedArtboard} totalArtboards={totalArtboards}
          displayedArtboards={displayedView?.artboards ?? []} groups={groups} other={other} reports={reports} workflow={workflow}
          openDecisionCount={openDecisionCount} openByArtboard={openByArtboard}
          onToggleLeft={props.onToggleLeft} onOpenOverview={props.onOpenOverview} onOpenPresent={() => props.onOpenPresent()}
          onOpenAllBoards={() => props.onOpenBoard(null)} onSelectArtboard={props.onSelectCatalogArtboard} onOpenReport={props.onOpenReport}
        />

        <View style={{ flex: 1, minWidth: 0, minHeight: 0, position: "relative" as never }}>
          <View ref={hostRef as never} style={{ flex: 1, minHeight: 0, display: showCanvas ? "flex" : "none" }} />
            {showCanvas && canvasStatus && canvasStatus.state !== "ready" && canvasStatus.state !== "idle" ? (
              <View style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0, alignItems: "center", justifyContent: "center", gap: 10, backgroundColor: colors.surface0 }}>
                <Text style={{ color: canvasStatus.state === "error" ? danger : muted, fontSize: FONT.small, maxWidth: 420, textAlign: "center" }}>
                  {canvasStatus.state === "error" ? t("error", { error: canvasStatus.error ?? "" }) : t("loading")}
                </Text>
                {canvasStatus.state === "error" && onRetryCanvas ? (
                  <Pressable accessibilityRole="button" accessibilityLabel={t("retry")} onPress={onRetryCanvas}
                    style={{ flexShrink: 0, minHeight: 32, justifyContent: "center", paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                    <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>{t("retry")}</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
            {!showCanvas ? (
              <View style={{ position: "absolute" as never, top: 0, right: 0, bottom: 0, left: 0, backgroundColor: colors.surface0 }}>
                {baselineVersion ? (
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8, paddingHorizontal: 16, paddingVertical: 7, borderBottomWidth: 1, borderBottomColor: colors.border, backgroundColor: colors.surface1 }}>
                    <Text numberOfLines={1} style={{ flex: 1, flexShrink: 1, minWidth: 120, color: accentText, fontSize: FONT.small, fontWeight: "600" }}>
                      {isRevisionSnapshotId(baselineVersion) && activeRevisionRound
                        ? t("desktopRevisionBanner", { round: activeRevisionRound.round, time: formatShortTime(activeRevisionRound.at) })
                        : t("desktopBaselineBanner", { version: baselineVersion })}
                    </Text>
                    <View style={{ flexShrink: 0, flexDirection: "row", gap: 2, padding: 2, borderRadius: 7, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                      <Pressable accessibilityRole="button" accessibilityLabel={t("desktopSnapshotViewOverview")} onPress={() => props.onSetMode({ kind: "overview" })}
                        style={{ flexShrink: 0, minHeight: 24, paddingHorizontal: 8, justifyContent: "center", borderRadius: 5, backgroundColor: mode.kind !== "present" ? colors.surface2 : "transparent" }}>
                        <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: mode.kind !== "present" ? colors.foreground : muted, fontSize: FONT.meta, fontWeight: mode.kind !== "present" ? "600" : "400" }}>{t("desktopSnapshotViewOverview")}</Text>
                      </Pressable>
                      <Pressable accessibilityRole="button" accessibilityLabel={t("desktopSnapshotViewPresent")} onPress={() => props.onSetMode({ kind: "present" })}
                        style={{ flexShrink: 0, minHeight: 24, paddingHorizontal: 8, justifyContent: "center", borderRadius: 5, backgroundColor: mode.kind === "present" ? colors.surface2 : "transparent" }}>
                        <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: mode.kind === "present" ? colors.foreground : muted, fontSize: FONT.meta, fontWeight: mode.kind === "present" ? "600" : "400" }}>{t("desktopSnapshotViewPresent")}</Text>
                      </Pressable>
                    </View>
                    <Pressable accessibilityRole="button" accessibilityLabel={t("desktopBackToWorking")} onPress={() => props.onSetBaselineVersion(null)}
                      style={{ flexShrink: 0, minHeight: 28, justifyContent: "center", paddingHorizontal: 8, borderRadius: 7, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
                      <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopBackToWorking")}</Text>
                    </Pressable>
                  </View>
                ) : null}
                {mode.kind === "compare" && view ? (
                  <DesktopCompare
                    theme={theme} t={t} hostId={resolvedHostId} workspaceId={workspaceId} slug={slug}
                    baselineVersion={mode.baselineVersion} availableBaselines={availableBaselines} workingView={view}
                    initialArtboardId={selectedArtboard} callRpc={callRpc}
                    onChangeBaseline={nextVer => props.onSetMode({ kind: "compare", baselineVersion: nextVer, returnTo: mode.returnTo })}
                    onExit={() => props.onSetMode({ kind: mode.returnTo })}
                  />
                ) : displayedView && mode.kind === "present" ? (
                  <DesktopPresent
                    theme={theme} view={displayedView} t={t} openByArtboard={baselineVersion ? new Map() : openByArtboard}
                    readOnly={isReadOnly || baselineVersion !== null} focusArtboardId={selectedArtboard} focusSeq={presentFocusSeq}
                    onActiveArtboardChange={props.onSetSelectedArtboard} onAnnotateArtboard={id => props.onOpenBoard(id)}
                    onAddComment={props.onAddComment} onUpdateComment={props.onUpdateComment} onDeleteComment={props.onDeleteComment}
                    registerLightboxClose={props.registerLightboxClose} registerStageEscape={props.registerStageEscape}
                    onOpenCommandPalette={props.onOpenCommandPalette}
                  />
                ) : (
                  <View style={{ flex: 1, minHeight: 0, alignItems: "center" }}>
                    <View style={{ width: "100%", maxWidth: 1040, flex: 1, minHeight: 0, ...WEB_SCROLL_Y }}>
                      {!displayedView ? (
                        <View style={{ padding: 24 }}>
                          <Text style={{ color: sessionState.isVersionError ? danger : muted, fontSize: FONT.small }}>
                            {sessionState.isVersionError ? t("desktopBaselineLoadFailed", { error: describeError(sessionState.versionError) })
                              : sessionState.isError ? t("error", { error: describeError(sessionState.error) })
                                : sessionState.isPending || sessionState.isVersionPending ? t("loading") : t("desktopNoDesign")}
                          </Text>
                        </View>
                      ) : view && mode.kind === "report" && selectedReport && !baselineVersion ? (
                        <DesktopReport theme={theme} meta={selectedReport} artboards={view.artboards}
                          load={() => callRpc(getReport, { workspaceId, slug, reportId: selectedReport.id })} t={t} />
                      ) : (
                        <DesktopOverview
                          theme={theme} view={displayedView} readOnly={isReadOnly || baselineVersion !== null}
                          readOnlyReason={isReadOnly ? sendDisabledReason : null} actionBusy={actionBusy} t={t}
                          onOpenPresent={() => props.onOpenPresent()} onOpenArtboard={id => props.onOpenBoard(id)}
                          onOpenStage={stageId => {
                            const first = groupArtboardsByStage(displayedView.stages, displayedView.artboards).groups.find(g => g.stage.id === stageId)?.artboards[0];
                            props.onOpenBoard(first?.id ?? null);
                          }}
                          onOpenReport={props.onOpenReport} onResolveDecision={props.onResolveDecision}
                          onReopenDecision={props.onReopenDecision} onUndoReconcile={props.onUndoReconcile}
                        />
                      )}
                    </View>
                  </View>
                )}
              </View>
            ) : null}
            {confirm ? (
              <DesktopConfirmCard
                theme={theme} t={t} confirm={confirm} confirmTitle={confirmTitle} activeBaseline={activeBaseline}
                activeBaselineRecord={activeBaselineRecord} blockingDecisions={blockingDecisions}
                actionBusy={actionBusy} actionError={actionError}
                onCancel={props.onCancelConfirm}
                onResolveDecisions={() => { props.onCancelConfirm(); props.onOpenOverview(); }}
                onConfirm={props.onConfirmAction}
              />
            ) : null}
          </View>

          {drawerOpen ? (
            <DesktopDrawer
              theme={theme} t={t} view={view} workflow={workflow} isReadOnly={isReadOnly} baselineVersion={baselineVersion}
              activeBaseline={activeBaseline} selectedArtboard={selectedArtboard} drawerTabs={drawerTabs} drawerTab={drawerTab}
              commentFilter={commentFilter} openComments={openComments} resolvedComments={resolvedComments}
              shownComments={shownComments} pendingComments={pendingComments} openDecisionCount={openDecisionCount}
              tweaks={tweaks} tweakDraft={tweakDraft} changedTweaks={changedTweaks} revisionRounds={revisionRounds}
              snapshotRounds={snapshotRounds} roundExpanded={roundExpanded} actionBusy={actionBusy}
              canSendPending={canSendPending} gateResult={gateResult}
              onSelectTab={props.onSelectDrawerTab} onClose={props.onCloseDrawer} onSelectCommentFilter={props.onSelectCommentFilter}
              onLocateComment={props.onLocateComment} onMutateComment={props.onMutateComment}
              onSendPendingComments={props.onSendPendingComments} onSummaryCopied={props.onSummaryCopied}
              onRunGate={() => props.onRunGate(false)} onAttachGateReport={() => props.onRunGate(true)}
              onOpenGateReport={props.onOpenReport} onJumpToArtboard={id => props.onOpenBoard(id)}
              onResolveDecision={props.onResolveDecision} onReopenDecision={props.onReopenDecision}
              onChangeTweakDraft={props.onChangeTweakDraft} onCommitTweak={props.onCommitTweak}
              onResetTweaks={props.onResetTweaks}
              onViewBaseline={version => { props.onSetBaselineVersion(version); props.onSetMode({ kind: "overview" }); }}
              onCompareBaseline={props.onOpenCompare}
              onViewRevisionSnapshot={snapshotId => { props.onSetBaselineVersion(snapshotId); props.onSetMode({ kind: "present" }); }}
              onToggleRound={props.onToggleRound}
            />
          ) : null}
        </View>

      {commandPaletteOpen ? <DesktopCommandPalette theme={theme} t={t} items={commandItems} onClose={props.onCloseCommandPalette} /> : null}
    </View>
  );
}
