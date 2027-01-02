import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { BoardItem, NoteFields } from "../../shared/board";
import type { DesignArchetype } from "../../shared/canvas/design";
import { effectiveItemPoolId, sanitizeDesignLabel } from "../../shared/display-labels";
import type { DesignLibraryCreateBlankOutput } from "../../shared/report";
import { designLibraryCreateBlankRpc } from "../../shared/report-rpc";
import type { Pool } from "../../shared/taxonomy";
import { t } from "../../shared/text";
import type { CallRpc } from "../canvas/types";
import { DesignListCard, type DesignCardStatus } from "../design";
import {
  AdaptiveModal, Banner, Button, IconButton, NO_WRAP_LABEL, TextField,
  control, dcProps, errorMessage, fontSize, hairline, hoverable, iconSize, radius, space, toneColor,
} from "../kit";
import { MediaPicture, NoteBody, type MediaImage } from "../media";
import { isIos } from "../platform/capabilities";
import { keyboardAvoidingComponent, useInsideNativeOverlayBoundary } from "../platform/overlay-portal";
import { invalidateProjectNotesQueries, usePluginQueryClient } from "../queries/keys";
import { readableBody } from "../readable-body";

/** Builds a lookup map (`key/slug` & `slug` -> sanitized display title) for AI summary design badges. */
export function buildDesignTitleMap(
  designs: readonly { key?: string | null; slug?: string | null; title?: string | null }[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const entry of designs) {
    const label = sanitizeDesignLabel({ title: entry.title, slug: entry.slug, key: entry.key }, "");
    if (!label) continue;
    if (entry.key && entry.slug) map.set(`${entry.key}/${entry.slug}`, label);
    if (entry.slug && !map.has(entry.slug)) map.set(entry.slug, label);
  }
  return map;
}

/** Shared default fields for inline quick-add subtask creation across NoteDetail & TaskDialog. */
export function createSubtaskFields(parent: BoardItem, title: string): NoteFields {
  return {
    kind: "task",
    title,
    body: "",
    status: "todo",
    workType: "requirement",
    priority: "normal",
    pinned: false,
    poolId: effectiveItemPoolId(parent),
    repoId: parent.repoId ?? null,
    parentId: parent.id,
  };
}

/** Keeps `reparent.action` outside resident boot chunk literals while preserving full i18n coverage. */
export const changeParentLabel = () => t("reparent.action");

