import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { deriveVersionTree, type DesignVersionNode, type DesignWorkflowFile } from "../../shared/canvas/design";
import type { DesignView } from "../../shared/canvas/rpc";
import { effectiveValue, formatValue, prune, type Tweak, type TweakValue, type TweakValues } from "../../shared/canvas/tweaks";
import type { RevisionRound } from "../../shared/canvas/view";
import { fontSize, radius, SingleLineText, space, toneColor } from "../kit";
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
    return <Text style={{ color: muted, fontSize: fontSize.small }}>{t("tweaksEmpty")}</Text>;
  }

  return (
    <>
      {tweaks.map((tweak) => {
        const value = effectiveValue(tweak, tweakDraft);
        const changed = prune([tweak], tweakDraft)[tweak.id] !== undefined;
        const boxStyle = {
          flexShrink: 0,
          minHeight: 30,
          paddingHorizontal: space.sm,
          justifyContent: "center",
          borderRadius: radius.sm,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        } as const;
        return (
          <View key={tweak.id} style={{ padding: space.sm, gap: 6, borderRadius: radius.md, backgroundColor: colors.surface0 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                {tweak.label}
              </Text>
              <SingleLineText style={{ color: changed ? accentText : muted, fontSize: fontSize.meta }}>
                {formatValue(tweak, value)}
              </SingleLineText>
            </View>
            {tweak.type === "color" ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <View
                  style={{
                    width: 24,
                    height: 24,
                    borderRadius: radius.sm,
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
                  style={{ ...boxStyle, flex: 1, color: colors.foreground, fontSize: fontSize.meta }}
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
                  <Text style={{ color: colors.foreground, fontSize: fontSize.body }}>−</Text>
                </Pressable>
                <TextInput
                  accessibilityLabel={tweak.label}
                  value={String(tweakDraft[tweak.id] ?? value)}
                  editable={!isReadOnly}
                  keyboardType="numeric"
                  onChangeText={(text) => onChangeTweakDraft(tweak.id, text)}
                  onEndEditing={() => onCommitTweak(tweak, Number(tweakDraft[tweak.id] ?? value))}
                  onSubmitEditing={() => onCommitTweak(tweak, Number(tweakDraft[tweak.id] ?? value))}
                  style={{ ...boxStyle, flex: 1, color: colors.foreground, fontSize: fontSize.meta }}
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
                  <Text style={{ color: colors.foreground, fontSize: fontSize.body }}>+</Text>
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
                <Text style={{ color: colors.foreground, fontSize: fontSize.meta }}>{tweak.label}</Text>
                <Text style={{ color: value === true ? accentText : muted, fontSize: fontSize.meta, fontWeight: "600" }}>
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
                      <SingleLineText style={{ color: on ? accentText : colors.foreground, fontSize: fontSize.meta, fontWeight: on ? "600" : "400" }}>
                        {option.label}
                      </SingleLineText>
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>
        );
      })}
      <Text style={{ color: muted, fontSize: fontSize.meta }}>{t("tweaksHint")}</Text>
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
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.border,
          }}
        >
          <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("resetTweaks")}
          </SingleLineText>
        </Pressable>
      ) : null}
    </>
  );
}

interface VersionTreeRow {
  node: DesignVersionNode;
  depth: number;
}

