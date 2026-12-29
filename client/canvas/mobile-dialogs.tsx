import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type {
  Anchor,
  Comment,
  CommentStatus,
  DesignBaseline,
  DesignDecision,
  DesignRevisionSnapshot,
  DesignWorkflowFile,
} from "../../shared/canvas/design";
import type { ArtboardView, RunDesignGateOutput } from "../../shared/canvas/rpc";
import { groupRevisionRounds } from "../../shared/canvas/view";
import { MobileOverlay } from "./mobile-drawer";
import { formatShortTime } from "./use-design-workflow";
import { toneColor } from "../kit";

export const MOBILE_SPACE = { xs: 4, sm: 8, md: 12, lg: 16 } as const;
export const MOBILE_FONT = { meta: 12, small: 13, body: 14, title: 16, lg: 20 } as const;
export const MOBILE_RADIUS = { sm: 6, md: 8, lg: 12, full: 999 } as const;

export type ConfirmKind = "approve" | "sync" | "discard";

/** The pin colours the desktop runtime uses, so a comment looks the same on both. */
export const PIN_COLORS: Record<CommentStatus, string> = { pending: "#d97757", sent: "#3b82f6", resolved: "#16a34a" };
export const STATUS_LABELS = { pending: "status_pending", sent: "status_sent", resolved: "status_resolved" } as const;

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
  theme, t, confirm, workflow, activeBaseline, activeBaselineRecord, confirmVersion, blocking, busy, error,
  onClose, onCancel, onResolveDecisions, onConfirm,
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
        {confirm === "approve" ? (
          <>
            <Text style={{ color: colors.foreground, fontSize: size.body, lineHeight: 20 }}>{t("confirmDesignBody")}</Text>
            {blocking.length > 0 ? (
              <View style={{ gap: 6, padding: space.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.statusWarning, backgroundColor: colors.surface1 }}>
                <Text style={{ color: colors.statusWarning, fontSize: size.small, fontWeight: "600" }}>
                  {t("blockingDecisionsTitle", { count: blocking.length })}
                </Text>
                {blocking.map((decision) => (
                  <Text key={decision.id} style={{ color: colors.foreground, fontSize: size.small }}>{`${decision.id} · ${decision.title}`}</Text>
                ))}
                <Text style={{ color: colors.foregroundMuted, fontSize: size.meta }}>{t("blockingDecisionsHint")}</Text>
              </View>
            ) : null}
          </>
        ) : null}
        {confirm === "sync" ? (
          <>
            <Text style={{ color: colors.foreground, fontSize: size.body, lineHeight: 20 }}>{t("syncBody")}</Text>
            <View style={{ gap: 4, padding: space.sm, borderRadius: radius.md, backgroundColor: colors.surface1 }}>
              {(activeBaselineRecord?.changes ?? []).length === 0 ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: size.small }}>{t("syncNoChanges")}</Text>
              ) : (
                (activeBaselineRecord?.changes ?? []).map((change, index) => (
                  <Text key={index} style={{ color: colors.foreground, fontSize: size.meta, lineHeight: 18 }}>
                    {`[${t(`change${change.kind === "added" ? "Added" : change.kind === "deprecated" ? "Deprecated" : "Modified"}`)}] ${change.summary}`}
                  </Text>
                ))
              )}
            </View>
          </>
        ) : null}
        {confirm === "discard" ? (
          <Text style={{ color: colors.foreground, fontSize: size.body, lineHeight: 20 }}>
            {t("discardBody", { version: activeBaseline ?? "-" })}
          </Text>
        ) : null}
        {error ? <Text style={{ color: colors.statusDanger, fontSize: size.small }}>{t("approveFailed", { error })}</Text> : null}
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
            accessibilityLabel={
              confirm === "approve"
                ? blocking.length > 0
                  ? t("acceptRecommendedAndConfirm")
                  : t("confirm")
                : confirm === "sync"
                  ? t("syncConfirm")
                  : t("discardConfirm")
            }
            disabled={busy}
            onPress={() => onConfirm(confirm)}
            style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderRadius: radius.md, backgroundColor: confirm === "discard" ? colors.statusDanger : colors.accent, opacity: busy ? 0.5 : 1 }}
          >
            {busy ? (
              <ActivityIndicator size="small" color={colors.accentForeground} />
            ) : (
              <Text style={{ color: colors.accentForeground, fontSize: size.small, fontWeight: "600" }}>
                {confirm === "approve"
                  ? blocking.length > 0
                    ? t("acceptRecommendedAndConfirm")
                    : t("confirm")
                  : confirm === "sync"
                    ? t("syncConfirm")
                    : t("discardConfirm")}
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
                    <>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                        <Text style={{ color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>{baseline.version}</Text>
                        {baseline.version === activeBaseline ? (
                          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.meta, fontWeight: "600" }}>{t("historyCurrent")}</Text>
                        ) : null}
                        <View style={{ flex: 1 }} />
                        {viewing ? (
                          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.meta, fontWeight: "700" }}>{t("desktopHistoryViewingSnapshot")}</Text>
                        ) : interactive ? (
                          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.meta, fontWeight: "600" }}>{t("desktopViewBaseline")}</Text>
                        ) : null}
                      </View>
                      <Text style={muted}>{new Date(baseline.approvedAt).toLocaleString()}</Text>
                      {baseline.note ? <Text style={{ color: colors.foreground, fontSize: size.small, lineHeight: 18 }}>{baseline.note}</Text> : null}
                      {baseline.changes.length > 0 ? (
                        <Text style={muted}>{baseline.changes.map((change) => change.summary).join("; ")}</Text>
                      ) : null}
                      {baseline.syncedAgentIds.length > 0 ? (
                        <Text style={muted}>{t("historySynced", { count: baseline.syncedAgentIds.length })}</Text>
                      ) : null}
                    </>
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
                          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.meta, fontWeight: "700" }}>{t("desktopHistoryViewingSnapshot")}</Text>
                        ) : canPreview ? (
                          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.meta, fontWeight: "600" }}>{t("desktopHistoryViewSnapshot")}</Text>
                        ) : null}
                      </View>
                      {timeLabel ? <Text style={muted}>{timeLabel}</Text> : null}
                      {round.snapshot?.summary ? (
                        <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: size.small, lineHeight: 18 }}>{round.snapshot.summary}</Text>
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

