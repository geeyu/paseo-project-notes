import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { deriveVersionTree, type DesignWorkflowFile } from "../../shared/canvas/design";
import type { DesignView } from "../../shared/canvas/rpc";
import { effectiveValue, formatValue, prune, type Tweak, type TweakValue, type TweakValues } from "../../shared/canvas/tweaks";
import type { RevisionRound } from "../../shared/canvas/view";
import { flattenVersionTreeRows } from "../../shared/canvas/workflow-presenter";
import { fontSize, radius, SingleLineText, space, toneColor } from "../kit";
import { formatShortTime, type WorkflowTranslate } from "./use-design-workflow";

const ROW = { flexDirection: "row" as const, alignItems: "center" as const };
const hBtn = (
  label: string,
  onPress: () => void,
  style: object,
  children: ReactNode,
  opts?: { key?: string; testID?: string; disabled?: boolean; a11yState?: { selected?: boolean; disabled?: boolean } },
) => (
  <Pressable
    key={opts?.key}
    testID={opts?.testID}
    accessibilityRole="button"
    accessibilityLabel={label}
    accessibilityState={opts?.a11yState}
    disabled={opts?.disabled}
    onPress={onPress}
    style={style}
  >
    {children}
  </Pressable>
);
const sl = (children: string, c: string, w: "400" | "500" | "600" = "600") => (
  <SingleLineText style={{ color: c, fontSize: fontSize.meta, fontWeight: w }}>{children}</SingleLineText>
);

