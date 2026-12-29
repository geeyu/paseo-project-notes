import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, TextInput, View } from "react-native";
import type { DesignWorkflowFile } from "../../shared/canvas/design";
import type { DesignView } from "../../shared/canvas/rpc";
import { effectiveValue, formatValue, prune, type Tweak, type TweakValue, type TweakValues } from "../../shared/canvas/tweaks";
import type { RevisionRound } from "../../shared/canvas/view";
import { toneColor } from "../kit";
import { FONT } from "./desktop-report";
import { CanvasBaselineCardBody, WEB_NOWRAP_TEXT } from "./shared-views";
import { formatShortTime, type WorkflowTranslate } from "./use-design-workflow";

export function DesktopTweaksTab({
  theme,
  t,
  tweaks,
  tweakDraft,
  changedTweaks,
  isReadOnly,
  actionBusy,
  onChangeTweakDraft,
  onCommitTweak,
  onResetTweaks,
}: {
  theme: PluginTheme;
  t: WorkflowTranslate;
  tweaks: readonly Tweak[];
  tweakDraft: TweakValues;
  changedTweaks: number;
  isReadOnly: boolean;
  actionBusy: string | null;
  onChangeTweakDraft(id: string, value: TweakValue): void;
  onCommitTweak(tweak: Tweak, raw: TweakValue): void;
  onResetTweaks(): void;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");

  if (tweaks.length === 0) {
    return <Text style={{ color: muted, fontSize: FONT.small }}>{t("tweaksEmpty")}</Text>;
  }

  return (
    <>
      {tweaks.map((tweak) => {
        const value = effectiveValue(tweak, tweakDraft);
        const changed = prune([tweak], tweakDraft)[tweak.id] !== undefined;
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
          <View key={tweak.id} style={{ padding: 8, gap: 6, borderRadius: 8, backgroundColor: colors.surface0 }}>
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
                  {value === true ? t("tweakToggleOn") : t("tweakToggleOff")}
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
          <Text style={{ ...WEB_NOWRAP_TEXT, flexShrink: 0, color: colors.foreground, fontSize: FONT.meta, fontWeight: "600" }}>
            {t("resetTweaks")}
          </Text>
        </Pressable>
      ) : null}
    </>
  );
}

export function DesktopBaselinesTab({
  theme,
  t,
  view,
  workflow,
  baselineVersion,
  activeBaseline,
  revisionRounds,
  snapshotRounds,
  roundExpanded,
  onViewBaseline,
  onCompareBaseline,
  onViewRevisionSnapshot,
  onToggleRound,
  onLocateComment,
}: {
  theme: PluginTheme;
  t: WorkflowTranslate;
  view: DesignView | null;
  workflow: DesignWorkflowFile;
  baselineVersion: string | null;
  activeBaseline: string | null;
  revisionRounds: readonly RevisionRound[];
  snapshotRounds: readonly RevisionRound[];
  roundExpanded: Readonly<Record<string, boolean>>;
  onViewBaseline(version: string): void;
  onCompareBaseline?(version: string): void;
  onViewRevisionSnapshot(snapshotId: string): void;
  onToggleRound(roundId: string, nextExpanded: boolean): void;
  onLocateComment(commentId: string, artboardId: string): void;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const success = colors.statusSuccess ?? accentText;

  if (workflow.baselines.length === 0 && revisionRounds.length === 0) {
    return <Text style={{ color: muted, fontSize: FONT.small }}>{t("desktopHistoryEmpty")}</Text>;
  }

  return (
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
              <CanvasBaselineCardBody
                theme={theme}
                t={t}
                baseline={baseline}
                isActive={baseline.version === activeBaseline}
                showCommit
                actions={
                  <>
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
                  </>
                }
              />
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
  );
}
