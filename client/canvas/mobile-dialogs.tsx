import type { PluginTheme } from "@getpaseo/plugin";
import { useMemo } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";
import type {
  Comment,
  DesignBaseline,
  DesignDecision,
  DesignRevisionSnapshot,
  DesignWorkflowFile,
} from "../../shared/canvas/design";
import type { ArtboardView, RunDesignGateOutput } from "../../shared/canvas/rpc";
import { groupRevisionRounds } from "../../shared/canvas/view";
import { toneColor } from "../kit";
import { MobileOverlay } from "./mobile-drawer";
import {
  CanvasBaselineCardBody,
  CanvasConfirmBody,
  CanvasGateIssueRow,
  CanvasGateSummaryHeader,
} from "./shared-views";
import { formatShortTime } from "./use-design-workflow";

export {
  MobileCommentDialog,
  MobileCommentDraftOverlay,
  MobilePendingCommentsSheet,
  PIN_COLORS,
  STATUS_LABELS,
  type MobileCommentDialogProps,
  type MobileCommentDraftOverlayProps,
  type MobilePendingCommentsSheetProps,
  type MobileReviewTab,
} from "./mobile-comment-dialogs";

export const MOBILE_SPACE = { xs: 4, sm: 8, md: 12, lg: 16 } as const;
export const MOBILE_FONT = { meta: 12, small: 13, body: 14, title: 16, lg: 20 } as const;
export const MOBILE_RADIUS = { sm: 6, md: 8, lg: 12, full: 999 } as const;

export type ConfirmKind = "approve" | "sync" | "discard";

type Translate = (key: string, values?: Record<string, string | number>) => string;

export interface MobileConfirmDialogProps {
  theme: PluginTheme;
  t: Translate;
  confirm: ConfirmKind | null;
  workflow: DesignWorkflowFile | undefined;
  activeBaseline: string | null;
  activeBaselineRecord: DesignBaseline | null;
  confirmVersion: string;
  blocking: DesignDecision[];
  busy: boolean;
  error: string | null;
  onClose(): void;
  onCancel(): void;
  onResolveDecisions(): void;
  onConfirm(kind: ConfirmKind): void;
}

export function MobileConfirmDialog({
  theme,
  t,
  confirm,
  workflow,
  activeBaseline,
  activeBaselineRecord,
  confirmVersion,
  blocking,
  busy,
  error,
  onClose,
  onCancel,
  onResolveDecisions,
  onConfirm,
}: MobileConfirmDialogProps) {
  const colors = theme.colors;
  const size = MOBILE_FONT;
  const space = MOBILE_SPACE;
  const radius = MOBILE_RADIUS;
  if (!confirm || !workflow) return null;
  const title =
    confirm === "sync"
      ? t("syncTitle", { version: activeBaseline ?? confirmVersion })
      : confirm === "discard"
        ? t("discardTitle")
        : workflow.state === "revising"
          ? t("confirmRevisionTitle", { version: confirmVersion })
          : t("confirmDesignTitle", { version: confirmVersion });
  const confirmLabel =
    confirm === "approve"
      ? blocking.length > 0
        ? t("acceptRecommendedAndConfirm")
        : t("confirm")
      : confirm === "sync"
        ? t("syncConfirm")
        : t("discardConfirm");
  return (
    <MobileOverlay
      open={confirm !== null}
      theme={theme}
      title={title}
      closeLabel={t("close")}
      dismissible={!busy}
      onClose={onClose}
      placement="center"
      zIndex={60}
    >
      <View style={{ gap: space.md }}>
        <CanvasConfirmBody
          theme={theme}
          t={t}
          confirm={confirm}
          activeBaseline={activeBaseline}
          activeBaselineRecord={activeBaselineRecord}
          blocking={blocking}
          error={error}
        />
        <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap", justifyContent: "flex-end" }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("cancel")}
            disabled={busy}
            onPress={onCancel}
            style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.border }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: size.small }}>{t("cancel")}</Text>
          </Pressable>
          {confirm === "approve" && blocking.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("goResolveDecisions")}
              disabled={busy}
              onPress={onResolveDecisions}
              style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.border }}
            >
              <Text style={{ color: colors.foreground, fontSize: size.small }}>{t("goResolveDecisions")}</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={confirmLabel}
            disabled={busy}
            onPress={() => onConfirm(confirm)}
            style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderRadius: radius.md, backgroundColor: confirm === "discard" ? colors.statusDanger : colors.accent, opacity: busy ? 0.5 : 1 }}
          >
            {busy ? (
              <ActivityIndicator size="small" color={colors.accentForeground} />
            ) : (
              <Text style={{ color: colors.accentForeground, fontSize: size.small, fontWeight: "600" }}>
                {confirmLabel}
              </Text>
            )}
          </Pressable>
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
  onSelectVersion?(version: string | null): void;
  onClose(): void;
}