/** Shared Block 2 for NoteDetail & TaskDialog: renders user body or empty-body inline CTA with 0 NoteFiles noise. */
export function TaskBodySection({
  theme, body, hostId, rpc, compact, busy, trashed, hasMarkdown, testID, emptyTestID, onOpenImage, onEditBody,
}: {
  theme: PluginTheme; body: string; hostId: string; rpc?: Parameters<typeof NoteBody>[0]["rpc"];
  compact: boolean; busy: boolean; trashed: boolean; hasMarkdown: boolean; testID: string; emptyTestID: string;
  onOpenImage(img: MediaImage): void; onEditBody(): void;
}) {
  const { colors } = theme;
  return (
    <View testID={testID} style={{ gap: space.xs + 2 }}>
      {body.trim() ? (
        <>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="FileText" size={iconSize.md} color={colors.foregroundMuted} />
            <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
              {t("vNext.bodySectionTitle")}
            </Text>
          </View>
          <NoteBody theme={theme} body={hasMarkdown ? body : readableBody(body)} hostId={hostId} rpc={rpc} onOpenImage={onOpenImage} />
        </>
      ) : !trashed ? (
        <Pressable
          testID={emptyTestID}
          accessibilityRole="button"
          accessibilityLabel={t("vNext.emptyBodyAction")}
          disabled={busy}
          hitSlop={compact ? { top: 4, bottom: 4 } : undefined}
          onPress={onEditBody}
          style={state => ({
            width: "100%", alignSelf: "stretch", flexDirection: "row", alignItems: "center", gap: space.xs + 2,
            minHeight: compact ? control.compactMd : 38, paddingHorizontal: space.md,
            borderRadius: radius.md, borderWidth: hairline, borderStyle: "dashed", borderColor: colors.border,
            backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface1,
            opacity: busy ? 0.5 : 1,
          })}
        >
          <Icon name="Pencil" size={iconSize.md} color={colors.foregroundMuted} />
          <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "500" }}>
            {t("vNext.emptyBodyAction")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** Shared Block 4 for NoteDetail & TaskDialog: single canonical "关联设计 · N" header + Link Existing & New Design actions. */
export function TaskLinkedDesignsSection({
  theme, count, compact, busy, canManage, sectionTestID, linkTestID, newTestID, gap = space.sm, onLinkExisting, onNewDesign, children,
}: {
  theme: PluginTheme; count: number; compact: boolean; busy: boolean; canManage: boolean;
  sectionTestID: string; linkTestID: string; newTestID: string; gap?: number;
  onLinkExisting(): void; onNewDesign(): void; children?: ReactNode;
}) {
  const { colors } = theme;
  return (
    <View testID={sectionTestID} {...dcProps("section-designs")} style={{ gap }}>
      <View style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", justifyContent: "space-between", gap: space.xs + 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <Icon name="Palette" size={iconSize.md} color={colors.foregroundMuted} />
          <Text style={{ ...NO_WRAP_LABEL, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("detail.designsTitle", { count })}
          </Text>
        </View>
        {canManage ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Button testID={linkTestID} theme={theme} label={t("vNext.linkExistingDesign")} icon="Link2" size="sm" compact={compact} grow={compact} variant="secondary" disabled={busy} onPress={onLinkExisting} />
            <Button testID={newTestID} theme={theme} label={t("detail.newDesign")} icon="Plus" size="sm" compact={compact} grow={compact} variant="secondary" disabled={busy} onPress={onNewDesign} />
          </View>
        ) : null}
      </View>
      {children}
    </View>
  );
}

/** Shared linked-design card list used by both NoteDetail and TaskDialog (AC-U1 single source of truth). */
export function TaskLinkedDesignCardList({
  theme,
  designs,
  compact,
  canUnlink,
  busy = false,
  unlinkingRef = null,
  forkingRef = null,
  unlinkTestIdPrefix,
  gap = space.xs + 2,
  useTitleAsOpenLabel = false,
  onOpenDesign,
  onOpenReport,
  onForkDesignBranch,
  onUnlinkDesign,
}: {
  theme: PluginTheme;
  designs: readonly DesignCardStatus[];
  compact: boolean;
  canUnlink: boolean;
  busy?: boolean;
  unlinkingRef?: string | null;
  forkingRef?: string | null;
  unlinkTestIdPrefix: string;
  gap?: number;
  useTitleAsOpenLabel?: boolean;
  onOpenDesign?: (design: DesignCardStatus) => void;
  onOpenReport?: (reportId: string, slug?: string | null, designKey?: string | null) => void;
  onForkDesignBranch?: (design: DesignCardStatus) => void;
  onUnlinkDesign?: (design: DesignCardStatus) => void;
}) {
  if (designs.length === 0) return null;
  return (
    <View testID="task-linked-design-list" style={{ gap }}>
      {designs.map((entry, index) => {
        const refKey = entry.key && entry.slug ? `${entry.key}/${entry.slug}` : null;
        return (
          <View key={refKey ?? entry.slug ?? index} style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <DesignListCard
                theme={theme}
                status={entry}
                compact={compact}
                openLabel={useTitleAsOpenLabel ? title => title : undefined}
                onOpen={onOpenDesign ? () => onOpenDesign(entry) : undefined}
                onOpenReport={onOpenReport}
              />
            </View>
            {canUnlink && refKey && onForkDesignBranch ? (
              <IconButton
                testID={`detail-fork-design-${entry.slug}`}
                theme={theme}
                icon="GitBranch"
                size="sm"
                compact={compact}
                label={t("entityGraph.forkDesignBranch")}
                disabled={busy || forkingRef === refKey}
                onPress={() => onForkDesignBranch(entry)}
              />
            ) : null}
            {canUnlink && refKey && onUnlinkDesign ? (
              <IconButton
                testID={`${unlinkTestIdPrefix}-${entry.slug}`}
                theme={theme}
                icon="Unlink"
                size="sm"
                compact={compact}
                label={t("vNext.unlinkDesign")}
                disabled={busy || unlinkingRef === refKey}
                onPress={() => onUnlinkDesign(entry)}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

/** Shared L2 Activity Fold container for NoteDetail & TaskDialog (collapsed by default). */
export function TaskActivityFoldFrame({
  theme, open, compact, summary, foldTestID, toggleTestID, bodyTestID,
  bodyPadding = space.md, bodyGap = space.md, headerRight, onToggle, children,
}: {
  theme: PluginTheme; open: boolean; compact: boolean; summary?: string | null;
  foldTestID: string; toggleTestID: string; bodyTestID: string;
  bodyPadding?: number; bodyGap?: number; headerRight?: ReactNode; onToggle(): void; children: ReactNode;
}) {
  const { colors } = theme;
  const toggleButton = (
    <Pressable
      testID={toggleTestID}
      accessibilityRole="button"
      accessibilityLabel={t("vNext.activityFoldTitle")}
      accessibilityState={{ expanded: open }}
      onPress={onToggle}
      hitSlop={compact ? { top: 4, bottom: 4 } : undefined}
      style={state => ({
        ...(headerRight && !compact ? { flex: 1, minWidth: 0 } : { width: "100%", alignSelf: "stretch" }),
        flexDirection: "row", alignItems: "center", gap: space.xs + 2,
        minHeight: compact ? control.compactMd : 40, paddingHorizontal: space.md, paddingVertical: space.xs + 2,
        backgroundColor: hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : "transparent",
      })}
    >
      <Icon name="History" size={iconSize.md} color={colors.foregroundMuted} />
      <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
        {t("vNext.activityFoldTitle")}
      </Text>
      {summary ? (
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: fontSize.meta }}>{summary}</Text>
      ) : (
        <View style={{ flex: 1 }} />
      )}
      <Icon name={open ? "ChevronUp" : "ChevronDown"} size={iconSize.md} color={colors.foregroundMuted} />
    </Pressable>
  );
  return (
    <View testID={foldTestID} style={{ borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1, overflow: "hidden" }}>
      {headerRight ? (
        compact ? (
          <View>
            {toggleButton}
            <View
              testID={`${foldTestID}-actions`}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "flex-end",
                paddingHorizontal: space.md,
                paddingVertical: space.xs + 2,
                borderTopWidth: hairline,
                borderTopColor: colors.border,
              }}
            >
              {headerRight}
            </View>
          </View>
        ) : (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingRight: space.xs }}>{toggleButton}{headerRight}</View>
        )
      ) : toggleButton}
      {open ? (
        <View testID={bodyTestID} style={{ padding: bodyPadding, gap: bodyGap, borderTopWidth: hairline, borderTopColor: colors.border, backgroundColor: colors.surface0 }}>
          {children}
        </View>
      ) : null}
    </View>
  );
}

/** Shared project-pool switcher modal used by both NoteDetail and TaskDialog. */
export function TaskMovePoolModal({
  theme, open, compact, currentPoolId, pools, unassignedTestID, onClose, onSelectPool,
}: {
  theme: PluginTheme; open: boolean; compact: boolean; currentPoolId: string | null;
  pools: readonly Pick<Pool, "id" | "name">[]; unassignedTestID: string;
  onClose(): void; onSelectPool(poolId: string | null): void;
}) {
  const { colors } = theme;
  const renderOption = (key: string, poolId: string | null, label: string, testID?: string, icon?: string) => (
    <Pressable
      key={key}
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => { onSelectPool(poolId); onClose(); }}
      style={state => ({
        width: "100%", alignSelf: "stretch", minHeight: compact ? control.compactMd : 40,
        flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, borderRadius: radius.sm,
        backgroundColor: currentPoolId === poolId
          ? toneColor(theme, "accent", "soft")
          : hoverable(state).pressed || hoverable(state).hovered ? colors.surface2 : colors.surface1,
      })}
    >
      {icon ? <Icon name={icon} size={iconSize.md} color={colors.foregroundMuted} /> : null}
      <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.body, textAlign: "left" }}>{label}</Text>
    </Pressable>
  );
  return (
    <AdaptiveModal theme={theme} title={t("detail.move")} open={open} onOpenChange={next => { if (!next) onClose(); }} layer="POPOVER" contentContainerStyle={{ padding: space.lg, gap: space.sm }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("library.moveHint")}</Text>
      {renderOption("__unassigned__", null, t("boot.moveToUnassigned"), unassignedTestID, "Inbox")}
      {pools.map(pool => renderOption(pool.id, pool.id, pool.name))}
      <Button theme={theme} compact={compact} label={t("detail.cancel")} onPress={onClose} />
    </AdaptiveModal>
  );
}

/** Shared lightbox modal for pasted body images. */
export function TaskImagePreviewModal({ theme, image, compact, onClose }: { theme: PluginTheme; image: MediaImage | null; compact: boolean; onClose(): void }) {
  return (
    <AdaptiveModal theme={theme} title={image ? t("detail.imageOpen") : ""} open={image !== null} onOpenChange={next => { if (!next) onClose(); }} layer="CONFIRM" contentContainerStyle={{ padding: space.md, gap: space.md }}>
      {image ? <MediaPicture image={image} /> : null}
      <Button theme={theme} compact={compact} label={t("detail.imageClose")} onPress={onClose} />
    </AdaptiveModal>
  );
}

/** Shared isomorphic New-Design modal for all task detail surfaces (AC-H1 + AC-U1): manual blank canvas + AI draft. */
export function TaskNewDesignModal({
  theme, hostId, item, poolId, open, compact, defaultMode = "manual", callRpc, onSubmitAiBrief, onCreatedBlank, onClose,
}: {
  theme: PluginTheme; hostId: string; item: Pick<BoardItem, "id" | "title">; poolId: string | null;
  open: boolean; compact: boolean; defaultMode?: "manual" | "ai"; callRpc: CallRpc;
  onSubmitAiBrief?: (brief: string) => Promise<void>; onCreatedBlank?: (created: DesignLibraryCreateBlankOutput) => void; onClose(): void;
}) {
  const { colors } = theme;
  const queryClient = usePluginQueryClient();
  const toast = useToast();
  const insideBoundary = useInsideNativeOverlayBoundary();
  const AvoidView = keyboardAvoidingComponent();
  const canAi = Boolean(onSubmitAiBrief);
  const [mode, setMode] = useState<"manual" | "ai">(canAi ? defaultMode : "manual");
  const [title, setTitle] = useState(item.title || "");
  const [boardTitle, setBoardTitle] = useState("");
  const [archetype, setArchetype] = useState<DesignArchetype>("ui");
  const [brief, setBrief] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setMode(canAi ? defaultMode : "manual");
    setTitle(item.title || "");
    setBoardTitle("");
    setArchetype("ui");
    setBrief("");
    setError(null);
  }, [open, item.id, item.title, canAi, defaultMode]);

  const resetAndClose = () => {
    if (busy) return;
    setError(null); setBrief(""); setBoardTitle(""); setArchetype("ui"); setTitle(item.title || "");
    setMode(canAi ? defaultMode : "manual");
    onClose();
  };

  const handleManual = async () => {
    const clean = title.trim();
    if (!clean || busy) return;
    setBusy(true); setError(null);
    try {
      const created = await callRpc(designLibraryCreateBlankRpc, {
        title: clean, archetype, poolId, taskIds: [item.id],
        ...(boardTitle.trim() ? { initialArtboardTitle: boardTitle.trim() } : {}),
      });
      await invalidateProjectNotesQueries(queryClient, hostId, { itemId: item.id, includeDesigns: true, includeTaskContext: true, includeSpaceInbox: true, includeDashboard: false });
      toast?.show?.(t("vNext.manualCreatedToast"), { variant: "success" });
      setBusy(false); setBoardTitle(""); onClose(); onCreatedBlank?.(created);
    } catch (failure) {
      setError(errorMessage(failure, t("board.operationFailed"))); setBusy(false);
    }
  };

  const handleAi = async () => {
    const clean = brief.trim();
    if (!clean || !onSubmitAiBrief || busy) return;
    setBusy(true); setError(null);
    try {
      await onSubmitAiBrief(clean);
      setBusy(false); setBrief(""); onClose();
    } catch (failure) {
      setError(errorMessage(failure, t("board.operationFailed"))); setBusy(false);
    }
  };

  const renderModeTab = (value: "manual" | "ai", testID: string, icon: string, label: string) => {
    const active = mode === value;
    return (
      <Pressable
        key={value} testID={testID} accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected: active }}
        onPress={() => { setMode(value); setError(null); }}
        style={{
          flex: 1, minHeight: compact ? control.compactSm : control.md, flexDirection: "row", alignItems: "center", justifyContent: "center",
          gap: 6, paddingHorizontal: space.sm, borderRadius: radius.md, borderWidth: hairline,
          borderColor: active ? toneColor(theme, "accent", "line") : colors.border,
          backgroundColor: active ? toneColor(theme, "accent", "soft") : colors.surface1,
        }}
      >
        <Icon name={icon} size={iconSize.md} color={active ? toneColor(theme, "accent", "mark") : colors.foregroundMuted} />
        <Text style={{ ...NO_WRAP_LABEL, color: active ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: active ? "600" : "500" }}>{label}</Text>
      </Pressable>
    );
  };

  return (
    <AdaptiveModal theme={theme} title={t("detail.newDesignTitle")} open={open} onOpenChange={next => { if (!next) resetAndClose(); }} layer="CONFIRM" dismissible={!busy} contentContainerStyle={{ padding: space.md, gap: space.md }}>
      <AvoidView behavior={insideBoundary ? undefined : (isIos() ? "padding" : undefined)} style={{ gap: space.md }}>
        {canAi ? (
          <View style={{ flexDirection: "row", gap: space.xs }}>
            {renderModeTab("manual", "task-new-design-mode-manual", "PenTool", t("vNext.createModeManual"))}
            {renderModeTab("ai", "task-new-design-mode-ai", "Sparkles", t("vNext.createModeAi"))}
          </View>
        ) : null}
        {mode === "manual" ? (
          <>
            <TextField theme={theme} label={t("vNext.manualTitleLabel")} value={title} onChangeText={setTitle} placeholder={t("vNext.manualTitlePlaceholder")} />
            <TextField theme={theme} label={t("vNext.manualBoardLabel")} value={boardTitle} onChangeText={setBoardTitle} placeholder={t("vNext.manualBoardPlaceholder")} />
            <View style={{ gap: space.xs }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>
                {t("designGallery.archetypeLabel")}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {([
                  { id: "ui" as const, label: t("designGallery.archetypeUi") },
                  { id: "diagram" as const, label: t("designGallery.archetypeDiagram") },
                  { id: "spec" as const, label: t("designGallery.archetypeSpec") },
                ]).map(opt => {
                  const selected = archetype === opt.id;
                  return (
                    <Pressable
                      key={opt.id}
                      testID={`task-new-design-archetype-${opt.id}`}
                      accessibilityRole="button"
                      accessibilityLabel={opt.label}
                      accessibilityState={{ selected, disabled: busy }}
                      disabled={busy}
                      hitSlop={compact ? { top: 6, bottom: 6, left: 4, right: 4 } : { top: 4, bottom: 4 }}
                      onPress={() => setArchetype(opt.id)}
                      style={state => {
                        const { pressed, hovered } = hoverable(state);
                        return {
                          flexShrink: 0,
                          minHeight: compact ? control.compactSm : control.sm,
                          paddingHorizontal: space.sm + 2,
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "center",
                          borderRadius: radius.full,
                          borderWidth: hairline,
                          borderColor: selected ? toneColor(theme, "accent", "line") : colors.border,
                          backgroundColor: selected ? toneColor(theme, "accent", "soft") : pressed || hovered ? colors.surface2 : colors.surface1,
                          opacity: busy ? 0.5 : 1,
                        };
                      }}
                    >
                      <Text style={{ ...NO_WRAP_LABEL, color: selected ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: selected ? "600" : "500" }}>
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </>
        ) : (
          <TextInput
            testID="new-design-brief" accessibilityLabel={t("detail.newDesignTitle")} value={brief} onChangeText={setBrief}
            multiline autoFocus placeholder={t("detail.newDesignPlaceholder")} placeholderTextColor={colors.foregroundMuted}
            style={{
              minHeight: 96, maxHeight: 180, paddingHorizontal: space.md, paddingVertical: space.sm,
              borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border,
              backgroundColor: colors.surface1, color: colors.foreground, fontSize: 16, textAlignVertical: "top",
            }}
          />
        )}
        {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button theme={theme} compact={compact} label={t("detail.cancel")} disabled={busy} onPress={resetAndClose} />
          {mode === "manual" ? (
            <Button testID="task-dialog-new-design-submit" theme={theme} compact={compact} variant="primary" label={t("vNext.manualCreateSubmit")} busy={busy} disabled={busy || !title.trim()} onPress={() => { void handleManual(); }} />
          ) : (
            <Button theme={theme} compact={compact} label={t("detail.newDesignStart")} icon="Play" variant="primary" busy={busy} disabled={busy || !brief.trim()} onPress={() => { void handleAi(); }} />
          )}
        </View>
      </AvoidView>
    </AdaptiveModal>
  );
}
