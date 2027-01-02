import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View, type ViewStyle } from "react-native";
import type {
  ArtboardChangeKind,
  AttachedReportMeta,
  CompareReportBody,
  DesignBaseline,
  DesignDecision,
} from "../../shared/canvas/design";
import type { ArtboardView, RunDesignGateOutput } from "../../shared/canvas/rpc";
import { changeMarkKey } from "../../shared/canvas/view";
import {
  changeKindTone,
  deriveDecisionStatusPresentation,
  type WorkflowPresenterTranslate,
} from "../../shared/canvas/workflow-presenter";
import { fontSize, NO_WRAP_LABEL, radius, SingleLineText, space, toneColor } from "../kit";
import { isWeb } from "../platform/capabilities";
import { MarkdownTable, parseMarkdown, renderMarkdownInlines, type MarkdownBlock } from "./markdown";
import { describeError } from "./types";

export type CanvasTranslate = WorkflowPresenterTranslate;
export type CanvasBadgeTone = "accent" | "success" | "warning" | "danger" | "info" | "neutral";

export interface ReportContent {
  meta: AttachedReportMeta;
  markdown?: string;
  blocks?: MarkdownBlock[];
  html?: string;
  compare?: CompareReportBody;
}

function webStyle(style: Record<string, string>): object {
  return isWeb() ? style : {};
}

/** Web-only vertical scroll container helper; native platforms rely on RN ScrollView. */
export const WEB_SCROLL_Y = /* @__PURE__ */ webStyle({ overflowY: "auto", overflowX: "hidden" });

/** Compiled via StyleSheet.create so react-native-web polyfills `pointerEvents: "box-none"`, safe under partial RN mocks. */
export function createCanvasStyles<T extends Record<string, ViewStyle>>(styles: T): T {
  return typeof StyleSheet?.create === "function" ? (StyleSheet.create(styles as never) as T) : styles;
}

export const canvasTouch = createCanvasStyles({ boxNone: { pointerEvents: "box-none" } });

export function reportKindKey(kind: AttachedReportMeta["kind"]): string {
  return kind === "research"
    ? "reportKind_research"
    : kind === "review"
      ? "reportKind_review"
      : kind === "verify"
        ? "reportKind_verify"
        : "reportKind_note";
}

export function CanvasCountBadge({
  theme,
  count,
  tone = "neutral",
}: {
  theme: PluginTheme;
  count: number;
  tone?: "warning" | "danger" | "neutral";
}) {
  if (count <= 0) return null;
  const { colors } = theme;
  return (
    <View
      style={{
        flexShrink: 0,
        minWidth: 20,
        height: 18,
        paddingHorizontal: 6,
        borderRadius: radius.full,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor:
          tone === "danger"
            ? toneColor(theme, "danger", "soft")
            : tone === "warning"
              ? toneColor(theme, "warning", "soft")
              : colors.surface2,
      }}
    >
      <SingleLineText
        style={{
          color:
            tone === "danger"
              ? toneColor(theme, "danger", "text")
              : tone === "warning"
                ? toneColor(theme, "warning", "text")
                : colors.foregroundMuted,
          fontSize: fontSize.meta,
          fontWeight: "600",
          fontVariant: ["tabular-nums"],
        }}
      >
        {count}
      </SingleLineText>
    </View>
  );
}

