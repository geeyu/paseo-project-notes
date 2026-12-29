import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, Text, TextInput, View } from "react-native";
import type { Comment, DesignWorkflowFile } from "../../shared/canvas/design";
import type { DesignView, RunDesignGateOutput } from "../../shared/canvas/rpc";
import { effectiveValue, formatValue, prune, type Tweak, type TweakValue, type TweakValues } from "../../shared/canvas/tweaks";
import type { RevisionRound } from "../../shared/canvas/view";
import { toneColor } from "../kit";
import { DesktopDecisionCard } from "./desktop-overview";
import { FONT } from "./desktop-report";
import { copyLinkToClipboard, formatAnchorChip, formatShortTime, type WorkflowTranslate } from "./use-design-workflow";

const WEB_NOWRAP_TEXT = Platform?.OS === "web" ? ({ whiteSpace: "nowrap" } as object) : {};

export type DesktopDrawerTab = "comments" | "decisions" | "gate" | "baselines" | "tweaks";
export type DesktopCommentFilter = "pending" | "resolved" | "current" | "all";

function buildReviewSummaryMarkdown(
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

export interface DesktopDrawerProps {
  theme: PluginTheme;
  t: WorkflowTranslate;
  view: DesignView | null;
  workflow: DesignWorkflowFile | null;
  isReadOnly: boolean;
  baselineVersion: string | null;
  activeBaseline: string | null;
  selectedArtboard: string | null;
  drawerTabs: readonly DesktopDrawerTab[];
  drawerTab: DesktopDrawerTab;
  commentFilter: DesktopCommentFilter;
  openComments: readonly Comment[];
  resolvedComments: readonly Comment[];
  shownComments: readonly Comment[];
  pendingComments: readonly Comment[];
  openDecisionCount: number;
  tweaks: readonly Tweak[];
  tweakDraft: TweakValues;
  changedTweaks: number;
  revisionRounds: readonly RevisionRound[];
  snapshotRounds: readonly RevisionRound[];
  roundExpanded: Readonly<Record<string, boolean>>;
  actionBusy: string | null;
  canSendPending: boolean;
  gateResult: RunDesignGateOutput | null;
  onSelectTab(tab: DesktopDrawerTab): void;
  onClose(): void;
  onSelectCommentFilter(filter: DesktopCommentFilter): void;
  onLocateComment(commentId: string, artboardId: string): void;
  onMutateComment(id: string, action: "resolve" | "reopen" | "delete"): void;
  onSendPendingComments(): void;
  onSummaryCopied?(): void;
  onRunGate(): void;
  onAttachGateReport(): void;
  onOpenGateReport(reportId: string): void;
  onJumpToArtboard(artboardId: string): void;
  onResolveDecision(decisionId: string, chosenOptionId: string | null): Promise<void>;
  onReopenDecision(decisionId: string): Promise<void>;
  onChangeTweakDraft(id: string, value: TweakValue): void;
  onCommitTweak(tweak: Tweak, raw: TweakValue): void;
  onResetTweaks(): void;
  onViewBaseline(version: string): void;
  onCompareBaseline?(version: string): void;
  onViewRevisionSnapshot(snapshotId: string): void;
  onToggleRound(roundId: string, nextExpanded: boolean): void;
}

export function DesktopDrawer({
  theme,
  t,
  view,
  workflow,
  isReadOnly,
  baselineVersion,
  activeBaseline,
  selectedArtboard,
  drawerTabs,
  drawerTab,
  commentFilter,
  openComments,
  resolvedComments,
  shownComments,
  pendingComments,
  openDecisionCount,
  tweaks,
  tweakDraft,
  changedTweaks,
  revisionRounds,
  snapshotRounds,
  roundExpanded,
  actionBusy,
  canSendPending,
  gateResult,
  onSelectTab,
  onClose,
  onSelectCommentFilter,
  onLocateComment,
  onMutateComment,
  onSendPendingComments,
  onSummaryCopied,
  onRunGate,
  onAttachGateReport,
  onOpenGateReport,
  onJumpToArtboard,
  onResolveDecision,
  onReopenDecision,
  onChangeTweakDraft,
  onCommitTweak,
  onResetTweaks,
  onViewBaseline,
  onCompareBaseline,
  onViewRevisionSnapshot,
  onToggleRound,
}: DesktopDrawerProps) {
  const colors = theme.colors;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const warning = colors.statusWarning ?? accentText;
  const success = colors.statusSuccess ?? accentText;
  const danger = colors.statusDanger ?? accentText;
  const webScrollY = { overflowY: "auto", overflowX: "hidden" } as object;

  const [commentQuery, setCommentQuery] = useState("");
  const [summaryCopied, setSummaryCopied] = useState(false);
  const [gateCategoryFilter, setGateCategoryFilter] = useState<string | null>(null);

  useEffect(() => {
    if (!summaryCopied) return;
    const id = setTimeout(() => setSummaryCopied(false), 2000);
    return () => clearTimeout(id);
  }, [summaryCopied]);

  useEffect(() => {
    setGateCategoryFilter(null);
  }, [gateResult?.checkedAt]);

  const filteredComments = useMemo(() => {
    const q = commentQuery.trim().toLowerCase();
    if (!q) return shownComments;
    return shownComments.filter((comment) => {
      const boardTitle = view?.artboards.find((a) => a.id === comment.anchor.artboardId)?.title ?? "";
      const hay = [
        `#${comment.number ?? ""}`,
        comment.body,
        comment.resolution ?? "",
        comment.anchor.text,
        comment.anchor.dcId ?? "",
        boardTitle,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [commentQuery, shownComments, view?.artboards]);

  const gateCategories = useMemo(() => {
    if (!gateResult) return [];
    const counts = new Map<string, number>();
    if (gateResult.byCategory) {
      for (const [cat, count] of Object.entries(gateResult.byCategory)) {
        if (count > 0) counts.set(cat, count);
      }
    }
    if (counts.size === 0) {
      for (const issue of gateResult.issues) {
        const cat = issue.category ?? issue.source;
        counts.set(cat, (counts.get(cat) ?? 0) + 1);
      }
    }
    return [...counts.entries()];
  }, [gateResult]);

  const filteredGateIssues = useMemo(() => {
    if (!gateResult) return [];
    if (!gateCategoryFilter) return gateResult.issues;
    return gateResult.issues.filter((issue) => (issue.category ?? issue.source) === gateCategoryFilter);
  }, [gateCategoryFilter, gateResult]);

  const copySummary = async () => {
    if (!view) return;
    const markdown = buildReviewSummaryMarkdown(view, workflow, filteredComments, t);
    const ok = await copyLinkToClipboard(markdown);
    if (ok) {
      setSummaryCopied(true);
      onSummaryCopied?.();
    }
  };

  const countBadge = (count: number, tone: "warning" | "danger" | "neutral" = "neutral") =>
    count > 0 ? (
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
                  : muted,
            fontSize: FONT.meta,
            fontWeight: "600",
            fontVariant: ["tabular-nums"],
          }}
        >
          {count}
        </Text>
      </View>
    ) : null;

  return (
    <View style={{ width: 368, borderLeftWidth: 1, borderLeftColor: colors.border, backgroundColor: colors.surface1 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 4,
          padding: 8,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
        {drawerTabs.map((tab) => {
          const label =
            tab === "comments"
              ? t("desktopTabComments")
              : tab === "decisions"
                ? t("desktopTabDecisions")
                : tab === "gate"
                  ? t("drawerTabGate")
                  : tab === "baselines"
                    ? t("desktopTabBaselines")
                    : t("desktopTabTweaks");
          const active = drawerTab === tab;
          const badge =
            tab === "comments"
              ? openComments.length
              : tab === "decisions"
                ? openDecisionCount
                : tab === "gate"
                  ? gateResult
                    ? gateResult.errors + gateResult.warnings
                    : 0
                  : tab === "baselines"
                    ? (workflow?.baselines.length ?? 0) + revisionRounds.length
                    : changedTweaks;
          const badgeTone =
            tab === "gate"
              ? gateResult && gateResult.errors > 0
                ? "danger"
                : "warning"
              : tab === "comments" || tab === "decisions"
                ? "warning"
                : "neutral";
          return (
            <Pressable
              key={tab}
              accessibilityRole="tab"
              accessibilityLabel={label}
              onPress={() => onSelectTab(tab)}
              style={{
                flexGrow: 1,
                flexShrink: 0,
                flexBasis: "auto" as never,
                paddingHorizontal: 8,
                minHeight: 30,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 4,
                borderRadius: 6,
                backgroundColor: active ? colors.surface2 : "transparent",
                borderWidth: 1,
                borderColor: active ? colors.border : "transparent",
              }}
            >
              <Text
                style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: active ? colors.foreground : muted, fontSize: FONT.small, fontWeight: active ? "600" : "400" }}
              >
                {label}
              </Text>
              {countBadge(badge, badgeTone)}
            </Pressable>
          );
        })}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("desktopDrawerClose")}
          onPress={onClose}
          style={{ flexShrink: 0, width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: 6 }}
        >
          <Icon name="X" size={15} color={muted} />
        </Pressable>
      </View>

      <View style={{ flex: 1, minHeight: 0, padding: 12, gap: 8, ...webScrollY }}>
        {drawerTab === "comments" ? (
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
                    <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"] }}>{filter.count}</Text>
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
                  onChangeText={setCommentQuery}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    minHeight: 26,
                    color: colors.foreground,
                    fontSize: FONT.meta,
                    outlineStyle: "none" as never,
                  }}
                />
                {commentQuery ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("cancel")}
                    onPress={() => setCommentQuery("")}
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
                  onPress={() => void copySummary()}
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
                      <Text style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: FONT.small, lineHeight: 18 }}>{comment.body}</Text>
                    </Pressable>
                    {comment.resolution ? (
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
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                          <Text style={{ flexShrink: 1, minWidth: 0, color: toneColor(theme, "success", "text"), fontSize: FONT.meta, fontWeight: "600" }}>
                            {t("desktopCommentResolutionLabel")}
                          </Text>
                          {resolvedTime ? (
                            <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"] }}>
                              {resolvedTime}
                            </Text>
                          ) : null}
                        </View>
                        <Text style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: FONT.meta, lineHeight: 17 }}>
                          {comment.resolution}
                        </Text>
                      </View>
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
                          <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: danger, fontSize: FONT.meta, fontWeight: "600" }}>{t("delete")}</Text>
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
        ) : null}

        {drawerTab === "decisions" && workflow ? (
          workflow.decisions.length === 0 ? (
            <Text style={{ color: muted, fontSize: FONT.small }}>{t("desktopDecisionsEmpty")}</Text>
          ) : (
            [...workflow.decisions]
              .sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open"))
              .map((decision) => (
                <DesktopDecisionCard
                  key={decision.id}
                  theme={theme}
                  t={t}
                  decision={decision}
                  readOnly={isReadOnly || baselineVersion !== null}
                  busy={actionBusy === `decision:${decision.id}` || actionBusy === `reopen:${decision.id}`}
                  onResolve={onResolveDecision}
                  onReopen={onReopenDecision}
                />
              ))
          )
        ) : null}

        {drawerTab === "gate" ? (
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
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <View
                      style={{
                        flexShrink: 0,
                        paddingHorizontal: 8,
                        paddingVertical: 2,
                        borderRadius: 999,
                        backgroundColor: gateResult.passed ? toneColor(theme, "success", "soft") : toneColor(theme, "danger", "soft"),
                      }}
                    >
                      <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: gateResult.passed ? success : danger, fontSize: FONT.meta, fontWeight: "700" }}>
                        {gateResult.passed ? t("gatePassed") : t("gateFailed")}
                      </Text>
                    </View>
                    <Text style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                      {t("gateCounts", { errors: gateResult.errors, warnings: gateResult.warnings })}
                    </Text>
                  </View>
                  {gateResult.externalUiGate?.message ? (
                    <Text style={{ color: muted, fontSize: FONT.meta, lineHeight: 17 }}>
                      {gateResult.externalUiGate.message}
                    </Text>
                  ) : null}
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
                      <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("gateRerun")}</Text>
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
                        <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("gateAttachReport")}</Text>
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
                        <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("gateViewReport")}</Text>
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
                      onPress={() => setGateCategoryFilter(null)}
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
                          onPress={() => setGateCategoryFilter(on ? null : cat)}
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
                  filteredGateIssues.map((issue, idx) => {
                    const board = issue.artboardId ? view?.artboards.find((a) => a.id === issue.artboardId) : null;
                    const body = (
                      <>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          <View
                            style={{
                              paddingHorizontal: 5,
                              paddingVertical: 1,
                              borderRadius: 6,
                              backgroundColor: issue.severity === "error" ? toneColor(theme, "danger", "soft") : toneColor(theme, "warning", "soft"),
                            }}
                          >
                            <Text style={{ color: issue.severity === "error" ? danger : warning, fontSize: 12, fontWeight: "700" }}>
                              {issue.severity === "error" ? "ERR" : "WARN"}
                            </Text>
                          </View>
                          {issue.category ? (
                            <Text style={{ color: muted, fontSize: 12, fontWeight: "600" }}>{issue.category}</Text>
                          ) : null}
                          <Text style={{ color: muted, fontSize: 12, fontFamily: "monospace" as never }}>{issue.code}</Text>
                          {issue.artboardId ? (
                            <Text numberOfLines={1} style={{ marginLeft: "auto" as never, color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>
                              {board?.title ?? issue.artboardId}
                            </Text>
                          ) : null}
                        </View>
                        <Text style={{ color: colors.foreground, fontSize: FONT.meta, lineHeight: 17 }}>{issue.message}</Text>
                        {issue.hint ? (
                          <Text style={{ color: muted, fontSize: 12, lineHeight: 17 }}>{issue.hint}</Text>
                        ) : null}
                      </>
                    );
                    if (issue.artboardId) {
                      return (
                        <Pressable
                          key={`${issue.code}-${idx}`}
                          accessibilityRole="button"
                          accessibilityLabel={`${issue.code} · ${board?.title ?? issue.artboardId}`}
                          onPress={() => onJumpToArtboard(issue.artboardId!)}
                          style={({ pressed }) => ({
                            padding: 9,
                            gap: 4,
                            borderRadius: 8,
                            borderWidth: 1,
                            borderColor: colors.border,
                            backgroundColor: pressed ? colors.surface2 : colors.surface0,
                          })}
                        >
                          {body}
                        </Pressable>
                      );
                    }
                    return (
                      <View
                        key={`${issue.code}-${idx}`}
                        style={{
                          padding: 9,
                          gap: 4,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: colors.border,
                          backgroundColor: colors.surface0,
                        }}
                      >
                        {body}
                      </View>
                    );
                  })
                )}
              </>
            )}
          </View>
        ) : null}

        {drawerTab === "tweaks" ? (
          tweaks.length === 0 ? (
            <Text style={{ color: muted, fontSize: FONT.small }}>{t("tweaksEmpty")}</Text>
          ) : (
            <>
              {tweaks.map((tweak) => {
                const value = effectiveValue(tweak, tweakDraft);
                const changed = prune([tweak], tweakDraft)[tweak.id] !== undefined;
                const rowStyle = { padding: 8, gap: 6, borderRadius: 8, backgroundColor: colors.surface0 } as const;
                const boxStyle = {
                  flexShrink: 0,
                  minHeight: 30,
                  paddingHorizontal: 8,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: colors.surface1,
                } as const;
                return (
                  <View key={tweak.id} style={rowStyle}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>
                        {tweak.label}
                      </Text>
                      <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: changed ? accentText : muted, fontSize: FONT.meta }}>
                        {formatValue(tweak, value)}
                      </Text>
                    </View>
                    {tweak.type === "color" ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <View
                          style={{
                            width: 24,
                            height: 24,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: colors.border,
                            backgroundColor: String(value),
                          }}
                        />
                        <TextInput
                          accessibilityLabel={tweak.label}
                          value={String(value)}
                          editable={!isReadOnly}
                          onChangeText={(text) => onChangeTweakDraft(tweak.id, text)}
                          onEndEditing={() => onCommitTweak(tweak, tweakDraft[tweak.id] ?? String(value))}
                          onSubmitEditing={() => onCommitTweak(tweak, tweakDraft[tweak.id] ?? String(value))}
                          style={{ ...boxStyle, flex: 1, color: colors.foreground, fontSize: FONT.meta }}
                        />
                      </View>
                    ) : tweak.type === "range" ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`${tweak.label} -`}
                          disabled={isReadOnly}
                          onPress={() =>
                            onCommitTweak(tweak, Number(value) - (tweak.step ?? Math.max((tweak.max - tweak.min) / 20, 0.01)))
                          }
                          style={boxStyle}
                        >
                          <Text style={{ color: colors.foreground, fontSize: FONT.body }}>−</Text>
                        </Pressable>
                        <TextInput
                          accessibilityLabel={tweak.label}
                          value={String(tweakDraft[tweak.id] ?? value)}
                          editable={!isReadOnly}
                          keyboardType="numeric"
                          onChangeText={(text) => onChangeTweakDraft(tweak.id, text)}
                          onEndEditing={() => onCommitTweak(tweak, Number(tweakDraft[tweak.id] ?? value))}
                          onSubmitEditing={() => onCommitTweak(tweak, Number(tweakDraft[tweak.id] ?? value))}
                          style={{ ...boxStyle, flex: 1, color: colors.foreground, fontSize: FONT.meta }}
                        />
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`${tweak.label} +`}
                          disabled={isReadOnly}
                          onPress={() =>
                            onCommitTweak(tweak, Number(value) + (tweak.step ?? Math.max((tweak.max - tweak.min) / 20, 0.01)))
                          }
                          style={boxStyle}
                        >
                          <Text style={{ color: colors.foreground, fontSize: FONT.body }}>+</Text>
                        </Pressable>
                      </View>
                    ) : tweak.type === "toggle" ? (
                      <Pressable
                        accessibilityRole="switch"
                        accessibilityLabel={tweak.label}
                        accessibilityState={{ checked: value === true, disabled: isReadOnly }}
                        disabled={isReadOnly}
                        onPress={() => onCommitTweak(tweak, value !== true)}
                        style={{ ...boxStyle, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
                      >
                        <Text style={{ color: colors.foreground, fontSize: FONT.meta }}>{tweak.label}</Text>
                        <Text style={{ color: value === true ? accentText : muted, fontSize: FONT.meta, fontWeight: "600" }}>
                          {value === true ? "ON" : "OFF"}
                        </Text>
                      </Pressable>
                    ) : (
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        {tweak.options.map((option) => {
                          const on = option.value === value;
                          return (
                            <Pressable
                              key={option.value}
                              accessibilityRole="button"
                              accessibilityLabel={`${tweak.label}: ${option.label}`}
                              accessibilityState={{ selected: on, disabled: isReadOnly }}
                              disabled={isReadOnly}
                              onPress={() => onCommitTweak(tweak, option.value)}
                              style={{
                                ...boxStyle,
                                borderColor: on ? colors.accent : colors.border,
                                backgroundColor: on ? colors.surface2 : colors.surface1,
                              }}
                            >
                              <Text
                                style={{
                                  ...WEB_NOWRAP_TEXT,
                                  flexShrink: 0,
                                  color: on ? accentText : colors.foreground,
                                  fontSize: FONT.meta,
                                  fontWeight: on ? "600" : "400",
                                }}
                              >
                                {option.label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    )}
                  </View>
                );
              })}
              <Text style={{ color: muted, fontSize: FONT.meta }}>{t("tweaksHint")}</Text>
              {changedTweaks > 0 && !isReadOnly ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t("resetTweaks")}
                  disabled={actionBusy !== null}
                  onPress={onResetTweaks}
                  style={{
                    flexShrink: 0,
                    minHeight: 30,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: colors.border,
                  }}
                >
                  <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("resetTweaks")}</Text>
                </Pressable>
              ) : null}
            </>
          )
        ) : null}

        {drawerTab === "baselines" && workflow ? (
          workflow.baselines.length === 0 && revisionRounds.length === 0 ? (
            <Text style={{ color: muted, fontSize: FONT.small }}>{t("desktopHistoryEmpty")}</Text>
          ) : (
            <>
              {workflow.baselines.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ color: muted, fontSize: FONT.meta, fontWeight: "600" }}>
                    {t("desktopHistoryBaselinesSection", { count: workflow.baselines.length })}
                  </Text>
                  {[...workflow.baselines].reverse().map((baseline) => (
                    <View
                      key={baseline.version}
                      style={{
                        padding: 9,
                        gap: 4,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: baselineVersion === baseline.version ? colors.accent : colors.border,
                        backgroundColor: colors.surface0,
                      }}
                    >
                      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                        <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>
                          {baseline.version}
                        </Text>
                        {baseline.version === activeBaseline ? (
                          <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>
                            {t("historyCurrent")}
                          </Text>
                        ) : null}
                        <View style={{ flex: 1, minWidth: 4 }} />
                        {onCompareBaseline ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t("compareSelectBaseline", { version: baseline.version })}
                            onPress={() => onCompareBaseline(baseline.version)}
                            style={{
                              flexShrink: 0,
                              paddingHorizontal: 7,
                              minHeight: 24,
                              justifyContent: "center",
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: colors.border,
                            }}
                          >
                            <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
                              {t("compareSelectBaseline", { version: baseline.version })}
                            </Text>
                          </Pressable>
                        ) : null}
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("desktopViewBaseline")}
                          onPress={() => onViewBaseline(baseline.version)}
                          style={{
                            flexShrink: 0,
                            paddingHorizontal: 7,
                            minHeight: 24,
                            justifyContent: "center",
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: colors.border,
                          }}
                        >
                          <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>
                            {t("desktopViewBaseline")}
                          </Text>
                        </Pressable>
                      </View>
                      <Text style={{ color: muted, fontSize: FONT.meta }}>
                        {`${new Date(baseline.approvedAt).toLocaleString()} · ${t("desktopCommit", { commit: baseline.commit.slice(0, 7) })}`}
                      </Text>
                      {baseline.note ? (
                        <Text style={{ color: colors.foreground, fontSize: FONT.small, lineHeight: 18 }}>{baseline.note}</Text>
                      ) : null}
                      {baseline.changes.length > 0 ? (
                        <Text style={{ color: muted, fontSize: FONT.meta, lineHeight: 17 }}>
                          {baseline.changes.map((change) => change.summary).join("; ")}
                        </Text>
                      ) : null}
                      {baseline.syncedAgentIds.length > 0 ? (
                        <Text style={{ color: muted, fontSize: FONT.meta }}>
                          {t("historySynced", { count: baseline.syncedAgentIds.length })}
                        </Text>
                      ) : null}
                    </View>
                  ))}
                </View>
              ) : null}

              {revisionRounds.length > 0 ? (
                <View style={{ gap: 8, marginTop: workflow.baselines.length > 0 ? 6 : 0 }}>
                  <Text style={{ color: muted, fontSize: FONT.meta, fontWeight: "600" }}>
                    {t("desktopHistoryRoundsSection", { count: revisionRounds.length })}
                  </Text>
                  {snapshotRounds.length === 0 ? (
                    <View
                      style={{
                        padding: 8,
                        borderRadius: 8,
                        backgroundColor: colors.surface0,
                        borderWidth: 1,
                        borderColor: colors.border,
                      }}
                    >
                      <Text style={{ color: muted, fontSize: FONT.meta, lineHeight: 17 }}>
                        {t("desktopHistoryNoSnapshotHint")}
                      </Text>
                    </View>
                  ) : null}
                  {revisionRounds.map((round, roundIndex) => {
                    const snap = round.snapshot;
                    const viewing = Boolean(snap && baselineVersion === snap.id);
                    const expanded = roundExpanded[round.id] ?? roundIndex < 2;
                    const title =
                      round.comments.length === 0 && snap?.trigger === "review"
                        ? t("desktopHistoryRoundReview", { round: round.round })
                        : t("desktopHistoryRoundTitle", { round: round.round });
                    const hasBody = round.comments.length > 0 || Boolean(snap?.summary);
                    return (
                      <View
                        key={round.id}
                        style={{
                          padding: 9,
                          gap: 6,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: viewing ? colors.accent : colors.border,
                          backgroundColor: colors.surface0,
                        }}
                      >
                        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={title}
                            onPress={() => {
                              if (hasBody) onToggleRound(round.id, !expanded);
                            }}
                            style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 5 }}
                          >
                            {hasBody ? <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={muted} /> : null}
                            <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>
                              {title}
                            </Text>
                            {round.comments.length > 0 ? (
                              <View
                                style={{
                                  flexShrink: 0,
                                  paddingHorizontal: 6,
                                  paddingVertical: 1,
                                  borderRadius: 999,
                                  backgroundColor: toneColor(theme, "success", "soft"),
                                }}
                              >
                                <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: toneColor(theme, "success", "text"), fontSize: FONT.meta, fontWeight: "600" }}>
                                  {t("desktopHistoryRoundCount", { count: round.comments.length })}
                                </Text>
                              </View>
                            ) : null}
                          </Pressable>
                          {snap ? (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`${title} · ${t("desktopHistoryViewSnapshot")}`}
                              onPress={() => onViewRevisionSnapshot(snap.id)}
                              style={{
                                flexShrink: 0,
                                paddingHorizontal: 7,
                                minHeight: 24,
                                justifyContent: "center",
                                borderRadius: 6,
                                borderWidth: 1,
                                borderColor: viewing ? colors.accent : colors.border,
                                backgroundColor: viewing ? toneColor(theme, "accent", "soft") : colors.surface1,
                              }}
                            >
                              <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>
                                {viewing ? t("desktopHistoryViewingSnapshot") : t("desktopHistoryViewSnapshot")}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                        <Text style={{ color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"] }}>
                          {snap
                            ? `${formatShortTime(round.at)} · ${t("desktopCommit", { commit: snap.commit.slice(0, 7) })}`
                            : formatShortTime(round.at)}
                        </Text>
                        {expanded && round.comments.length > 0 ? (
                          <View style={{ gap: 6 }}>
                            {round.comments.map((comment) => {
                              const board = view?.artboards.find((candidate) => candidate.id === comment.anchor.artboardId);
                              return (
                                <Pressable
                                  key={comment.id}
                                  accessibilityRole="button"
                                  accessibilityLabel={t("desktopCommentLocate", { number: comment.number ?? 0 })}
                                  onPress={() => onLocateComment(comment.id, comment.anchor.artboardId)}
                                  style={{ paddingTop: 6, gap: 2, borderTopWidth: 1, borderTopColor: colors.border }}
                                >
                                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                                    <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
                                      {`#${comment.number}`}
                                    </Text>
                                    <Text numberOfLines={1} style={{ flex: 1, color: accentText, fontSize: FONT.meta }}>
                                      {board?.title ?? comment.anchor.artboardId}
                                    </Text>
                                  </View>
                                  <Text numberOfLines={1} style={{ color: muted, fontSize: FONT.meta }}>
                                    {comment.body}
                                  </Text>
                                  {comment.resolution ? (
                                    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 4 }}>
                                      <View style={{ paddingTop: 2 }}>
                                        <Icon name="Check" size={12} color={success} />
                                      </View>
                                      <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT.meta, lineHeight: 17 }}>
                                        {comment.resolution}
                                      </Text>
                                    </View>
                                  ) : null}
                                </Pressable>
                              );
                            })}
                          </View>
                        ) : expanded && snap?.summary ? (
                          <Text style={{ color: colors.foreground, fontSize: FONT.meta, lineHeight: 17 }}>{snap.summary}</Text>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </>
          )
        ) : null}
      </View>

      {drawerTab === "comments" && canSendPending && pendingComments.length > 0 ? (
        <View
          style={{
            paddingHorizontal: 12,
            paddingBottom: 12,
            paddingTop: 8,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("desktopSendPending", { count: pendingComments.length })}
            disabled={actionBusy !== null}
            onPress={onSendPendingComments}
            style={{
              flexShrink: 0,
              minHeight: 34,
              paddingHorizontal: 10,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 8,
              backgroundColor: colors.accent,
              opacity: actionBusy ? 0.5 : 1,
            }}
          >
            <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>
              {t("desktopSendPending", { count: pendingComments.length })}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