export interface MobileCommentDraftOverlayProps {
  theme: PluginTheme;
  t: Translate;
  draft: { text: string; anchor: Anchor; canExpand?: boolean; canShrink?: boolean } | null;
  saving: boolean;
  error: string | null;
  onPickStep?(delta: 1 | -1): void;
  onClose(): void;
  onCancel(): void;
  onChangeText(text: string): void;
  onSubmit(): void;
}

export function MobileCommentDraftOverlay({
  theme,
  t,
  draft,
  saving,
  error,
  onPickStep,
  onClose,
  onCancel,
  onChangeText,
  onSubmit,
}: MobileCommentDraftOverlayProps) {
  const colors = theme.colors;
  const size = MOBILE_FONT;
  const muted = { color: colors.foregroundMuted, fontSize: size.small };
  const disabled = saving || (draft?.text.trim() ?? "") === "";
  const anchorText = draft?.anchor.text?.replace(/\s+/g, " ").trim();
  const canShrink = Boolean(draft?.canShrink);
  const canExpand = Boolean(draft?.canExpand);
  return (
    <MobileOverlay
      open={draft !== null}
      theme={theme}
      title={t("newComment")}
      closeLabel={t("close")}
      dismissible={!saving}
      onClose={onClose}
      placement="top"
      zIndex={50}
      footer={
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("cancel")}
            disabled={saving}
            onPress={onCancel}
            style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderRadius: MOBILE_RADIUS.md, borderWidth: 1, borderColor: colors.border }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: size.small }}>{t("cancel")}</Text>
          </Pressable>
          <Pressable
            testID="comment-save"
            accessibilityRole="button"
            accessibilityLabel={t("addComment")}
            disabled={disabled}
            onPress={onSubmit}
            style={{ minHeight: 44, paddingHorizontal: 16, alignItems: "center", justifyContent: "center", borderRadius: MOBILE_RADIUS.md, backgroundColor: disabled ? colors.surface2 : colors.accent }}
          >
            <Text style={{ color: disabled ? colors.foregroundMuted : colors.accentForeground, fontSize: size.small, fontWeight: "600" }}>
              {saving ? t("savingComment") : t("addComment")}
            </Text>
          </Pressable>
        </>
      }
    >
      <View style={{ gap: 8 }}>
        {draft ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ ...muted, flex: 1, minWidth: 0 }}>
              {anchorText || t("selectedArea")}
            </Text>
            {onPickStep ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
                <Pressable
                  testID="mobile-pick-shrink"
                  accessibilityRole="button"
                  accessibilityLabel={t("mobilePickShrink")}
                  accessibilityState={{ disabled: saving || !canShrink }}
                  disabled={saving || !canShrink}
                  hitSlop={8}
                  onPress={() => onPickStep(-1)}
                  style={({ pressed }) => ({
                    minHeight: 32,
                    paddingHorizontal: 8,
                    borderRadius: MOBILE_RADIUS.sm,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: saving || !canShrink ? 0.4 : 1,
                  })}
                >
                  <Text style={{ color: colors.foreground, fontSize: size.meta, fontWeight: "600" }}>
                    {t("mobilePickShrink")}
                  </Text>
                </Pressable>
                <Pressable
                  testID="mobile-pick-expand"
                  accessibilityRole="button"
                  accessibilityLabel={t("mobilePickExpand")}
                  accessibilityState={{ disabled: saving || !canExpand }}
                  disabled={saving || !canExpand}
                  hitSlop={8}
                  onPress={() => onPickStep(1)}
                  style={({ pressed }) => ({
                    minHeight: 32,
                    paddingHorizontal: 8,
                    borderRadius: MOBILE_RADIUS.sm,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: saving || !canExpand ? 0.4 : 1,
                  })}
                >
                  <Text style={{ color: colors.foreground, fontSize: size.meta, fontWeight: "600" }}>
                    {t("mobilePickExpand")}
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        ) : null}
        <TextInput
          testID="comment-input"
          value={draft?.text ?? ""}
          onChangeText={onChangeText}
          multiline
          autoFocus
          placeholder={t("commentPlaceholder")}
          placeholderTextColor={colors.foregroundMuted}
          accessibilityLabel={t("commentPlaceholder")}
          style={{
            minHeight: 76,
            maxHeight: 120,
            paddingHorizontal: 12,
            paddingTop: 10,
            paddingBottom: 10,
            borderRadius: 12,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            color: colors.foreground,
            fontSize: 16,
            textAlignVertical: "top",
          }}
        />
        {error ? <Text style={{ color: colors.statusDanger, fontSize: size.small }}>{t("commentFailed", { error })}</Text> : null}
      </View>
    </MobileOverlay>
  );
}