export function CanvasChangeMarkBadge({
  theme,
  t,
  kind,
}: {
  theme: PluginTheme;
  t: CanvasTranslate;
  kind: ArtboardChangeKind;
}) {
  const tone = changeKindTone(kind);
  return (
    <View
      style={{
        height: 20,
        paddingHorizontal: 6,
        borderRadius: radius.sm - 1,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: toneColor(theme, tone, "soft"),
        borderWidth: 1,
        borderColor: toneColor(theme, tone, "line"),
      }}
    >
      <SingleLineText style={{ color: toneColor(theme, tone, "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
        {t(changeMarkKey(kind))}
      </SingleLineText>
    </View>
  );
}

export function CanvasOverviewMetaBlock({
  theme,
  title,
  badge,
  goal,
  hint,
}: {
  theme: PluginTheme;
  title: string;
  badge?: string | null;
  goal?: string | null;
  hint?: string | null;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  return (
    <View style={{ flex: 1, minWidth: 220, gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>
          {title}
        </Text>
        {badge ? (
          <View
            style={{
              paddingHorizontal: space.sm,
              paddingVertical: space.xxs,
              borderRadius: radius.full,
              backgroundColor: toneColor(theme, "accent", "soft"),
              borderWidth: 1,
              borderColor: toneColor(theme, "accent", "line"),
            }}
          >
            <SingleLineText style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
              {badge}
            </SingleLineText>
          </View>
        ) : null}
      </View>
      {goal ? (
        <Text numberOfLines={2} style={{ color: muted, fontSize: fontSize.small, lineHeight: 19 }}>
          {goal}
        </Text>
      ) : null}
      {hint ? (
        <Text style={{ color: muted, fontSize: fontSize.meta }}>
          {hint}
        </Text>
      ) : null}
    </View>
  );
}

export function CanvasCommentResolutionBox({
  theme,
  label,
  resolution,
  time,
  compact = false,
}: {
  theme: PluginTheme;
  label?: string;
  resolution: string;
  time?: string | null;
  compact?: boolean;
}) {
  const { colors } = theme;
  return (
    <View
      style={{
        paddingHorizontal: space.sm,
        paddingVertical: 6,
        gap: space.xxs,
        borderRadius: radius.sm,
        backgroundColor: toneColor(theme, "success", "soft"),
        borderWidth: 1,
        borderColor: toneColor(theme, "success", "line"),
      }}
    >
      {label ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <Text style={{ flexShrink: 1, minWidth: 0, color: toneColor(theme, "success", "text"), fontSize: fontSize.meta, fontWeight: "700" }}>
            {label}
          </Text>
          {time ? (
            <SingleLineText style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
              {time}
            </SingleLineText>
          ) : null}
        </View>
      ) : null}
      <Text
        style={{
          flexShrink: 1,
          minWidth: 0,
          color: colors.foreground,
          fontSize: compact ? fontSize.meta : fontSize.small,
          lineHeight: compact ? 17 : 18,
        }}
      >
        {resolution}
      </Text>
    </View>
  );
}

export function CanvasGateSummaryHeader({
  theme,
  t,
  result,
  showSummary = false,
  pillBorder = false,
}: {
  theme: PluginTheme;
  t: CanvasTranslate;
  result: RunDesignGateOutput;
  showSummary?: boolean;
  pillBorder?: boolean;
}) {
  const { colors } = theme;
  const tone = result.passed ? "success" : "danger";
  const statusColor = result.passed
    ? (colors.statusSuccess ?? toneColor(theme, "success", "text"))
    : (colors.statusDanger ?? toneColor(theme, "danger", "text"));
  return (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: pillBorder ? space.sm : 6, flexWrap: "wrap" }}>
        <View
          style={{
            flexShrink: 0,
            paddingHorizontal: pillBorder ? 10 : space.sm,
            paddingVertical: pillBorder ? space.xs : space.xxs,
            borderRadius: radius.full,
            backgroundColor: toneColor(theme, tone, "soft"),
            ...(pillBorder ? { borderWidth: 1, borderColor: toneColor(theme, tone, "line") } : {}),
          }}
        >
          <SingleLineText style={{ color: pillBorder ? toneColor(theme, tone, "text") : statusColor, fontSize: fontSize.meta, fontWeight: "700" }}>
            {result.passed ? t("gatePassed") : t("gateFailed")}
          </SingleLineText>
        </View>
        <Text
          style={{
            flexShrink: 1,
            minWidth: 0,
            color: colors.foreground,
            fontSize: pillBorder ? fontSize.small : fontSize.meta,
            fontWeight: "600",
            fontVariant: ["tabular-nums"],
          }}
        >
          {t("gateCounts", { errors: result.errors, warnings: result.warnings })}
        </Text>
      </View>
      {showSummary && result.summary ? (
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>
          {result.summary}
        </Text>
      ) : null}
      {result.externalUiGate?.message ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>
          {result.externalUiGate.message}
        </Text>
      ) : null}
    </>
  );
}

export function CanvasGateIssueRow({
  theme,
  t,
  issue,
  artboards,
  density,
  onJumpToArtboard,
}: {
  theme: PluginTheme;
  t: CanvasTranslate;
  issue: RunDesignGateOutput["issues"][number];
  artboards?: readonly ArtboardView[];
  density: "desktop" | "mobile";
  onJumpToArtboard?(artboardId: string): void;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const isError = issue.severity === "error";
  const issueTone = isError ? "danger" : "warning";
  const matchedBoard = issue.artboardId ? artboards?.find((board) => board.id === issue.artboardId) ?? null : null;
  const isMobile = density === "mobile";
  const severityColor = isMobile
    ? toneColor(theme, issueTone, "text")
    : isError
      ? (colors.statusDanger ?? accentText)
      : (colors.statusWarning ?? accentText);

  const location = isMobile
    ? [matchedBoard?.title ?? issue.artboardId, issue.file, issue.selector, issue.code].filter(Boolean).join(" · ")
    : null;

  const content = (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: isMobile ? "nowrap" : "wrap" }}>
        <View style={{ paddingHorizontal: isMobile ? 6 : 5, paddingVertical: isMobile ? space.xxs : 1, borderRadius: radius.sm, backgroundColor: toneColor(theme, issueTone, "soft") }}>
          <Text style={{ color: severityColor, fontSize: fontSize.meta, fontWeight: "700" }}>
            {isError ? t("gateSeverityError") : t("gateSeverityWarn")}
          </Text>
        </View>
        {isMobile ? (
          <>
            <Text numberOfLines={1} style={{ flex: 1, color: muted, fontSize: fontSize.meta }}>{location}</Text>
            {matchedBoard && onJumpToArtboard ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${t("locate")} ${matchedBoard.title}`}
                onPress={() => onJumpToArtboard(matchedBoard.id)}
                style={{ minHeight: 32, paddingHorizontal: space.sm, justifyContent: "center" }}
              >
                <Text style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>{t("locate")}</Text>
              </Pressable>
            ) : null}
          </>
        ) : (
          <>
            {issue.category ? <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>{issue.category}</Text> : null}
            <Text style={{ color: muted, fontSize: fontSize.meta, fontFamily: "monospace" as never }}>{issue.code}</Text>
            {issue.artboardId ? (
              <Text numberOfLines={1} style={{ marginLeft: "auto" as never, color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
                {matchedBoard?.title ?? issue.artboardId}
              </Text>
            ) : null}
          </>
        )}
      </View>
      <Text style={{ color: colors.foreground, fontSize: isMobile ? fontSize.small : fontSize.meta, lineHeight: isMobile ? 19 : 17 }}>
        {issue.message}
      </Text>
      {!isMobile && issue.hint ? (
        <Text style={{ color: muted, fontSize: fontSize.meta, lineHeight: 17 }}>{issue.hint}</Text>
      ) : null}
    </>
  );

  const cardStyle = {
    padding: isMobile ? space.sm : 9,
    gap: space.xs,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: isMobile ? colors.surface1 : colors.surface0,
  } as const;

  if (!isMobile && issue.artboardId && onJumpToArtboard) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${issue.code} · ${matchedBoard?.title ?? issue.artboardId}`}
        onPress={() => onJumpToArtboard(issue.artboardId!)}
        style={({ pressed }) => ({ ...cardStyle, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}
      >
        {content}
      </Pressable>
    );
  }
  return <View style={cardStyle}>{content}</View>;
}

export function CanvasBaselineCardBody({
  theme,
  t,
  baseline,
  isActive,
  showCommit = false,
  actions,
}: {
  theme: PluginTheme;
  t: CanvasTranslate;
  baseline: DesignBaseline;
  isActive: boolean;
  showCommit?: boolean;
  actions?: ReactNode;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const dateText = new Date(baseline.approvedAt).toLocaleString();
  return (
    <>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
          {baseline.version}
        </SingleLineText>
        {isActive ? (
          <SingleLineText style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("historyCurrent")}
          </SingleLineText>
        ) : null}
        <View style={{ flex: 1, minWidth: space.xs }} />
        {actions}
      </View>
      <Text style={{ color: muted, fontSize: showCommit ? fontSize.meta : fontSize.small }}>
        {showCommit ? `${dateText} · ${t("desktopCommit", { commit: baseline.commit.slice(0, 7) })}` : dateText}
      </Text>
      {baseline.note ? (
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, lineHeight: 18 }}>{baseline.note}</Text>
      ) : null}
      {baseline.changes.length > 0 ? (
        <Text style={{ color: muted, fontSize: showCommit ? fontSize.meta : fontSize.small, lineHeight: 17 }}>
          {baseline.changes.map((change) => change.summary).join("; ")}
        </Text>
      ) : null}
      {baseline.syncedAgentIds.length > 0 ? (
        <Text style={{ color: muted, fontSize: showCommit ? fontSize.meta : fontSize.small }}>
          {t("historySynced", { count: baseline.syncedAgentIds.length })}
        </Text>
      ) : null}
    </>
  );
}

export function CanvasConfirmBody({
  theme,
  t,
  confirm,
  activeBaseline,
  activeBaselineRecord,
  blocking,
  error,
}: {
  theme: PluginTheme;
  t: CanvasTranslate;
  confirm: "approve" | "sync" | "discard";
  activeBaseline: string | null;
  activeBaselineRecord: DesignBaseline | null;
  blocking: readonly DesignDecision[];
  error: string | null;
}) {
  const { colors } = theme;
  return (
    <>
      {confirm === "approve" ? (
        <>
          <Text style={{ color: colors.foreground, fontSize: fontSize.body, lineHeight: 20 }}>
            {t("confirmDesignBody")}
          </Text>
          {blocking.length > 0 ? (
            <View
              style={{
                gap: 6,
                padding: space.md,
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: colors.statusWarning ?? toneColor(theme, "warning", "mark"),
                backgroundColor: colors.surface1,
              }}
            >
              <Text style={{ color: colors.statusWarning ?? toneColor(theme, "warning", "text"), fontSize: fontSize.small, fontWeight: "600" }}>
                {t("blockingDecisionsTitle", { count: blocking.length })}
              </Text>
              {blocking.map((decision) => (
                <Text key={decision.id} style={{ color: colors.foreground, fontSize: fontSize.small }}>
                  {`${decision.id} · ${decision.title}`}
                </Text>
              ))}
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                {t("blockingDecisionsHint")}
              </Text>
            </View>
          ) : null}
        </>
      ) : null}
      {confirm === "sync" ? (
        <>
          <Text style={{ color: colors.foreground, fontSize: fontSize.body, lineHeight: 20 }}>
            {t("syncBody")}
          </Text>
          <View style={{ gap: space.xs, padding: space.sm, borderRadius: radius.md, backgroundColor: colors.surface1 }}>
            {(activeBaselineRecord?.changes ?? []).length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("syncNoChanges")}</Text>
            ) : (
              (activeBaselineRecord?.changes ?? []).map((change, index) => (
                <Text key={index} style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 18 }}>
                  {`[${t(`change${change.kind === "added" ? "Added" : change.kind === "deprecated" ? "Deprecated" : "Modified"}`)}] ${change.summary}`}
                </Text>
              ))
            )}
          </View>
        </>
      ) : null}
      {confirm === "discard" ? (
        <Text style={{ color: colors.foreground, fontSize: fontSize.body, lineHeight: 20 }}>
          {t("discardBody", { version: activeBaseline ?? "-" })}
        </Text>
      ) : null}
      {error ? (
        <Text style={{ color: colors.statusDanger ?? toneColor(theme, "danger", "text"), fontSize: fontSize.small }}>
          {t("approveFailed", { error })}
        </Text>
      ) : null}
    </>
  );
}

