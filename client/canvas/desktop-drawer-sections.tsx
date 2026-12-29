import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, Text, TextInput, View } from "react-native";
import type { Comment, DesignWorkflowFile } from "../../shared/canvas/design";
import type { DesignView, RunDesignGateOutput } from "../../shared/canvas/rpc";
import { toneColor } from "../kit";
import { FONT } from "./desktop-report";
import {
  CanvasCommentResolutionBox,
  CanvasGateIssueRow,
  CanvasGateSummaryHeader,
  WEB_NOWRAP_TEXT,
} from "./shared-views";
import { formatAnchorChip, formatShortTime, type WorkflowTranslate } from "./use-design-workflow";

export type DesktopCommentFilter = "pending" | "resolved" | "current" | "all";

const WEB_OUTLINE_NONE = Platform?.OS === "web" ? ({ outlineStyle: "none" } as object) : {};

export function buildReviewSummaryMarkdown(
  view: DesignView,
  workflow: DesignWorkflowFile | null,
  comments: readonly Comment[],
  t: WorkflowTranslate,
): string {
  const title = view.manifest?.title ?? view.slug;
  const ver = workflow?.workingVersion ?? "v1.0";
  const lines: string[] = [`# ${title} (${ver})`, ""];
  const open = comments.filter((c) => c.status !== "resolved");
  const resolved = comments.filter((c) => c.status === "resolved");
  lines.push(`- ${t("desktopCommentsFilterPending")}: ${open.length}`);
  lines.push(`- ${t("desktopCommentsFilterResolved")}: ${resolved.length}`);
  if (comments.length > 0) {
    lines.push("", `## ${t("desktopTabComments")}`);
    for (const comment of comments) {
      const boardTitle = view.artboards.find((a) => a.id === comment.anchor.artboardId)?.title ?? comment.anchor.artboardId;
      const statusLabel =
        comment.status === "resolved"
          ? t("status_resolved")
          : comment.status === "sent"
            ? t("status_sent")
            : t("status_pending");
      const anchor = formatAnchorChip(comment.anchor, t);
      lines.push(`- **#${comment.number ?? "?"}** [${statusLabel}] (${boardTitle} · \`${anchor}\`): ${comment.body}`);
      if (comment.resolution) {
        lines.push(`  - ${t("desktopCommentResolutionLabel")}: ${comment.resolution}`);
      }
    }
  }
  const openDecisions = (workflow?.decisions ?? []).filter((d) => d.status === "open");
  if (openDecisions.length > 0) {
    lines.push("", `## ${t("desktopTabDecisions")}`);
    for (const decision of openDecisions) {
      lines.push(`- **${decision.id}** ${decision.title}`);
    }
  }
  return lines.join("\n");
}

