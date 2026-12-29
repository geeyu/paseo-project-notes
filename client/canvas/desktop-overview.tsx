import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { DesignDecision } from "../../shared/canvas/design";
import type { DesignView } from "../../shared/canvas/rpc";
import { changeKindKey, changeMarkKey, groupArtboardsByStage, latestReconcilerTransition, needsDevSyncOf, openDecisionsOf, overviewContentOf, pendingChangeOf } from "../../shared/canvas/view";
import { FONT, reportKindKey, type Translate } from "./desktop-report";
import { describeError } from "./types";
import { toneColor } from "../kit";

export function DesktopDecisionCard({ theme, t, decision, readOnly, busy, onResolve, onReopen }: {
  theme: PluginTheme; t: Translate; decision: DesignDecision; readOnly: boolean; busy: boolean;
  onResolve(decisionId: string, chosenOptionId: string | null): Promise<void>;
  onReopen?(decisionId: string): Promise<void>;
}) {
  const colors = theme.colors;
  const accentText = toneColor(theme, "accent", "text");
  const accentMark = toneColor(theme, "accent", "mark");
  const recommended = decision.options.find(option => option.recommended) ?? decision.options[0];
  const [selected, setSelected] = useState<string | null>(decision.chosenOptionId ?? recommended?.id ?? null);
  const [error, setError] = useState<string | null>(null);
  const settled = decision.status !== "open";
  const statusText = decision.status === "converged"
    ? t("overviewDecisionConverged")
    : decision.status === "dropped"
      ? t("overviewDecisionDropped")
      : decision.status === "resolved"
        ? t("overviewDecisionResolved")
        : t("overviewDecisionOpen");
  const evidenceText = decision.evidence?.quote || decision.evidence?.note || (decision.actor === "reconciler" ? decision.resolutionNote : undefined);
  useEffect(() => { setSelected(decision.chosenOptionId ?? recommended?.id ?? null); }, [decision.id, decision.chosenOptionId, decision.status, recommended?.id]);
  const submit = async () => {
    if (busy || readOnly) return;
    setError(null);
    try { await onResolve(decision.id, selected); } catch (failure) { setError(describeError(failure)); }
  };
  const reopen = async () => {
    if (busy || readOnly || !onReopen) return;
    setError(null);
    try { await onReopen(decision.id); } catch (failure) { setError(describeError(failure)); }
  };
  return <View style={{ padding: 12, gap: 8, borderRadius: 10, backgroundColor: colors.surface1 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>{decision.title}</Text>
      <Text style={{ color: settled ? (colors.statusSuccess ?? accentText) : colors.foregroundMuted, fontSize: FONT.meta, fontWeight: "600" }}>{statusText}</Text>
    </View>
    {decision.blocking && !settled ? <Text style={{ color: colors.statusWarning ?? accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewDecisionBlocking")}</Text> : null}
    {decision.context ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, lineHeight: 17 }}>{decision.context}</Text> : null}
    {settled && evidenceText ? <Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, lineHeight: 17 }}>{t("overviewDecisionAutoEvidence", { note: evidenceText })}</Text> : null}
    {decision.options.map(option => {
      const on = selected === option.id;
      return <Pressable key={option.id} accessibilityRole="button" accessibilityLabel={option.label} accessibilityState={{ selected: on, disabled: readOnly }} disabled={readOnly}
        onPress={() => setSelected(option.id)}
        style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 28, paddingHorizontal: 8, borderRadius: 6, borderWidth: 1, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.surface2 : "transparent" }}>
        <View style={{ width: 14, height: 14, borderRadius: 7, borderWidth: 2, borderColor: on ? colors.accent : colors.border, alignItems: "center", justifyContent: "center" }}>
          {on ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: accentMark }} /> : null}
        </View>
        <Text style={{ flex: 1, color: colors.foreground, fontSize: FONT.meta, fontWeight: on ? "600" : "400" }}>{option.label}{option.recommended ? ` · ${t("overviewDecisionRecommended")}` : ""}</Text>
      </Pressable>;
    })}
    {error ? <Text style={{ color: colors.statusDanger ?? accentText, fontSize: FONT.meta }}>{t("overviewDecisionFailed", { error })}</Text> : null}
    <View style={{ flexDirection: "row", gap: 6 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={settled ? t("overviewUpdateDecision") : t("overviewResolveDecision")} disabled={readOnly || busy} onPress={() => void submit()}
        style={{ flex: 1, minHeight: 32, alignItems: "center", justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: readOnly ? colors.border : colors.accent, backgroundColor: readOnly ? colors.surface2 : "transparent", opacity: readOnly || busy ? 0.5 : 1 }}>
        <Text style={{ color: readOnly ? colors.foregroundMuted : accentText, fontSize: FONT.small, fontWeight: "600" }}>{settled ? t("overviewUpdateDecision") : t("overviewResolveDecision")}</Text>
      </Pressable>
      {settled && !readOnly && onReopen ? <Pressable accessibilityRole="button" accessibilityLabel={t("overviewReopenDecision")} disabled={busy} onPress={() => void reopen()}
        style={{ minHeight: 32, paddingHorizontal: 10, alignItems: "center", justifyContent: "center", borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2, opacity: busy ? 0.5 : 1 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewReopenDecision")}</Text>
      </Pressable> : null}
    </View>
  </View>;
}

/** Native "00 Overview & decisions" page for the desktop stage. */
export function DesktopOverview({ theme, view, readOnly, readOnlyReason, actionBusy = null, t, onOpenArtboard, onOpenStage, onOpenReport, onOpenPresent, onResolveDecision, onReopenDecision, onUndoReconcile }: {
  theme: PluginTheme; view: DesignView; readOnly: boolean; readOnlyReason?: string | null; actionBusy?: string | null; t: Translate;
  onOpenArtboard(id: string): void; onOpenStage(stageId: string): void; onOpenReport(id: string): void;
  onOpenPresent?(): void;
  onResolveDecision(decisionId: string, chosenOptionId: string | null): Promise<void>;
  onReopenDecision?(decisionId: string): Promise<void>;
  onUndoReconcile?(): Promise<void>;
}) {
  const colors = theme.colors;
  const accentText = toneColor(theme, "accent", "text");
  const manifest = view.manifest;
  const workflow = view.workflow;
  const { groups, other } = groupArtboardsByStage(view.stages, view.artboards);
  const pending = workflow.pendingChanges;
  const openDecisions = openDecisionsOf(workflow);
  const needsSync = needsDevSyncOf(workflow, view.devAgents);
  const openByArtboard = new Map<string, number>();
  for (const comment of view.comments) {
    if (comment.status === "resolved") continue;
    openByArtboard.set(comment.anchor.artboardId, (openByArtboard.get(comment.anchor.artboardId) ?? 0) + 1);
  }
  const { goal, audience, inScope, outOfScope } = overviewContentOf(manifest);
  const baseline = workflow.activeBaseline;
  const version = workflow.workingVersion;
  const section = { gap: 10, paddingBottom: 14, borderBottomWidth: 1, borderBottomColor: colors.border } as const;
  const compactEmpty = { color: colors.foregroundMuted, fontSize: FONT.meta } as const;
  const heading = { color: colors.foreground, fontSize: FONT.title, fontWeight: "600" as const };
  const mutedStyle = { color: colors.foregroundMuted, fontSize: FONT.meta, lineHeight: 17 };
  const bodyStyle = { color: colors.foreground, fontSize: FONT.body, lineHeight: 20 };

  const autoAudit = latestReconcilerTransition(workflow);
  const banner = (() => {
    if (readOnly && readOnlyReason) return { title: t("overviewArchived"), text: readOnlyReason, color: colors.foregroundMuted };
    if (workflow.state === "revising") return { title: t("overviewRevising", { version }), text: t("overviewRevisingBody", { baseline: baseline ?? "-", version }), color: colors.statusWarning ?? accentText };
    if (needsSync) return { title: t("overviewApprovedUnsynced", { version: baseline ?? version }), text: t("overviewApprovedUnsyncedBody"), color: accentText };
    if (workflow.state === "in_review") return { title: t("overviewAwaitingReview"), text: t("overviewAwaitingReviewBody", { version }), color: colors.statusWarning ?? accentText };
    if (workflow.state === "delivered") {
      const summary = [
        workflow.delivery?.commit ? t("desktopCommit", { commit: workflow.delivery.commit.slice(0, 7) }) : null,
        workflow.delivery?.summary ?? null,
      ].filter(Boolean).join(" · ");
      return { title: t("overviewDelivered", { version: baseline ?? version }), text: summary ? t("overviewDeliveredBody", { summary }) : "", color: colors.statusSuccess ?? accentText };
    }
    if (workflow.state === "implementing") return { title: t("overviewImplementing", { version: baseline ?? version }), text: t("overviewImplementingBody"), color: accentText };
    if (workflow.state === "approved") return { title: t("overviewApproved", { version: baseline ?? version }), text: "", color: colors.statusSuccess ?? accentText };
    return null;
  })();

  const pendingTargetLabel = (change: { artboardId?: string; stageId?: string }) => {
    if (change.artboardId) return view.artboards.find(artboard => artboard.id === change.artboardId)?.title ?? change.artboardId;
    if (change.stageId) return view.stages.find(stage => stage.id === change.stageId)?.title ?? change.stageId;
    return t("overviewOverallChange");
  };

  return <View style={{ padding: 18, gap: 12 }}>
    {banner ? <View style={{ borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2, padding: 12, gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ flex: 1, color: banner.color, fontSize: FONT.body, fontWeight: "600" }}>{banner.title}</Text>
        {!readOnly && autoAudit && onUndoReconcile ? (
          <Pressable testID="overview-undo-reconcile" accessibilityRole="button" accessibilityLabel={t("overviewUndoReconcile")} disabled={actionBusy !== null}
            onPress={() => void onUndoReconcile()}
            style={({ pressed }) => ({ paddingHorizontal: 9, minHeight: 26, borderRadius: 7, borderWidth: 1, borderColor: colors.border, backgroundColor: pressed ? colors.surface1 : colors.surface0, opacity: actionBusy !== null ? 0.5 : 1, justifyContent: "center" })}>
            <Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewUndoReconcile")}</Text>
          </Pressable>
        ) : null}
      </View>
      {banner.text ? <Text style={mutedStyle}>{banner.text}</Text> : null}
      {autoAudit ? <Text style={mutedStyle}>{t("overviewAutoReconciled", { reason: autoAudit.evidence?.quote || autoAudit.reason })}</Text> : null}
      {workflow.state === "revising" && pending.length > 0 ? <View style={{ gap: 4, marginTop: 4 }}>
        {pending.map((change, index) => (
          <Pressable key={index} accessibilityRole="button" accessibilityLabel={pendingTargetLabel(change)}
            onPress={() => { if (change.artboardId) onOpenArtboard(change.artboardId); else if (change.stageId) onOpenStage(change.stageId); else if (view.artboards[0]) onOpenArtboard(view.artboards[0].id); }}
            style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 }}>
            <Text style={{ color: colors.foreground, fontSize: FONT.small, fontWeight: "600" }}>{`${t(changeKindKey(change.kind))} · ${pendingTargetLabel(change)}`}</Text>
            <Text numberOfLines={2} style={mutedStyle}>{change.summary}</Text>
          </Pressable>
        ))}
      </View> : null}
    </View> : null}

    {!goal && !audience && inScope.length === 0 && outOfScope.length === 0 ? <Text style={compactEmpty}>{t("overviewNoGoal")}</Text> : <View style={section}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <Text style={[heading, { flex: 1 }]}>{t("overviewGoalTitle")}</Text>
        <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: colors.surface2 }}>
          <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{baseline ? t("overviewBaselineBadge", { version: baseline }) : t("overviewWorkingBadge", { version })}</Text>
        </View>
        {onOpenPresent && view.artboards.length > 0 ? (
          <Pressable accessibilityRole="button" accessibilityLabel={t("desktopPresentMode")} onPress={onOpenPresent}
            style={({ pressed }) => ({ minHeight: 28, paddingHorizontal: 10, borderRadius: 8, borderWidth: 1, borderColor: toneColor(theme, "accent", "line"), backgroundColor: pressed ? colors.surface2 : toneColor(theme, "accent", "soft"), justifyContent: "center" })}>
            <Text style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t("desktopPresentStart")}</Text>
          </Pressable>
        ) : null}
      </View>
      {goal ? <View style={{ gap: 2 }}><Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewGoal")}</Text><Text style={bodyStyle}>{goal}</Text></View> : null}
      {audience ? <View style={{ gap: 2 }}><Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewAudience")}</Text><Text style={bodyStyle}>{audience}</Text></View> : null}
      {inScope.length > 0 ? <View style={{ gap: 2 }}><Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewInScope")}</Text>{inScope.map((item, index) => <Text key={index} style={bodyStyle}>{`· ${item}`}</Text>)}</View> : null}
      {outOfScope.length > 0 ? <View style={{ gap: 2 }}><Text style={{ color: colors.foregroundMuted, fontSize: FONT.meta, fontWeight: "600" }}>{t("overviewOutOfScope")}</Text>{outOfScope.map((item, index) => <Text key={index} style={bodyStyle}>{`· ${item}`}</Text>)}</View> : null}
    </View>}

    {workflow.decisions.length === 0
      ? <Text style={compactEmpty}>{`${t("overviewDecisionsTitle", { count: 0 })} · ${t("overviewNoDecisions")}`}</Text>
      : <View style={section}>
        <Text style={heading}>{t("overviewDecisionsTitle", { count: openDecisions.length })}</Text>
        {[...workflow.decisions].sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open")).map(decision =>
          <DesktopDecisionCard key={decision.id} theme={theme} t={t} decision={decision} readOnly={readOnly} busy={actionBusy === `decision:${decision.id}` || actionBusy === `reopen:${decision.id}`} onResolve={onResolveDecision} onReopen={onReopenDecision} />)}
      </View>}

    {groups.length === 0 && other.length === 0
      ? <Text style={compactEmpty}>{`${t("overviewStagesTitle")} · ${t("overviewNoStages")}`}</Text>
      : <View style={section}>
        <Text style={heading}>{t("overviewStagesTitle")}</Text>
        {groups.map(({ stage, artboards }) => {
        const comments = artboards.reduce((sum, artboard) => sum + (openByArtboard.get(artboard.id) ?? 0), 0);
        const marks = new Set<string>();
        for (const artboard of artboards) {
          const change = pendingChangeOf(artboard.id, pending);
          if (change) marks.add(change.kind);
        }
        return <Pressable key={stage.id} accessibilityRole="button" accessibilityLabel={stage.title} disabled={artboards.length === 0}
          onPress={() => { const first = artboards[0]; if (first) onOpenArtboard(first.id); else onOpenStage(stage.id); }}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 46, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, backgroundColor: colors.surface1, opacity: artboards.length ? 1 : 0.55 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{stage.title}</Text>
            <Text numberOfLines={1} style={mutedStyle}>{[t("overviewStageMeta", { count: artboards.length }), comments > 0 ? t("overviewStageComments", { count: comments }) : null].filter(Boolean).join(" · ")}</Text>
          </View>
          {[...marks].map(kind => <Text key={kind} style={{ color: accentText, fontSize: FONT.meta, fontWeight: "600" }}>{t(changeMarkKey(kind as "added" | "modified" | "deprecated"))}</Text>)}
        </Pressable>;
      })}
      {other.length > 0 ? <Pressable accessibilityRole="button" accessibilityLabel={t("catalogOther")} onPress={() => other[0] && onOpenArtboard(other[0].id)}
        style={{ minHeight: 40, paddingHorizontal: 14, justifyContent: "center", borderRadius: 10, backgroundColor: colors.surface1 }}>
        <Text style={{ color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{t("catalogOther")}</Text>
      </Pressable> : null}
      </View>}

    {view.reports.length === 0
      ? <Text style={compactEmpty}>{`${t("overviewReportsTitle", { count: 0 })} · ${t("overviewNoReports")}`}</Text>
      : <View style={section}>
        <Text style={heading}>{t("overviewReportsTitle", { count: view.reports.length })}</Text>
        {view.reports.map(report => <Pressable key={report.id} accessibilityRole="button" accessibilityLabel={report.title} onPress={() => onOpenReport(report.id)}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10, backgroundColor: colors.surface1 }}>
          <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: FONT.body, fontWeight: "600" }}>{report.title}</Text>
          <Text numberOfLines={1} style={mutedStyle}>{[t(reportKindKey(report.kind)), report.baselineVersion ?? null].filter(Boolean).join(" · ")}</Text>
        </Pressable>)}
      </View>}
  </View>;
}