export function MobileHistoryDialog({
  open,
  theme,
  t,
  workflow,
  activeBaseline,
  comments = [],
  revisions = [],
  viewingVersion = null,
  onSelectVersion,
  onClose,
}: MobileHistoryDialogProps) {
  const colors = theme.colors;
  const size = MOBILE_FONT;
  const space = MOBILE_SPACE;
  const radius = MOBILE_RADIUS;
  const muted = { color: colors.foregroundMuted, fontSize: size.small };
  const baselines = workflow?.baselines ?? [];
  const rounds = useMemo(() => groupRevisionRounds(comments, revisions), [comments, revisions]);

  const chooseVersion = (version: string | null) => {
    if (!onSelectVersion) return;
    onSelectVersion(version);
    onClose();
  };

  return (
    <MobileOverlay open={open} theme={theme} title={t("historyTitle")} closeLabel={t("close")} onClose={onClose} placement="sheet" zIndex={50}>
      {viewingVersion && onSelectVersion ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("mobileHistoryReturn")}
          onPress={() => chooseVersion(null)}
          style={({ pressed }) => ({
            minHeight: 40,
            paddingHorizontal: space.md,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.accent,
            backgroundColor: pressed ? colors.surface2 : colors.surface1,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          })}
        >
          <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>
            {t("mobileHistoryViewing", { version: viewingVersion })}
          </Text>
          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.small, fontWeight: "600" }}>
            {t("mobileHistoryReturn")}
          </Text>
        </Pressable>
      ) : null}
      <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ gap: space.sm, paddingBottom: space.xs }}>
        {baselines.length === 0 && rounds.length === 0 ? (
          <Text style={muted}>{t("historyEmpty")}</Text>
        ) : (
          <>
            {baselines.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: size.meta, fontWeight: "600" }}>
                  {t("desktopHistoryBaselinesSection", { count: baselines.length })}
                </Text>
                {[...baselines].reverse().map((baseline) => {
                  const viewing = viewingVersion === baseline.version;
                  const interactive = Boolean(onSelectVersion);
                  const cardBody = (
                    <CanvasBaselineCardBody
                      theme={theme}
                      t={t}
                      baseline={baseline}
                      isActive={baseline.version === activeBaseline}
                      actions={
                        viewing ? (
                          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.meta, fontWeight: "700" }}>
                            {t("desktopHistoryViewingSnapshot")}
                          </Text>
                        ) : interactive ? (
                          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.meta, fontWeight: "600" }}>
                            {t("desktopViewBaseline")}
                          </Text>
                        ) : null
                      }
                    />
                  );
                  if (!interactive) {
                    return (
                      <View key={baseline.version} style={{ gap: 2, padding: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                        {cardBody}
                      </View>
                    );
                  }
                  return (
                    <Pressable
                      key={baseline.version}
                      accessibilityRole="button"
                      accessibilityLabel={t("desktopBaselineOption", { version: baseline.version })}
                      accessibilityState={{ selected: viewing }}
                      onPress={() => chooseVersion(viewing ? null : baseline.version)}
                      style={({ pressed }) => ({
                        gap: 2,
                        padding: space.sm,
                        borderRadius: radius.md,
                        borderWidth: 1,
                        borderColor: viewing ? colors.accent : colors.border,
                        backgroundColor: viewing || pressed ? colors.surface2 : colors.surface1,
                      })}
                    >
                      {cardBody}
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            {rounds.length > 0 ? (
              <View style={{ gap: 6, marginTop: baselines.length > 0 ? space.xs : 0 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: size.meta, fontWeight: "600" }}>
                  {t("mobileHistoryRevisions")}
                </Text>
                {rounds.map((round) => {
                  const snapshotId = round.snapshot?.id ?? null;
                  const viewing = Boolean(snapshotId && viewingVersion === snapshotId);
                  const canPreview = Boolean(snapshotId && onSelectVersion);
                  const timeLabel = formatShortTime(round.at);
                  const body = (
                    <>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                        <Text style={{ color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>
                          {round.comments.length === 0 && round.snapshot?.trigger === "review"
                            ? t("desktopHistoryRoundReview", { round: round.round })
                            : t("desktopHistoryRoundTitle", { round: round.round })}
                        </Text>
                        {round.comments.length > 0 ? (
                          <Text style={{ color: colors.foregroundMuted, fontSize: size.meta }}>
                            {t("desktopHistoryRoundCount", { count: round.comments.length })}
                          </Text>
                        ) : null}
                        <View style={{ flex: 1 }} />
                        {viewing ? (
                          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.meta, fontWeight: "700" }}>
                            {t("desktopHistoryViewingSnapshot")}
                          </Text>
                        ) : canPreview ? (
                          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.meta, fontWeight: "600" }}>
                            {t("desktopHistoryViewSnapshot")}
                          </Text>
                        ) : null}
                      </View>
                      {timeLabel ? <Text style={muted}>{timeLabel}</Text> : null}
                      {round.snapshot?.summary ? (
                        <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: size.small, lineHeight: 18 }}>
                          {round.snapshot.summary}
                        </Text>
                      ) : null}
                    </>
                  );
                  if (!canPreview || !snapshotId) {
                    return (
                      <View key={round.id} style={{ gap: 2, padding: space.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                        {body}
                      </View>
                    );
                  }
                  return (
                    <Pressable
                      key={round.id}
                      accessibilityRole="button"
                      accessibilityLabel={t("desktopRevisionOption", { round: round.round, time: timeLabel })}
                      accessibilityState={{ selected: viewing }}
                      onPress={() => chooseVersion(viewing ? null : snapshotId)}
                      style={({ pressed }) => ({
                        gap: 2,
                        padding: space.sm,
                        borderRadius: radius.md,
                        borderWidth: 1,
                        borderColor: viewing ? colors.accent : colors.border,
                        backgroundColor: viewing || pressed ? colors.surface2 : colors.surface1,
                      })}
                    >
                      {body}
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </>
        )}
      </ScrollView>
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
  open,
  theme,
  t,
  result,
  artboards,
  busy,
  onRerun,
  onAttachReport,
  onOpenReport,
  onLocateArtboard,
  onClose,
}: MobileGateResultDialogProps) {
  const colors = theme.colors;
  const size = MOBILE_FONT;
  const space = MOBILE_SPACE;
  const radius = MOBILE_RADIUS;
  if (!result) return null;
  return (
    <MobileOverlay
      open={open}
      theme={theme}
      title={t("gateReportTitle")}
      closeLabel={t("close")}
      dismissible={!busy}
      onClose={onClose}
      placement="sheet"
      zIndex={55}
      footer={
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("gateRerun")}
            disabled={busy}
            onPress={onRerun}
            style={{ minHeight: 44, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, opacity: busy ? 0.5 : 1 }}
          >
            <Text style={{ color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>
              {busy ? t("gateRunning") : t("gateRerun")}
            </Text>
          </Pressable>
          {result.reportId && onOpenReport ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("gateViewReport")}
              disabled={busy}
              onPress={() => onOpenReport(result.reportId!)}
              style={{ minHeight: 44, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.accent, opacity: busy ? 0.5 : 1 }}
            >
              <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.small, fontWeight: "600" }}>
                {t("gateViewReport")}
              </Text>
            </Pressable>
          ) : onAttachReport ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("gateAttachReport")}
              disabled={busy}
              onPress={onAttachReport}
              style={{ minHeight: 44, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.accent, opacity: busy ? 0.5 : 1 }}
            >
              <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.small, fontWeight: "600" }}>
                {t("gateAttachReport")}
              </Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("close")}
            disabled={busy}
            onPress={onClose}
            style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderRadius: radius.md, backgroundColor: colors.accent }}
          >
            <Text style={{ color: colors.accentForeground, fontSize: size.small, fontWeight: "600" }}>{t("close")}</Text>
          </Pressable>
        </>
      }
    >
      <View testID="mobile-gate-report" style={{ flexShrink: 1, minHeight: 0, gap: space.sm }}>
        <CanvasGateSummaryHeader theme={theme} t={t} result={result} showSummary pillBorder />
        <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ gap: space.sm, paddingBottom: space.xs }}>
          {result.issues.length === 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: size.small }}>
              {t("gateNoIssues", { count: result.artboardCount })}
            </Text>
          ) : (
            result.issues.map((issue, idx) => (
              <CanvasGateIssueRow
                key={`${issue.code}-${idx}`}
                theme={theme}
                t={t}
                issue={issue}
                artboards={artboards}
                density="mobile"
                onJumpToArtboard={
                  onLocateArtboard
                    ? (boardId) => {
                        onClose();
                        onLocateArtboard(boardId);
                      }
                    : undefined
                }
              />
            ))
          )}
        </ScrollView>
      </View>
    </MobileOverlay>
  );
}