export interface MobileCommentDialogProps {
  theme: PluginTheme;
  t: Translate;
  comment: Comment | null;
  readOnly?: boolean;
  busy?: boolean;
  error?: string | null;
  onUpdate?(id: string, patch: { body?: string; status?: CommentStatus }): Promise<boolean | void> | boolean | void;
  onDelete?(id: string): Promise<void> | void;
  onClose(): void;
}

export function MobileCommentDialog({
  theme,
  t,
  comment,
  readOnly = false,
  busy = false,
  error = null,
  onUpdate,
  onDelete,
  onClose,
}: MobileCommentDialogProps) {
  const colors = theme.colors;
  const size = MOBILE_FONT;
  const radius = MOBILE_RADIUS;
  const muted = { color: colors.foregroundMuted, fontSize: size.small };
  const [editing, setEditing] = useState(false);
  const [draftBody, setDraftBody] = useState("");

  useEffect(() => {
    setEditing(false);
    setDraftBody(comment?.body ?? "");
  }, [comment?.id, comment?.body]);

  const canMutate = !readOnly && Boolean(comment);
  const saveDisabled = busy || draftBody.trim() === "";

  const handleSave = async () => {
    if (!comment || !onUpdate || saveDisabled) return;
    const trimmed = draftBody.trim();
    const patch = comment.status === "sent" ? { body: trimmed, status: "pending" as const } : { body: trimmed };
    const result = await onUpdate(comment.id, patch);
    if (result !== false) setEditing(false);
  };

  return (
    <MobileOverlay
      open={comment !== null}
      theme={theme}
      title={comment ? `#${comment.number}` : t("comments")}
      closeLabel={t("close")}
      dismissible={!busy}
      onClose={onClose}
      placement={editing ? "top" : "center"}
      zIndex={50}
    >
      <View style={{ flexShrink: 1, minHeight: 0, gap: 10 }}>
        {comment ? (
          <>
            <Text style={muted}>{t(STATUS_LABELS[comment.status])}</Text>
            {editing ? (
              <>
                <TextInput
                  testID="comment-edit-input"
                  value={draftBody}
                  onChangeText={setDraftBody}
                  multiline
                  autoFocus
                  editable={!busy}
                  placeholder={t("commentEditPlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                  accessibilityLabel={t("commentEditPlaceholder")}
                  style={{
                    minHeight: 76,
                    maxHeight: 140,
                    paddingHorizontal: 12,
                    paddingTop: 10,
                    paddingBottom: 10,
                    borderRadius: 12,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                    color: colors.foreground,
                    fontSize: 16,
                    textAlignVertical: "top",
                  }}
                />
                {error ? <Text style={{ color: colors.statusDanger, fontSize: size.small }}>{error}</Text> : null}
                <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("cancel")}
                    disabled={busy}
                    onPress={() => {
                      setDraftBody(comment.body);
                      setEditing(false);
                    }}
                    style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.border }}
                  >
                    <Text style={{ color: colors.foregroundMuted, fontSize: size.small }}>{t("cancel")}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("save")}
                    disabled={saveDisabled}
                    onPress={() => void handleSave()}
                    style={{ minHeight: 44, paddingHorizontal: 16, alignItems: "center", justifyContent: "center", borderRadius: radius.md, backgroundColor: saveDisabled ? colors.surface2 : colors.accent }}
                  >
                    <Text style={{ color: saveDisabled ? colors.foregroundMuted : colors.accentForeground, fontSize: size.small, fontWeight: "600" }}>
                      {busy ? t("savingComment") : t("save")}
                    </Text>
                  </Pressable>
                </View>
              </>
            ) : (
              <>
                <Text style={{ color: colors.foreground, fontSize: size.body, lineHeight: 20 }}>{comment.body}</Text>
                {comment.resolution ? (
                  <View style={{ padding: 8, borderRadius: radius.md, borderWidth: 1, borderColor: toneColor(theme, "success", "line"), backgroundColor: toneColor(theme, "success", "soft") }}>
                    <Text style={{ color: colors.foreground, fontSize: size.small, lineHeight: 18 }}>{`✓ ${comment.resolution}`}</Text>
                  </View>
                ) : null}
                {error ? <Text style={{ color: colors.statusDanger, fontSize: size.small }}>{error}</Text> : null}
                {canMutate && (onUpdate || onDelete) ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, paddingTop: 4 }}>
                    {onDelete ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("delete")}
                        disabled={busy}
                        onPress={() => void onDelete(comment.id)}
                        style={{ minHeight: 44, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, opacity: busy ? 0.5 : 1 }}
                      >
                        <Text style={{ color: colors.statusDanger, fontSize: size.small, fontWeight: "600" }}>{t("delete")}</Text>
                      </Pressable>
                    ) : null}
                    <View style={{ flex: 1 }} />
                    {onUpdate && comment.status !== "resolved" ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("edit")}
                        disabled={busy}
                        onPress={() => {
                          setDraftBody(comment.body);
                          setEditing(true);
                        }}
                        style={{ minHeight: 44, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, opacity: busy ? 0.5 : 1 }}
                      >
                        <Text style={{ color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>{t("edit")}</Text>
                      </Pressable>
                    ) : null}
                    {onUpdate ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={comment.status === "resolved" ? t("reopen") : t("resolve")}
                        disabled={busy}
                        onPress={() => void onUpdate(comment.id, { status: comment.status === "resolved" ? "pending" : "resolved" })}
                        style={{ minHeight: 44, paddingHorizontal: 14, alignItems: "center", justifyContent: "center", borderRadius: radius.md, backgroundColor: colors.accent, opacity: busy ? 0.5 : 1 }}
                      >
                        <Text style={{ color: colors.accentForeground, fontSize: size.small, fontWeight: "600" }}>
                          {comment.status === "resolved" ? t("reopen") : t("resolve")}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
              </>
            )}
          </>
        ) : null}
      </View>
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
  const statusTone = result.passed ? "success" : "danger";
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
            <Text style={{ color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>{busy ? t("gateRunning") : t("gateRerun")}</Text>
          </Pressable>
          {result.reportId && onOpenReport ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("gateViewReport")}
              disabled={busy}
              onPress={() => onOpenReport(result.reportId!)}
              style={{ minHeight: 44, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.accent, opacity: busy ? 0.5 : 1 }}
            >
              <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.small, fontWeight: "600" }}>{t("gateViewReport")}</Text>
            </Pressable>
          ) : onAttachReport ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("gateAttachReport")}
              disabled={busy}
              onPress={onAttachReport}
              style={{ minHeight: 44, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", borderRadius: radius.md, borderWidth: 1, borderColor: colors.accent, opacity: busy ? 0.5 : 1 }}
            >
              <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.small, fontWeight: "600" }}>{t("gateAttachReport")}</Text>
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
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
          <View style={{ paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.full, backgroundColor: toneColor(theme, statusTone, "soft"), borderWidth: 1, borderColor: toneColor(theme, statusTone, "line") }}>
            <Text style={{ color: toneColor(theme, statusTone, "text"), fontSize: size.meta, fontWeight: "700" }}>
              {result.passed ? t("gatePassed") : t("gateFailed")}
            </Text>
          </View>
          <Text style={{ color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>
            {t("gateCounts", { errors: result.errors, warnings: result.warnings })}
          </Text>
        </View>
        {result.summary ? <Text style={{ color: colors.foreground, fontSize: size.small, lineHeight: 19 }}>{result.summary}</Text> : null}
        {result.externalUiGate.message ? (
          <Text style={{ color: colors.foregroundMuted, fontSize: size.meta, lineHeight: 17 }}>{result.externalUiGate.message}</Text>
        ) : null}
        <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ gap: space.sm, paddingBottom: space.xs }}>
          {result.issues.length === 0 ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: size.small }}>
              {t("gateNoIssues", { count: result.artboardCount })}
            </Text>
          ) : (
            result.issues.map((issue, idx) => {
              const matchedBoard = issue.artboardId ? artboards.find((b) => b.id === issue.artboardId) : null;
              const location = [matchedBoard?.title ?? issue.artboardId, issue.file, issue.selector, issue.code].filter(Boolean).join(" · ");
              const issueTone = issue.severity === "error" ? "danger" : "warning";
              return (
                <View key={`${issue.code}-${idx}`} style={{ padding: space.sm, gap: 4, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <View style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: radius.sm, backgroundColor: toneColor(theme, issueTone, "soft") }}>
                      <Text style={{ color: toneColor(theme, issueTone, "text"), fontSize: size.meta, fontWeight: "700" }}>
                        {issue.severity === "error" ? "ERR" : "WARN"}
                      </Text>
                    </View>
                    <Text numberOfLines={1} style={{ flex: 1, color: colors.foregroundMuted, fontSize: size.meta }}>{location}</Text>
                    {matchedBoard && onLocateArtboard ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`${t("locate")} ${matchedBoard.title}`}
                        onPress={() => {
                          onClose();
                          onLocateArtboard(matchedBoard.id);
                        }}
                        style={{ minHeight: 32, paddingHorizontal: 8, justifyContent: "center" }}
                      >
                        <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.meta, fontWeight: "600" }}>{t("locate")}</Text>
                      </Pressable>
                    ) : null}
                  </View>
                  <Text style={{ color: colors.foreground, fontSize: size.small, lineHeight: 19 }}>{issue.message}</Text>
                </View>
              );
            })
          )}
        </ScrollView>
      </View>
    </MobileOverlay>
  );
}