export function DesktopCommentsTab({
  theme,
  t,
  view,
  isReadOnly,
  selectedArtboard,
  commentFilter,
  openComments,
  resolvedComments,
  filteredComments,
  commentQuery,
  summaryCopied,
  onSelectCommentFilter,
  onChangeQuery,
  onCopySummary,
  onLocateComment,
  onMutateComment,
}: {
  theme: PluginTheme;
  t: WorkflowTranslate;
  view: DesignView | null;
  isReadOnly: boolean;
  selectedArtboard: string | null;
  commentFilter: DesktopCommentFilter;
  openComments: readonly Comment[];
  resolvedComments: readonly Comment[];
  filteredComments: readonly Comment[];
  commentQuery: string;
  summaryCopied: boolean;
  onSelectCommentFilter(filter: DesktopCommentFilter): void;
  onChangeQuery(query: string): void;
  onCopySummary(): void;
  onLocateComment(commentId: string, artboardId: string): void;
  onMutateComment(id: string, action: "resolve" | "reopen" | "delete"): void;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const warning = colors.statusWarning ?? accentText;
  const success = colors.statusSuccess ?? accentText;
  const danger = colors.statusDanger ?? accentText;

  return (
    <>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, padding: 3, borderRadius: 8, backgroundColor: colors.surface0 }}>
        {(
          [
            { key: "pending" as const, label: t("desktopCommentsFilterPending"), count: openComments.length },
            { key: "resolved" as const, label: t("desktopCommentsFilterResolved"), count: resolvedComments.length },
            ...(selectedArtboard ? [{ key: "current" as const, label: t("desktopCommentsFilterCurrent"), count: 0 }] : []),
            { key: "all" as const, label: t("desktopCommentsFilterAll"), count: 0 },
          ]
        ).map((filter) => (
          <Pressable
            key={filter.key}
            accessibilityRole="button"
            accessibilityLabel={filter.label}
            accessibilityState={{ selected: commentFilter === filter.key }}
            onPress={() => onSelectCommentFilter(filter.key)}
            style={{
              flexGrow: 1,
              flexShrink: 0,
              minHeight: 28,
              paddingHorizontal: 8,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 3,
              borderRadius: 6,
              backgroundColor: commentFilter === filter.key ? colors.surface2 : "transparent",
            }}
          >
            <Text
              style={{
                ...WEB_NOWRAP_TEXT,
                flexShrink: 0,
                color: commentFilter === filter.key ? colors.foreground : muted,
                fontSize: FONT.meta,
                fontWeight: commentFilter === filter.key ? "600" : "400",
              }}
            >
              {filter.label}
            </Text>
            {filter.count > 0 ? (
              <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"] }}>
                {filter.count}
              </Text>
            ) : null}
          </Pressable>
        ))}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            minHeight: 30,
            paddingHorizontal: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          <Icon name="Search" size={13} color={muted} />
          <TextInput
            testID="drawer-comment-search"
            accessibilityLabel={t("drawerCommentSearch")}
            placeholder={t("drawerCommentSearch")}
            placeholderTextColor={muted}
            value={commentQuery}
            onChangeText={onChangeQuery}
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: 26,
              color: colors.foreground,
              fontSize: FONT.meta,
              ...WEB_OUTLINE_NONE,
            }}
          />
          {commentQuery ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("cancel")}
              onPress={() => onChangeQuery("")}
              style={{ flexShrink: 0, width: 20, height: 20, alignItems: "center", justifyContent: "center" }}
            >
              <Icon name="X" size={12} color={muted} />
            </Pressable>
          ) : null}
        </View>
        {view ? (
          <Pressable
            testID="drawer-copy-summary"
            accessibilityRole="button"
            accessibilityLabel={t("drawerCopySummary")}
            onPress={onCopySummary}
            style={({ pressed }) => ({
              flexShrink: 0,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              minHeight: 30,
              paddingHorizontal: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: summaryCopied ? toneColor(theme, "success", "line") : colors.border,
              backgroundColor: summaryCopied
                ? toneColor(theme, "success", "soft")
                : pressed
                  ? colors.surface2
                  : colors.surface0,
            })}
          >
            <Icon name={summaryCopied ? "Check" : "Copy"} size={13} color={summaryCopied ? success : muted} />
            <Text
              style={{
                ...WEB_NOWRAP_TEXT,
                flexShrink: 0,
                color: summaryCopied ? success : colors.foreground,
                fontSize: FONT.meta,
                fontWeight: "600",
              }}
            >
              {summaryCopied ? t("drawerSummaryCopied") : t("drawerCopySummary")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {view && filteredComments.length > 0 ? (
        filteredComments.map((comment) => {
          const artboard = view.artboards.find((candidate) => candidate.id === comment.anchor.artboardId);
          const statusText =
            comment.status === "resolved"
              ? t("status_resolved")
              : comment.status === "sent"
                ? t("status_sent")
                : t("status_pending");
          const anchorLabel = formatAnchorChip(comment.anchor, t);
          const resolvedTime = formatShortTime(comment.resolvedAt);
          return (
            <View
              key={comment.id}
              style={{
                padding: 9,
                gap: 6,
                borderRadius: 8,
                backgroundColor: colors.surface0,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("desktopCommentLocate", { number: comment.number ?? 0 })}
                onPress={() => onLocateComment(comment.id, comment.anchor.artboardId)}
                style={{ gap: 4 }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
                    {`#${comment.number ?? "?"}`}
                  </Text>
                  <Text numberOfLines={1} style={{ flex: 1, flexShrink: 1, minWidth: 0, color: accentText, fontSize: FONT.meta }}>
                    {artboard?.title ?? comment.anchor.artboardId}
                  </Text>
                  <Text
                    style={{
                      ...WEB_NOWRAP_TEXT,
                      flexShrink: 0,
                      color: comment.status === "resolved" ? success : comment.status === "sent" ? accentText : warning,
                      fontSize: FONT.meta,
                    }}
                  >
                    {statusText}
                  </Text>
                </View>
                <View
                  style={{
                    alignSelf: "flex-start",
                    maxWidth: "100%",
                    paddingHorizontal: 6,
                    paddingVertical: 2,
                    borderRadius: 6,
                    backgroundColor: colors.surface1,
                    borderWidth: 1,
                    borderColor: colors.border,
                  }}
                >
                  <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: muted, fontSize: FONT.meta }}>
                    {anchorLabel}
                  </Text>
                </View>
                <Text style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: FONT.small, lineHeight: 18 }}>
                  {comment.body}
                </Text>
              </Pressable>
              {comment.resolution ? (
                <CanvasCommentResolutionBox
                  theme={theme}
                  label={t("desktopCommentResolutionLabel")}
                  resolution={comment.resolution}
                  time={resolvedTime}
                  compact
                />
              ) : comment.status === "resolved" && resolvedTime ? (
                <Text style={{ color: muted, fontSize: FONT.meta }}>
                  {t("desktopCommentResolvedAt", { time: resolvedTime })}
                </Text>
              ) : null}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {!isReadOnly ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={comment.status === "resolved" ? t("reopen") : t("resolve")}
                    onPress={() => onMutateComment(comment.id, comment.status === "resolved" ? "reopen" : "resolve")}
                    style={{
                      flexShrink: 0,
                      minHeight: 26,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.border,
                    }}
                  >
                    <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
                      {comment.status === "resolved" ? t("reopen") : t("resolve")}
                    </Text>
                  </Pressable>
                ) : null}
                {!isReadOnly ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("delete")}
                    onPress={() => onMutateComment(comment.id, "delete")}
                    style={{
                      flexShrink: 0,
                      minHeight: 26,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.border,
                    }}
                  >
                    <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: danger, fontSize: FONT.meta, fontWeight: "600" }}>
                      {t("delete")}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          );
        })
      ) : (
        <Text style={{ color: muted, fontSize: FONT.small }}>
          {commentQuery.trim() ? t("commandPaletteEmpty") : t("desktopCommentsEmpty")}
        </Text>
      )}
    </>
  );
}