export function DesktopTweaksTab({
  theme, t, tweaks, tweakDraft, changedTweaks, isReadOnly, actionBusy, onChangeTweakDraft, onCommitTweak, onResetTweaks,
}: {
  theme: PluginTheme; t: WorkflowTranslate; tweaks: readonly Tweak[]; tweakDraft: TweakValues; changedTweaks: number;
  isReadOnly: boolean; actionBusy: string | null;
  onChangeTweakDraft(id: string, value: TweakValue): void;
  onCommitTweak(tweak: Tweak, raw: TweakValue): void;
  onResetTweaks(): void;
}) {
  const { colors } = theme;
  const muted = colors.foregroundMuted;
  const accentText = toneColor(theme, "accent", "text");
  if (tweaks.length === 0) return <Text style={{ color: muted, fontSize: fontSize.small }}>{t("tweaksEmpty")}</Text>;
  const box = { flexShrink: 0, minHeight: 30, paddingHorizontal: space.sm, justifyContent: "center" as const, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 };
  return (
    <>
      {tweaks.map((tweak) => {
        const value = effectiveValue(tweak, tweakDraft);
        const changed = prune([tweak], tweakDraft)[tweak.id] !== undefined;
        const step = tweak.type === "range" ? (tweak.step ?? Math.max((tweak.max - tweak.min) / 20, 0.01)) : 0;
        const inp = (val: string, onCommit: () => void, num?: boolean) => (
          <TextInput accessibilityLabel={tweak.label} value={val} editable={!isReadOnly} {...(num ? { keyboardType: "numeric" as const } : {})}
            onChangeText={(text) => onChangeTweakDraft(tweak.id, text)} onEndEditing={onCommit} onSubmitEditing={onCommit}
            style={{ ...box, flex: 1, color: colors.foreground, fontSize: fontSize.meta }} />
        );
        return (
          <View key={tweak.id} style={{ padding: space.sm, gap: 6, borderRadius: radius.md, backgroundColor: colors.surface0 }}>
            <View style={{ ...ROW, gap: 6 }}>
              <Text style={{ flex: 1, flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{tweak.label}</Text>
              {sl(formatValue(tweak, value), changed ? accentText : muted, "400")}
            </View>
            {tweak.type === "color" ? (
              <View style={{ ...ROW, gap: 6 }}>
                <View style={{ width: 24, height: 24, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border, backgroundColor: String(value) }} />
                {inp(String(value), () => onCommitTweak(tweak, tweakDraft[tweak.id] ?? String(value)))}
              </View>
            ) : tweak.type === "range" ? (
              <View style={{ ...ROW, gap: 6 }}>
                {hBtn(`${tweak.label} -`, () => onCommitTweak(tweak, Number(value) - step), box, <Text style={{ color: colors.foreground, fontSize: fontSize.body }}>−</Text>, { disabled: isReadOnly })}
                {inp(String(tweakDraft[tweak.id] ?? value), () => onCommitTweak(tweak, Number(tweakDraft[tweak.id] ?? value)), true)}
                {hBtn(`${tweak.label} +`, () => onCommitTweak(tweak, Number(value) + step), box, <Text style={{ color: colors.foreground, fontSize: fontSize.body }}>+</Text>, { disabled: isReadOnly })}
              </View>
            ) : tweak.type === "toggle" ? (
              <Pressable accessibilityRole="switch" accessibilityLabel={tweak.label} accessibilityState={{ checked: value === true, disabled: isReadOnly }} disabled={isReadOnly}
                onPress={() => onCommitTweak(tweak, value !== true)} style={{ ...box, ...ROW, justifyContent: "space-between" }}>
                <Text style={{ color: colors.foreground, fontSize: fontSize.meta }}>{tweak.label}</Text>
                <Text style={{ color: value === true ? accentText : muted, fontSize: fontSize.meta, fontWeight: "600" }}>{t(value === true ? "tweakToggleOn" : "tweakToggleOff")}</Text>
              </Pressable>
            ) : (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {tweak.options.map((o) => {
                  const on = o.value === value;
                  return hBtn(`${tweak.label}: ${o.label}`, () => onCommitTweak(tweak, o.value), { ...box, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.surface2 : colors.surface1 }, sl(o.label, on ? accentText : colors.foreground, on ? "600" : "400"), { key: o.value, disabled: isReadOnly, a11yState: { selected: on, disabled: isReadOnly } });
                })}
              </View>
            )}
          </View>
        );
      })}
      <Text style={{ color: muted, fontSize: fontSize.meta }}>{t("tweaksHint")}</Text>
      {changedTweaks > 0 && !isReadOnly ? hBtn(t("resetTweaks"), onResetTweaks, { flexShrink: 0, minHeight: 30, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.border }, sl(t("resetTweaks"), colors.foreground), { disabled: actionBusy !== null }) : null}
    </>
  );
}

export function DesktopBaselinesTab({
  theme, t, view, workflow, baselineVersion, isReadOnly = false, actionBusy = null,
  revisionRounds, snapshotRounds, roundExpanded,
  onViewBaseline, onCompareBaseline, onSaveVersion, onForkVersion, onSwitchVersion,
  onSetPrimaryVersion, onViewRevisionSnapshot, onToggleRound, onLocateComment,
}: {
  theme: PluginTheme; t: WorkflowTranslate; view: DesignView | null; workflow: DesignWorkflowFile;
  baselineVersion: string | null; activeBaseline?: string | null; isReadOnly?: boolean; actionBusy?: string | null;
  revisionRounds: readonly RevisionRound[]; snapshotRounds: readonly RevisionRound[]; roundExpanded: Readonly<Record<string, boolean>>;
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
  const [roundsOpen, setRoundsOpen] = useState(false);

  const tree = useMemo(() => deriveVersionTree(workflow), [workflow]);
  const treeRows = useMemo(() => flattenVersionTreeRows(tree.versions), [tree.versions]);
  const busy = actionBusy !== null;

  const submitSave = () => {
    if (!onSaveVersion || busy) return;
    void Promise.resolve(onSaveVersion(saveNote.trim() || undefined)).then((ok) => { if (ok !== false) { setSaveNote(""); setSaveOpen(false); } });
  };
  const submitFork = (fromId: string) => {
    const clean = forkBranch.trim();
    if (!onForkVersion || !clean || busy) return;
    void Promise.resolve(onForkVersion(fromId, clean)).then((ok) => { if (ok !== false) { setForkBranch(""); setForkTargetId(null); } });
  };

  const mini = (disabled = false, active = false) => ({
    flexShrink: 0, minHeight: 24, paddingHorizontal: 7, justifyContent: "center" as const, borderRadius: radius.sm, borderWidth: 1,
    borderColor: active ? accentLine : colors.border, backgroundColor: active ? accentSoft : colors.surface1, opacity: disabled ? 0.45 : 1,
  });
  const submitStyle = (disabled: boolean) => ({ minHeight: 24, paddingHorizontal: space.sm + 2, justifyContent: "center" as const, borderRadius: radius.sm, backgroundColor: colors.accent, opacity: disabled ? 0.5 : 1 });
  const pill = (bg: string, color: string, label: string, bordered = false) => (
    <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.full, backgroundColor: bg, ...(bordered ? { borderWidth: 1, borderColor: colors.border } : {}) }}>{sl(label, color)}</View>
  );
  const inputStyle = { minHeight: 30, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.foreground, fontSize: fontSize.meta };
  const card = (hi: boolean) => ({ padding: 9, borderRadius: radius.md, borderWidth: 1, borderColor: hi ? colors.accent : colors.border, backgroundColor: colors.surface0 });

  return (
    <>
      <View style={{ gap: space.sm }}>
        <View style={{ ...ROW, justifyContent: "space-between", gap: space.xs }}>
          <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("versionTreeTitle", { count: tree.versions.length })}</Text>
          {!isReadOnly && onSaveVersion ? hBtn(t("versionSave"), () => setSaveOpen((p) => !p), { ...mini(busy, true), ...ROW, gap: 4, minHeight: 26, paddingHorizontal: space.sm }, <><Icon name="Plus" size={12} color={accentText} />{sl(t("versionSave"), accentText)}</>, { testID: "version-save-open", disabled: busy }) : null}
        </View>

        {saveOpen && !isReadOnly && onSaveVersion ? (
          <View testID="version-save-form" style={{ padding: space.sm, gap: space.xs, borderRadius: radius.md, borderWidth: 1, borderColor: accentLine, backgroundColor: colors.surface0 }}>
            <TextInput testID="version-save-note-input" accessibilityLabel={t("versionSavePrompt")} placeholder={t("versionSavePrompt")} placeholderTextColor={muted} value={saveNote} editable={!busy} onChangeText={setSaveNote} onSubmitEditing={submitSave} style={inputStyle} />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.xs }}>
              {hBtn(t("cancel"), () => { setSaveOpen(false); setSaveNote(""); }, mini(busy), sl(t("cancel"), muted, "400"), { disabled: busy })}
              {hBtn(t("save"), submitSave, submitStyle(busy), sl(t("save"), colors.accentForeground), { testID: "version-save-submit", disabled: busy })}
            </View>
          </View>
        ) : null}

        {treeRows.length === 0 ? (
          revisionRounds.length === 0 ? <Text style={{ color: muted, fontSize: fontSize.small }}>{t("desktopHistoryEmpty")}</Text> : null
        ) : (
          <View testID="version-tree-list" style={{ gap: 6 }}>
            {treeRows.map(({ node, depth }) => {
              const isCur = node.id === tree.currentVersionId;
              const isPri = node.id === tree.primaryVersionId;
              const isView = baselineVersion === node.id || baselineVersion === node.label;
              const isFork = forkTargetId === node.id;
              const ts = Date.parse(node.createdAt);
              const metaLine = [Number.isFinite(ts) ? formatShortTime(ts) : "", node.fingerprint ? node.fingerprint.slice(0, 7) : ""].filter(Boolean).join(" · ");
              return (
                <View key={node.id} testID={`version-node-${node.id}`} style={{ ...card(isView || isCur), marginLeft: Math.min(depth, 4) * 14, gap: 5 }}>
                  <View style={{ ...ROW, flexWrap: "wrap", gap: 5 }}>
                    {depth > 0 ? <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "700" }}>{"↳"}</Text> : null}
                    {hBtn(`${t("desktopViewBaseline")} ${node.label}`, () => onViewBaseline(node.id), { flexShrink: 1, minWidth: 0 }, <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "700" }}>{node.label}</Text>)}
                    <View style={{ ...ROW, gap: 3, paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
                      <Icon name="GitBranch" size={10} color={muted} />{sl(node.branch, muted, "500")}
                    </View>
                    {isCur ? pill(accentSoft, accentText, t("versionCurrentBadge")) : null}
                    {isPri ? pill(successSoft, successText, t("versionPrimaryBadge")) : null}
                    {node.approved ? pill(colors.surface1, success, t("versionApprovedBadge"), true) : null}
                  </View>
                  {metaLine ? <Text style={{ color: muted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{metaLine}</Text> : null}
                  {node.note ? <Text style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>{node.note}</Text> : null}
                  <View style={{ ...ROW, flexWrap: "wrap", gap: 5, paddingTop: 2 }}>
                    {!isReadOnly && onSwitchVersion ? hBtn(`${t("versionSwitch")} ${node.label}`, () => void onSwitchVersion(node.id), mini(busy || isCur), sl(t("versionSwitch"), colors.foreground), { testID: `version-switch-${node.id}`, disabled: busy || isCur }) : null}
                    {!isReadOnly && onForkVersion ? hBtn(`${t("versionFork")} ${node.label}`, () => { setForkTargetId((p) => (p === node.id ? null : node.id)); setForkBranch(""); }, mini(busy, isFork), sl(t("versionFork"), isFork ? accentText : colors.foreground), { testID: `version-fork-${node.id}`, disabled: busy }) : null}
                    {onCompareBaseline ? hBtn(`${t("compare")} ${node.label}`, () => onCompareBaseline(node.id), mini(), sl(t("compare"), accentText), { testID: `version-compare-${node.id}` }) : null}
                    {!isReadOnly && onSetPrimaryVersion && !isPri ? hBtn(`${t("versionSetPrimary")} ${node.label}`, () => void onSetPrimaryVersion(node.id), mini(busy), sl(t("versionSetPrimary"), colors.foreground), { testID: `version-set-primary-${node.id}`, disabled: busy }) : null}
                  </View>
                  {isFork ? (
                    <View testID={`version-fork-form-${node.id}`} style={{ marginTop: 4, paddingTop: 6, gap: space.xs, borderTopWidth: 1, borderTopColor: colors.border }}>
                      <TextInput testID={`version-fork-input-${node.id}`} accessibilityLabel={t("versionForkBranchPlaceholder")} placeholder={t("versionForkBranchPlaceholder")} placeholderTextColor={muted} value={forkBranch} editable={!busy} onChangeText={setForkBranch} onSubmitEditing={() => submitFork(node.id)} style={inputStyle} />
                      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.xs }}>
                        {hBtn(t("cancel"), () => { setForkTargetId(null); setForkBranch(""); }, mini(busy), sl(t("cancel"), muted, "400"), { disabled: busy })}
                        {hBtn(t("versionForkSubmit"), () => submitFork(node.id), submitStyle(busy || !forkBranch.trim()), sl(t("versionForkSubmit"), colors.accentForeground), { testID: `version-fork-submit-${node.id}`, disabled: busy || !forkBranch.trim() })}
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
          {hBtn(
            t("desktopHistoryRoundsSection", { count: revisionRounds.length }),
            () => setRoundsOpen((v) => !v),
            { ...ROW, gap: 5, minHeight: 28 },
            <>
              <Icon name={roundsOpen ? "ChevronDown" : "ChevronRight"} size={13} color={muted} />
              <Text style={{ color: muted, fontSize: fontSize.meta, fontWeight: "600" }}>
                {t("desktopHistoryRoundsSection", { count: revisionRounds.length })}
              </Text>
            </>,
            { testID: "history-revisions-toggle" },
          )}
          {roundsOpen ? (
            <>
              {snapshotRounds.length === 0 ? <View style={card(false)}><Text style={{ color: muted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("desktopHistoryNoSnapshotHint")}</Text></View> : null}
              {revisionRounds.map((round, idx) => {
                const snap = round.snapshot;
                const viewing = Boolean(snap && baselineVersion === snap.id);
                const expanded = roundExpanded[round.id] ?? idx < 2;
                const title = t(round.comments.length === 0 && snap?.trigger === "review" ? "desktopHistoryRoundReview" : "desktopHistoryRoundTitle", { round: round.round });
                const hasBody = round.comments.length > 0 || Boolean(snap?.summary);
                return (
                  <View key={round.id} style={{ ...card(viewing), gap: 6 }}>
                    <View style={{ ...ROW, flexWrap: "wrap", gap: 6 }}>
                      {hBtn(title, () => { if (hasBody) onToggleRound(round.id, !expanded); }, { flex: 1, minWidth: 0, ...ROW, gap: 5 }, <>
                        {hasBody ? <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={muted} /> : null}
                        <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{title}</Text>
                        {round.comments.length > 0 ? pill(successSoft, successText, t("desktopHistoryRoundCount", { count: round.comments.length })) : null}
                      </>)}
                      {snap ? hBtn(`${title} · ${t("desktopHistoryViewSnapshot")}`, () => onViewRevisionSnapshot(snap.id), mini(false, viewing), sl(t(viewing ? "desktopHistoryViewingSnapshot" : "desktopHistoryViewSnapshot"), accentText)) : null}
                    </View>
                    <Text style={{ color: muted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>
                      {snap ? `${formatShortTime(round.at)} · ${t("desktopCommit", { commit: snap.commit.slice(0, 7) })}` : formatShortTime(round.at)}
                    </Text>
                    {expanded && round.comments.length > 0 ? (
                      <View style={{ gap: 6 }}>
                        {round.comments.map((c) =>
                          hBtn(
                            t("desktopCommentLocate", { number: c.number ?? 0 }),
                            () => onLocateComment(c.id, c.anchor.artboardId),
                            { paddingTop: 6, gap: space.xxs, borderTopWidth: 1, borderTopColor: colors.border },
                            <>
                              <View style={{ ...ROW, gap: 5 }}>
                                <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>{`#${c.number}`}</Text>
                                <Text numberOfLines={1} style={{ flex: 1, color: accentText, fontSize: fontSize.meta }}>{view?.artboards.find((a) => a.id === c.anchor.artboardId)?.title ?? c.anchor.artboardId}</Text>
                              </View>
                              <Text numberOfLines={1} style={{ color: muted, fontSize: fontSize.meta }}>{c.body}</Text>
                              {c.resolution ? (
                                <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
                                  <View style={{ paddingTop: space.xxs }}><Icon name="Check" size={12} color={success} /></View>
                                  <Text style={{ flex: 1, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>{c.resolution}</Text>
                                </View>
                              ) : null}
                            </>,
                            { key: c.id },
                          ),
                        )}
                      </View>
                    ) : expanded && snap?.summary ? <Text style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>{snap.summary}</Text> : null}
                  </View>
                );
              })}
            </>
          ) : null}
        </View>
      ) : null}
    </>
  );
}