export type MobileReviewTab = "pending" | "sent" | "resolved" | "all";

export interface MobilePendingCommentsSheetProps {
  open: boolean;
  theme: PluginTheme;
  t: Translate;
  pendingComments: Comment[];
  /** Complete list of comments across all statuses (falls back to pendingComments for callers that omit it). */
  allComments?: readonly Comment[];
  artboards: ArtboardView[];
  activeBoard: ArtboardView | null;
  openTotal: number;
  agentId: string | null;
  sendDisabledReason: string | null;
  isReadOnly: boolean;
  sending: boolean;
  error: string | null;
  onClose(): void;
  onLocate(comment: Comment): void;
  onAddAnother(): void;
  onSend(): void;
}

export function MobilePendingCommentsSheet({
  open,
  theme,
  t,
  pendingComments,
  allComments,
  artboards,
  activeBoard,
  openTotal,
  agentId,
  sendDisabledReason,
  isReadOnly,
  sending,
  error,
  onClose,
  onLocate,
  onAddAnother,
  onSend,
}: MobilePendingCommentsSheetProps) {
  const colors = theme.colors;
  const size = MOBILE_FONT;
  const radius = MOBILE_RADIUS;
  const muted = { color: colors.foregroundMuted, fontSize: size.small };
  const sourceComments = allComments ?? pendingComments;
  const [tab, setTab] = useState<MobileReviewTab>(() => (openTotal > 0 ? "pending" : "all"));

  useEffect(() => {
    if (open) setTab(openTotal > 0 ? "pending" : "all");
  }, [open, openTotal]);

  const counts = useMemo(() => {
    let pending = 0;
    let sent = 0;
    let resolved = 0;
    for (const c of sourceComments) {
      if (c.status === "pending") pending += 1;
      else if (c.status === "sent") sent += 1;
      else resolved += 1;
    }
    return { pending, sent, resolved, all: sourceComments.length };
  }, [sourceComments]);

  const visibleComments = useMemo(() => {
    const filtered = tab === "all" ? [...sourceComments] : sourceComments.filter((c) => c.status === tab);
    if (tab === "resolved") {
      return filtered.sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt) || b.number - a.number);
    }
    return filtered.sort((a, b) => a.number - b.number);
  }, [sourceComments, tab]);

  const tabs: Array<{ id: MobileReviewTab; label: string; count: number }> = [
    { id: "pending", label: t("mobileReviewTabPending"), count: counts.pending },
    { id: "sent", label: t("mobileReviewTabSent"), count: counts.sent },
    { id: "resolved", label: t("mobileReviewTabResolved"), count: counts.resolved },
    { id: "all", label: t("mobileReviewTabAll"), count: counts.all },
  ];

  const canSend = openTotal > 0 && agentId !== null && !sendDisabledReason && !sending;
  return (
    <MobileOverlay
      open={open}
      theme={theme}
      title={t("comments")}
      closeLabel={t("close")}
      dismissible={!sending}
      onClose={onClose}
      placement="sheet"
      zIndex={50}
    >
      <View style={{ flexShrink: 1, minHeight: 0, gap: 10 }}>
        <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
          {tabs.map((item) => {
            const selected = tab === item.id;
            return (
              <Pressable
                key={item.id}
                testID={`mobile-review-tab-${item.id}`}
                accessibilityRole="tab"
                accessibilityLabel={item.label}
                accessibilityState={{ selected }}
                onPress={() => setTab(item.id)}
                style={({ pressed }) => ({
                  minHeight: 34,
                  paddingHorizontal: 10,
                  borderRadius: radius.full,
                  borderWidth: 1,
                  borderColor: selected ? colors.accent : colors.border,
                  backgroundColor: selected ? colors.surface2 : pressed ? colors.surface1 : colors.surface0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                })}
              >
                <Text
                  style={{
                    color: selected ? toneColor(theme, "accent", "text") : colors.foregroundMuted,
                    fontSize: size.meta,
                    fontWeight: selected ? "700" : "600",
                  }}
                >
                  {item.label}
                </Text>
                <Text
                  style={{
                    color: selected ? toneColor(theme, "accent", "text") : colors.foregroundMuted,
                    fontSize: size.meta,
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {item.count}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {visibleComments.length === 0 ? (
          <Text style={muted}>{tab === "pending" ? t("sendNoneHint") : t("desktopCommentsEmpty")}</Text>
        ) : (
          <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ gap: 8 }}>
            {visibleComments.map((comment) => {
              const board = artboards.find((candidate) => candidate.id === comment.anchor.artboardId) ?? null;
              const element = comment.anchor.dcId || comment.anchor.text || comment.anchor.path;
              return (
                <Pressable
                  key={comment.id}
                  accessibilityRole="button"
                  accessibilityLabel={`#${comment.number}`}
                  onPress={() => onLocate(comment)}
                  style={{
                    paddingVertical: 8,
                    paddingHorizontal: 10,
                    borderRadius: 10,
                    gap: 4,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: PIN_COLORS[comment.status] }} />
                    <Text style={{ color: colors.foreground, fontSize: size.small, fontWeight: "600" }}>
                      {`#${comment.number}`}
                    </Text>
                    {board ? (
                      <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: size.small }}>
                        {board.title}
                      </Text>
                    ) : null}
                    <View style={{ flex: 1 }} />
                    <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: size.small }}>{t("locate")}</Text>
                  </View>
                  <Text numberOfLines={1} style={muted}>
                    {element}
                  </Text>
                  <Text style={{ color: colors.foreground, fontSize: size.body }}>{comment.body}</Text>
                  {comment.resolution ? (
                    <View
                      style={{
                        marginTop: 2,
                        paddingHorizontal: 8,
                        paddingVertical: 6,
                        borderRadius: radius.sm,
                        borderWidth: 1,
                        borderColor: toneColor(theme, "success", "line"),
                        backgroundColor: toneColor(theme, "success", "soft"),
                        gap: 2,
                      }}
                    >
                      <Text style={{ color: toneColor(theme, "success", "text"), fontSize: size.meta, fontWeight: "700" }}>
                        {t("desktopCommentResolutionLabel")}
                      </Text>
                      <Text style={{ color: colors.foreground, fontSize: size.small, lineHeight: 18 }}>
                        {comment.resolution}
                      </Text>
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>
        )}
        {error ? <Text style={{ color: colors.statusDanger, fontSize: size.small }}>{t("error", { error })}</Text> : null}
        {openTotal > 0 && (agentId === null || sendDisabledReason) ? <Text style={muted}>{sendDisabledReason ?? t("mobileNoAgent")}</Text> : null}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("addAnotherComment")}
            disabled={activeBoard?.kind === "image" || sending || isReadOnly}
            onPress={onAddAnother}
            style={{ minHeight: 44, justifyContent: "center" }}
          >
            <Text
              style={{
                color:
                  activeBoard?.kind === "image" || sending || isReadOnly ? colors.foregroundMuted : toneColor(theme, "accent", "text"),
                fontSize: size.small,
              }}
            >
              {t("addAnotherComment")}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("send")}
            disabled={openTotal === 0 || agentId === null || Boolean(sendDisabledReason) || sending}
            onPress={onSend}
            style={{
              minHeight: 44,
              paddingHorizontal: 16,
              borderRadius: 10,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: canSend ? colors.accent : colors.surface2,
            }}
          >
            <Text
              style={{
                color: canSend ? colors.accentForeground : colors.foregroundMuted,
                fontSize: size.small,
                fontWeight: "600",
              }}
            >
              {sending ? t("sending") : openTotal > 0 ? `${t("send")} (${openTotal})` : t("send")}
            </Text>
          </Pressable>
        </View>
      </View>
    </MobileOverlay>
  );
}
