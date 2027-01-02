import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { DesignDecision } from "../../shared/canvas/design";
import type { DesignView } from "../../shared/canvas/rpc";
import {
  changeKindKey,
  changeMarkKey,
  groupArtboardsByStage,
  openDecisionsOf,
  overviewContentOf,
  pendingChangeOf,
} from "../../shared/canvas/view";
import { deriveOverviewBanner } from "../../shared/canvas/workflow-presenter";
import { formatEntityUid } from "../../shared/entity-graph";
import { openEntityGraphOverlay } from "../design-popover-bus";
import { NO_WRAP_LABEL, fontSize, radius, space, toneColor } from "../kit";
import { useOptionalCanvasSession, useOptionalCanvasUi } from "./canvas-context";
import { DecisionCard, reportKindKey, type CanvasTranslate } from "./shared-views";

export function DesktopDecisionCard({
  theme,
  t,
  decision,
  readOnly,
  busy,
  onResolve,
  onReopen,
}: {
  theme: PluginTheme;
  t: CanvasTranslate;
  decision: DesignDecision;
  readOnly: boolean;
  busy: boolean;
  onResolve(decisionId: string, chosenOptionId: string | null): Promise<unknown>;
  onReopen?(decisionId: string): Promise<void>;
}) {
  return (
    <DecisionCard
      theme={theme}
      t={t}
      decision={decision}
      readOnly={readOnly}
      density="desktop"
      busy={busy}
      onResolve={onResolve}
      onReopen={onReopen}
    />
  );
}

export interface DesktopOverviewProps {
  theme?: PluginTheme;
  view?: DesignView;
  readOnly?: boolean;
  readOnlyReason?: string | null;
  actionBusy?: string | null;
  t?: CanvasTranslate;
  onOpenArtboard?(id: string): void;
  onOpenStage?(stageId: string): void;
  onOpenReport?(id: string): void;
  onOpenPresent?(): void;
  onResolveDecision?(decisionId: string, chosenOptionId: string | null): Promise<unknown>;
  onReopenDecision?(decisionId: string): Promise<void>;
  onUndoReconcile?(): Promise<void>;
}