function buildVersionTreeRows(nodes: readonly DesignVersionNode[]): VersionTreeRow[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string | null, DesignVersionNode[]>();
  for (const node of nodes) {
    const parentKey = node.parentId && byId.has(node.parentId) && node.parentId !== node.id ? node.parentId : null;
    const bucket = children.get(parentKey) ?? [];
    bucket.push(node);
    children.set(parentKey, bucket);
  }
  const rows: VersionTreeRow[] = [];
  const visited = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    for (const node of children.get(parentId) ?? []) {
      if (visited.has(node.id)) continue;
      visited.add(node.id);
      rows.push({ node, depth });
      walk(node.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const node of nodes) {
    if (!visited.has(node.id)) {
      visited.add(node.id);
      rows.push({ node, depth: 0 });
    }
  }
  return rows;
}

export function DesktopBaselinesTab({
  theme,
  t,
  view,
  workflow,
  baselineVersion,
  isReadOnly = false,
  actionBusy = null,
  revisionRounds,
  snapshotRounds,
  roundExpanded,
  onViewBaseline,
  onCompareBaseline,
  onSaveVersion,
  onForkVersion,
  onSwitchVersion,
  onSetPrimaryVersion,
  onViewRevisionSnapshot,
  onToggleRound,
  onLocateComment,
}: {
  theme: PluginTheme;
  t: WorkflowTranslate;
  view: DesignView | null;
  workflow: DesignWorkflowFile;
  baselineVersion: string | null;
  activeBaseline?: string | null;
  isReadOnly?: boolean;
  actionBusy?: string | null;
  revisionRounds: readonly RevisionRound[];
  snapshotRounds: readonly RevisionRound[];
  roundExpanded: Readonly<Record<string, boolean>>;
  onViewBaseline(version: string): void;
  onCompareBaseline?(version: string): void;
  onSaveVersion?(note?: string): Promise<boolean> | void;
  onForkVersion?(fromVersionId: string, branch: string): Promise<boolean> | void;
  onSwitchVersion?(versionId: string): Promise<boolean> | void;
  onSetPrimaryVersion?(versionId: string): Promise<boolean> | void;
  onViewRevisionSnapshot(snapshotId: string): void;
  onToggleRound(roundId: string, nextExpanded: boolean): void;
  onLocateComment(commentId: string, artboardId: string): void;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  const accentSoft = toneColor(theme, "accent", "soft");
  const accentLine = toneColor(theme, "accent", "line");
  const successText = toneColor(theme, "success", "text");
  const successSoft = toneColor(theme, "success", "soft");
  const success = colors.statusSuccess ?? accentText;

  const [saveOpen, setSaveOpen] = useState(false);
  const [saveNote, setSaveNote] = useState("");
  const [forkTargetId, setForkTargetId] = useState<string | null>(null);
  const [forkBranch, setForkBranch] = useState("");

  const tree = useMemo(() => deriveVersionTree(workflow), [workflow]);
  const treeRows = useMemo(() => buildVersionTreeRows(tree.versions), [tree.versions]);
  const busy = actionBusy !== null;

  const submitSave = () => {
    if (!onSaveVersion || busy) return;
    void Promise.resolve(onSaveVersion(saveNote.trim() || undefined)).then((ok) => {
      if (ok !== false) { setSaveNote(""); setSaveOpen(false); }
    });
  };

  const submitFork = (fromId: string) => {
    const cleanBranch = forkBranch.trim();
    if (!onForkVersion || !cleanBranch || busy) return;
    void Promise.resolve(onForkVersion(fromId, cleanBranch)).then((ok) => {
      if (ok !== false) { setForkBranch(""); setForkTargetId(null); }
    });
  };

  const miniBtn = (disabled = false, active = false) => ({
    flexShrink: 0, minHeight: 24, paddingHorizontal: 7, justifyContent: "center" as const,
    borderRadius: radius.sm, borderWidth: 1,
    borderColor: active ? accentLine : colors.border,
    backgroundColor: active ? accentSoft : colors.surface1,
    opacity: disabled ? 0.45 : 1,
  });
  const pillStyle = (bg: string, bordered = false) => ({
    paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.full, backgroundColor: bg,
    ...(bordered ? { borderWidth: 1, borderColor: colors.border } : {}),
  });
  const miniInputStyle = {
    minHeight: 30, paddingHorizontal: space.sm, borderRadius: radius.sm,
    borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1,
    color: colors.foreground, fontSize: fontSize.meta,
  };

  return (
    <>
      <View style={{ gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
          <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("versionTreeTitle", { count: tree.versions.length })}
          </Text>
          {!isReadOnly && onSaveVersion ? (
            <Pressable testID="version-save-open" accessibilityRole="button" accessibilityLabel={t("versionSave")} disabled={busy}
              onPress={() => setSaveOpen((prev) => !prev)}
              style={{ ...miniBtn(busy, true), flexDirection: "row", alignItems: "center", gap: 4, minHeight: 26, paddingHorizontal: space.sm }}>
              <Icon name="Plus" size={12} color={accentText} />
              <SingleLineText style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>{t("versionSave")}</SingleLineText>
            </Pressable>
          ) : null}
        </View>

        {saveOpen && !isReadOnly && onSaveVersion ? (
          <View testID="version-save-form" style={{ padding: space.sm, gap: space.xs, borderRadius: radius.md, borderWidth: 1, borderColor: accentLine, backgroundColor: colors.surface0 }}>
            <TextInput testID="version-save-note-input" accessibilityLabel={t("versionSavePrompt")} placeholder={t("versionSavePrompt")} placeholderTextColor={muted}
              value={saveNote} editable={!busy} onChangeText={setSaveNote} onSubmitEditing={submitSave} style={miniInputStyle} />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.xs }}>
              <Pressable accessibilityRole="button" accessibilityLabel={t("cancel")} disabled={busy} onPress={() => { setSaveOpen(false); setSaveNote(""); }} style={miniBtn(busy)}>
                <SingleLineText style={{ color: muted, fontSize: fontSize.meta }}>{t("cancel")}</SingleLineText>
              </Pressable>
              <Pressable testID="version-save-submit" accessibilityRole="button" accessibilityLabel={t("save")} disabled={busy} onPress={submitSave}
                style={{ minHeight: 24, paddingHorizontal: space.sm + 2, justifyContent: "center", borderRadius: radius.sm, backgroundColor: colors.accent, opacity: busy ? 0.5 : 1 }}>
                <SingleLineText style={{ color: colors.accentForeground, fontSize: fontSize.meta, fontWeight: "600" }}>{t("save")}</SingleLineText>
              </Pressable>
            </View>
          </View>
        ) : null}

        {treeRows.length === 0 ? (
          revisionRounds.length === 0 ? <Text style={{ color: muted, fontSize: fontSize.small }}>{t("desktopHistoryEmpty")}</Text> : null
        ) : (
          <View testID="version-tree-list" style={{ gap: 6 }}>
            {treeRows.map(({ node, depth }) => {
              const isCurrent = node.id === tree.currentVersionId;
              const isPrimary = node.id === tree.primaryVersionId;
              const isViewing = baselineVersion === node.id || baselineVersion === node.label;
              const isForking = forkTargetId === node.id;
              const ts = Date.parse(node.createdAt);
              const metaLine = [Number.isFinite(ts) ? formatShortTime(ts) : "", node.fingerprint ? node.fingerprint.slice(0, 7) : ""].filter(Boolean).join(" · ");
              return (
                <View key={node.id} testID={`version-node-${node.id}`}
                  style={{ marginLeft: Math.min(depth, 4) * 14, padding: 9, gap: 5, borderRadius: radius.md, borderWidth: 1, borderColor: isViewing || isCurrent ? colors.accent : colors.border, backgroundColor: colors.surface0 }}>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
                    {depth > 0 ? <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "700" }}>{"↳"}</Text> : null}
                    <Pressable accessibilityRole="button" accessibilityLabel={`${t("desktopViewBaseline")} ${node.label}`} onPress={() => onViewBaseline(node.id)} style={{ flexShrink: 1, minWidth: 0 }}>
                      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "700" }}>{node.label}</Text>
                    </Pressable>
                    <View style={{ ...pillStyle(colors.surface2), flexDirection: "row", alignItems: "center", gap: 3 }}>
                      <Icon name="GitBranch" size={10} color={muted} />
                      <SingleLineText style={{ color: muted, fontSize: fontSize.meta, fontWeight: "500" }}>{node.branch}</SingleLineText>
                    </View>
                    {isCurrent ? <View style={pillStyle(accentSoft)}><SingleLineText style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>{t("versionCurrentBadge")}</SingleLineText></View> : null}
                    {isPrimary ? <View style={pillStyle(successSoft)}><SingleLineText style={{ color: successText, fontSize: fontSize.meta, fontWeight: "600" }}>{t("versionPrimaryBadge")}</SingleLineText></View> : null}
                    {node.approved ? <View style={pillStyle(colors.surface1, true)}><SingleLineText style={{ color: success, fontSize: fontSize.meta, fontWeight: "600" }}>{t("versionApprovedBadge")}</SingleLineText></View> : null}
                  </View>
                  {metaLine ? <Text style={{ color: muted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{metaLine}</Text> : null}
                  {node.note ? <Text style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>{node.note}</Text> : null}
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5, paddingTop: 2 }}>
                    {!isReadOnly && onSwitchVersion ? (
                      <Pressable testID={`version-switch-${node.id}`} accessibilityRole="button" accessibilityLabel={`${t("versionSwitch")} ${node.label}`} disabled={busy || isCurrent}
                        onPress={() => void onSwitchVersion(node.id)} style={miniBtn(busy || isCurrent)}>
                        <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{t("versionSwitch")}</SingleLineText>
                      </Pressable>
                    ) : null}
                    {!isReadOnly && onForkVersion ? (
                      <Pressable testID={`version-fork-${node.id}`} accessibilityRole="button" accessibilityLabel={`${t("versionFork")} ${node.label}`} disabled={busy}
                        onPress={() => { setForkTargetId((prev) => (prev === node.id ? null : node.id)); setForkBranch(""); }} style={miniBtn(busy, isForking)}>
                        <SingleLineText style={{ color: isForking ? accentText : colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{t("versionFork")}</SingleLineText>
                      </Pressable>
                    ) : null}
                    {onCompareBaseline ? (
                      <Pressable testID={`version-compare-${node.id}`} accessibilityRole="button" accessibilityLabel={`${t("compare")} ${node.label}`}
                        onPress={() => onCompareBaseline(node.id)} style={miniBtn()}>
                        <SingleLineText style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>{t("compare")}</SingleLineText>
                      </Pressable>
                    ) : null}
                    {!isReadOnly && onSetPrimaryVersion && !isPrimary ? (
                      <Pressable testID={`version-set-primary-${node.id}`} accessibilityRole="button" accessibilityLabel={`${t("versionSetPrimary")} ${node.label}`} disabled={busy}
                        onPress={() => void onSetPrimaryVersion(node.id)} style={miniBtn(busy)}>
                        <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{t("versionSetPrimary")}</SingleLineText>
                      </Pressable>
                    ) : null}
                  </View>
                  {isForking ? (
                    <View testID={`version-fork-form-${node.id}`} style={{ marginTop: 4, paddingTop: 6, gap: space.xs, borderTopWidth: 1, borderTopColor: colors.border }}>
                      <TextInput testID={`version-fork-input-${node.id}`} accessibilityLabel={t("versionForkBranchPlaceholder")} placeholder={t("versionForkBranchPlaceholder")} placeholderTextColor={muted}
                        value={forkBranch} editable={!busy} onChangeText={setForkBranch} onSubmitEditing={() => submitFork(node.id)} style={miniInputStyle} />
                      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.xs }}>
                        <Pressable accessibilityRole="button" accessibilityLabel={t("cancel")} disabled={busy} onPress={() => { setForkTargetId(null); setForkBranch(""); }} style={miniBtn(busy)}>
                          <SingleLineText style={{ color: muted, fontSize: fontSize.meta }}>{t("cancel")}</SingleLineText>
                        </Pressable>
                        <Pressable testID={`version-fork-submit-${node.id}`} accessibilityRole="button" accessibilityLabel={t("versionForkSubmit")} disabled={busy || !forkBranch.trim()}
                          onPress={() => submitFork(node.id)}
                          style={{ minHeight: 24, paddingHorizontal: space.sm + 2, justifyContent: "center", borderRadius: radius.sm, backgroundColor: colors.accent, opacity: busy || !forkBranch.trim() ? 0.5 : 1 }}>
                          <SingleLineText style={{ color: colors.accentForeground, fontSize: fontSize.meta, fontWeight: "600" }}>{t("versionForkSubmit")}</SingleLineText>
                        </Pressable>
                      </View>
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        )}
      </View>

      {revisionRounds.length > 0 ? (
        <View style={{ gap: space.sm, marginTop: space.sm, paddingTop: space.sm, borderTopWidth: 1, borderTopColor: colors.border }}>
          <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("desktopHistoryRoundsSection", { count: revisionRounds.length })}
          </Text>
          {snapshotRounds.length === 0 ? (
            <View
              style={{
                padding: space.sm,
                borderRadius: radius.md,
                backgroundColor: colors.surface0,
                borderWidth: 1,
                borderColor: colors.border,
              }}
            >
              <Text style={{ color: muted, fontSize: fontSize.meta, lineHeight: 17 }}>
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
                  borderRadius: radius.md,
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
                    <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                      {title}
                    </Text>
                    {round.comments.length > 0 ? (
                      <View
                        style={{
                          flexShrink: 0,
                          paddingHorizontal: 6,
                          paddingVertical: 1,
                          borderRadius: radius.full,
                          backgroundColor: toneColor(theme, "success", "soft"),
                        }}
                      >
                        <SingleLineText style={{ color: toneColor(theme, "success", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
                          {t("desktopHistoryRoundCount", { count: round.comments.length })}
                        </SingleLineText>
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
                        borderRadius: radius.sm,
                        borderWidth: 1,
                        borderColor: viewing ? colors.accent : colors.border,
                        backgroundColor: viewing ? toneColor(theme, "accent", "soft") : colors.surface1,
                      }}
                    >
                      <SingleLineText style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
                        {viewing ? t("desktopHistoryViewingSnapshot") : t("desktopHistoryViewSnapshot")}
                      </SingleLineText>
                    </Pressable>
                  ) : null}
                </View>
                <Text style={{ color: muted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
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
                          style={{ paddingTop: 6, gap: space.xxs, borderTopWidth: 1, borderTopColor: colors.border }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                            <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
                              {`#${comment.number}`}
                            </Text>
                            <Text numberOfLines={1} style={{ flex: 1, color: accentText, fontSize: fontSize.meta }}>
                              {board?.title ?? comment.anchor.artboardId}
                            </Text>
                          </View>
                          <Text numberOfLines={1} style={{ color: muted, fontSize: fontSize.meta }}>
                            {comment.body}
                          </Text>
                          {comment.resolution ? (
                            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
                              <View style={{ paddingTop: space.xxs }}>
                                <Icon name="Check" size={12} color={success} />
                              </View>
                              <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>
                                {comment.resolution}
                              </Text>
                            </View>
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>
                ) : expanded && snap?.summary ? (
                  <Text style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>{snap.summary}</Text>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </>
  );
}