export function DesktopGateTab({
  theme,
  t,
  view,
  isReadOnly,
  actionBusy,
  gateResult,
  gateCategories,
  gateCategoryFilter,
  filteredGateIssues,
  onSelectCategory,
  onRunGate,
  onAttachGateReport,
  onOpenGateReport,
  onJumpToArtboard,
}: {
  theme: PluginTheme;
  t: WorkflowTranslate;
  view: DesignView | null;
  isReadOnly: boolean;
  actionBusy: string | null;
  gateResult: RunDesignGateOutput | null;
  gateCategories: ReadonlyArray<readonly [string, number]>;
  gateCategoryFilter: string | null;
  filteredGateIssues: RunDesignGateOutput["issues"];
  onSelectCategory(category: string | null): void;
  onRunGate(): void;
  onAttachGateReport(): void;
  onOpenGateReport(reportId: string): void;
  onJumpToArtboard(artboardId: string): void;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");

  return (
    <View testID="desktop-drawer-gate" style={{ gap: 10 }}>
      {actionBusy === "gate" || actionBusy === "gate-attach" ? (
        <View
          style={{
            padding: 14,
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          <Text style={{ color: muted, fontSize: FONT.small }}>{t("gateRunning")}</Text>
        </View>
      ) : !gateResult ? (
        <View
          style={{
            padding: 14,
            gap: 10,
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>
            {t("gateReportTitle")}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("desktopGateShort")}
            disabled={!view?.manifest || actionBusy !== null}
            onPress={onRunGate}
            style={{
              flexShrink: 0,
              minHeight: 32,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 8,
              backgroundColor: colors.accent,
              opacity: !view?.manifest || actionBusy !== null ? 0.5 : 1,
            }}
          >
            <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>
              {t("desktopGateShort")}
            </Text>
          </Pressable>
        </View>
      ) : (
        <>
          <View
            style={{
              padding: 10,
              gap: 8,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: gateResult.passed ? toneColor(theme, "success", "line") : toneColor(theme, "danger", "line"),
              backgroundColor: colors.surface0,
            }}
          >
            <CanvasGateSummaryHeader theme={theme} t={t} result={gateResult} />
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("gateRerun")}
                disabled={actionBusy !== null}
                onPress={onRunGate}
                style={{
                  flexShrink: 0,
                  minHeight: 26,
                  paddingHorizontal: 9,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                  opacity: actionBusy ? 0.5 : 1,
                }}
              >
                <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
                  {t("gateRerun")}
                </Text>
              </Pressable>
              {!isReadOnly ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("gateAttachReport")}
                  disabled={actionBusy !== null}
                  onPress={onAttachGateReport}
                  style={{
                    flexShrink: 0,
                    minHeight: 26,
                    paddingHorizontal: 9,
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                    opacity: actionBusy ? 0.5 : 1,
                  }}
                >
                  <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>
                    {t("gateAttachReport")}
                  </Text>
                </Pressable>
              ) : null}
              {gateResult.reportId ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("gateViewReport")}
                  onPress={() => onOpenGateReport(gateResult.reportId!)}
                  style={{
                    flexShrink: 0,
                    minHeight: 26,
                    paddingHorizontal: 9,
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                  }}
                >
                  <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
                    {t("gateViewReport")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>

          {gateCategories.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("desktopCommentsFilterAll")}
                accessibilityState={{ selected: gateCategoryFilter === null }}
                onPress={() => onSelectCategory(null)}
                style={{
                  flexShrink: 0,
                  minHeight: 24,
                  paddingHorizontal: 8,
                  justifyContent: "center",
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: gateCategoryFilter === null ? colors.accent : colors.border,
                  backgroundColor: gateCategoryFilter === null ? colors.surface2 : colors.surface0,
                }}
              >
                <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: gateCategoryFilter === null ? colors.foreground : muted, fontSize: FONT.meta, fontWeight: "600" }}>
                  {`${t("desktopCommentsFilterAll")} (${gateResult.issues.length})`}
                </Text>
              </Pressable>
              {gateCategories.map(([cat, count]) => {
                const on = gateCategoryFilter === cat;
                return (
                  <Pressable
                    key={cat}
                    accessibilityRole="button"
                    accessibilityLabel={`${cat} (${count})`}
                    accessibilityState={{ selected: on }}
                    onPress={() => onSelectCategory(on ? null : cat)}
                    style={{
                      flexShrink: 0,
                      minHeight: 24,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: on ? colors.accent : colors.border,
                      backgroundColor: on ? colors.surface2 : colors.surface0,
                    }}
                  >
                    <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: on ? colors.foreground : muted, fontSize: FONT.meta, fontWeight: "600" }}>
                      {`${cat} (${count})`}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {filteredGateIssues.length === 0 ? (
            <Text style={{ color: muted, fontSize: FONT.small }}>
              {t("gateNoIssues", { count: gateResult.artboardCount })}
            </Text>
          ) : (
            filteredGateIssues.map((issue, idx) => (
              <CanvasGateIssueRow
                key={`${issue.code}-${idx}`}
                theme={theme}
                t={t}
                issue={issue}
                artboards={view?.artboards}
                density="desktop"
                onJumpToArtboard={onJumpToArtboard}
              />
            ))
          )}
        </>
      )}
    </View>
  );
}