/** Native "00 Overview & decisions" page for the desktop stage. */
export function DesktopOverview(props: DesktopOverviewProps) {
  const session = useOptionalCanvasSession();
  const ui = useOptionalCanvasUi()?.desktop;

  const theme = props.theme ?? session!.theme;
  const view = props.view ?? session!.displayedView!;
  const t = props.t ?? session!.t;
  const readOnly = props.readOnly ?? (session ? session.isReadOnly || ui?.baselineVersion !== null : false);
  const readOnlyReason = props.readOnlyReason !== undefined ? props.readOnlyReason : session?.isReadOnly ? session.sendDisabledReason : null;
  const actionBusy = props.actionBusy !== undefined ? props.actionBusy : (session?.actionBusy ?? null);
  const onOpenArtboard = props.onOpenArtboard ?? ((id: string) => ui?.openBoard(id));
  const onOpenStage =
    props.onOpenStage ??
    ((stageId: string) => {
      const first = groupArtboardsByStage(view.stages, view.artboards).groups.find((g) => g.stage.id === stageId)?.artboards[0];
      ui?.openBoard(first?.id ?? null);
    });
  const onOpenReport = props.onOpenReport ?? ((id: string) => ui?.openReport(id));
  const onOpenPresent = props.onOpenPresent ?? (ui ? () => ui.openPresent() : undefined);
  const onResolveDecision = props.onResolveDecision ?? ((id: string, opt: string | null) => session!.resolveDecision(id, opt));
  const onReopenDecision = props.onReopenDecision ?? session?.reopenDecision;
  const onUndoReconcile = props.onUndoReconcile ?? session?.undoReconcile;
  const onSaveAsTemplate = session?.saveAsTemplate;
  const metaInfo = ui?.metaInfo;
  const onOpenMetaLinks = ui?.openMetaLinks;
  const dirSegments = view.directory ? view.directory.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean) : [];
  const lastDirSeg = dirSegments.at(-1) ?? null;
  const parentDirSeg = dirSegments.at(-2) ?? null;
  const designKeyFromDir = lastDirSeg === view.slug && parentDirSeg && parentDirSeg !== "designs" ? parentDirSeg : lastDirSeg;
  const designUid = designKeyFromDir && view.slug ? formatEntityUid("design", `${designKeyFromDir}/${view.slug}`) : null;

  const colors = theme.colors;
  const accentText = toneColor(theme, "accent", "text");
  const manifest = view.manifest;
  const workflow = view.workflow;
  const { groups, other } = groupArtboardsByStage(view.stages, view.artboards);
  const pending = workflow.pendingChanges;
  const openDecisions = openDecisionsOf(workflow);
  const openByArtboard = new Map<string, number>();
  for (const comment of view.comments) {
    if (comment.status === "resolved") continue;
    openByArtboard.set(comment.anchor.artboardId, (openByArtboard.get(comment.anchor.artboardId) ?? 0) + 1);
  }
  const { goal, audience, inScope, outOfScope } = overviewContentOf(manifest);
  const baseline = workflow.activeBaseline;
  const version = workflow.workingVersion;
  const section = { gap: 10, paddingBottom: 14, borderBottomWidth: 1, borderBottomColor: colors.border } as const;
  const compactEmpty = { color: colors.foregroundMuted, fontSize: fontSize.meta } as const;
  const heading = { color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" as const };
  const mutedStyle = { color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 };
  const bodyStyle = { color: colors.foreground, fontSize: fontSize.body, lineHeight: 20 };

  const banner = deriveOverviewBanner(
    { workflow, devAgents: view.devAgents, readOnly, readOnlyReason, showArchivedWithoutReason: false },
    t,
  );
  const bannerColor =
    banner?.tone === "neutral"
      ? colors.foregroundMuted
      : banner?.tone === "warning"
        ? (colors.statusWarning ?? accentText)
        : banner?.tone === "success"
          ? (colors.statusSuccess ?? accentText)
          : accentText;

  const pendingTargetLabel = (change: { artboardId?: string; stageId?: string }) => {
    if (change.artboardId) return view.artboards.find((artboard) => artboard.id === change.artboardId)?.title ?? change.artboardId;
    if (change.stageId) return view.stages.find((stage) => stage.id === change.stageId)?.title ?? change.stageId;
    return t("overviewOverallChange");
  };

  return (
    <View style={{ padding: 18, gap: space.md }}>
      {metaInfo ? (
        <View
          testID="overview-meta-links-card"
          style={{
            borderRadius: radius.lg,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            padding: space.md,
            gap: space.xs + 2,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
              <Icon name="Link" size={14} color={accentText} />
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                {t("metaLinksTitle")}
              </Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              {designUid ? (
                <Pressable
                  testID="overview-open-graph-btn"
                  accessibilityRole="button"
                  accessibilityLabel={t("overviewOpenGraph")}
                  onPress={() => { openEntityGraphOverlay(designUid); }}
                  style={({ pressed }) => ({
                    flexShrink: 0,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    minHeight: 26,
                    paddingHorizontal: space.sm,
                    justifyContent: "center",
                    borderRadius: radius.sm + 1,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface0,
                  })}
                >
                  <Icon name="Network" size={12} color={colors.foregroundMuted} />
                </Pressable>
              ) : null}
              {onSaveAsTemplate && !readOnly ? (
                <Pressable
                  testID="overview-save-template-btn"
                  accessibilityRole="button"
                  accessibilityLabel={t("saveAsTemplate")}
                  onPress={() => { void onSaveAsTemplate(); }}
                  style={({ pressed }) => ({
                    flexShrink: 0,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    minHeight: 26,
                    paddingHorizontal: space.sm,
                    justifyContent: "center",
                    borderRadius: radius.sm + 1,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: pressed ? colors.surface2 : colors.surface0,
                  })}
                >
                  <Icon name="BookmarkPlus" size={12} color={colors.foregroundMuted} />
                  <Text style={{ ...NO_WRAP_LABEL, color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>
                    {t("saveAsTemplate")}
                  </Text>
                </Pressable>
              ) : null}
              {onOpenMetaLinks ? (
                <Pressable
                  testID="overview-edit-links-btn"
                  accessibilityRole="button"
                  accessibilityLabel={t("metaEditLinks")}
                  onPress={onOpenMetaLinks}
                  style={({ pressed }) => ({
                    flexShrink: 0,
                    minHeight: 26,
                    paddingHorizontal: space.sm + 2,
                    justifyContent: "center",
                    borderRadius: radius.sm + 1,
                    borderWidth: 1,
                    borderColor: toneColor(theme, "accent", "line"),
                    backgroundColor: pressed ? colors.surface2 : toneColor(theme, "accent", "soft"),
                  })}
                >
                  <Text style={{ ...NO_WRAP_LABEL, color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t("metaEditLinks")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.md }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                {t("metaProjectLabel")}
              </Text>
              <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "500" }}>
                  {metaInfo.poolName || t("metaUnassigned")}
                </Text>
              </View>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, flex: 1, minWidth: 160 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>
                {t("metaTasksLabel")}
              </Text>
              {metaInfo.taskLabels.length === 0 ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("metaNoTasks")}</Text>
              ) : (
                metaInfo.taskLabels.map((label, idx) => (
                  <View
                    key={`${metaInfo.taskIds[idx] ?? idx}`}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 2,
                      borderRadius: radius.full,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface0,
                    }}
                  >
                    <Text numberOfLines={1} style={{ maxWidth: 220, color: colors.foreground, fontSize: fontSize.meta }}>
                      {label}
                    </Text>
                  </View>
                ))
              )}
            </View>
          </View>
        </View>
      ) : null}

      {banner ? (
        <View style={{ borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2, padding: space.md, gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            <Text style={{ flex: 1, color: bannerColor, fontSize: fontSize.body, fontWeight: "600" }}>{banner.title}</Text>
            {!readOnly && banner.autoAudit && onUndoReconcile ? (
              <Pressable
                testID="overview-undo-reconcile"
                accessibilityRole="button"
                accessibilityLabel={t("overviewUndoReconcile")}
                disabled={actionBusy !== null}
                onPress={() => void onUndoReconcile()}
                style={({ pressed }) => ({
                  paddingHorizontal: 9,
                  minHeight: 26,
                  borderRadius: radius.sm + 1,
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
          {banner.text ? <Text style={mutedStyle}>{banner.text}</Text> : null}
          {banner.autoAudit ? (
            <Text style={mutedStyle}>{t("overviewAutoReconciled", { reason: banner.autoAudit.evidence?.quote || banner.autoAudit.reason })}</Text>
          ) : null}
          {banner.pendingChanges.length > 0 ? (
            <View style={{ gap: space.xs, marginTop: space.xs }}>
              {banner.pendingChanges.map((change, index) => (
                <Pressable
                  key={index}
                  accessibilityRole="button"
                  accessibilityLabel={pendingTargetLabel(change)}
                  onPress={() => {
                    if (change.artboardId) onOpenArtboard(change.artboardId);
                    else if (change.stageId) onOpenStage(change.stageId);
                    else if (view.artboards[0]) onOpenArtboard(view.artboards[0].id);
                  }}
                  style={{ paddingHorizontal: space.sm, paddingVertical: space.xs, borderRadius: radius.sm }}
                >
                  <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>
                    {`${t(changeKindKey(change.kind))} · ${pendingTargetLabel(change)}`}
                  </Text>
                  <Text numberOfLines={2} style={mutedStyle}>{change.summary}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {!goal && !audience && inScope.length === 0 && outOfScope.length === 0 ? (
        <Text style={compactEmpty}>{t("overviewNoGoal")}</Text>
      ) : (
        <View style={section}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap" }}>
            <Text style={[heading, { flex: 1 }]}>{t("overviewGoalTitle")}</Text>
            <View style={{ paddingHorizontal: space.sm, paddingVertical: space.xxs, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
              <Text style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
                {baseline ? t("overviewBaselineBadge", { version: baseline }) : t("overviewWorkingBadge", { version })}
              </Text>
            </View>
            {onOpenPresent && view.artboards.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("desktopPresentMode")}
                onPress={onOpenPresent}
                style={({ pressed }) => ({
                  minHeight: 28,
                  paddingHorizontal: 10,
                  borderRadius: radius.md,
                  borderWidth: 1,
                  borderColor: toneColor(theme, "accent", "line"),
                  backgroundColor: pressed ? colors.surface2 : toneColor(theme, "accent", "soft"),
                  justifyContent: "center",
                })}
              >
                <Text style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>{t("desktopPresentStart")}</Text>
              </Pressable>
            ) : null}
          </View>
          {goal ? <View style={{ gap: space.xxs }}><Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("overviewGoal")}</Text><Text style={bodyStyle}>{goal}</Text></View> : null}
          {audience ? <View style={{ gap: space.xxs }}><Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("overviewAudience")}</Text><Text style={bodyStyle}>{audience}</Text></View> : null}
          {inScope.length > 0 ? <View style={{ gap: space.xxs }}><Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("overviewInScope")}</Text>{inScope.map((item, index) => <Text key={index} style={bodyStyle}>{`· ${item}`}</Text>)}</View> : null}
          {outOfScope.length > 0 ? <View style={{ gap: space.xxs }}><Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("overviewOutOfScope")}</Text>{outOfScope.map((item, index) => <Text key={index} style={bodyStyle}>{`· ${item}`}</Text>)}</View> : null}
        </View>
      )}

      {workflow.decisions.length === 0 ? (
        <Text style={compactEmpty}>{`${t("overviewDecisionsTitle", { count: 0 })} · ${t("overviewNoDecisions")}`}</Text>
      ) : (
        <View style={section}>
          <Text style={heading}>{t("overviewDecisionsTitle", { count: openDecisions.length })}</Text>
          {[...workflow.decisions]
            .sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open"))
            .map((decision) => (
              <DecisionCard
                key={decision.id}
                theme={theme}
                t={t}
                decision={decision}
                density="desktop"
                readOnly={readOnly}
                busy={actionBusy === `decision:${decision.id}` || actionBusy === `reopen:${decision.id}`}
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
          {groups.map(({ stage, artboards }) => {
            const comments = artboards.reduce((sum, artboard) => sum + (openByArtboard.get(artboard.id) ?? 0), 0);
            const marks = new Set<string>();
            for (const artboard of artboards) {
              const change = pendingChangeOf(artboard.id, pending);
              if (change) marks.add(change.kind);
            }
            return (
              <Pressable
                key={stage.id}
                accessibilityRole="button"
                accessibilityLabel={stage.title}
                disabled={artboards.length === 0}
                onPress={() => {
                  const first = artboards[0];
                  if (first) onOpenArtboard(first.id);
                  else onOpenStage(stage.id);
                }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  minHeight: 46,
                  paddingHorizontal: 14,
                  paddingVertical: space.sm,
                  borderRadius: 10,
                  backgroundColor: colors.surface1,
                  opacity: artboards.length ? 1 : 0.55,
                }}
              >
                <View style={{ flex: 1, minWidth: 0, gap: space.xxs }}>
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{stage.title}</Text>
                  <Text numberOfLines={1} style={mutedStyle}>
                    {[t("overviewStageMeta", { count: artboards.length }), comments > 0 ? t("overviewStageComments", { count: comments }) : null]
                      .filter(Boolean)
                      .join(" · ")}
                  </Text>
                </View>
                {[...marks].map((kind) => (
                  <Text key={kind} style={{ color: accentText, fontSize: fontSize.meta, fontWeight: "600" }}>
                    {t(changeMarkKey(kind as "added" | "modified" | "deprecated"))}
                  </Text>
                ))}
              </Pressable>
            );
          })}
          {other.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("catalogOther")}
              onPress={() => other[0] && onOpenArtboard(other[0].id)}
              style={{ minHeight: 40, paddingHorizontal: 14, justifyContent: "center", borderRadius: 10, backgroundColor: colors.surface1 }}
            >
              <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("catalogOther")}</Text>
            </Pressable>
          ) : null}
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
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                minHeight: 44,
                paddingHorizontal: 14,
                paddingVertical: space.sm,
                borderRadius: 10,
                backgroundColor: colors.surface1,
              }}
            >
              <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{report.title}</Text>
              <Text numberOfLines={1} style={mutedStyle}>
                {[t(reportKindKey(report.kind)), report.baselineVersion ?? null].filter(Boolean).join(" · ")}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}
