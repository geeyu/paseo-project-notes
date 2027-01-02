import type { PluginTheme } from "@getpaseo/plugin";
import { createContext, useContext, type ReactNode } from "react";
import type {
  Anchor,
  AttachedReportMeta,
  Comment,
  CommentStatus,
  DesignBaseline,
  DesignDecision,
  DesignRevisionSnapshot,
  DesignVersionNode,
  DesignWorkflowFile,
  Stage,
} from "../../shared/canvas/design";
import type { ArtboardView, DesignView, DevAgent, RunDesignGateOutput } from "../../shared/canvas/rpc";
import type { Tweak, TweakValue, TweakValues } from "../../shared/canvas/tweaks";
import type { RevisionRound, StageGroup } from "../../shared/canvas/view";
import type { ConfirmPresentation, WorkflowConfirmKind, WorkflowDesktopStatusTone } from "../../shared/canvas/workflow-presenter";
import type { CallRpc } from "./types";
import type { WorkflowTranslate } from "./use-design-workflow";

export interface CanvasSessionContextValue {
  theme: PluginTheme;
  t: WorkflowTranslate;
  hostId: string;
  workspaceId: string;
  slug: string | null;
  title: string;
  callRpc: CallRpc;
  isReadOnly: boolean;
  agentId: string | null;
  sendDisabledReason: string | null;
  view: DesignView | null;
  displayedView: DesignView | null;
  workflow: DesignWorkflowFile | null;
  manifest: DesignView["manifest"] | null;
  artboards: readonly ArtboardView[];
  stages: readonly Stage[];
  reports: readonly AttachedReportMeta[];
  devAgents: readonly DevAgent[];
  starter: boolean;
  activeBaseline: string | null;
  activeBaselineRecord: DesignBaseline | null;
  workingVersion: string;
  availableBaselines: readonly string[];
  versionNodes?: readonly DesignVersionNode[];
  currentVersionId?: string | null;
  primaryVersionId?: string | null;
  groups: readonly StageGroup[];
  other: readonly ArtboardView[];
  openDecisions: readonly DesignDecision[];
  openDecisionCount: number;
  blockingDecisions: readonly DesignDecision[];
  openByArtboard: ReadonlyMap<string, number>;
  openComments: readonly Comment[];
  pendingComments: readonly Comment[];
  resolvedComments: readonly Comment[];
  revisionRounds: readonly RevisionRound[];
  snapshotRounds: readonly RevisionRound[];
  needsSync: boolean;
  statusLabel: string | null;
  statusTone: WorkflowDesktopStatusTone;
  primaryAction: { key: string; label: string; disabled: boolean; onPress(): void };
  sessionState: {
    isPending: boolean;
    isError: boolean;
    error: unknown;
    isVersionPending: boolean;
    isVersionError: boolean;
    versionError: unknown;
  };
  actionBusy: string | null;
  actionError: string | null;
  gateBusy: boolean;
  gateResult: RunDesignGateOutput | null;
  resolveDecision(decisionId: string, chosenOptionId: string | null): Promise<unknown>;
  reopenDecision?(decisionId: string): Promise<void>;
  undoReconcile?(): Promise<void>;
  addComment?(artboardId: string, body: string, anchor: Anchor): Promise<Comment>;
  updateComment?(id: string, patch: { body?: string; status?: CommentStatus }): Promise<Comment | boolean | void>;
  deleteComment?(id: string): Promise<void>;
  mutateComment?(id: string, action: "resolve" | "reopen" | "delete"): void;
  sendPendingComments?(): void;
  runGate?(attachReport?: boolean): void;
  publish?(): void;
  publishDemoLink?(): void;
  refresh?(): void;
  saveVersion?(note?: string): Promise<boolean>;
  forkVersion?(fromVersionId: string, branch: string): Promise<boolean>;
  switchVersion?(versionId: string): Promise<boolean>;
  setPrimaryVersion?(versionId: string): Promise<boolean>;
  saveAsTemplate?(): Promise<void>;
}

