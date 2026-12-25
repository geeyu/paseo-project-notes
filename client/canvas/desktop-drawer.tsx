import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, TextInput, View } from "react-native";
import type { Comment, DesignWorkflowFile } from "../../shared/canvas/design";
import type { DesignView } from "../../shared/canvas/rpc";
import { effectiveValue, formatValue, prune, type Tweak, type TweakValue, type TweakValues } from "../../shared/canvas/tweaks";
import type { RevisionRound } from "../../shared/canvas/view";
import { toneColor } from "../kit";
import { DesktopDecisionCard } from "./desktop-overview";
import { FONT } from "./desktop-report";
import { formatAnchorChip, formatShortTime, type WorkflowTranslate } from "./use-design-workflow";

export type DesktopDrawerTab = "comments" | "decisions" | "baselines" | "tweaks";
export type DesktopCommentFilter = "pending" | "resolved" | "current" | "all";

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
  onSelectTab(tab: DesktopDrawerTab): void;
  onClose(): void;
  onSelectCommentFilter(filter: DesktopCommentFilter): void;
  onLocateComment(commentId: string, artboardId: string): void;
  onMutateComment(id: string, action: "resolve" | "reopen" | "delete"): void;
  onSendPendingComments(): void;
  onResolveDecision(decisionId: string, chosenOptionId: string | null): Promise<void>;
  onReopenDecision(decisionId: string): Promise<void>;
  onChangeTweakDraft(id: string, value: TweakValue): void;
  onCommitTweak(tweak: Tweak, raw: TweakValue): void;
  onResetTweaks(): void;
  onViewBaseline(version: string): void;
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
  onSelectTab,
  onClose,
  onSelectCommentFilter,
  onLocateComment,
  onMutateComment,
  onSendPendingComments,
  onResolveDecision,
  onReopenDecision,
  onChangeTweakDraft,
  onCommitTweak,
  onResetTweaks,
  onViewBaseline,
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

  const countBadge = (count: number, tone: "warning" | "neutral" = "neutral") =>
    count > 0 ? (
      <View
        style={{
          minWidth: 20,
          height: 18,
          paddingHorizontal: 6,
          borderRadius: 9,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: tone === "warning" ? toneColor(theme, "warning", "soft") : colors.surface2,
        }}
      >
        <Text
          style={{
            color: tone === "warning" ? toneColor(theme, "warning", "text") : muted,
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
          alignItems: "center",
          gap: 4,
          padding: 8,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        {drawerTabs.map((tab) => {
          const label =
            tab === "comments"
              ? t("desktopTabComments")
              : tab === "decisions"
                ? t("desktopTabDecisions")
                : tab === "baselines"
                  ? t("desktopTabBaselines")
                  : t("desktopTabTweaks");
          const active = drawerTab === tab;
          const badge =
            tab === "comments"
              ? openComments.length
              : tab === "decisions"
                ? openDecisionCount
                : tab === "baselines"
                  ? (workflow?.baselines.length ?? 0) + revisionRounds.length
                  : changedTweaks;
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
                paddingHorizontal: 6,
                minHeight: 30,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 4,
                borderRadius: 7,
                backgroundColor: active ? colors.surface2 : "transparent",
                borderWidth: 1,
                borderColor: active ? colors.border : "transparent",
              }}
            >
              <Text
                numberOfLines={1}
                style={{ color: active ? colors.foreground : muted, fontSize: FONT.small, fontWeight: active ? "600" : "400" }}
              >
                {label}
              </Text>
              {countBadge(badge, tab === "comments" || tab === "decisions" ? "warning" : "neutral")}
            </Pressable>
          );
        })}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("desktopDrawerClose")}
          onPress={onClose}
          style={{ width: 28, height: 28, alignItems: "center", justifyContent: "center" }}
        >
          <Text style={{ color: muted, fontSize: FONT.title }}>×</Text>
        </Pressable>
      </View>

      <View style={{ flex: 1, minHeight: 0, padding: 12, gap: 8, ...webScrollY }}>
        {drawerTab === "comments" ? (
          <>
            <View style={{ flexDirection: "row", gap: 4, padding: 3, borderRadius: 8, backgroundColor: colors.surface0 }}>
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
                    flex: 1,
                    minHeight: 28,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 3,
                    borderRadius: 6,
                    backgroundColor: commentFilter === filter.key ? colors.surface2 : "transparent",
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: commentFilter === filter.key ? colors.foreground : muted,
                      fontSize: FONT.meta,
                      fontWeight: commentFilter === filter.key ? "600" : "400",
                    }}
                  >
                    {filter.label}
                  </Text>
                  {filter.count > 0 ? (
                    <Text style={{ color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"] }}>{filter.count}</Text>
                  ) : null}
                </Pressable>
              ))}
            </View>
            {view && shownComments.length > 0 ? (
              shownComments.map((comment) => {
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
                        <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
                          {`#${comment.number ?? "?"}`}
                        </Text>
                        <Text numberOfLines={1} style={{ flex: 1, color: accentText, fontSize: FONT.meta }}>
                          {artboard?.title ?? comment.anchor.artboardId}
                        </Text>
                        <Text
                          style={{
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
                          borderRadius: 5,
                          backgroundColor: colors.surface1,
                          borderWidth: 1,
                          borderColor: colors.border,
                        }}
                      >
                        <Text numberOfLines={1} style={{ color: muted, fontSize: FONT.meta }}>
                          {anchorLabel}
                        </Text>
                      </View>
                      <Text style={{ color: colors.foreground, fontSize: FONT.small, lineHeight: 18 }}>{comment.body}</Text>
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
                          <Text style={{ color: toneColor(theme, "success", "text"), fontSize: FONT.meta, fontWeight: "600" }}>
                            {t("desktopCommentResolutionLabel")}
                          </Text>
                          {resolvedTime ? (
                            <Text style={{ color: muted, fontSize: FONT.meta, fontVariant: ["tabular-nums"] }}>
                              {resolvedTime}
                            </Text>
                          ) : null}
                        </View>
                        <Text style={{ color: colors.foreground, fontSize: FONT.meta, lineHeight: 17 }}>
                          {comment.resolution}
                        </Text>
                      </View>
                    ) : comment.status === "resolved" && resolvedTime ? (
                      <Text style={{ color: muted, fontSize: FONT.meta }}>
                        {t("desktopCommentResolvedAt", { time: resolvedTime })}
                      </Text>
                    ) : null}
                    <View style={{ flexDirection: "row", gap: 6 }}>
                      {!isReadOnly ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={comment.status === "resolved" ? t("reopen") : t("resolve")}
                          onPress={() => onMutateComment(comment.id, comment.status === "resolved" ? "reopen" : "resolve")}
                          style={{
                            minHeight: 26,
                            paddingHorizontal: 8,
                            justifyContent: "center",
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: colors.border,
                          }}
                        >
                          <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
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
                            minHeight: 26,
                            paddingHorizontal: 8,
                            justifyContent: "center",
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: colors.border,
                          }}
                        >
                          <Text style={{ color: danger, fontSize: FONT.meta, fontWeight: "600" }}>{t("delete")}</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                );
              })
            ) : (
              <Text style={{ color: muted, fontSize: FONT.small }}>{t("desktopCommentsEmpty")}</Text>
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
                      <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>
                        {tweak.label}
                      </Text>
                      <Text style={{ color: changed ? accentText : muted, fontSize: FONT.meta }}>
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
                    minHeight: 30,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: colors.border,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>{t("resetTweaks")}</Text>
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
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>
                          {baseline.version}
                        </Text>
                        {baseline.version === activeBaseline ? (
                          <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>
                            {t("historyCurrent")}
                          </Text>
                        ) : null}
                        <View style={{ flex: 1 }} />
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("desktopViewBaseline")}
                          onPress={() => onViewBaseline(baseline.version)}
                          style={{
                            paddingHorizontal: 7,
                            minHeight: 24,
                            justifyContent: "center",
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: colors.border,
                          }}
                        >
                          <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>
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
                        borderRadius: 7,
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
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={title}
                            onPress={() => {
                              if (hasBody) onToggleRound(round.id, !expanded);
                            }}
                            style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 5 }}
                          >
                            {hasBody ? <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={muted} /> : null}
                            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>
                              {title}
                            </Text>
                            {round.comments.length > 0 ? (
                              <View
                                style={{
                                  paddingHorizontal: 6,
                                  paddingVertical: 1,
                                  borderRadius: 9,
                                  backgroundColor: toneColor(theme, "success", "soft"),
                                }}
                              >
                                <Text style={{ color: toneColor(theme, "success", "text"), fontSize: FONT.meta, fontWeight: "600" }}>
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
                                paddingHorizontal: 7,
                                minHeight: 24,
                                justifyContent: "center",
                                borderRadius: 6,
                                borderWidth: 1,
                                borderColor: viewing ? colors.accent : colors.border,
                                backgroundColor: viewing ? toneColor(theme, "accent", "soft") : colors.surface1,
                              }}
                            >
                              <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>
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
                                    <Text style={{ color: colors.foreground, fontSize: FONT.meta, lineHeight: 17 }}>
                                      {`✓ ${comment.resolution}`}
                                    </Text>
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
              minHeight: 34,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 8,
              backgroundColor: colors.accent,
              opacity: actionBusy ? 0.5 : 1,
            }}
          >
            <Text style={{ color: colors.accentForeground, fontSize: FONT.small, fontWeight: "600" }}>
              {t("desktopSendPending", { count: pendingComments.length })}
            </Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
