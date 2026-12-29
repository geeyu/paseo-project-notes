import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { Anchor, Comment, CommentStatus } from "../../shared/canvas/design";
import type { ArtboardView } from "../../shared/canvas/rpc";
import { fontSize, radius, space, toneColor } from "../kit";
import { MobileOverlay } from "./mobile-drawer";
import { CanvasCommentResolutionBox } from "./shared-views";

export const STATUS_LABELS = { pending: "status_pending", sent: "status_sent", resolved: "status_resolved" } as const;

export function pinStatusColor(theme: PluginTheme, status: CommentStatus): string {
  if (status === "resolved") return toneColor(theme, "success", "mark");
  if (status === "sent") return toneColor(theme, "accent", "mark");
  return toneColor(theme, "warning", "mark");
}

type Translate = (key: string, values?: Record<string, string | number>) => string;

function formatReadableAnchor(anchor: Anchor, t: Translate): string {
  const flat = anchor.text.replace(/\s+/g, " ").trim();
  const clipped = flat.length > 28 ? `${flat.slice(0, 27)}…` : flat;
  if (anchor.tag === "region") {
    return clipped ? `${t("commentRegion")} · ${clipped}` : t("commentRegion");
  }
  return clipped || t("selectedArea");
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
  const muted = { color: colors.foregroundMuted, fontSize: fontSize.small };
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
            style={{
              minHeight: 44,
              paddingHorizontal: 14,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: radius.md,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("cancel")}</Text>
          </Pressable>
          <Pressable
            testID="comment-save"
            accessibilityRole="button"
            accessibilityLabel={t("addComment")}
            disabled={disabled}
            onPress={onSubmit}
            style={{
              minHeight: 44,
              paddingHorizontal: space.lg,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: radius.md,
              backgroundColor: disabled ? colors.surface2 : colors.accent,
            }}
          >
            <Text style={{ color: disabled ? colors.foregroundMuted : colors.accentForeground, fontSize: fontSize.small, fontWeight: "600" }}>
              {saving ? t("savingComment") : t("addComment")}
            </Text>
          </Pressable>
        </>
      }
    >
      <View style={{ gap: space.sm }}>
        {draft ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ ...muted, flex: 1, minWidth: 0 }}>
              {anchorText || t("selectedArea")}
            </Text>
            {onPickStep ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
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
                    paddingHorizontal: space.sm,
                    borderRadius: radius.sm,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: saving || !canShrink ? 0.4 : 1,
                  })}
                >
                  <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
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
                    paddingHorizontal: space.sm,
                    borderRadius: radius.sm,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: saving || !canExpand ? 0.4 : 1,
                  })}
                >
                  <Text style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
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
            paddingHorizontal: space.md,
            paddingTop: 10,
            paddingBottom: 10,
            borderRadius: radius.lg,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            color: colors.foreground,
            fontSize: 16,
            textAlignVertical: "top",
          }}
        />
        {error ? <Text style={{ color: colors.statusDanger, fontSize: fontSize.small }}>{t("commentFailed", { error })}</Text> : null}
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
  const muted = { color: colors.foregroundMuted, fontSize: fontSize.small };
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
                    paddingHorizontal: space.md,
                    paddingTop: 10,
                    paddingBottom: 10,
                    borderRadius: radius.lg,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                    color: colors.foreground,
                    fontSize: 16,
                    textAlignVertical: "top",
                  }}
                />
                {error ? <Text style={{ color: colors.statusDanger, fontSize: fontSize.small }}>{error}</Text> : null}
                <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("cancel")}
                    disabled={busy}
                    onPress={() => {
                      setDraftBody(comment.body);
                      setEditing(false);
                    }}
                    style={{
                      minHeight: 44,
                      paddingHorizontal: 14,
                      alignItems: "center",
                      justifyContent: "center",
                      borderRadius: radius.md,
                      borderWidth: 1,
                      borderColor: colors.border,
                    }}
                  >
                    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("cancel")}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("save")}
                    disabled={saveDisabled}
                    onPress={() => void handleSave()}
                    style={{
                      minHeight: 44,
                      paddingHorizontal: space.lg,
                      alignItems: "center",
                      justifyContent: "center",
                      borderRadius: radius.md,
                      backgroundColor: saveDisabled ? colors.surface2 : colors.accent,
                    }}
                  >
                    <Text style={{ color: saveDisabled ? colors.foregroundMuted : colors.accentForeground, fontSize: fontSize.small, fontWeight: "600" }}>
                      {busy ? t("savingComment") : t("save")}
                    </Text>
                  </Pressable>
                </View>
              </>
            ) : (
              <>
                <Text style={{ color: colors.foreground, fontSize: fontSize.body, lineHeight: 20 }}>{comment.body}</Text>
                {comment.resolution ? (
                  <CanvasCommentResolutionBox theme={theme} resolution={`✓ ${comment.resolution}`} />
                ) : null}
                {error ? <Text style={{ color: colors.statusDanger, fontSize: fontSize.small }}>{error}</Text> : null}
                {canMutate && (onUpdate || onDelete) ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, paddingTop: space.xs }}>
                    {onDelete ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("delete")}
                        disabled={busy}
                        onPress={() => void onDelete(comment.id)}
                        style={{
                          minHeight: 44,
                          paddingHorizontal: space.md,
                          alignItems: "center",
                          justifyContent: "center",
                          borderRadius: radius.md,
                          borderWidth: 1,
                          borderColor: colors.border,
                          opacity: busy ? 0.5 : 1,
                        }}
                      >
                        <Text style={{ color: colors.statusDanger, fontSize: fontSize.small, fontWeight: "600" }}>{t("delete")}</Text>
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
                        style={{
                          minHeight: 44,
                          paddingHorizontal: space.md,
                          alignItems: "center",
                          justifyContent: "center",
                          borderRadius: radius.md,
                          borderWidth: 1,
                          borderColor: colors.border,
                          opacity: busy ? 0.5 : 1,
                        }}
                      >
                        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("edit")}</Text>
                      </Pressable>
                    ) : null}
                    {onUpdate ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={comment.status === "resolved" ? t("reopen") : t("resolve")}
                        disabled={busy}
                        onPress={() =>
                          void onUpdate(comment.id, { status: comment.status === "resolved" ? "pending" : "resolved" })
                        }
                        style={{
                          minHeight: 44,
                          paddingHorizontal: 14,
                          alignItems: "center",
                          justifyContent: "center",
                          borderRadius: radius.md,
                          backgroundColor: colors.accent,
                          opacity: busy ? 0.5 : 1,
                        }}
                      >
                        <Text style={{ color: colors.accentForeground, fontSize: fontSize.small, fontWeight: "600" }}>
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

export type MobileReviewTab = "pending" | "sent" | "resolved" | "all";

export interface MobilePendingCommentsSheetProps {
  open: boolean;
  theme: PluginTheme;
  t: Translate;
  pendingComments: readonly Comment[];
  /** Complete list of comments across all statuses (falls back to pendingComments for callers that omit it). */
  allComments?: readonly Comment[];
  artboards: readonly ArtboardView[];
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
  const muted = { color: colors.foregroundMuted, fontSize: fontSize.small };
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
                  gap: space.xs,
                })}
              >
                <Text
                  style={{
                    color: selected ? toneColor(theme, "accent", "text") : colors.foregroundMuted,
                    fontSize: fontSize.meta,
                    fontWeight: selected ? "700" : "600",
                  }}
                >
                  {item.label}
                </Text>
                <Text
                  style={{
                    color: selected ? toneColor(theme, "accent", "text") : colors.foregroundMuted,
                    fontSize: fontSize.meta,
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
          <ScrollView style={{ flexShrink: 1 }} contentContainerStyle={{ gap: space.sm }}>
            {visibleComments.map((comment) => {
              const board = artboards.find((candidate) => candidate.id === comment.anchor.artboardId) ?? null;
              const element = formatReadableAnchor(comment.anchor, t);
              return (
                <Pressable
                  key={comment.id}
                  accessibilityRole="button"
                  accessibilityLabel={`#${comment.number}`}
                  onPress={() => onLocate(comment)}
                  style={{
                    paddingVertical: space.sm,
                    paddingHorizontal: 10,
                    borderRadius: 10,
                    gap: space.xs,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface1,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <View
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: 4,
                        backgroundColor: pinStatusColor(theme, comment.status),
                      }}
                    />
                    <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                      {`#${comment.number}`}
                    </Text>
                    {board ? (
                      <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: fontSize.small }}>
                        {board.title}
                      </Text>
                    ) : null}
                    <View style={{ flex: 1 }} />
                    <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.small }}>{t("locate")}</Text>
                  </View>
                  <Text numberOfLines={1} style={muted}>
                    {element}
                  </Text>
                  <Text style={{ color: colors.foreground, fontSize: fontSize.body }}>{comment.body}</Text>
                  {comment.resolution ? (
                    <View style={{ marginTop: space.xxs }}>
                      <CanvasCommentResolutionBox
                        theme={theme}
                        label={t("desktopCommentResolutionLabel")}
                        resolution={comment.resolution}
                      />
                    </View>
                  ) : null}
                </Pressable>
              );
            })}
          </ScrollView>
        )}
        {error ? <Text style={{ color: colors.statusDanger, fontSize: fontSize.small }}>{t("error", { error })}</Text> : null}
        {openTotal > 0 && (agentId === null || sendDisabledReason) ? (
          <Text style={muted}>{sendDisabledReason ?? t("mobileNoAgent")}</Text>
        ) : null}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.md }}>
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
                  activeBoard?.kind === "image" || sending || isReadOnly
                    ? colors.foregroundMuted
                    : toneColor(theme, "accent", "text"),
                fontSize: fontSize.small,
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
              paddingHorizontal: space.lg,
              borderRadius: 10,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: canSend ? colors.accent : colors.surface2,
            }}
          >
            <Text
              style={{
                color: canSend ? colors.accentForeground : colors.foregroundMuted,
                fontSize: fontSize.small,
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