export type DesktopWorkspaceMode =
  | { kind: "overview" }
  | { kind: "present" }
  | { kind: "board" }
  | { kind: "demo" }
  | { kind: "compare"; baselineVersion: string; rightVersionId?: string; returnTo: "overview" | "present" | "board" }
  | { kind: "report"; id: string };

export type DesktopDrawerTab = "comments" | "decisions" | "gate" | "baselines" | "tweaks";
export type DesktopCommentFilter = "pending" | "resolved" | "current" | "all";

export interface DesktopMoreItem {
  key: string;
  label: string;
  icon: "RefreshCw" | "Download" | "Pencil" | "GitBranch" | "RotateCcw" | "CheckCircle2" | "Search" | "ShieldCheck" | "Link" | "Archive" | "ArchiveRestore";
  danger: boolean;
  disabled: boolean;
  onPress(): void;
}

export interface DesktopMetaInfo {
  poolId: string | null;
  poolName: string | null;
  taskIds: readonly string[];
  taskLabels: readonly string[];
}

export interface DesktopCanvasUiSlice {
  mode: DesktopWorkspaceMode;
  setMode(next: DesktopWorkspaceMode): void;
  leftOpen: boolean;
  toggleLeft(): void;
  drawerOpen: boolean;
  setDrawerOpen(next: boolean | ((prev: boolean) => boolean)): void;
  drawerTabs: readonly DesktopDrawerTab[];
  drawerTab: DesktopDrawerTab;
  setDrawerTab(tab: DesktopDrawerTab): void;
  baselineVersion: string | null;
  setBaselineVersion(version: string | null): void;
  baselineLabel: string;
  baselineMenuOpen: boolean;
  toggleBaselineMenu(): void;
  moreOpen: boolean;
  toggleMore(): void;
  moreItems: readonly DesktopMoreItem[];
  activeRevisionRound: RevisionRound | null;
  selectedArtboard: string | null;
  setSelectedArtboard(id: string | null): void;
  presentFocusSeq: number;
  commentFilter: DesktopCommentFilter;
  setCommentFilter(filter: DesktopCommentFilter): void;
  shownComments: readonly Comment[];
  canSendPending: boolean;
  tweaks: readonly Tweak[];
  tweakDraft: TweakValues;
  changedTweaks: number;
  onChangeTweakDraft(id: string, value: TweakValue): void;
  onCommitTweak(tweak: Tweak, raw: TweakValue): void;
  onResetTweaks(): void;
  roundExpanded: Readonly<Record<string, boolean>>;
  onToggleRound(roundId: string, nextExpanded: boolean): void;
  fullscreen: boolean;
  onToggleFullscreen?(): void;
  onClose?(): void;
  notice: string | null;
  publishedUrl: string | null;
  publishedDemoUrl: string | null;
  dismissNotice(): void;
  copyUrl(url: string, demo?: boolean): void;
  openShareUrl(url: string): void;
  commandPaletteOpen: boolean;
  openCommandPalette(): void;
  closeCommandPalette(): void;
  closeMenus(): void;
  toggleGate(): void;
  toggleDrawer(): void;
  share(): void;
  openOverview(): void;
  openPresent(artboardId?: string | null): void;
  openBoard(artboardId?: string | null): void;
  openDemo(artboardId?: string | null): void;
  selectCatalogArtboard(artboardId: string): void;
  openReport(reportId: string): void;
  openCompare(version: string, rightVersionId?: string): void;
  openAddArtboard?(): void;
  openMetaLinks?(): void;
  metaInfo?: DesktopMetaInfo;
  locateComment(commentId: string, artboardId: string): void;
  onSummaryCopied(): void;
  /** Direct frame Escape handler (no DOM sniffing / fake KeyboardEvent dispatch). */
  handleTopEscape(): boolean;
}

