import type { PluginTheme } from "@getpaseo/plugin";
import type { ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type {
  ArtboardChangeKind,
  DecisionStatus,
  DesignBaseline,
  DesignDecision,
} from "../../shared/canvas/design";
import type { ArtboardView, RunDesignGateOutput } from "../../shared/canvas/rpc";
import { changeMarkKey } from "../../shared/canvas/view";
import { toneColor } from "../kit";

export type CanvasTranslate = (key: string, values?: Record<string, string | number>) => string;
export type CanvasBadgeTone = "accent" | "success" | "warning" | "danger" | "info" | "neutral";

function webStyle(style: Record<string, string>): object {
  return Platform?.OS === "web" ? style : {};
}

/** Web-only nowrap text helper; strictly guarded so native RN never receives web CSS properties. */
export const WEB_NOWRAP_TEXT = /* @__PURE__ */ webStyle({ whiteSpace: "nowrap" });

/** Web-only vertical scroll container helper; native platforms rely on RN ScrollView. */
export const WEB_SCROLL_Y = /* @__PURE__ */ webStyle({ overflowY: "auto", overflowX: "hidden" });

/** Shared typography floor for desktop & mobile canvas RN surfaces (all sizes >= 12px). */
export const CANVAS_FONT = { meta: 12, small: 13, body: 14, title: 16, lg: 20 } as const;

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
        borderRadius: 999,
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
      <Text
        style={{
          ...WEB_NOWRAP_TEXT,
          flexShrink: 0,
          color:
            tone === "danger"
              ? toneColor(theme, "danger", "text")
              : tone === "warning"
                ? toneColor(theme, "warning", "text")
                : colors.foregroundMuted,
          fontSize: CANVAS_FONT.meta,
          fontWeight: "600",
          fontVariant: ["tabular-nums"],
        }}
      >
        {count}
      </Text>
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
  const tone = kind === "added" ? "success" : kind === "deprecated" ? "danger" : "info";
  return (
    <View
      style={{
        height: 20,
        paddingHorizontal: 6,
        borderRadius: 5,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: toneColor(theme, tone, "soft"),
        borderWidth: 1,
        borderColor: toneColor(theme, tone, "line"),
      }}
    >
      <Text style={{ ...WEB_NOWRAP_TEXT, color: toneColor(theme, tone, "text"), fontSize: CANVAS_FONT.meta, fontWeight: "600" }}>
        {t(changeMarkKey(kind))}
      </Text>
    </View>
  );
}

