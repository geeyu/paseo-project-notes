import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ArtboardChangeKind } from "../../shared/canvas/design";
import type { ArtboardView, DesignView } from "../../shared/canvas/rpc";
import {
  changeMarkKey,
  groupArtboardsByStage,
  latestReconcilerTransition,
  openDecisionsOf,
  overviewContentOf,
  pendingChangeOf,
} from "../../shared/canvas/view";
import { deriveOverviewBanner } from "../../shared/canvas/workflow-presenter";
import { formatEntityUid } from "../../shared/entity-graph";
import { openEntityGraphOverlay } from "../design-popover-bus";
import { fontSize, radius, space, toneColor } from "../kit";
import { DecisionCard } from "./shared-views";

export {
  blockingOpenDecisions,
  changeKindKey,
  changeMarkKey,
  groupArtboardsByStage,
  needsDevSyncOf,
  openDecisionsOf,
  pendingChangeOf,
  stageIdOf,
  type StageGroup,
} from "../../shared/canvas/view";

export type MobileCanvasMode =
  | { kind: "overview" }
  | { kind: "artboard"; id: string }
  | { kind: "report"; id: string };

type Translate = (key: string, values?: Record<string, string | number>) => string;

export interface MobileOverviewProps {
  theme: PluginTheme;
  view: DesignView;
  readOnly: boolean;
  readOnlyReason?: string | null;
  poolName?: string | null;
  taskLabels?: readonly string[];
  canEditLinks?: boolean;
  onEditLinks?(): void;
  t: Translate;
  onOpenArtboard(id: string): void;
  onOpenStage(stageId: string): void;
  onOpenReport(id: string): void;
  onOpenCompare?(version?: string): void;
  onOpenChanges?(): void;
  onResolveDecision(decisionId: string, chosenOptionId: string | null): Promise<unknown>;
  onReopenDecision?(decisionId: string): Promise<void>;
  onUndoReconcile?(): Promise<void>;
  actionBusy?: string | null;
}