export interface MobileCanvasMoreAction {
  key: string;
  label: string;
  section?: string;
  icon?: string;
  hint?: string;
  disabled?: boolean;
  tone?: "danger";
  onPress(): void;
}

export interface MobileCanvasUiSlice {
  showChrome: boolean;
  mode: { kind: "overview" } | { kind: "artboard"; id: string } | { kind: "report"; id: string } | null;
  activeBoard: ArtboardView | null;
  openTotal: number;
  drawerOpen: boolean;
  menuOpen: boolean;
  moreActions: readonly MobileCanvasMoreAction[];
  historyOpen: boolean;
  historyWorkflow: DesignWorkflowFile | undefined;
  historyComments: readonly Comment[];
  historyRevisions: readonly DesignRevisionSnapshot[];
  viewingVersion: string | null;
  draft: { text: string; anchor: Anchor; canExpand?: boolean; canShrink?: boolean } | null;
  savingDraft: boolean;
  draftError: string | null;
  openComment: Comment | null;
  commentBusy: boolean;
  commentError: string | null;
  gateOpen: boolean;
  commentsOpen: boolean;
  sendingComments: boolean;
  commentsError: string | null;
  onCloseDrawer(): void;
  onSelectOverview(): void;
  onSelectArtboard(id: string): void;
  onSelectReport(id: string): void;
  onCloseMenu(): void;
  onSelectVersion(version: string | null): void;
  onCloseHistory(): void;
  onResolveDecisions(): void;
  onPickStep(delta: 1 | -1): void;
  onCloseDraft(): void;
  onCancelDraft(): void;
  onChangeDraftText(text: string): void;
  onSubmitDraft(): void;
  onUpdateComment(id: string, patch: { body?: string; status?: CommentStatus }): Promise<boolean>;
  onDeleteComment(id: string): Promise<void>;
  onCloseComment(): void;
  onRerunGate(): void;
  onAttachGateReport?(): void;
  onOpenGateReport(reportId: string): void;
  onCloseGate(): void;
  onCloseComments(): void;
  onLocateComment(comment: Comment): void;
  onAddAnotherComment(): void;
  onSendPendingComments(): void;
}

export interface CanvasUiContextValue {
  confirm: WorkflowConfirmKind | null;
  confirmPresentation: ConfirmPresentation | null;
  confirmBusy: boolean;
  confirmError: string | null;
  openConfirm(kind: WorkflowConfirmKind): void;
  cancelConfirm(): void;
  executeConfirm(kind?: WorkflowConfirmKind | null): void;
  desktop?: DesktopCanvasUiSlice;
  mobile?: MobileCanvasUiSlice;
}

export const CanvasSessionContext = createContext<CanvasSessionContextValue | null>(null);
export const CanvasUiContext = createContext<CanvasUiContextValue | null>(null);

export function CanvasSessionProvider({
  value,
  children,
}: {
  value: CanvasSessionContextValue;
  children: ReactNode;
}) {
  return <CanvasSessionContext.Provider value={value}>{children}</CanvasSessionContext.Provider>;
}

export function CanvasUiProvider({
  value,
  children,
}: {
  value: CanvasUiContextValue;
  children: ReactNode;
}) {
  return <CanvasUiContext.Provider value={value}>{children}</CanvasUiContext.Provider>;
}

export function useOptionalCanvasSession(): CanvasSessionContextValue | null {
  return useContext(CanvasSessionContext);
}

export function useCanvasSession(): CanvasSessionContextValue {
  const ctx = useContext(CanvasSessionContext);
  if (!ctx) throw new Error("useCanvasSession must be used inside CanvasSessionProvider");
  return ctx;
}

export function useOptionalCanvasUi(): CanvasUiContextValue | null {
  return useContext(CanvasUiContext);
}

export function useCanvasUi(): CanvasUiContextValue {
  const ctx = useContext(CanvasUiContext);
  if (!ctx) throw new Error("useCanvasUi must be used inside CanvasUiProvider");
  return ctx;
}
