import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ArtboardChangeKind, RevisionChangeItem } from "../../shared/canvas/design";
import type { ArtboardView, DesignView } from "../../shared/canvas/rpc";
import {
  changeKindKey,
  changeMarkKey,
  groupArtboardsByStage,
  latestReconcilerTransition,
  openDecisionsOf,
  overviewContentOf,
  pendingChangeOf,
} from "../../shared/canvas/view";
import { deriveOverviewBanner } from "../../shared/canvas/workflow-presenter";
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
  t,
  onOpenArtboard,
  onOpenStage,
  onOpenReport,
  onOpenCompare,
  onOpenChanges,
  onResolveDecision,
  onReopenDecision,
  onUndoReconcile,
  actionBusy = null,
}: MobileOverviewProps) {
  const { colors } = theme;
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
          ? toneColor(theme, "accent", "text")
          : colors.foregroundMuted
    : colors.foregroundMuted;

  const pendingTargetLabel = (change: RevisionChangeItem): string => {
    if (change.artboardId) {
      const artboard = view.artboards.find((candidate) => candidate.id === change.artboardId);
      return artboard?.title ?? change.artboardId;
    }
    if (change.stageId) {
      const stage = stages.find((candidate) => candidate.id === change.stageId);
      return stage?.title ?? change.stageId;
    }
    return t("overviewOverallChange");
  };

  const openPendingChange = (change: RevisionChangeItem) => {
    if (change.artboardId && view.artboards.some((artboard) => artboard.id === change.artboardId)) {
      onOpenArtboard(change.artboardId);
    } else if (change.stageId) {
      onOpenStage(change.stageId);
    } else if (view.artboards[0]) {
      onOpenArtboard(view.artboards[0].id);
    }
  };

  const handleViewChanges = () => {
    if (onOpenCompare) {
      onOpenCompare(baseline ?? undefined);
      return;
    }
    if (onOpenChanges) {
      onOpenChanges();
      return;
    }
    const firstChange = pending[0];
    if (firstChange) openPendingChange(firstChange);
    else if (view.artboards[0]) onOpenArtboard(view.artboards[0].id);
  };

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
          minHeight: 48,
          flexDirection: "row",
          alignItems: "center",
          gap: space.sm,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
          borderRadius: radius.md,
          backgroundColor: pressed ? colors.surface2 : colors.surface1,
          opacity: enabled ? 1 : 0.55,
        })}
      >
        <View style={{ flex: 1, minWidth: 0, gap: space.xxs }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
              {title}
            </Text>
            {[...marks].map((kind) => (
              <View key={kind} style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
                <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>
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
          {workflow.state === "revising" && pending.length > 0 ? (
            <View style={{ gap: 6, marginTop: space.xs }}>
              {pending.map((change, index) => (
                <Pressable
                  key={`${change.artboardId ?? change.stageId ?? "all"}-${index}`}
                  accessibilityRole="button"
                  accessibilityLabel={pendingTargetLabel(change)}
                  onPress={() => openPendingChange(change)}
                  style={({ pressed }) => ({
                    minHeight: 44,
                    justifyContent: "center",
                    paddingHorizontal: space.sm,
                    borderRadius: radius.sm,
                    backgroundColor: pressed ? colors.surface1 : "transparent",
                    gap: space.xxs,
                  })}
                >
                  <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                    {`${t(changeKindKey(change.kind))} · ${pendingTargetLabel(change)}`}
                  </Text>
                  <Text numberOfLines={2} style={muted}>
                    {change.summary}
                  </Text>
                </Pressable>
              ))}
              <Pressable
                testID="mobile-overview-view-changes"
                accessibilityRole="button"
                accessibilityLabel={t("viewChanges")}
                onPress={handleViewChanges}
                style={({ pressed }) => ({
                  minHeight: 44,
                  flexDirection: "row",
                  alignItems: "center",
                  alignSelf: "flex-start",
                  gap: space.xs,
                  paddingHorizontal: space.sm,
                  borderRadius: radius.sm,
                  backgroundColor: pressed ? colors.surface1 : "transparent",
                })}
              >
                <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.small, fontWeight: "600" }}>
                  {t("viewChanges")}
                </Text>
                <Icon name="ChevronRight" size={14} color={toneColor(theme, "accent", "mark")} />
              </Pressable>
            </View>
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
                minHeight: 48,
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                paddingHorizontal: space.sm,
                paddingVertical: space.xs,
                borderRadius: radius.md,
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
              })}
            >
              <Icon name="FileText" size={16} color={toneColor(theme, "accent", "mark")} />
              <View style={{ flex: 1, minWidth: 0, gap: space.xxs }}>
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>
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
  return (
    <View style={{ gap: 6 }}>
      {goal ? (
        <View style={{ gap: space.xxs }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("overviewGoal")}
          </Text>
          <Text style={bodyText}>{goal}</Text>
        </View>
      ) : null}
      {audience ? (
        <View style={{ gap: space.xxs }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("overviewAudience")}
          </Text>
          <Text style={bodyText}>{audience}</Text>
        </View>
      ) : null}
      {inScope.length > 0 ? (
        <View style={{ gap: space.xxs }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("overviewInScope")}
          </Text>
          {inScope.slice(0, limit).map((item, index) => (
            <Text key={`in-${index}`} style={bodyText}>{`· ${item}`}</Text>
          ))}
        </View>
      ) : null}
      {outOfScope.length > 0 ? (
        <View style={{ gap: space.xxs }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
            {t("overviewOutOfScope")}
          </Text>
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