export function CanvasDecisionStatusBadge({
  theme,
  t,
  status,
}: {
  theme: PluginTheme;
  t: CanvasTranslate;
  status: DecisionStatus;
}) {
  const settled = status !== "open";
  const label =
    status === "converged"
      ? t("overviewDecisionConverged")
      : status === "dropped"
        ? t("overviewDecisionDropped")
        : status === "resolved"
          ? t("overviewDecisionResolved")
          : t("overviewDecisionOpen");
  const color = settled ? (theme.colors.statusSuccess ?? toneColor(theme, "success", "text")) : theme.colors.foregroundMuted;
  return (
    <View style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: 999, backgroundColor: theme.colors.surface2 }}>
      <Text style={{ ...WEB_NOWRAP_TEXT, color, fontSize: CANVAS_FONT.meta, fontWeight: "600" }}>
        {label}
      </Text>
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
    <View style={{ flex: 1, minWidth: 220, gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Text style={{ color: colors.foreground, fontSize: CANVAS_FONT.title, fontWeight: "700" }}>
          {title}
        </Text>
        {badge ? (
          <View
            style={{
              paddingHorizontal: 8,
              paddingVertical: 2,
              borderRadius: 999,
              backgroundColor: toneColor(theme, "accent", "soft"),
              borderWidth: 1,
              borderColor: toneColor(theme, "accent", "line"),
            }}
          >
            <Text style={{ ...WEB_NOWRAP_TEXT, color: accentText, fontSize: CANVAS_FONT.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
              {badge}
            </Text>
          </View>
        ) : null}
      </View>
      {goal ? (
        <Text numberOfLines={2} style={{ color: muted, fontSize: CANVAS_FONT.small, lineHeight: 19 }}>
          {goal}
        </Text>
      ) : null}
      {hint ? (
        <Text style={{ color: muted, fontSize: CANVAS_FONT.meta }}>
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
        paddingHorizontal: 8,
        paddingVertical: 6,
        gap: 2,
        borderRadius: 6,
        backgroundColor: toneColor(theme, "success", "soft"),
        borderWidth: 1,
        borderColor: toneColor(theme, "success", "line"),
      }}
    >
      {label ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <Text style={{ flexShrink: 1, minWidth: 0, color: toneColor(theme, "success", "text"), fontSize: CANVAS_FONT.meta, fontWeight: "700" }}>
            {label}
          </Text>
          {time ? (
            <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foregroundMuted, fontSize: CANVAS_FONT.meta, fontVariant: ["tabular-nums"] }}>
              {time}
            </Text>
          ) : null}
        </View>
      ) : null}
      <Text
        style={{
          flexShrink: 1,
          minWidth: 0,
          color: colors.foreground,
          fontSize: compact ? CANVAS_FONT.meta : CANVAS_FONT.small,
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
      <View style={{ flexDirection: "row", alignItems: "center", gap: pillBorder ? 8 : 6, flexWrap: "wrap" }}>
        <View
          style={{
            flexShrink: 0,
            paddingHorizontal: pillBorder ? 10 : 8,
            paddingVertical: pillBorder ? 4 : 2,
            borderRadius: 999,
            backgroundColor: toneColor(theme, tone, "soft"),
            ...(pillBorder ? { borderWidth: 1, borderColor: toneColor(theme, tone, "line") } : {}),
          }}
        >
          <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: pillBorder ? toneColor(theme, tone, "text") : statusColor, fontSize: CANVAS_FONT.meta, fontWeight: "700" }}>
            {result.passed ? t("gatePassed") : t("gateFailed")}
          </Text>
        </View>
        <Text
          style={{
            flexShrink: 1,
            minWidth: 0,
            color: colors.foreground,
            fontSize: pillBorder ? CANVAS_FONT.small : CANVAS_FONT.meta,
            fontWeight: "600",
            fontVariant: ["tabular-nums"],
          }}
        >
          {t("gateCounts", { errors: result.errors, warnings: result.warnings })}
        </Text>
      </View>
      {showSummary && result.summary ? (
        <Text style={{ color: colors.foreground, fontSize: CANVAS_FONT.small, lineHeight: 19 }}>
          {result.summary}
        </Text>
      ) : null}
      {result.externalUiGate?.message ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: CANVAS_FONT.meta, lineHeight: 17 }}>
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
        <View style={{ paddingHorizontal: isMobile ? 6 : 5, paddingVertical: isMobile ? 2 : 1, borderRadius: 6, backgroundColor: toneColor(theme, issueTone, "soft") }}>
          <Text style={{ color: severityColor, fontSize: CANVAS_FONT.meta, fontWeight: "700" }}>
            {isError ? "ERR" : "WARN"}
          </Text>
        </View>
        {isMobile ? (
          <>
            <Text numberOfLines={1} style={{ flex: 1, color: muted, fontSize: CANVAS_FONT.meta }}>{location}</Text>
            {matchedBoard && onJumpToArtboard ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${t("locate")} ${matchedBoard.title}`}
                onPress={() => onJumpToArtboard(matchedBoard.id)}
                style={{ minHeight: 32, paddingHorizontal: 8, justifyContent: "center" }}
              >
                <Text style={{ color: accentText, fontSize: CANVAS_FONT.meta, fontWeight: "600" }}>{t("locate")}</Text>
              </Pressable>
            ) : null}
          </>
        ) : (
          <>
            {issue.category ? <Text style={{ color: muted, fontSize: CANVAS_FONT.meta, fontWeight: "600" }}>{issue.category}</Text> : null}
            <Text style={{ color: muted, fontSize: CANVAS_FONT.meta, fontFamily: "monospace" as never }}>{issue.code}</Text>
            {issue.artboardId ? (
              <Text numberOfLines={1} style={{ marginLeft: "auto" as never, color: accentText, fontSize: CANVAS_FONT.meta, fontWeight: "600" }}>
                {matchedBoard?.title ?? issue.artboardId}
              </Text>
            ) : null}
          </>
        )}
      </View>
      <Text style={{ color: colors.foreground, fontSize: isMobile ? CANVAS_FONT.small : CANVAS_FONT.meta, lineHeight: isMobile ? 19 : 17 }}>
        {issue.message}
      </Text>
      {!isMobile && issue.hint ? (
        <Text style={{ color: muted, fontSize: CANVAS_FONT.meta, lineHeight: 17 }}>{issue.hint}</Text>
      ) : null}
    </>
  );

  const cardStyle = {
    padding: isMobile ? 8 : 9,
    gap: 4,
    borderRadius: 8,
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
        <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: CANVAS_FONT.small, fontWeight: "600" }}>
          {baseline.version}
        </Text>
        {isActive ? (
          <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: accentText, fontSize: CANVAS_FONT.meta, fontWeight: "600" }}>
            {t("historyCurrent")}
          </Text>
        ) : null}
        <View style={{ flex: 1, minWidth: 4 }} />
        {actions}
      </View>
      <Text style={{ color: muted, fontSize: showCommit ? CANVAS_FONT.meta : CANVAS_FONT.small }}>
        {showCommit ? `${dateText} · ${t("desktopCommit", { commit: baseline.commit.slice(0, 7) })}` : dateText}
      </Text>
      {baseline.note ? (
        <Text style={{ color: colors.foreground, fontSize: CANVAS_FONT.small, lineHeight: 18 }}>{baseline.note}</Text>
      ) : null}
      {baseline.changes.length > 0 ? (
        <Text style={{ color: muted, fontSize: showCommit ? CANVAS_FONT.meta : CANVAS_FONT.small, lineHeight: 17 }}>
          {baseline.changes.map((change) => change.summary).join("; ")}
        </Text>
      ) : null}
      {baseline.syncedAgentIds.length > 0 ? (
        <Text style={{ color: muted, fontSize: showCommit ? CANVAS_FONT.meta : CANVAS_FONT.small }}>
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
          <Text style={{ color: colors.foreground, fontSize: CANVAS_FONT.body, lineHeight: 20 }}>
            {t("confirmDesignBody")}
          </Text>
          {blocking.length > 0 ? (
            <View
              style={{
                gap: 6,
                padding: 12,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.statusWarning,
                backgroundColor: colors.surface1,
              }}
            >
              <Text style={{ color: colors.statusWarning, fontSize: CANVAS_FONT.small, fontWeight: "600" }}>
                {t("blockingDecisionsTitle", { count: blocking.length })}
              </Text>
              {blocking.map((decision) => (
                <Text key={decision.id} style={{ color: colors.foreground, fontSize: CANVAS_FONT.small }}>
                  {`${decision.id} · ${decision.title}`}
                </Text>
              ))}
              <Text style={{ color: colors.foregroundMuted, fontSize: CANVAS_FONT.meta }}>
                {t("blockingDecisionsHint")}
              </Text>
            </View>
          ) : null}
        </>
      ) : null}
      {confirm === "sync" ? (
        <>
          <Text style={{ color: colors.foreground, fontSize: CANVAS_FONT.body, lineHeight: 20 }}>
            {t("syncBody")}
          </Text>
          <View style={{ gap: 4, padding: 8, borderRadius: 8, backgroundColor: colors.surface1 }}>
            {(activeBaselineRecord?.changes ?? []).length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: CANVAS_FONT.small }}>{t("syncNoChanges")}</Text>
            ) : (
              (activeBaselineRecord?.changes ?? []).map((change, index) => (
                <Text key={index} style={{ color: colors.foreground, fontSize: CANVAS_FONT.meta, lineHeight: 18 }}>
                  {`[${t(`change${change.kind === "added" ? "Added" : change.kind === "deprecated" ? "Deprecated" : "Modified"}`)}] ${change.summary}`}
                </Text>
              ))
            )}
          </View>
        </>
      ) : null}
      {confirm === "discard" ? (
        <Text style={{ color: colors.foreground, fontSize: CANVAS_FONT.body, lineHeight: 20 }}>
          {t("discardBody", { version: activeBaseline ?? "-" })}
        </Text>
      ) : null}
      {error ? (
        <Text style={{ color: colors.statusDanger, fontSize: CANVAS_FONT.small }}>
          {t("approveFailed", { error })}
        </Text>
      ) : null}
    </>
  );
}
