import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { BoardItem } from "../../shared/board";
import {
  deriveVersionTree,
  type ArtboardLayout,
  type Comment,
  type DesignBaseline,
  type DesignDecision,
  type DesignRevisionSnapshot,
  type DesignWorkflowFile,
} from "../../shared/canvas/design";
import type { ArtboardView, RunDesignGateOutput } from "../../shared/canvas/rpc";
import { groupRevisionRounds } from "../../shared/canvas/view";
import { deriveConfirmPresentation, flattenVersionTreeRows, type WorkflowConfirmKind } from "../../shared/canvas/workflow-presenter";
import type { Pool } from "../../shared/taxonomy";
import { fontSize, radius, SingleLineText, space, toneColor } from "../kit";
import { queryKeys, usePluginQueryClient } from "../queries/keys";
import {
  canvasReadDashboardRpc,
  canvasReadPoolsRpc,
  canvasUpdateDesignMetaRpc,
  invalidateCanvasMetaQueries,
  readCachedDashboard,
} from "./desktop-meta-rpc";
import { MobileOverlay } from "./mobile-drawer";
import { CanvasBaselineCardBody, CanvasConfirmBody, CanvasGateIssueRow, CanvasGateSummaryHeader } from "./shared-views";
import { describeError, type CallRpc } from "./types";
import { formatShortTime } from "./use-design-workflow";

export {
  MobileCommentDialog,
  MobileCommentDraftOverlay,
  MobilePendingCommentsSheet,
  pinStatusColor,
  STATUS_LABELS,
  type MobileCommentDialogProps,
  type MobileCommentDraftOverlayProps,
  type MobilePendingCommentsSheetProps,
  type MobileReviewTab,
} from "./mobile-comment-dialogs";

export type ConfirmKind = WorkflowConfirmKind;

type Translate = (key: string, values?: Record<string, string | number>) => string;
const BTN = { minHeight: 44, paddingHorizontal: 14, alignItems: "center" as const, justifyContent: "center" as const, borderRadius: radius.md };
const ROW = { flexDirection: "row" as const, alignItems: "center" as const };
const ROW_W = { ...ROW, flexWrap: "wrap" as const };
const txt = (c: ReactNode, color: string, sz: number = fontSize.small, w?: "500" | "600" | "700", extra?: object, lines?: number) => (
  <Text numberOfLines={lines} style={{ color, fontSize: sz, ...(w ? { fontWeight: w } : {}), ...extra }}>{c}</Text>
);
const btn = (
  label: string,
  onPress: () => void,
  style: object | ((s: { pressed: boolean }) => object),
  children: ReactNode,
  opts?: { key?: string; testID?: string; disabled?: boolean; selected?: boolean },
) => (
  <Pressable
    key={opts?.key}
    testID={opts?.testID}
    accessibilityRole="button"
    accessibilityLabel={label}
    accessibilityState={opts?.selected !== undefined ? { selected: opts.selected } : undefined}
    disabled={opts?.disabled}
    onPress={onPress}
    style={style as never}
  >
    {children}
  </Pressable>
);

const tn = (t: PluginTheme, k: "accent" | "success" | "warning" | "danger") =>
  [toneColor(t, k, "text"), toneColor(t, k, "soft"), toneColor(t, k, "line")] as const;

export interface MobileConfirmDialogProps {
  theme: PluginTheme;
  t: Translate;
  confirm: ConfirmKind | null;
  workflow: DesignWorkflowFile | undefined;
  activeBaseline: string | null;
  activeBaselineRecord: DesignBaseline | null;
  confirmVersion: string;
  blocking: readonly DesignDecision[];
  busy: boolean;
  error: string | null;
  onClose(): void;
  onCancel(): void;
  onResolveDecisions(): void;
  onConfirm(kind: ConfirmKind): void;
}

export function MobileConfirmDialog({
  theme, t, confirm, workflow, activeBaseline, activeBaselineRecord, confirmVersion,
  blocking, busy, error, onClose, onCancel, onResolveDecisions, onConfirm,
}: MobileConfirmDialogProps) {
  const { colors: c } = theme;
  if (!confirm || !workflow) return null;
  const p = deriveConfirmPresentation({ confirm, workflow, activeBaseline, workingVersion: confirmVersion, blockingCount: blocking.length }, t);
  const out = { ...BTN, borderWidth: 1, borderColor: c.border };
  return (
    <MobileOverlay open theme={theme} title={p.title} closeLabel={t("close")} dismissible={!busy} onClose={onClose} placement="center" zIndex={60}>
      <View style={{ gap: space.md }}>
        <CanvasConfirmBody theme={theme} t={t} confirm={confirm} activeBaseline={activeBaseline} activeBaselineRecord={activeBaselineRecord} blocking={blocking} error={error} />
        <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap", justifyContent: "flex-end" }}>
          {btn(t("cancel"), onCancel, out, txt(t("cancel"), c.foregroundMuted), { disabled: busy })}
          {p.showGoResolveDecisions ? btn(t("goResolveDecisions"), onResolveDecisions, out, txt(t("goResolveDecisions"), c.foreground), { disabled: busy }) : null}
          {btn(
            p.primaryLabel,
            () => onConfirm(confirm),
            { ...BTN, backgroundColor: p.isDestructive ? c.statusDanger : c.accent, opacity: busy ? 0.5 : 1 },
            busy ? <ActivityIndicator size="small" color={c.accentForeground} /> : txt(p.primaryLabel, c.accentForeground, fontSize.small, "600"),
            { disabled: busy },
          )}
        </View>
      </View>
    </MobileOverlay>
  );
}

export interface MobileHistoryDialogProps {
  open: boolean;
  theme: PluginTheme;
  t: Translate;
  workflow: DesignWorkflowFile | undefined;
  activeBaseline: string | null;
  comments?: readonly Comment[];
  revisions?: readonly DesignRevisionSnapshot[];
  /** Currently previewed historical baseline version or revision snapshot id (null = live working version). */
  viewingVersion?: string | null;
  isReadOnly?: boolean;
  isViewingSnapshot?: boolean;
  isDirty?: boolean;
  actionBusy?: string | null;
  onSelectVersion?(version: string | null): void;
  onSaveVersion?(note?: string): Promise<boolean> | void;
  onForkVersion?(fromVersionId: string, branch: string): Promise<boolean> | void;
  onSwitchVersion?(versionId: string): Promise<boolean> | void;
  onSetPrimaryVersion?(versionId: string): Promise<boolean> | void;
  onClose(): void;
}