/** Unified Decision Card shared by Desktop Overview, Desktop Review Drawer, and Mobile Overview. */
export function DecisionCard({
  theme,
  t,
  decision,
  readOnly,
  density = "desktop",
  busy: externalBusy = false,
  onResolve,
  onReopen,
}: {
  theme: PluginTheme;
  t: CanvasTranslate;
  decision: DesignDecision;
  readOnly: boolean;
  density?: "desktop" | "mobile";
  busy?: boolean;
  onResolve(decisionId: string, chosenOptionId: string | null): Promise<unknown>;
  onReopen?(decisionId: string): Promise<void>;
}) {
  const { colors } = theme;
  const isMobile = density === "mobile";
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const presentation = deriveDecisionStatusPresentation(decision, t);

  const [selected, setSelected] = useState<string | null>(
    decision.chosenOptionId ?? presentation.recommendedOptionId,
  );
  const [localBusy, setLocalBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = externalBusy || localBusy;

  useEffect(() => {
    setSelected(decision.chosenOptionId ?? presentation.recommendedOptionId);
    // Re-sync only when stored decision choice/status changes so local picks survive parent redraws.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decision.id, decision.chosenOptionId, decision.status]);

  const submit = async () => {
    if (busy || readOnly) return;
    setLocalBusy(true);
    setError(null);
    try {
      await onResolve(decision.id, selected);
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setLocalBusy(false);
    }
  };

  const reopen = async () => {
    if (busy || readOnly || !onReopen) return;
    setLocalBusy(true);
    setError(null);
    try {
      await onReopen(decision.id);
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setLocalBusy(false);
    }
  };

  const radioSize = isMobile ? 18 : 14;
  const radioDot = isMobile ? 8 : 6;
  const controlMinHeight = isMobile ? 44 : 32;

  return (
    <View style={{ padding: space.md, gap: space.sm, borderRadius: isMobile ? radius.lg : 10, backgroundColor: colors.surface1 }}>
      <View style={{ flexDirection: "row", alignItems: isMobile ? "flex-start" : "center", gap: isMobile ? space.sm : 6 }}>
        <Text style={{ flex: 1, color: colors.foreground, fontSize: isMobile ? fontSize.body : fontSize.small, fontWeight: "600" }}>
          {decision.title}
        </Text>
        {isMobile ? (
          <View style={{ paddingHorizontal: 6, paddingVertical: space.xxs, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
            <Text style={{ color: presentation.settled ? (colors.statusSuccess ?? accentText) : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
              {presentation.statusLabel}
            </Text>
          </View>
        ) : (
          <Text style={{ color: presentation.settled ? (colors.statusSuccess ?? accentText) : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
            {presentation.statusLabel}
          </Text>
        )}
      </View>
      {presentation.isBlockingOpen ? (
        <Text style={{ color: colors.statusWarning ?? accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
          {t("overviewDecisionBlocking")}
        </Text>
      ) : null}
      {decision.context ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: isMobile ? fontSize.small : fontSize.meta, lineHeight: isMobile ? 18 : 17 }}>
          {decision.context}
        </Text>
      ) : null}
      {presentation.settled && presentation.evidenceText ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>
          {t("overviewDecisionAutoEvidence", { note: presentation.evidenceText })}
        </Text>
      ) : null}
      <View style={{ gap: space.xs }}>
        {decision.options.map((option) => {
          const on = selected === option.id;
          return (
            <Pressable
              key={option.id}
              accessibilityRole="button"
              accessibilityLabel={option.label}
              accessibilityState={{ selected: on, disabled: readOnly }}
              disabled={readOnly}
              onPress={() => setSelected(option.id)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: isMobile ? space.sm : 6,
                minHeight: isMobile ? 44 : 28,
                paddingHorizontal: space.sm,
                paddingVertical: isMobile ? space.xs : 0,
                borderRadius: radius.sm,
                borderWidth: 1,
                borderColor: on ? colors.accent : colors.border,
                backgroundColor: on ? colors.surface2 : pressed ? colors.surface1 : "transparent",
              })}
            >
              <View
                style={{
                  width: radioSize,
                  height: radioSize,
                  borderRadius: radioSize / 2,
                  borderWidth: 2,
                  borderColor: on ? colors.accent : colors.border,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {on ? <View style={{ width: radioDot, height: radioDot, borderRadius: radioDot / 2, backgroundColor: accentMark }} /> : null}
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: space.xxs }}>
                <Text style={{ color: colors.foreground, fontSize: isMobile ? fontSize.small : fontSize.meta, fontWeight: on ? "600" : "400" }}>
                  {option.label}
                  {option.recommended ? ` · ${t("overviewDecisionRecommended")}` : ""}
                </Text>
                {isMobile && option.description ? (
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 16 }}>
                    {option.description}
                  </Text>
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </View>
      {error ? (
        <Text style={{ color: colors.statusDanger ?? accentText, fontSize: fontSize.meta }}>
          {t("overviewDecisionFailed", { error })}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", gap: isMobile ? space.xs : 6 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={presentation.settled ? t("overviewUpdateDecision") : t("overviewResolveDecision")}
          accessibilityState={{ disabled: readOnly || busy, busy }}
          disabled={readOnly || busy}
          onPress={() => void submit()}
          style={({ pressed }) => ({
            flex: 1,
            minHeight: controlMinHeight,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: readOnly ? colors.border : colors.accent,
            backgroundColor: readOnly ? colors.surface2 : pressed ? colors.surface2 : "transparent",
            opacity: readOnly ? 0.5 : pressed || busy ? 0.8 : 1,
          })}
        >
          {isMobile && busy ? (
            <ActivityIndicator size="small" color={accentText} />
          ) : (
            <Text style={{ color: readOnly ? colors.foregroundMuted : accentText, fontSize: isMobile ? fontSize.body : fontSize.small, fontWeight: "600" }}>
              {presentation.settled ? t("overviewUpdateDecision") : t("overviewResolveDecision")}
            </Text>
          )}
        </Pressable>
        {presentation.settled && !readOnly && onReopen ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("overviewReopenDecision")}
            disabled={busy}
            onPress={() => void reopen()}
            style={({ pressed }) => ({
              minHeight: controlMinHeight,
              paddingHorizontal: isMobile ? space.md : 10,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface2 : isMobile ? colors.surface0 : colors.surface2,
              opacity: busy ? 0.5 : 1,
            })}
          >
            <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: isMobile ? fontSize.small : fontSize.meta, fontWeight: "600" }}>
              {t("overviewReopenDecision")}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export interface ReportReaderProps {
  theme: PluginTheme;
  meta: AttachedReportMeta;
  artboards: readonly ArtboardView[];
  load(): Promise<ReportContent>;
  t: CanvasTranslate;
  density: "desktop" | "mobile";
  renderHtml(html: string, meta: AttachedReportMeta): ReactNode;
  renderComparePair(pair: CompareReportBody["pairs"][number], index: number, artboards: readonly ArtboardView[]): ReactNode;
}

/**
 * Shared attached-report reader (Markdown, Compare verdict/checklist/pairs, and read-only HTML slot)
 * consumed by both DesktopReport and MobileReport without cross-coupling platform iframe runtimes.
 */
export function ReportReader({
  theme,
  meta,
  artboards,
  load,
  t,
  density,
  renderHtml,
  renderComparePair,
}: ReportReaderProps) {
  const { colors } = theme;
  const isMobile = density === "mobile";
  const accentText = toneColor(theme, "accent", "text");
  const [content, setContent] = useState<ReportContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [compareTab, setCompareTab] = useState<"pairs" | "checklist">("pairs");

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    load().then(
      (next) => {
        if (!live) return;
        setContent(next);
        setLoading(false);
      },
      (failure: unknown) => {
        if (!live) return;
        setError(describeError(failure));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta.id, meta.updatedAt, attempt]);

  if (loading) {
    return isMobile ? (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm, padding: space.lg }}>
        <ActivityIndicator size="small" color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("reportLoading")}</Text>
      </View>
    ) : (
      <View style={{ padding: space.xl }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("reportLoading")}</Text>
      </View>
    );
  }

  if (error) {
    return (
      <View
        style={
          isMobile
            ? { flex: 1, alignItems: "center", justifyContent: "center", gap: space.md, padding: space.lg }
            : { padding: space.xl, gap: 10 }
        }
      >
        <Text style={{ color: colors.statusDanger ?? accentText, fontSize: fontSize.small, ...(isMobile ? { textAlign: "center" } : {}) }}>
          {t("reportFailed", { error })}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("retry")}
          onPress={() => setAttempt((value) => value + 1)}
          style={{
            alignSelf: isMobile ? "center" : "flex-start",
            paddingHorizontal: isMobile ? space.lg : space.md,
            minHeight: isMobile ? 44 : 30,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radius.md,
            backgroundColor: colors.accent,
          }}
        >
          <Text style={{ color: colors.accentForeground, fontSize: isMobile ? fontSize.body : fontSize.small, fontWeight: "600" }}>
            {t("retry")}
          </Text>
        </Pressable>
      </View>
    );
  }

  if (!content) return null;

  if (content.compare) {
    const compare = content.compare;
    const verdictLabel =
      compare.verdict === "pass"
        ? t("reportVerdictPass")
        : compare.verdict === "pass_with_notes"
          ? t("reportVerdictPassWithNotes")
          : t("reportVerdictBlocked");
    const verdictColor =
      compare.verdict === "pass"
        ? (colors.statusSuccess ?? accentText)
        : compare.verdict === "blocked"
          ? (colors.statusDanger ?? accentText)
          : (colors.statusWarning ?? accentText);
    const body = (
      <>
        <View style={{ gap: isMobile ? space.sm : 6, padding: isMobile ? space.md : space.md, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
            {isMobile ? (
              <View style={{ paddingHorizontal: space.sm, paddingVertical: space.xxs, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
                <Text style={{ color: verdictColor, fontSize: fontSize.meta, fontWeight: "700" }}>{verdictLabel}</Text>
              </View>
            ) : (
              <Text style={{ color: verdictColor, fontSize: fontSize.meta, fontWeight: "700" }}>{verdictLabel}</Text>
            )}
            {compare.baselineVersion || meta.baselineVersion ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>
                {compare.baselineVersion ?? meta.baselineVersion}
              </Text>
            ) : null}
          </View>
          <Text selectable style={{ color: colors.foreground, fontSize: fontSize.body, lineHeight: isMobile ? 21 : 20 }}>
            {compare.summary}
          </Text>
        </View>
        <View
          style={
            isMobile
              ? { flexDirection: "row", gap: space.xs, padding: 3, borderRadius: radius.md, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }
              : { flexDirection: "row", gap: space.xs }
          }
        >
          {(["pairs", "checklist"] as const).map((key) => {
            const on = compareTab === key;
            const label = key === "pairs" ? t("reportTabCompare") : t("reportTabChecklist");
            return (
              <Pressable
                key={key}
                accessibilityRole="button"
                accessibilityLabel={label}
                accessibilityState={{ selected: on }}
                onPress={() => setCompareTab(key)}
                style={
                  isMobile
                    ? { flex: 1, minHeight: 44, alignItems: "center", justifyContent: "center", borderRadius: radius.sm, backgroundColor: on ? colors.surface0 : "transparent" }
                    : { flex: 1, minHeight: 32, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.surface2 : colors.surface0 }
                }
              >
                <Text style={{ color: on ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: on ? "600" : "400" }}>
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {compareTab === "pairs" ? (
          compare.pairs.length === 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("reportPairsEmpty")}</Text>
          ) : (
            compare.pairs.map((pair, index) => renderComparePair(pair, index, artboards))
          )
        ) : compare.checklist.length === 0 ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("reportChecklistEmpty")}</Text>
        ) : (
          <View style={{ gap: space.sm }}>
            {compare.checklist.map((item) => (
              <View
                key={item.id}
                style={{
                  minHeight: isMobile ? 48 : undefined,
                  flexDirection: "row",
                  alignItems: "flex-start",
                  gap: space.sm,
                  padding: isMobile ? space.md : 10,
                  borderRadius: radius.md,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                }}
              >
                <View style={{ paddingTop: space.xxs }}>
                  <Icon
                    name={item.checked ? "Check" : "Circle"}
                    size={16}
                    color={item.checked ? (colors.statusSuccess ?? accentText) : colors.foregroundMuted}
                  />
                </View>
                <View style={{ flex: 1, minWidth: 0, gap: isMobile ? 3 : space.xxs }}>
                  <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{item.label}</Text>
                  <Text style={{ color: item.checked ? (colors.statusSuccess ?? accentText) : colors.foregroundMuted, fontSize: fontSize.meta }}>
                    {item.checked ? t("reportChecklistChecked") : t("reportChecklistUnchecked")}
                  </Text>
                  {item.evidence ? (
                    <Text selectable style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 18 }}>
                      {item.evidence}
                    </Text>
                  ) : null}
                </View>
              </View>
            ))}
          </View>
        )}
      </>
    );

    return isMobile ? (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.md, paddingBottom: 96 }}>
        {body}
      </ScrollView>
    ) : (
      <View style={{ padding: 18, gap: space.md }}>{body}</View>
    );
  }

  if (content.html !== undefined) {
    return <>{renderHtml(content.html, meta)}</>;
  }

  const blocks = content.blocks ?? parseMarkdown(content.markdown ?? "");
  const markdownBody =
    blocks.length === 0 ? (
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("reportMarkdownEmpty")}</Text>
    ) : (
      blocks.map((block, index) => {
        if (block.type === "heading") {
          const headingSize = block.level <= 1 ? 20 : block.level === 2 ? fontSize.title : fontSize.body;
          return (
            <Text key={index} selectable style={{ color: colors.foreground, fontSize: headingSize, fontWeight: "700", lineHeight: headingSize + 6 }}>
              {renderMarkdownInlines(block.text, block.inlines, colors.foreground, accentText)}
            </Text>
          );
        }
        if (block.type === "paragraph") {
          return (
            <Text key={index} selectable style={{ color: colors.foreground, fontSize: fontSize.body, lineHeight: isMobile ? 22 : 21 }}>
              {renderMarkdownInlines(block.text, block.inlines, colors.foreground, accentText)}
            </Text>
          );
        }
        if (block.type === "quote") {
          return (
            <View key={index} style={{ borderLeftWidth: 3, borderLeftColor: colors.border, paddingLeft: isMobile ? space.md : 10, ...(isMobile ? { paddingVertical: space.xs } : {}) }}>
              <Text selectable style={{ color: colors.foregroundMuted, fontSize: fontSize.body, lineHeight: isMobile ? 21 : 20 }}>
                {renderMarkdownInlines(block.text, block.inlines, colors.foregroundMuted, accentText)}
              </Text>
            </View>
          );
        }
        if (block.type === "rule") {
          return <View key={index} style={{ height: 1, backgroundColor: colors.border }} />;
        }
        if (block.type === "code") {
          if (isMobile) {
            return (
              <ScrollView key={index} horizontal showsHorizontalScrollIndicator={false} style={{ borderRadius: radius.md, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
                <Text selectable style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 18, fontFamily: "monospace", padding: space.md }}>
                  {block.text}
                </Text>
              </ScrollView>
            );
          }
          return (
            <View key={index} style={{ padding: 10, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
              <Text selectable style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 18, fontFamily: "monospace" }}>
                {block.text}
              </Text>
            </View>
          );
        }
        if (block.type === "table") {
          return (
            <MarkdownTable
              key={index}
              theme={theme}
              headers={block.headers}
              rows={block.rows}
              headerInlines={block.headerInlines}
              rowInlines={block.rowInlines}
              fontSize={fontSize.small}
            />
          );
        }
        return (
          <View key={index} style={{ gap: isMobile ? space.xs : 3 }}>
            {block.items.map((item, itemIndex) =>
              isMobile ? (
                <View key={itemIndex} style={{ flexDirection: "row", gap: space.sm, alignItems: "flex-start" }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.body, lineHeight: 22 }}>
                    {block.ordered ? `${itemIndex + 1}.` : "·"}
                  </Text>
                  <Text selectable style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, lineHeight: 22 }}>
                    {renderMarkdownInlines(item, block.itemInlines?.[itemIndex], colors.foreground, accentText)}
                  </Text>
                </View>
              ) : (
                <Text key={itemIndex} selectable style={{ color: colors.foreground, fontSize: fontSize.body, lineHeight: 21 }}>
                  {`${block.ordered ? `${itemIndex + 1}.` : "·"} `}
                  {renderMarkdownInlines(item, block.itemInlines?.[itemIndex], colors.foreground, accentText)}
                </Text>
              ),
            )}
          </View>
        );
      })
    );

  return isMobile ? (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.md, paddingBottom: 96 }}>
      {markdownBody}
    </ScrollView>
  ) : (
    <View style={{ padding: 18, gap: 10 }}>{markdownBody}</View>
  );
}