/** Native "00 Overview & decisions" page: status banner, goal, decisions, chapters and attached reports. */
export function MobileOverview({
  theme,
  view,
  readOnly,
  readOnlyReason,
  poolName,
  taskLabels,
  canEditLinks,
  onEditLinks,
  t,
  onOpenArtboard,
  onOpenStage,
  onOpenReport,
  onResolveDecision,
  onReopenDecision,
  onUndoReconcile,
  actionBusy = null,
}: MobileOverviewProps) {
  const { colors } = theme;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const manifest = view.manifest;
  const workflow = view.workflow;
  const stages = view.stages;
  const { groups, other } = groupArtboardsByStage(stages, view.artboards);
  const pending = workflow.pendingChanges;
  const openDecisions = openDecisionsOf(workflow).length;
  const openByArtboard = new Map<string, number>();
  for (const comment of view.comments) {
    if (comment.status === "resolved") continue;
    openByArtboard.set(comment.anchor.artboardId, (openByArtboard.get(comment.anchor.artboardId) ?? 0) + 1);
  }
  const { goal, audience, inScope, outOfScope } = overviewContentOf(manifest);
  const baseline = workflow.activeBaseline;
  const version = workflow.workingVersion;
  const dirSegments = view.directory ? view.directory.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean) : [];
  const lastDirSeg = dirSegments.at(-1) ?? null;
  const parentDirSeg = dirSegments.at(-2) ?? null;
  const designKeyFromDir = lastDirSeg === view.slug && parentDirSeg && parentDirSeg !== "designs" ? parentDirSeg : lastDirSeg;
  const designUid = designKeyFromDir && view.slug ? formatEntityUid("design", `${designKeyFromDir}/${view.slug}`) : null;

  const section = {
    gap: space.sm,
    paddingBottom: space.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  } as const;
  const compactEmpty = { color: colors.foregroundMuted, fontSize: fontSize.meta } as const;
  const heading = { color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" as const };
  const muted = { color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 };
  const bodyText = { color: colors.foreground, fontSize: fontSize.body, lineHeight: 20 };
  const rowTitle = { color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" as const };
  const rowBase = { minHeight: 48, flexDirection: "row" as const, alignItems: "center" as const, gap: space.sm, borderRadius: radius.md };

  const autoAudit = latestReconcilerTransition(workflow);
  const bannerModel = deriveOverviewBanner(
    {
      workflow,
      devAgents: view.devAgents,
      readOnly,
      readOnlyReason,
      showArchivedWithoutReason: true,
      showApprovedWorkingHint: true,
    },
    t,
  );
  const bannerColor = bannerModel
    ? bannerModel.tone === "warning"
      ? colors.statusWarning
      : bannerModel.tone === "success"
        ? colors.statusSuccess
        : bannerModel.tone === "accent"
          ? accentText
          : colors.foregroundMuted
    : colors.foregroundMuted;

  const stageRow = (title: string, boards: ArtboardView[], key: string, onOpen: () => void, stageId?: string) => {
    // Rows stay single-layer: the section itself has no card border, so nothing nests.
    const commentCount = boards.reduce((sum, board) => sum + (openByArtboard.get(board.id) ?? 0), 0);
    const marks = new Set<string>();
    for (const board of boards) {
      const change = pendingChangeOf(board.id, pending);
      if (change) marks.add(change.kind);
    }
    for (const change of pending) {
      if (change.stageId && change.stageId === stageId && !change.artboardId) marks.add(change.kind);
    }
    const enabled = boards.length > 0;
    return (
      <Pressable
        key={key}
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityState={{ disabled: !enabled }}
        disabled={!enabled}
        onPress={onOpen}
        style={({ pressed }) => ({
          ...rowBase,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
          backgroundColor: pressed ? colors.surface2 : colors.surface1,
          opacity: enabled ? 1 : 0.55,
        })}
      >
        <View style={{ flex: 1, minWidth: 0, gap: space.xxs }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Text numberOfLines={1} style={rowTitle}>
              {title}
            </Text>
            {[...marks].map((kind) => (
              <View key={kind} style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
                <Text style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t(changeMarkKey(kind as ArtboardChangeKind))}
                </Text>
              </View>
            ))}
          </View>
          <Text numberOfLines={1} style={muted}>
            {[
              t("overviewStageMeta", { count: boards.length }),
              commentCount > 0 ? t("overviewStageComments", { count: commentCount }) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
        <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
      </Pressable>
    );
  };

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.md, paddingBottom: 96 }}>
      {(() => {
        const hasMetaPills = Boolean(poolName || (taskLabels && taskLabels.length > 0));
        const linksEditable = Boolean(onEditLinks && (canEditLinks ?? !readOnly));
        if (!hasMetaPills && !linksEditable && !designUid) return null;
        const pillsContent = (
          <>
            {poolName ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: space.sm, paddingVertical: 3, borderRadius: radius.full, backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}>
                <Icon name="Folder" size={12} color={colors.foregroundMuted} />
                <Text numberOfLines={1} style={{ maxWidth: 160, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>{poolName}</Text>
              </View>
            ) : null}
            {(taskLabels ?? []).map((label, idx) => (
              <View key={`${label}-${idx}`} style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: space.sm, paddingVertical: 3, borderRadius: radius.full, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
                <Icon name="Link" size={12} color={accentMark} />
                <Text numberOfLines={1} style={{ maxWidth: 180, color: colors.foreground, fontSize: fontSize.meta }}>{label}</Text>
              </View>
            ))}
            {!hasMetaPills && linksEditable ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Icon name="Link" size={13} color={accentMark} />
                <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("metaEditLinks")}</Text>
              </View>
            ) : null}
          </>
        );
        if (linksEditable) {
          return (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <Pressable
                testID="mobile-overview-edit-links-btn"
                accessibilityRole="button"
                accessibilityLabel={t("metaEditLinks")}
                onPress={onEditLinks}
                style={({ pressed }) => ({
                  flex: 1,
                  minWidth: 0,
                  minHeight: 44,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingHorizontal: space.sm,
                  paddingVertical: space.xs,
                  borderRadius: radius.md,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface1,
                })}
              >
                <View testID={hasMetaPills ? "mobile-overview-meta-pills" : undefined} style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                  {pillsContent}
                </View>
                <Icon name="Pencil" size={14} color={colors.foregroundMuted} />
              </Pressable>
              {designUid ? (
                <Pressable
                  testID="mobile-overview-open-graph-btn"
                  accessibilityRole="button"
                  accessibilityLabel={t("overviewOpenGraph")}
                  onPress={() => { openEntityGraphOverlay(designUid); }}
                  style={({ pressed }) => ({
                    width: 44,
                    height: 44,
                    borderRadius: radius.md,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                  })}
                >
                  <Icon name="Network" size={16} color={accentMark} />
                </Pressable>
              ) : null}
            </View>
          );
        }
        return (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <View testID="mobile-overview-meta-pills" style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
              {pillsContent}
            </View>
            {designUid ? (
              <Pressable
                testID="mobile-overview-open-graph-btn"
                accessibilityRole="button"
                accessibilityLabel={t("overviewOpenGraph")}
                onPress={() => { openEntityGraphOverlay(designUid); }}
                style={({ pressed }) => ({
                  width: 44,
                  height: 44,
                  borderRadius: radius.md,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface1,
                  alignItems: "center",
                  justifyContent: "center",
                })}
              >
                <Icon name="Network" size={16} color={accentMark} />
              </Pressable>
            ) : null}
          </View>
        );
      })()}
      {bannerModel ? (
        <View
          style={{
            borderRadius: radius.lg,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface2,
            padding: space.md,
            gap: 6,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text style={{ flex: 1, color: bannerColor, fontSize: fontSize.body, fontWeight: "600" }}>
              {bannerModel.title}
            </Text>
            {!readOnly && autoAudit && onUndoReconcile ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("overviewUndoReconcile")}
                disabled={actionBusy !== null}
                onPress={() => void onUndoReconcile()}
                style={({ pressed }) => ({
                  paddingHorizontal: 10,
                  minHeight: 32,
                  borderRadius: radius.sm,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface1 : colors.surface0,
                  opacity: actionBusy !== null ? 0.5 : 1,
                  justifyContent: "center",
                })}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                  {t("overviewUndoReconcile")}
                </Text>
              </Pressable>
            ) : null}
          </View>
          {bannerModel.text ? <Text style={muted}>{bannerModel.text}</Text> : null}
          {autoAudit ? (
            <Text style={muted}>
              {t("overviewAutoReconciled", { reason: autoAudit.evidence?.quote || autoAudit.reason })}
            </Text>
          ) : null}
        </View>
      ) : null}

      {!goal && !audience && inScope.length === 0 && outOfScope.length === 0 ? (
        <Text style={compactEmpty}>{t("overviewNoGoal")}</Text>
      ) : (
        <View style={section}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text style={[heading, { flex: 1 }]}>{t("overviewGoalTitle")}</Text>
            <View style={{ paddingHorizontal: space.sm, paddingVertical: space.xxs, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
              <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
                {baseline ? t("overviewBaselineBadge", { version: baseline }) : t("overviewWorkingBadge", { version })}
              </Text>
            </View>
          </View>
          <ScopeContent
            goal={goal}
            audience={audience}
            inScope={inScope}
            outOfScope={outOfScope}
            theme={theme}
            t={t}
            muted={muted}
            bodyText={bodyText}
          />
        </View>
      )}

      {workflow.decisions.length === 0 ? (
        <Text style={compactEmpty}>{`${t("overviewDecisionsTitle", { count: 0 })} · ${t("overviewNoDecisions")}`}</Text>
      ) : (
        <View style={section}>
          <Text style={heading}>{t("overviewDecisionsTitle", { count: openDecisions })}</Text>
          {[...workflow.decisions]
            .sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open"))
            .map((decision) => (
              <DecisionCard
                key={decision.id}
                theme={theme}
                t={t}
                decision={decision}
                readOnly={readOnly}
                density="mobile"
                onResolve={onResolveDecision}
                onReopen={onReopenDecision}
              />
            ))}
        </View>
      )}

      {groups.length === 0 && other.length === 0 ? (
        <Text style={compactEmpty}>{`${t("overviewStagesTitle")} · ${t("overviewNoStages")}`}</Text>
      ) : (
        <View style={section}>
          <Text style={heading}>{t("overviewStagesTitle")}</Text>
          <View style={{ gap: space.xs }}>
            {groups.map(({ stage, artboards }) =>
              stageRow(
                stage.title,
                artboards,
                stage.id,
                () => {
                  const first = artboards[0];
                  if (first) onOpenArtboard(first.id);
                  else onOpenStage(stage.id);
                },
                stage.id,
              ),
            )}
            {other.length > 0
              ? stageRow(t("catalogOther"), other, "__other__", () => {
                  if (other[0]) onOpenArtboard(other[0].id);
                })
              : null}
          </View>
        </View>
      )}

      {view.reports.length === 0 ? (
        <Text style={compactEmpty}>{`${t("overviewReportsTitle", { count: 0 })} · ${t("overviewNoReports")}`}</Text>
      ) : (
        <View style={section}>
          <Text style={heading}>{t("overviewReportsTitle", { count: view.reports.length })}</Text>
          {view.reports.map((report) => (
            <Pressable
              key={report.id}
              accessibilityRole="button"
              accessibilityLabel={report.title}
              onPress={() => onOpenReport(report.id)}
              style={({ pressed }) => ({
                ...rowBase,
                paddingHorizontal: space.sm,
                paddingVertical: space.xs,
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
              })}
            >
              <Icon name="FileText" size={16} color={accentMark} />
              <View style={{ flex: 1, minWidth: 0, gap: space.xxs }}>
                <Text numberOfLines={1} style={rowTitle}>
                  {report.title}
                </Text>
                <Text numberOfLines={1} style={muted}>
                  {[
                    t(`reportKind_${report.kind}`),
                    t(`reportFormat_${report.format}`),
                    report.baselineVersion ?? null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Text>
              </View>
              <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
            </Pressable>
          ))}
        </View>
      )}
    </ScrollView>
  );
}

function ScopeContent({
  goal,
  audience,
  inScope,
  outOfScope,
  theme,
  t,
  muted,
  bodyText,
}: {
  goal: string;
  audience: string;
  inScope: string[];
  outOfScope: string[];
  theme: PluginTheme;
  t: Translate;
  muted: { color: string; fontSize: number; lineHeight: number };
  bodyText: { color: string; fontSize: number; lineHeight: number };
}) {
  const [expanded, setExpanded] = useState(false);
  const limit = expanded ? 20 : 3;
  const hidden = inScope.length > 3 || outOfScope.length > 3;
  if (!goal && !audience && inScope.length === 0 && outOfScope.length === 0) {
    return <Text style={muted}>{t("overviewNoGoal")}</Text>;
  }
  const labelStyle = { color: theme.colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" as const };
  const col = { gap: space.xxs } as const;
  return (
    <View style={{ gap: 6 }}>
      {goal ? (
        <View style={col}>
          <Text style={labelStyle}>{t("overviewGoal")}</Text>
          <Text style={bodyText}>{goal}</Text>
        </View>
      ) : null}
      {audience ? (
        <View style={col}>
          <Text style={labelStyle}>{t("overviewAudience")}</Text>
          <Text style={bodyText}>{audience}</Text>
        </View>
      ) : null}
      {inScope.length > 0 ? (
        <View style={col}>
          <Text style={labelStyle}>{t("overviewInScope")}</Text>
          {inScope.slice(0, limit).map((item, index) => (
            <Text key={`in-${index}`} style={bodyText}>{`· ${item}`}</Text>
          ))}
        </View>
      ) : null}
      {outOfScope.length > 0 ? (
        <View style={col}>
          <Text style={labelStyle}>{t("overviewOutOfScope")}</Text>
          {outOfScope.slice(0, limit).map((item, index) => (
            <Text key={`out-${index}`} style={bodyText}>{`· ${item}`}</Text>
          ))}
        </View>
      ) : null}
      {hidden ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={expanded ? t("overviewShowLess") : t("overviewShowMore")}
          onPress={() => setExpanded((value) => !value)}
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.small }}>
            {expanded ? t("overviewShowLess") : t("overviewShowMore")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