export function MobileHistoryDialog({
  open, theme, t, workflow, activeBaseline, comments = [], revisions = [],
  viewingVersion = null, isReadOnly = false, isViewingSnapshot, isDirty = false, actionBusy = null,
  onSelectVersion, onSaveVersion, onForkVersion, onSwitchVersion, onSetPrimaryVersion, onClose,
}: MobileHistoryDialogProps) {
  const { colors: c } = theme;
  const [saveNote, setSaveNote] = useState("");
  const [forkOpen, setForkOpen] = useState(false);
  const [forkFromId, setForkFromId] = useState<string | null>(null);
  const [branchName, setBranchName] = useState("");
  const [roundsOpen, setRoundsOpen] = useState(false);
  useEffect(() => { if (!open) { setSaveNote(""); setForkOpen(false); setForkFromId(null); setBranchName(""); setRoundsOpen(false); } }, [open]);

  const vt = useMemo(() => deriveVersionTree(workflow), [workflow]);
  const treeRows = useMemo(() => flattenVersionTreeRows(vt.versions), [vt.versions]);
  const hasVersions = Boolean(workflow?.versions?.length);
  const baselines = workflow?.baselines ?? [];
  const rounds = useMemo(() => groupRevisionRounds(comments, revisions), [comments, revisions]);
  const viewingLabel = viewingVersion
    ? (vt.versions.find((n) => n.id === viewingVersion || n.label === viewingVersion)?.label ?? viewingVersion)
    : null;
  const hasPrimaryList = hasVersions ? vt.versions.length > 0 : baselines.length > 0;
  const busy = actionBusy !== null;
  const viewingSnapshot = isViewingSnapshot ?? (viewingVersion !== null);
  const saveDisabled = busy || viewingSnapshot;
  const [acT, acS, acL] = tn(theme, "accent");
  const [okT, okS] = tn(theme, "success");
  const [wnT, wnS, wnL] = tn(theme, "warning");

  const activeForkFromId = forkFromId ?? vt.currentVersionId ?? "";
  const activeForkFromLabel = activeForkFromId
    ? (vt.versions.find((n) => n.id === activeForkFromId)?.label ?? activeForkFromId)
    : "";
  const choose = (v: string | null) => { if (onSelectVersion) { onSelectVersion(v); onClose(); } };
  const submitSave = () => {
    if (!onSaveVersion || saveDisabled) return;
    const clean = saveNote.trim() || undefined;
    void Promise.resolve(onSaveVersion(clean)).then((ok) => { if (ok !== false) setSaveNote(""); });
  };
  const submitFork = () => {
    const clean = branchName.trim();
    if (!onForkVersion || !clean || busy) return;
    void Promise.resolve(onForkVersion(activeForkFromId, clean)).then((ok) => {
      if (ok !== false) { setBranchName(""); setForkFromId(null); setForkOpen(false); onClose(); }
    });
  };
  const pill = (bg: string, color: string, label: string, bdr = false) => (
    <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.full, backgroundColor: bg, ...(bdr ? { borderWidth: 1, borderColor: c.border } : {}) }}>
      {txt(label, color, fontSize.meta, "600")}
    </View>
  );
  const actBtn = { minHeight: 40, paddingHorizontal: space.md, alignItems: "center" as const, justifyContent: "center" as const, borderRadius: radius.md };
  const chip = { minHeight: 34, paddingHorizontal: 10, justifyContent: "center" as const, alignItems: "center" as const, borderRadius: radius.sm, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, opacity: busy ? 0.45 : 1 };
  const card = (hi: boolean, pressed = false) => ({
    gap: space.xxs, padding: space.sm, minHeight: 44, justifyContent: "center" as const, borderRadius: radius.md, borderWidth: 1,
    borderColor: hi ? c.accent : c.border, backgroundColor: hi || pressed ? c.surface2 : c.surface1,
  });

  return (
    <MobileOverlay open={open} theme={theme} title={t(hasVersions ? "mobileVersionTreeTitle" : "historyTitle")} closeLabel={t("close")} onClose={onClose} placement="sheet" zIndex={50}>
      {!isReadOnly && (onSaveVersion || onForkVersion) ? (
        <View style={{ gap: space.xs }}>
          {onSaveVersion ? (
            <TextInput
              testID="mobile-version-note-input"
              accessibilityLabel={t("versionSavePrompt")}
              placeholder={t("versionSavePrompt")}
              placeholderTextColor={c.foregroundMuted}
              value={saveNote}
              editable={!saveDisabled}
              onChangeText={setSaveNote}
              onSubmitEditing={submitSave}
              style={{ minHeight: 40, paddingHorizontal: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, color: c.foreground, fontSize: 16 }}
            />
          ) : null}
          <View style={{ flexDirection: "row", gap: space.xs }}>
            {onSaveVersion ? btn(
              t("saveVersionQuick"),
              submitSave,
              { ...actBtn, flex: 1, paddingHorizontal: space.sm, ...ROW, gap: 6, borderWidth: 1, borderColor: isDirty ? wnL : acL, backgroundColor: isDirty ? wnS : acS, opacity: saveDisabled ? 0.5 : 1 },
              txt(isDirty ? `${t("saveVersionQuick")} · ${t("versionDirty")}` : t("saveVersionQuick"), isDirty ? wnT : acT, fontSize.small, "600", undefined, 1),
              { testID: "mobile-version-save-btn", disabled: saveDisabled },
            ) : null}
            {onForkVersion ? btn(
              t("mobileNewBranch"),
              () => { setForkFromId(null); setForkOpen((v) => !v); },
              { ...actBtn, borderWidth: 1, borderColor: forkOpen ? acL : c.border, backgroundColor: forkOpen ? acS : c.surface1, opacity: busy ? 0.5 : 1 },
              txt(t("mobileNewBranch"), forkOpen ? acT : c.foreground, fontSize.small, "600"),
              { testID: "mobile-version-fork-toggle", disabled: busy },
            ) : null}
          </View>
          {forkOpen && onForkVersion ? (
            <View testID="mobile-version-fork-form" style={{ gap: space.xxs }}>
              {activeForkFromLabel ? txt(t("mobileForkFromLabel", { version: activeForkFromLabel }), acT, fontSize.meta, "600") : null}
              <View style={{ ...ROW, gap: space.xs }}>
                <TextInput testID="mobile-version-branch-input" accessibilityLabel={t("mobileBranchPlaceholder")} placeholder={t("mobileBranchPlaceholder")} placeholderTextColor={c.foregroundMuted}
                  value={branchName} editable={!busy} onChangeText={setBranchName} onSubmitEditing={submitFork}
                  style={{ flex: 1, minWidth: 0, minHeight: 40, paddingHorizontal: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, color: c.foreground, fontSize: 16 }} />
                {btn(
                  t("versionForkSubmit"),
                  submitFork,
                  { ...actBtn, backgroundColor: c.accent, opacity: busy || !branchName.trim() ? 0.5 : 1 },
                  txt(t("versionForkSubmit"), c.accentForeground, fontSize.small, "600"),
                  { testID: "mobile-version-branch-submit", disabled: busy || !branchName.trim() },
                )}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {viewingVersion && onSelectVersion ? btn(
        t("mobileHistoryReturn"),
        () => choose(null),
        ({ pressed }) => ({ minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: 1, borderColor: c.accent, backgroundColor: pressed ? c.surface2 : c.surface1, ...ROW, justifyContent: "space-between" }),
        <>
          {txt(t("mobileHistoryViewing", { version: viewingLabel ?? viewingVersion }), c.foreground, fontSize.small, "600", { flex: 1 }, 1)}
          {txt(t("mobileHistoryReturn"), acT, fontSize.small, "600")}
        </>,
      ) : null}

      <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: space.sm, paddingBottom: space.xs }}>
        {!hasPrimaryList && rounds.length === 0 ? txt(t("historyEmpty"), c.foregroundMuted) : (
          <>
            {hasVersions ? (
              <View testID="mobile-version-tree" style={{ gap: 6 }}>
                {txt(t("versionTreeTitle", { count: vt.versions.length }), c.foregroundMuted, fontSize.meta, "600")}
                {treeRows.map(({ node, depth }) => {
                  const isCur = node.id === vt.currentVersionId;
                  const isPri = node.id === vt.primaryVersionId;
                  const viewing = viewingVersion === node.id || viewingVersion === node.label;
                  const ts = Date.parse(node.createdAt);
                  const meta = [Number.isFinite(ts) ? formatShortTime(ts) : "", node.fingerprint ? node.fingerprint.slice(0, 7) : ""].filter(Boolean).join(" · ");
                  const showActs = !isReadOnly && (Boolean(onForkVersion) || (!isCur && Boolean(onSwitchVersion)) || (!isPri && Boolean(onSetPrimaryVersion)));
                  const isForkingNode = forkOpen && forkFromId === node.id;
                  const header = (
                    <>
                      <View style={{ ...ROW_W, gap: 6 }}>
                        {depth > 0 ? txt("↳", c.foregroundMuted, fontSize.meta, "700") : null}
                        {txt(node.label, c.foreground, fontSize.small, "700", { flexShrink: 1, minWidth: 0 }, 1)}
                        {pill(c.surface2, c.foregroundMuted, node.branch)}
                        {isCur ? pill(acS, acT, t("versionCurrentBadge")) : null}
                        {isCur && isDirty ? pill(wnS, wnT, t("versionDirty")) : null}
                        {isPri ? pill(okS, okT, t("versionPrimaryBadge")) : null}
                        {node.approved ? pill(c.surface0, okT, t("versionApprovedBadge"), true) : null}
                        <View style={{ flex: 1 }} />
                        {viewing ? txt(t("desktopHistoryViewingSnapshot"), acT, fontSize.meta, "700")
                          : onSelectVersion ? txt(t("desktopViewBaseline"), acT, fontSize.meta, "600") : null}
                      </View>
                      {meta ? txt(meta, c.foregroundMuted) : null}
                      {node.note ? txt(node.note, c.foreground, fontSize.small, undefined, { lineHeight: 18 }, 2) : null}
                    </>
                  );
                  return (
                    <View key={node.id}
                      style={{ ...card(viewing || isCur), marginLeft: Math.min(depth, 3) * 12, gap: space.xs }}>
                      {onSelectVersion
                        ? btn(node.label, () => choose(viewing ? null : node.id), { gap: space.xxs }, header, { testID: `mobile-version-node-${node.id}`, selected: viewing })
                        : <View testID={`mobile-version-node-${node.id}`} style={{ gap: space.xxs }}>{header}</View>}
                      {showActs ? (
                        <View style={{ ...ROW_W, gap: 6, paddingTop: 2 }}>
                          {!isCur && onSwitchVersion ? btn(
                            `${t("switchToWorking")} ${node.label}`,
                            () => void Promise.resolve(onSwitchVersion(node.id)).then((ok) => { if (ok !== false) onClose(); }),
                            chip,
                            txt(t("switchToWorking"), c.foreground, fontSize.meta, "600"),
                            { testID: `mobile-version-switch-${node.id}`, disabled: busy },
                          ) : null}
                          {onForkVersion ? btn(
                            `${t("versionFork")} ${node.label}`,
                            () => {
                              if (isForkingNode) { setForkOpen(false); setForkFromId(null); }
                              else { setForkFromId(node.id); setForkOpen(true); setBranchName(""); }
                            },
                            { ...chip, ...(isForkingNode ? { borderColor: acL, backgroundColor: acS } : {}) },
                            txt(t("versionForkShort"), isForkingNode ? acT : c.foreground, fontSize.meta, "600"),
                            { testID: `mobile-version-fork-${node.id}`, disabled: busy },
                          ) : null}
                          {!isPri && onSetPrimaryVersion ? btn(
                            `${t("versionSetPrimary")} ${node.label}`,
                            () => void onSetPrimaryVersion(node.id),
                            chip,
                            txt(t("versionSetPrimary"), c.foreground, fontSize.meta, "600"),
                            { testID: `mobile-version-primary-${node.id}`, disabled: busy },
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : baselines.length > 0 ? (
              <View style={{ gap: 6 }}>
                {txt(t("desktopHistoryBaselinesSection", { count: baselines.length }), c.foregroundMuted, fontSize.meta, "600")}
                {[...baselines].reverse().map((b) => {
                  const viewing = viewingVersion === b.version;
                  const body = (
                    <CanvasBaselineCardBody theme={theme} t={t} baseline={b} isActive={b.version === activeBaseline}
                      actions={viewing ? txt(t("desktopHistoryViewingSnapshot"), acT, fontSize.meta, "700")
                        : onSelectVersion ? txt(t("desktopViewBaseline"), acT, fontSize.meta, "600") : null} />
                  );
                  return onSelectVersion
                    ? btn(t("desktopBaselineOption", { version: b.version }), () => choose(viewing ? null : b.version), ({ pressed }) => card(viewing, pressed), body, { key: b.version, selected: viewing })
                    : <View key={b.version} style={card(false)}>{body}</View>;
                })}
              </View>
            ) : null}

            {rounds.length > 0 ? (
              <View style={{ gap: 6, marginTop: hasPrimaryList ? space.xs : 0 }}>
                {btn(
                  `${t("mobileHistoryRevisions")} (${rounds.length})`,
                  () => setRoundsOpen((v) => !v),
                  { ...ROW, justifyContent: "space-between", minHeight: 36, paddingHorizontal: space.xs },
                  <>
                    {txt(`${t("mobileHistoryRevisions")} (${rounds.length})`, c.foregroundMuted, fontSize.meta, "600")}
                    {txt(roundsOpen ? "▾" : "▸", c.foregroundMuted, fontSize.meta, "600")}
                  </>,
                  { testID: "mobile-history-revisions-toggle" },
                )}
                {roundsOpen ? rounds.map((r) => {
                  const sid = r.snapshot?.id ?? null;
                  const viewing = Boolean(sid && viewingVersion === sid);
                  const tl = formatShortTime(r.at);
                  const body = (
                    <>
                      <View style={{ ...ROW, gap: space.sm }}>
                        {txt(t(r.comments.length === 0 && r.snapshot?.trigger === "review" ? "desktopHistoryRoundReview" : "desktopHistoryRoundTitle", { round: r.round }), c.foreground, fontSize.small, "600")}
                        {r.comments.length > 0 ? txt(t("desktopHistoryRoundCount", { count: r.comments.length }), c.foregroundMuted, fontSize.meta) : null}
                        <View style={{ flex: 1 }} />
                        {viewing ? txt(t("desktopHistoryViewingSnapshot"), acT, fontSize.meta, "700")
                          : sid && onSelectVersion ? txt(t("desktopHistoryViewSnapshot"), acT, fontSize.meta, "600") : null}
                      </View>
                      {tl ? txt(tl, c.foregroundMuted) : null}
                      {r.snapshot?.summary ? txt(r.snapshot.summary, c.foreground, fontSize.small, undefined, { lineHeight: 18 }, 2) : null}
                    </>
                  );
                  return sid && onSelectVersion
                    ? btn(t("desktopRevisionOption", { round: r.round, time: tl }), () => choose(viewing ? null : sid), ({ pressed }) => card(viewing, pressed), body, { key: r.id, selected: viewing })
                    : <View key={r.id} style={card(false)}>{body}</View>;
                }) : null}
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
    </MobileOverlay>
  );
}

export interface MobileAddArtboardDialogProps {
  open: boolean;
  theme: PluginTheme;
  t: Translate;
  busy: boolean;
  onClose(): void;
  onSubmit(input: { title: string; layout: ArtboardLayout }): Promise<void> | void;
}

export function MobileAddArtboardDialog({ open, theme, t, busy, onClose, onSubmit }: MobileAddArtboardDialogProps) {
  const { colors: c } = theme;
  const [title, setTitle] = useState("");
  const [layout, setLayout] = useState<ArtboardLayout>("fixed");
  useEffect(() => { if (open) { setTitle(""); setLayout("fixed"); } }, [open]);
  const [acT, acS, acL] = tn(theme, "accent");
  const submit = () => { const clean = title.trim(); if (clean && !busy) void onSubmit({ title: clean, layout }); };
  return (
    <MobileOverlay open={open} theme={theme} title={t("mobileAddArtboard")} closeLabel={t("close")} dismissible={!busy} onClose={onClose} placement="center" zIndex={55}
      footer={
        <>
          {btn(t("cancel"), onClose, { ...BTN, borderWidth: 1, borderColor: c.border }, txt(t("cancel"), c.foregroundMuted), { disabled: busy })}
          {btn(t("mobileAddArtboard"), submit, { ...BTN, backgroundColor: c.accent, opacity: busy || !title.trim() ? 0.5 : 1 }, txt(t("mobileAddArtboard"), c.accentForeground, fontSize.small, "600"), { testID: "mobile-add-artboard-submit", disabled: busy || !title.trim() })}
        </>
      }
    >
      <View style={{ gap: space.sm }}>
        <TextInput testID="mobile-add-artboard-title" accessibilityLabel={t("addArtboardTitlePlaceholder")} placeholder={t("addArtboardTitlePlaceholder")} placeholderTextColor={c.foregroundMuted}
          value={title} editable={!busy} onChangeText={setTitle} onSubmitEditing={submit}
          style={{ minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, color: c.foreground, fontSize: 16 }} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
          {([
            ["fixed", "mobile-add-artboard-preset-mobile", `${t("demoMobile")} (390px)`],
            ["diagram", "mobile-add-artboard-preset-diagram", `${t("mobilePresetDiagram")} (1200px)`],
            ["flow", "mobile-add-artboard-preset-desktop", `${t("demoDesktop")} (1440px)`],
          ] as const).map(([id, testID, label]) => {
            const on = layout === id;
            return btn(
              label,
              () => setLayout(id),
              { flexGrow: 1, minWidth: 100, minHeight: 44, paddingHorizontal: space.sm, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: on ? acL : c.border, backgroundColor: on ? acS : c.surface1 },
              txt(label, on ? acT : c.foreground, fontSize.small, on ? "600" : "500", undefined, 1),
              { key: id, testID, disabled: busy, selected: on },
            );
          })}
        </View>
      </View>
    </MobileOverlay>
  );
}

const MOBILE_BOARD_WIDTH_PRESETS = [390, 768, 1200, 1440] as const;

export interface MobileEditArtboardDialogProps {
  open: boolean;
  theme: PluginTheme;
  t: Translate;
  artboard: Pick<ArtboardView, "id" | "title" | "width"> | null;
  canDelete: boolean;
  busy: boolean;
  onClose(): void;
  onSubmit(input: { artboardId: string; title: string; width?: number }): Promise<boolean> | boolean | void;
  onRequestDelete?(artboard: Pick<ArtboardView, "id" | "title">): void;
}

export function MobileEditArtboardDialog({
  open,
  theme,
  t,
  artboard,
  canDelete,
  busy,
  onClose,
  onSubmit,
  onRequestDelete,
}: MobileEditArtboardDialogProps) {
  const { colors: c } = theme;
  const [title, setTitle] = useState("");
  const [widthText, setWidthText] = useState("");
  useEffect(() => {
    if (open && artboard) {
      setTitle(artboard.title);
      setWidthText(artboard.width ? String(artboard.width) : "");
    }
  }, [open, artboard]);

  const [acT, acS, acL] = tn(theme, "accent");
  const parsedW = Number(widthText);
  const widthValid = !widthText.trim() || (Number.isFinite(parsedW) && parsedW >= 280 && parsedW <= 2560);
  const canSubmit = Boolean(artboard && title.trim() && widthValid);
  const submit = () => {
    if (!artboard || !canSubmit || busy) return;
    void onSubmit({
      artboardId: artboard.id,
      title: title.trim(),
      ...(widthText.trim() && Number.isFinite(parsedW) ? { width: Math.round(parsedW) } : {}),
    });
  };
  const inp = {
    minHeight: 44,
    paddingHorizontal: space.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surface1,
    color: c.foreground,
    fontSize: 16,
  };

  return (
    <MobileOverlay
      open={open && Boolean(artboard)}
      theme={theme}
      title={t("mobileEditArtboard")}
      closeLabel={t("close")}
      dismissible={!busy}
      onClose={onClose}
      placement="center"
      zIndex={55}
      footer={
        <>
          {canDelete && artboard && onRequestDelete ? btn(
            t("deleteArtboard"),
            () => onRequestDelete({ id: artboard.id, title: artboard.title }),
            { ...BTN, marginRight: "auto", borderWidth: 1, borderColor: c.border },
            txt(t("deleteArtboard"), c.statusDanger, fontSize.small, "600"),
            { testID: "mobile-edit-artboard-delete-btn", disabled: busy },
          ) : null}
          {btn(t("cancel"), onClose, { ...BTN, borderWidth: 1, borderColor: c.border }, txt(t("cancel"), c.foregroundMuted), { disabled: busy })}
          {btn(
            t("save"),
            submit,
            { ...BTN, backgroundColor: c.accent, opacity: busy || !canSubmit ? 0.5 : 1 },
            busy ? <ActivityIndicator size="small" color={c.accentForeground} /> : txt(t("save"), c.accentForeground, fontSize.small, "600"),
            { testID: "mobile-edit-artboard-submit", disabled: busy || !canSubmit },
          )}
        </>
      }
    >
      <View style={{ gap: space.sm }}>
        <TextInput
          testID="mobile-edit-artboard-title"
          accessibilityLabel={t("renameArtboard")}
          placeholder={t("addArtboardTitlePlaceholder")}
          placeholderTextColor={c.foregroundMuted}
          value={title}
          editable={!busy}
          onChangeText={setTitle}
          onSubmitEditing={submit}
          style={inp}
        />
        <Text style={{ color: c.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("artboardWidthLabel")}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
          {MOBILE_BOARD_WIDTH_PRESETS.map((w) => {
            const on = widthText === String(w);
            return btn(
              `${w}px`,
              () => setWidthText(String(w)),
              { minHeight: 44, minWidth: 68, paddingHorizontal: space.sm, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: on ? acL : c.border, backgroundColor: on ? acS : c.surface1 },
              <SingleLineText style={{ color: on ? acT : c.foreground, fontSize: fontSize.small, fontWeight: on ? "600" : "500" }}>{`${w}px`}</SingleLineText>,
              { key: String(w), testID: `mobile-edit-artboard-width-${w}`, disabled: busy, selected: on },
            );
          })}
        </View>
        <TextInput
          testID="mobile-edit-artboard-width-input"
          accessibilityLabel={t("artboardWidthLabel")}
          placeholder="280–2560"
          placeholderTextColor={c.foregroundMuted}
          keyboardType="numeric"
          value={widthText}
          editable={!busy}
          onChangeText={(next) => setWidthText(next.replace(/[^0-9]/g, ""))}
          onSubmitEditing={submit}
          style={{ ...inp, borderColor: widthValid ? c.border : c.statusDanger }}
        />
      </View>
    </MobileOverlay>
  );
}

export interface MobileDeleteArtboardConfirmDialogProps {
  open: boolean;
  theme: PluginTheme;
  t: Translate;
  artboard: Pick<ArtboardView, "id" | "title"> | null;
  busy: boolean;
  onClose(): void;
  onConfirm(artboardId: string): Promise<boolean> | boolean | void;
}

export function MobileDeleteArtboardConfirmDialog({
  open,
  theme,
  t,
  artboard,
  busy,
  onClose,
  onConfirm,
}: MobileDeleteArtboardConfirmDialogProps) {
  const { colors: c } = theme;
  return (
    <MobileOverlay
      open={open && Boolean(artboard)}
      theme={theme}
      title={t("deleteArtboard")}
      closeLabel={t("close")}
      dismissible={!busy}
      onClose={onClose}
      placement="center"
      zIndex={60}
      footer={
        <>
          {btn(t("cancel"), onClose, { ...BTN, borderWidth: 1, borderColor: c.border }, txt(t("cancel"), c.foregroundMuted), { disabled: busy })}
          {btn(
            t("confirmDelete"),
            () => { if (artboard && !busy) void onConfirm(artboard.id); },
            { ...BTN, backgroundColor: c.statusDanger, opacity: busy ? 0.5 : 1 },
            busy ? <ActivityIndicator size="small" color={c.accentForeground} /> : txt(t("confirmDelete"), c.accentForeground, fontSize.small, "600"),
            { testID: "mobile-delete-artboard-confirm-btn", disabled: busy },
          )}
        </>
      }
    >
      <Text style={{ color: c.foregroundMuted, fontSize: fontSize.small, lineHeight: 20 }}>
        {artboard ? t("deleteArtboardConfirm", { title: artboard.title }) : ""}
      </Text>
    </MobileOverlay>
  );
}

export interface MobileMetaLinksSavedPayload {
  poolId: string | null;
  poolName: string | null;
  taskIds: string[];
  taskLabels: string[];
}

export interface MobileMetaLinksSheetProps {
  open: boolean;
  theme: PluginTheme;
  t: Translate;
  hostId: string;
  designKey: string;
  slug: string;
  currentPoolId: string | null;
  currentTaskIds: readonly string[];
  callRpc: CallRpc;
  onClose(): void;
  onSaved(payload: MobileMetaLinksSavedPayload): void;
}

function extractMobileActiveTasks(dashboard: unknown): BoardItem[] {
  if (!dashboard || typeof dashboard !== "object" || !("boards" in dashboard) || !Array.isArray(dashboard.boards)) return [];
  const list: BoardItem[] = [];
  for (const board of dashboard.boards) {
    if (!board || typeof board !== "object" || !("items" in board) || !Array.isArray(board.items)) continue;
    for (const raw of board.items) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Partial<BoardItem>;
      if (typeof item.id !== "string" || typeof item.title !== "string" || item.deletedAt != null || item.kind === "prompt") continue;
      list.push(item as BoardItem);
    }
  }
  return list.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
}

export function MobileMetaLinksSheet({
  open,
  theme,
  t,
  hostId,
  designKey,
  slug,
  currentPoolId,
  currentTaskIds,
  callRpc,
  onClose,
  onSaved,
}: MobileMetaLinksSheetProps) {
  const { colors: c } = theme;
  const queryClient = usePluginQueryClient();
  const [pools, setPools] = useState<Pool[]>([]);
  const [tasks, setTasks] = useState<BoardItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draftPoolId, setDraftPoolId] = useState<string | null>(currentPoolId);
  const [draftTaskIds, setDraftTaskIds] = useState<string[]>([...currentTaskIds]);
  const [taskQuery, setTaskQuery] = useState("");
  const mountedRef = useRef(true);
  const wasOpenRef = useRef(false);
  const latestInitialRef = useRef({ currentPoolId, currentTaskIds });
  latestInitialRef.current = { currentPoolId, currentTaskIds };
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    const opening = !wasOpenRef.current;
    wasOpenRef.current = true;
    if (!opening) return;
    setDraftPoolId(latestInitialRef.current.currentPoolId);
    setDraftTaskIds([...latestInitialRef.current.currentTaskIds]);
    setTaskQuery("");
    setError(null);
    let alive = true;
    setLoading(true);
    const cachedTax = queryClient.getQueryData<{ pools?: Pool[] }>(queryKeys.taxonomy(hostId));
    const cachedTasks = extractMobileActiveTasks(readCachedDashboard(queryClient, hostId));
    if (cachedTax?.pools) setPools(cachedTax.pools);
    if (cachedTasks.length > 0) setTasks(cachedTasks);
    void Promise.all([
      callRpc(canvasReadPoolsRpc, {}).catch(() => null),
      callRpc(canvasReadDashboardRpc, {}).catch(() => null),
    ]).then(([taxRes, dashRes]) => {
      if (!alive) return;
      if (taxRes && typeof taxRes === "object" && "pools" in taxRes && Array.isArray((taxRes as { pools?: Pool[] }).pools)) {
        setPools((taxRes as { pools: Pool[] }).pools);
      }
      const nextTasks = extractMobileActiveTasks(dashRes);
      if (nextTasks.length > 0 || !cachedTasks.length) setTasks(nextTasks);
    }).finally(() => {
      if (alive) setLoading(false);
    });
    return () => { alive = false; };
  }, [callRpc, hostId, open, queryClient]);

  const filteredTasks = useMemo(() => {
    const q = taskQuery.trim().toLowerCase();
    return q ? tasks.filter((item) => item.title.toLowerCase().includes(q)) : tasks;
  }, [taskQuery, tasks]);

  const [acT, acS, acL] = tn(theme, "accent");
  const accentMark = toneColor(theme, "accent", "mark");
  const toggleTask = (id: string) =>
    setDraftTaskIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));

  const handleSave = () => {
    if (saving || !slug) return;
    setSaving(true);
    setError(null);
    void callRpc(canvasUpdateDesignMetaRpc, {
      key: designKey,
      slug,
      poolId: draftPoolId,
      taskIds: draftTaskIds,
      noteId: draftTaskIds[0] ?? null,
    })
      .then(() => invalidateCanvasMetaQueries(queryClient, hostId, true))
      .then(() => {
        if (!mountedRef.current) return;
        const poolName = draftPoolId ? (pools.find((p) => p.id === draftPoolId)?.name ?? null) : null;
        const taskTitleById = new Map(tasks.map((item) => [item.id, item.title]));
        onSaved({
          poolId: draftPoolId,
          poolName,
          taskIds: draftTaskIds,
          taskLabels: draftTaskIds.map((id) => taskTitleById.get(id) ?? id),
        });
        onClose();
      })
      .catch((failure) => {
        if (mountedRef.current) setError(t("actionFailed", { error: describeError(failure) }));
      })
      .finally(() => {
        if (mountedRef.current) setSaving(false);
      });
  };

  const poolItems: Array<{ id: string | null; label: string; testID: string }> = [
    { id: null, label: t("metaUnassigned"), testID: "mobile-meta-links-pool-none" },
    ...pools.map((p) => ({ id: p.id, label: p.name, testID: `mobile-meta-links-pool-${p.id}` })),
  ];
  const taskRows: Array<{ id: string | null; label: string; testID: string; picked: boolean }> = [
    { id: null, label: t("metaNoTasks"), testID: "mobile-meta-links-task-none", picked: draftTaskIds.length === 0 },
    ...filteredTasks.map((item) => ({
      id: item.id,
      label: item.title,
      testID: `mobile-meta-links-task-${item.id}`,
      picked: draftTaskIds.includes(item.id),
    })),
  ];

  return (
    <MobileOverlay
      open={open}
      theme={theme}
      title={t("metaLinksTitle")}
      closeLabel={t("close")}
      dismissible={!saving}
      onClose={onClose}
      placement="sheet"
      zIndex={55}
      footer={
        <>
          {btn(t("cancel"), onClose, { ...BTN, borderWidth: 1, borderColor: c.border }, txt(t("cancel"), c.foregroundMuted), { disabled: saving })}
          {btn(
            t("save"),
            handleSave,
            { ...BTN, backgroundColor: c.accent, opacity: saving ? 0.5 : 1 },
            saving ? <ActivityIndicator size="small" color={c.accentForeground} /> : txt(t("save"), c.accentForeground, fontSize.small, "600"),
            { testID: "mobile-meta-links-save-btn", disabled: saving },
          )}
        </>
      }
    >
      {error ? <Text style={{ color: c.statusDanger, fontSize: fontSize.small }}>{error}</Text> : null}
      <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: space.md, paddingBottom: space.xs }}>
        <View style={{ gap: space.xs }}>
          {txt(t("metaProjectLabel"), c.foregroundMuted, fontSize.meta, "600")}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {poolItems.map((item) => {
              const selected = draftPoolId === item.id;
              return btn(
                item.label,
                () => setDraftPoolId(item.id),
                { minHeight: 44, paddingHorizontal: space.md, justifyContent: "center", borderRadius: radius.full, borderWidth: 1, borderColor: selected ? acL : c.border, backgroundColor: selected ? acS : c.surface1 },
                <SingleLineText style={{ color: selected ? acT : c.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "500" }}>{item.label}</SingleLineText>,
                { key: item.testID, testID: item.testID, disabled: saving, selected },
              );
            })}
          </View>
        </View>
        <View style={{ gap: space.xs }}>
          {txt(t("metaTasksLabel"), c.foregroundMuted, fontSize.meta, "600")}
          {tasks.length > 5 ? (
            <TextInput
              testID="mobile-meta-links-task-search"
              accessibilityLabel={t("sidebarSearchPlaceholder")}
              placeholder={t("sidebarSearchPlaceholder")}
              placeholderTextColor={c.foregroundMuted}
              value={taskQuery}
              editable={!saving}
              onChangeText={setTaskQuery}
              style={{ minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, color: c.foreground, fontSize: 16 }}
            />
          ) : null}
          {loading && tasks.length === 0 ? txt(t("loading"), c.foregroundMuted, fontSize.meta) : null}
          {taskRows.map((row) =>
            btn(
              row.label,
              () => (row.id === null ? setDraftTaskIds([]) : toggleTask(row.id)),
              { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 44, paddingHorizontal: space.md, borderRadius: radius.md, borderWidth: 1, borderColor: row.picked ? acL : c.border, backgroundColor: row.picked ? acS : c.surface1 },
              <>
                <Icon name={row.picked ? "CheckSquare" : "Square"} size={15} color={row.picked ? accentMark : c.foregroundMuted} />
                <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: fontSize.small }}>{row.label}</Text>
              </>,
              { key: row.testID, testID: row.testID, disabled: saving, selected: row.picked },
            ),
          )}
        </View>
      </ScrollView>
    </MobileOverlay>
  );
}

export interface MobileArtboardSourceResult {
  rawHtml: string;
  source: string;
  isBlocksTemplate: boolean;
}

export interface MobileEditContentInput {
  artboardId: string;
  mode: "blocks" | "html";
  title?: string;
  subtitle?: string;
  blocks?: Array<{ heading: string; body: string }>;
  html?: string;
  expectedSource?: string;
  allowDestructiveOverwrite?: boolean;
}

function isMobileUnimplementedSourceRpcError(error: unknown): boolean {
  const msg = describeError(error);
  return /^unexpected\s+project-notes\.canvas\./i.test(msg) || /unsupported rpc/i.test(msg);
}

function isMobileArtboardConflictError(error: unknown): boolean {
  if (error && typeof error === "object") {
    const rec = error as { name?: unknown; code?: unknown; status?: unknown; statusCode?: unknown };
    if (rec.name === "ConflictError") return true;
    if (rec.status === 409 || rec.statusCode === 409 || rec.code === 409) return true;
    if (typeof rec.code === "string" && /conflict/i.test(rec.code)) return true;
  }
  const msg = describeError(error);
  return /\b409\b|conflict|changed on disk|out of date|stale source|已被修改|发生冲突|版本冲突/i.test(msg);
}

function detectMobileFallbackBlocksTemplate(html: string | null | undefined): boolean {
  const raw = (html ?? "").trim();
  if (!raw) return true;
  const hasBlocksMarkers =
    /data-dc-id=["']board-blocks["']/i.test(raw)
    || /class=["'][^"']*\bblock-card\b[^"']*["']/i.test(raw)
    || /data-dc-id=["']board-header["']/i.test(raw);
  if (hasBlocksMarkers && !/<(?:script|svg|canvas|iframe|form|table)\b/i.test(raw)) {
    return true;
  }
  if (/<(?:script|style|svg|canvas|iframe|form|table|input|select|textarea|button|nav|video|audio)\b/i.test(raw)) {
    return false;
  }
  if (/\sstyle\s*=/i.test(raw) || /\son[a-z]+\s*=/i.test(raw)) {
    return false;
  }
  return true;
}

function stripMobileHtml(raw: string): string {
  return raw
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseMobileArtboardHtml(fallbackTitle: string, html: string | null | undefined) {
  const s = (html ?? "").replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, "");
  const h1 = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(s);
  const title = fallbackTitle.trim() || (h1 ? stripMobileHtml(h1[1]!) : "");
  const sub = /<[^>]*data-dc-id=["'](?:board-subtitle|board-description|subtitle)["'][^>]*>([\s\S]*?)<\/[a-z0-9]+>/i.exec(s);
  const subtitle = sub ? stripMobileHtml(sub[1]!) : "";
  const blocks: Array<{ heading: string; body: string }> = [];
  const secRe = /<(?:section|article)\b[^>]*>([\s\S]*?)<\/(?:section|article)>/gi;
  let m: RegExpExecArray | null;
  while ((m = secRe.exec(s)) !== null && blocks.length < 12) {
    const hm = /<h[2-4]\b[^>]*>([\s\S]*?)<\/h[2-4]>/i.exec(m[1]!);
    const heading = hm ? stripMobileHtml(hm[1]!) : "";
    const body = stripMobileHtml(hm ? m[1]!.slice(hm.index + hm[0].length) : m[1]!);
    if (heading || body) blocks.push({ heading, body });
  }
  if (!blocks.length) {
    const bodyText = stripMobileHtml(/<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(s)?.[1] ?? s)
      .split("\n").map((l) => l.trim()).filter((l) => l && l !== title && l !== subtitle).join("\n");
    blocks.push({ heading: "", body: bodyText });
  }
  return { title, subtitle, blocks };
}

export interface MobileEditContentDialogProps {
  open: boolean;
  theme: PluginTheme;
  t: Translate;
  busy: boolean;
  artboard: (Pick<ArtboardView, "id" | "title" | "html"> & { source?: string }) | null;
  loadSource?(artboardId: string): Promise<MobileArtboardSourceResult | null>;
  onClose(): void;
  onSubmit(input: MobileEditContentInput): Promise<void> | void;
}

export function MobileEditContentDialog({ open, theme, t, busy, artboard, loadSource, onClose, onSubmit }: MobileEditContentDialogProps) {
  const { colors: c } = theme;
  const [mode, setMode] = useState<"blocks" | "html">("blocks");
  const [title, setTitle] = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [blocks, setBlocks] = useState<Array<{ heading: string; body: string }>>([{ heading: "", body: "" }]);
  const [html, setHtml] = useState("");
  const [expectedSource, setExpectedSource] = useState<string | null>(null);
  const [isBlocksTemplate, setIsBlocksTemplate] = useState(true);
  const [loadingSource, setLoadingSource] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [destructiveConfirmed, setDestructiveConfirmed] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const initializedBoardIdRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const loadSourceRef = useRef(loadSource);
  loadSourceRef.current = loadSource;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const applySourceSnapshot = useCallback((
    fallbackTitle: string,
    rawHtml: string,
    sourceHash: string | null,
    blocksTemplate: boolean,
  ) => {
    const parsed = parseMobileArtboardHtml(fallbackTitle, rawHtml);
    setTitle(parsed.title);
    setSubtitle(parsed.subtitle);
    setBlocks(parsed.blocks);
    setHtml(rawHtml);
    setExpectedSource(sourceHash);
    setIsBlocksTemplate(blocksTemplate);
    setMode(blocksTemplate ? "blocks" : "html");
    setDestructiveConfirmed(false);
    setLoadError(null);
    setConflictError(null);
    setError(null);
  }, []);

  const fetchSource = useCallback((target: Pick<ArtboardView, "id" | "title" | "html"> & { source?: string }) => {
    const seq = ++loadSeqRef.current;
    setLoadError(null);
    setConflictError(null);
    setError(null);
    setDestructiveConfirmed(false);
    const loader = loadSourceRef.current;
    if (!loader) {
      setLoadingSource(false);
      applySourceSnapshot(target.title, target.html ?? "", target.source ?? null, detectMobileFallbackBlocksTemplate(target.html));
      return;
    }
    setLoadingSource(true);
    let pending: Promise<MobileArtboardSourceResult | null>;
    try {
      pending = Promise.resolve(loader(target.id));
    } catch (syncFailure) {
      pending = Promise.reject(syncFailure);
    }
    void pending
      .then((res) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        if (res) {
          applySourceSnapshot(target.title, res.rawHtml, res.source, res.isBlocksTemplate);
        } else {
          applySourceSnapshot(target.title, target.html ?? "", target.source ?? null, detectMobileFallbackBlocksTemplate(target.html));
        }
        setLoadingSource(false);
      })
      .catch((failure) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        if (isMobileUnimplementedSourceRpcError(failure)) {
          applySourceSnapshot(target.title, target.html ?? "", target.source ?? null, detectMobileFallbackBlocksTemplate(target.html));
        } else {
          setLoadError(t("editContentLoadFailed", { error: describeError(failure) }));
        }
        setLoadingSource(false);
      });
  }, [applySourceSnapshot, t]);

  useEffect(() => {
    if (!open || !artboard) {
      initializedBoardIdRef.current = null;
      loadSeqRef.current += 1;
      setLoadingSource(false);
      setLoadError(null);
      setConflictError(null);
      setError(null);
      setDestructiveConfirmed(false);
      return;
    }
    if (initializedBoardIdRef.current === artboard.id) return;
    initializedBoardIdRef.current = artboard.id;
    fetchSource(artboard);
  }, [open, artboard, fetchSource]);

  const [acT, acS, acL] = tn(theme, "accent");
  const [dgT, dgS, dgL] = tn(theme, "danger");
  const [wnT, wnS, wnL] = tn(theme, "warning");
  const dangerMark = toneColor(theme, "danger", "mark");
  const warnMark = toneColor(theme, "warning", "mark");
  const inp = { minHeight: 42, paddingHorizontal: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, color: c.foreground, fontSize: 16 };
  const isDestructiveBlocksMode = !loadingSource && !loadError && !isBlocksTemplate && mode === "blocks";
  const formDisabled = busy || loadingSource || Boolean(loadError);
  const canSave =
    Boolean(artboard)
    && !loadingSource
    && !loadError
    && !conflictError
    && (!isDestructiveBlocksMode || destructiveConfirmed)
    && (mode === "html" ? Boolean(html.trim()) : Boolean(title.trim()));

  const switchMode = (next: "blocks" | "html") => {
    setMode(next);
    setDestructiveConfirmed(false);
    setError(null);
  };

  const submit = () => {
    if (!artboard || !canSave || busy) return;
    setError(null);
    setConflictError(null);
    const cleanTitle = title.trim();
    const cleanSub = subtitle.trim();
    const payload: MobileEditContentInput = mode === "html"
      ? {
          artboardId: artboard.id,
          mode: "html",
          ...(cleanTitle ? { title: cleanTitle } : {}),
          html,
          ...(expectedSource ? { expectedSource } : {}),
        }
      : {
          artboardId: artboard.id,
          mode: "blocks",
          title: cleanTitle,
          ...(cleanSub ? { subtitle: cleanSub } : {}),
          blocks: blocks.map((b) => ({ heading: b.heading.trim(), body: b.body.trim() })).filter((b) => b.heading || b.body),
          ...(expectedSource ? { expectedSource } : {}),
          ...(isDestructiveBlocksMode && destructiveConfirmed ? { allowDestructiveOverwrite: true } : {}),
        };
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(onSubmit(payload));
    } catch (syncFailure) {
      pending = Promise.reject(syncFailure);
    }
    void pending.catch((failure) => {
        if (!mountedRef.current) return;
        if (isMobileArtboardConflictError(failure)) {
          setConflictError(t("editContentConflictMessage"));
          setError(null);
        } else {
          setError(describeError(failure));
        }
      });
  };

  const renderReloadBtn = (color: string, border: string, disabled: boolean) =>
    artboard
      ? btn(
          t("editContentReloadSource"),
          () => fetchSource(artboard),
          { minHeight: 40, paddingHorizontal: space.md, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: 6, borderRadius: radius.md, borderWidth: 1, borderColor: border, backgroundColor: c.surface0 },
          <>
            <Icon name="RefreshCw" size={14} color={color} />
            {txt(t("editContentReloadSource"), color, fontSize.small, "600")}
          </>,
          { testID: "mobile-edit-content-reload-source", disabled },
        )
      : null;

  const box = (border: string, bg: string) => ({ gap: space.xs, padding: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: border, backgroundColor: bg });

  return (
    <MobileOverlay
      open={open && Boolean(artboard)}
      theme={theme}
      title={t("editArtboardContent")}
      closeLabel={t("close")}
      dismissible={!busy}
      onClose={onClose}
      placement="sheet"
      zIndex={55}
      footer={
        <>
          {btn(t("cancel"), onClose, { ...BTN, borderWidth: 1, borderColor: c.border }, txt(t("cancel"), c.foregroundMuted), { disabled: busy })}
          {btn(
            t("save"),
            submit,
            { ...BTN, backgroundColor: isDestructiveBlocksMode ? (c.statusDanger ?? dangerMark) : c.accent, opacity: busy || !canSave ? 0.5 : 1 },
            txt(t("save"), c.accentForeground, fontSize.small, "600"),
            { testID: "mobile-edit-content-submit", disabled: busy || !canSave },
          )}
        </>
      }
    >
      <View style={{ flexDirection: "row", gap: space.xs }}>
        {([
          ["blocks", "mobile-edit-content-tab-blocks", t("editContentTabBlocks")],
          ["html", "mobile-edit-content-tab-html", t("editContentTabHtml")],
        ] as const).map(([id, testID, label]) => {
          const on = mode === id;
          return btn(
            label,
            () => switchMode(id),
            { flex: 1, minHeight: 38, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: on ? acL : c.border, backgroundColor: on ? acS : c.surface1, opacity: formDisabled ? 0.55 : 1 },
            txt(label, on ? acT : c.foreground, fontSize.small, on ? "600" : "500"),
            { key: id, testID, disabled: formDisabled, selected: on },
          );
        })}
      </View>

      {conflictError && artboard ? (
        <View testID="mobile-edit-content-conflict-banner" style={box(wnL, wnS)}>
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
            <Icon name="AlertTriangle" size={16} color={warnMark} />
            <Text style={{ flex: 1, minWidth: 0, color: wnT, fontSize: fontSize.small, fontWeight: "600", lineHeight: 19 }}>{conflictError}</Text>
          </View>
          {renderReloadBtn(wnT, wnL, formDisabled)}
        </View>
      ) : null}

      {error && !conflictError ? (
        <Text style={{ color: dgT, fontSize: fontSize.small }}>{error}</Text>
      ) : null}

      {loadingSource ? (
        <View testID="mobile-edit-content-loading" style={{ minHeight: 140, alignItems: "center", justifyContent: "center", gap: space.sm, paddingVertical: space.lg }}>
          <ActivityIndicator size="small" color={acT} />
          {txt(t("editContentLoadingSource"), c.foregroundMuted, fontSize.small)}
        </View>
      ) : loadError && artboard ? (
        <View testID="mobile-edit-content-load-error" style={{ ...box(dgL, dgS), minHeight: 140, alignItems: "center", justifyContent: "center", gap: space.sm, padding: space.md }}>
          <Text style={{ color: dgT, fontSize: fontSize.small, textAlign: "center" }}>{loadError}</Text>
          {renderReloadBtn(dgT, dgL, busy)}
        </View>
      ) : (
        <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: space.sm, paddingBottom: space.xs }}>
          {!isBlocksTemplate && mode === "html" ? (
            <View testID="mobile-edit-content-complex-hint" style={{ ...box(acL, acS), flexDirection: "row", alignItems: "flex-start" }}>
              <Icon name="Info" size={15} color={acT} />
              <Text style={{ flex: 1, minWidth: 0, color: acT, fontSize: fontSize.meta, lineHeight: 18 }}>{t("editContentComplexHtmlHint")}</Text>
            </View>
          ) : null}

          {isDestructiveBlocksMode ? (
            <View testID="mobile-edit-content-destructive-warning" style={box(dgL, dgS)}>
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
                <Icon name="AlertTriangle" size={16} color={dangerMark} />
                <Text style={{ flex: 1, minWidth: 0, color: dgT, fontSize: fontSize.small, fontWeight: "600", lineHeight: 19 }}>{t("editContentDestructiveWarning")}</Text>
              </View>
              <Pressable
                testID="mobile-edit-content-destructive-confirm"
                accessibilityRole="checkbox"
                accessibilityLabel={t("editContentDestructiveConfirm")}
                accessibilityState={{ checked: destructiveConfirmed }}
                disabled={formDisabled}
                onPress={() => setDestructiveConfirmed((v) => !v)}
                style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space.xs + 2, paddingHorizontal: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: destructiveConfirmed ? dangerMark : dgL, backgroundColor: c.surface0 }}
              >
                <Icon name={destructiveConfirmed ? "CheckSquare" : "Square"} size={16} color={destructiveConfirmed ? dangerMark : dgT} />
                <Text style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("editContentDestructiveConfirm")}</Text>
              </Pressable>
            </View>
          ) : null}

          <TextInput testID="mobile-edit-content-title" accessibilityLabel={t("editContentTitleLabel")} placeholder={t("addArtboardTitlePlaceholder")} placeholderTextColor={c.foregroundMuted}
            value={title} editable={!formDisabled} onChangeText={setTitle} style={inp} />
          {mode === "blocks" ? (
            <>
              <TextInput testID="mobile-edit-content-subtitle" accessibilityLabel={t("editContentSubtitleLabel")} placeholder={t("editContentSubtitlePlaceholder")} placeholderTextColor={c.foregroundMuted}
                value={subtitle} editable={!formDisabled} onChangeText={setSubtitle} style={inp} />
              {blocks.map((b, i) => (
                <View key={i} style={{ gap: space.xs, padding: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0 }}>
                  <View style={{ ...ROW, gap: space.xs }}>
                    <TextInput testID={`mobile-edit-content-block-heading-${i}`} accessibilityLabel={`${t("editContentBlockHeadingPlaceholder")} ${i + 1}`} placeholder={t("editContentBlockHeadingPlaceholder")} placeholderTextColor={c.foregroundMuted}
                      value={b.heading} editable={!formDisabled} onChangeText={(heading) => setBlocks((p) => p.map((x, j) => (j === i ? { ...x, heading } : x)))} style={{ ...inp, flex: 1, minWidth: 0 }} />
                    {blocks.length > 1 ? btn(
                      t("editContentRemoveBlock"),
                      () => setBlocks((p) => p.filter((_, j) => j !== i)),
                      { minWidth: 40, minHeight: 40, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: c.border },
                      txt("×", c.statusDanger, fontSize.title, "600"),
                      { testID: `mobile-edit-content-block-remove-${i}`, disabled: formDisabled },
                    ) : null}
                  </View>
                  <TextInput testID={`mobile-edit-content-block-body-${i}`} accessibilityLabel={`${t("editContentBlockBodyPlaceholder")} ${i + 1}`} placeholder={t("editContentBlockBodyPlaceholder")} placeholderTextColor={c.foregroundMuted}
                    value={b.body} editable={!formDisabled} multiline onChangeText={(body) => setBlocks((p) => p.map((x, j) => (j === i ? { ...x, body } : x)))}
                    style={{ ...inp, minHeight: 72, paddingVertical: space.xs, textAlignVertical: "top" }} />
                </View>
              ))}
              {btn(
                t("editContentAddBlock"),
                () => setBlocks((p) => [...p, { heading: "", body: "" }]),
                { minHeight: 40, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: acL, backgroundColor: acS },
                txt(t("editContentAddBlock"), acT, fontSize.small, "600"),
                { testID: "mobile-edit-content-add-block", disabled: formDisabled },
              )}
            </>
          ) : (
            <TextInput testID="mobile-edit-content-html" accessibilityLabel={t("editContentHtmlLabel")} placeholder={t("editContentHtmlPlaceholder")} placeholderTextColor={c.foregroundMuted}
              value={html} editable={!formDisabled} multiline onChangeText={setHtml}
              style={{ ...inp, minHeight: 180, paddingVertical: space.sm, textAlignVertical: "top", fontFamily: "monospace" as never }} />
          )}
        </ScrollView>
      )}
    </MobileOverlay>
  );
}

export interface MobileGateResultDialogProps {
  open: boolean;
  theme: PluginTheme;
  t: Translate;
  result: RunDesignGateOutput | null;
  artboards: readonly ArtboardView[];
  busy: boolean;
  onRerun(): void;
  onAttachReport?(): void;
  onOpenReport?(reportId: string): void;
  onLocateArtboard?(artboardId: string): void;
  onClose(): void;
}

export function MobileGateResultDialog({
  open, theme, t, result, artboards, busy, onRerun, onAttachReport, onOpenReport, onLocateArtboard, onClose,
}: MobileGateResultDialogProps) {
  const { colors: c } = theme;
  if (!result) return null;
  const acT = toneColor(theme, "accent", "text");
  const foot = (ac = false) => ({ ...BTN, paddingHorizontal: space.md, borderWidth: 1, borderColor: ac ? c.accent : c.border, opacity: busy ? 0.5 : 1 });
  return (
    <MobileOverlay open={open} theme={theme} title={t("gateReportTitle")} closeLabel={t("close")} dismissible={!busy} onClose={onClose} placement="sheet" zIndex={55}
      footer={
        <>
          {btn(t("gateRerun"), onRerun, foot(), txt(t(busy ? "gateRunning" : "gateRerun"), c.foreground, fontSize.small, "600"), { disabled: busy })}
          {result.reportId && onOpenReport
            ? btn(t("gateViewReport"), () => onOpenReport(result.reportId!), foot(true), txt(t("gateViewReport"), acT, fontSize.small, "600"), { disabled: busy })
            : onAttachReport
              ? btn(t("gateAttachReport"), onAttachReport, foot(true), txt(t("gateAttachReport"), acT, fontSize.small, "600"), { disabled: busy })
              : null}
          {btn(t("close"), onClose, { ...BTN, backgroundColor: c.accent }, txt(t("close"), c.accentForeground, fontSize.small, "600"), { disabled: busy })}
        </>
      }
    >
      <View testID="mobile-gate-report" style={{ flexShrink: 1, minHeight: 0, gap: space.sm }}>
        <CanvasGateSummaryHeader theme={theme} t={t} result={result} showSummary pillBorder />
        <ScrollView style={{ flexShrink: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: space.sm, paddingBottom: space.xs }}>
          {result.issues.length === 0 ? txt(t("gateNoIssues", { count: result.artboardCount }), c.foregroundMuted) : (
            result.issues.map((issue, idx) => (
              <CanvasGateIssueRow key={`${issue.code}-${idx}`} theme={theme} t={t} issue={issue} artboards={artboards} density="mobile"
                onJumpToArtboard={onLocateArtboard ? (id) => { onClose(); onLocateArtboard(id); } : undefined} />
            ))
          )}
        </ScrollView>
      </View>
    </MobileOverlay>
  );
}
