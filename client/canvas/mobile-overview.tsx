import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type {
  Artboard,
  ArtboardChangeKind,
  DesignDecision,
  DesignWorkflowFile,
  RevisionChangeItem,
  Stage,
} from "../../shared/canvas/design";
import type { ArtboardView, DesignView, DevAgent } from "../../shared/canvas/rpc";

export type MobileCanvasMode =
  | { kind: "overview" }
  | { kind: "artboard"; id: string }
  | { kind: "report"; id: string };

export interface StageGroup {
  stage: Stage;
  artboards: ArtboardView[];
}

/** The chapter an artboard belongs to: stageId first, then its group matched by title or id. */
export function stageIdOf(artboard: Pick<Artboard, "stageId" | "group">, stages: Stage[]): string | null {
  if (artboard.stageId && stages.some((stage) => stage.id === artboard.stageId)) return artboard.stageId;
  if (artboard.group) {
    const exact = stages.find((stage) => stage.id === artboard.group || stage.title === artboard.group);
    if (exact) return exact.id;
    const loose = stages.find((stage) => stage.title.includes(artboard.group!) || artboard.group!.includes(stage.title));
    if (loose) return loose.id;
  }
  return stages.length === 1 ? (stages[0]?.id ?? null) : null;
}

/** Chapters in order, each with its artboards, plus any artboard that matches no chapter. */
export function groupArtboardsByStage(
  stages: Stage[],
  artboards: ArtboardView[],
): { groups: StageGroup[]; other: ArtboardView[] } {
  const buckets = new Map<string, ArtboardView[]>(stages.map((stage) => [stage.id, []]));
  const other: ArtboardView[] = [];
  for (const artboard of artboards) {
    const id = stageIdOf(artboard, stages);
    if (id && buckets.has(id)) buckets.get(id)!.push(artboard);
    else other.push(artboard);
  }
  return { groups: stages.map((stage) => ({ stage, artboards: buckets.get(stage.id) ?? [] })), other };
}

export function pendingChangeOf(artboardId: string, changes: readonly RevisionChangeItem[]): RevisionChangeItem | undefined {
  return changes.find((change) => change.artboardId === artboardId);
}

export function changeMarkKey(kind: ArtboardChangeKind): string {
  return kind === "added" ? "markAdded" : kind === "deprecated" ? "markDeprecated" : "markModified";
}

export function changeKindKey(kind: ArtboardChangeKind): string {
  return kind === "added" ? "changeAdded" : kind === "deprecated" ? "changeDeprecated" : "changeModified";
}

export function openDecisionsOf(workflow: DesignWorkflowFile): DesignDecision[] {
  return workflow.decisions.filter((decision) => decision.status === "open");
}

export function blockingOpenDecisions(workflow: DesignWorkflowFile): DesignDecision[] {
  return workflow.decisions.filter((decision) => decision.status === "open" && decision.blocking);
}

/** A confirmed baseline that at least one active implementation page has not received yet. */
export function needsDevSyncOf(workflow: DesignWorkflowFile, devAgents: readonly DevAgent[]): boolean {
  if (workflow.state !== "approved" || !workflow.activeBaseline) return false;
  return devAgents.some((agent) => agent.syncedVersion !== workflow.activeBaseline);
}

const space = { xs: 4, sm: 8, md: 12, lg: 16 } as const;
const font = { meta: 12, small: 13, body: 14, title: 16, heading: 18 } as const;
const radius = { sm: 6, md: 8, lg: 12, full: 999 } as const;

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
  onResolveDecision(decisionId: string, chosenOptionId: string | null): Promise<void>;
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
  onResolveDecision,
}: MobileOverviewProps) {
  const { colors } = theme;
  const manifest = view.manifest;
  const workflow = view.workflow;
  const stages = view.stages;
  const { groups, other } = groupArtboardsByStage(stages, view.artboards);
  const pending = workflow.pendingChanges;
  const openDecisions = openDecisionsOf(workflow).length;
  const needsSync = needsDevSyncOf(workflow, view.devAgents);
  const openByArtboard = new Map<string, number>();
  for (const comment of view.comments) {
    if (comment.status === "resolved") continue;
    openByArtboard.set(comment.anchor.artboardId, (openByArtboard.get(comment.anchor.artboardId) ?? 0) + 1);
  }
  const overview = manifest?.overview;
  const goal = overview?.goal ?? manifest?.description ?? "";
  const audience = overview?.audience ?? "";
  const inScope = overview?.inScope ?? [];
  const outOfScope = overview?.outOfScope ?? [];
  const baseline = workflow.activeBaseline;
  const version = workflow.workingVersion;

  const section = {
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface1,
    padding: space.md,
    gap: space.sm,
  } as const;
  const heading = { color: colors.foreground, fontSize: font.title, fontWeight: "600" as const };
  const muted = { color: colors.foregroundMuted, fontSize: font.meta, lineHeight: 17 };
  const bodyText = { color: colors.foreground, fontSize: font.body, lineHeight: 20 };

  const banner = (() => {
    if (readOnly) {
      return {
        title: t("overviewArchived"),
        text: readOnlyReason || t("overviewArchivedBody"),
        color: colors.foregroundMuted,
        background: colors.surface2,
      };
    }
    if (workflow.state === "revising") {
      return {
        title: t("overviewRevising", { version }),
        text: t("overviewRevisingBody", { baseline: baseline ?? "-", version }),
        color: colors.statusWarning,
        background: colors.surface2,
      };
    }
    if (needsSync) {
      return {
        title: t("overviewApprovedUnsynced", { version: baseline ?? version }),
        text: t("overviewApprovedUnsyncedBody"),
        color: colors.accent,
        background: colors.surface2,
      };
    }
    if (workflow.state === "in_review") {
      return {
        title: t("overviewAwaitingReview"),
        text: t("overviewAwaitingReviewBody", { version }),
        color: colors.statusWarning,
        background: colors.surface2,
      };
    }
    if (workflow.state === "approved") {
      return {
        title: t("overviewApproved", { version: baseline ?? version }),
        text: version !== (baseline ?? version) ? t("overviewWorkingBadge", { version }) : "",
        color: colors.statusSuccess,
        background: colors.surface2,
      };
    }
    return null;
  })();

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

  const stageRow = (title: string, boards: ArtboardView[], key: string, onOpen: () => void, stageId?: string) => {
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
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: pressed ? colors.surface2 : colors.surface1,
          opacity: enabled ? 1 : 0.55,
        })}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: font.body, fontWeight: "600" }}>{title}</Text>
            {[...marks].map((kind) => (
              <View key={kind} style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
                <Text style={{ color: colors.accent, fontSize: font.meta, fontWeight: "600" }}>
                  {t(changeMarkKey(kind as ArtboardChangeKind))}
                </Text>
              </View>
            ))}
          </View>
          <Text numberOfLines={1} style={muted}>
            {[
              t("overviewStageMeta", { count: boards.length }),
              commentCount > 0 ? t("overviewStageComments", { count: commentCount }) : null,
            ].filter(Boolean).join(" · ")}
          </Text>
        </View>
        <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
      </Pressable>
    );
  };

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: space.lg, gap: space.md, paddingBottom: 96 }}>
      {banner ? (
        <View style={{ borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, backgroundColor: banner.background, padding: space.md, gap: 4 }}>
          <Text style={{ color: banner.color, fontSize: font.body, fontWeight: "600" }}>{banner.title}</Text>
          {banner.text ? <Text style={muted}>{banner.text}</Text> : null}
          {workflow.state === "revising" && pending.length > 0 ? (
            <View style={{ gap: 6, marginTop: space.xs }}>
              {pending.map((change, index) => (
                <Pressable
                  key={`${change.artboardId ?? change.stageId ?? "all"}-${index}`}
                  accessibilityRole="button"
                  accessibilityLabel={pendingTargetLabel(change)}
                  onPress={() => openPendingChange(change)}
                  style={({ pressed }) => ({ minHeight: 44, justifyContent: "center", paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: pressed ? colors.surface1 : "transparent", gap: 2 })}
                >
                  <Text style={{ color: colors.foreground, fontSize: font.small, fontWeight: "600" }}>
                    {`${t(changeKindKey(change.kind))} · ${pendingTargetLabel(change)}`}
                  </Text>
                  <Text numberOfLines={2} style={muted}>{change.summary}</Text>
                </Pressable>
              ))}
              <Text style={{ color: colors.accent, fontSize: font.small }}>{t("viewChanges")}</Text>
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={section}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Text style={[heading, { flex: 1 }]}>{t("overviewGoalTitle")}</Text>
          <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: radius.full, backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border }}>
            <Text style={{ color: colors.accent, fontSize: font.meta, fontWeight: "600" }}>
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

      <View style={section}>
        <Text style={heading}>{t("overviewDecisionsTitle", { count: openDecisions })}</Text>
        {workflow.decisions.length === 0 ? (
          <Text style={muted}>{t("overviewNoDecisions")}</Text>
        ) : (
          [...workflow.decisions]
            .sort((a, b) => Number(a.status === "resolved") - Number(b.status === "resolved"))
            .map((decision) => (
              <DecisionCard
                key={decision.id}
                theme={theme}
                t={t}
                decision={decision}
                readOnly={readOnly}
                onResolve={onResolveDecision}
              />
            ))
        )}
      </View>

      <View style={section}>
        <Text style={heading}>{t("overviewStagesTitle")}</Text>
        {groups.length === 0 && other.length === 0 ? null : (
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
        )}
      </View>

      <View style={section}>
        <Text style={heading}>{t("overviewReportsTitle", { count: view.reports.length })}</Text>
        {view.reports.length === 0 ? (
          <Text style={muted}>{t("overviewNoReports")}</Text>
        ) : (
          view.reports.map((report) => (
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
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: pressed ? colors.surface2 : colors.surface1,
              })}
            >
              <Icon name="FileText" size={16} color={colors.accent} />
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: font.body, fontWeight: "600" }}>{report.title}</Text>
                <Text numberOfLines={1} style={muted}>
                  {[
                    t(`reportKind_${report.kind}`),
                    t(`reportFormat_${report.format}`),
                    report.baselineVersion ?? null,
                  ].filter(Boolean).join(" · ")}
                </Text>
              </View>
              <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
            </Pressable>
          ))
        )}
      </View>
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
        <View style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.meta, fontWeight: "600" }}>{t("overviewGoal")}</Text>
          <Text style={bodyText}>{goal}</Text>
        </View>
      ) : null}
      {audience ? (
        <View style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.meta, fontWeight: "600" }}>{t("overviewAudience")}</Text>
          <Text style={bodyText}>{audience}</Text>
        </View>
      ) : null}
      {inScope.length > 0 ? (
        <View style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.meta, fontWeight: "600" }}>{t("overviewInScope")}</Text>
          {inScope.slice(0, limit).map((item, index) => (
            <Text key={`in-${index}`} style={bodyText}>{`· ${item}`}</Text>
          ))}
        </View>
      ) : null}
      {outOfScope.length > 0 ? (
        <View style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.meta, fontWeight: "600" }}>{t("overviewOutOfScope")}</Text>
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
          <Text style={{ color: theme.colors.accent, fontSize: font.small }}>{expanded ? t("overviewShowLess") : t("overviewShowMore")}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function DecisionCard({
  theme,
  t,
  decision,
  readOnly,
  onResolve,
}: {
  theme: PluginTheme;
  t: Translate;
  decision: DesignDecision;
  readOnly: boolean;
  onResolve(decisionId: string, chosenOptionId: string | null): Promise<void>;
}) {
  const { colors } = theme;
  const recommended = decision.options.find((option) => option.recommended) ?? decision.options[0];
  const [selected, setSelected] = useState<string | null>(decision.chosenOptionId ?? recommended?.id ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const resolved = decision.status === "resolved";

  useEffect(() => {
    setSelected(decision.chosenOptionId ?? recommended?.id ?? null);
    // Re-sync only when the stored choice changes, so local radio picks survive a parent redraw.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decision.id, decision.chosenOptionId, decision.status]);

  const submit = async () => {
    if (busy || readOnly) return;
    setBusy(true);
    setError(null);
    try {
      await onResolve(decision.id, selected);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0, padding: space.md, gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
        <Text style={{ color: colors.foreground, fontSize: font.body, fontWeight: "600", flex: 1 }}>{`${decision.id} · ${decision.title}`}</Text>
        <View style={{ paddingHorizontal: 6, paddingVertical: 2, borderRadius: radius.full, backgroundColor: colors.surface2 }}>
          <Text style={{ color: resolved ? colors.statusSuccess : colors.foregroundMuted, fontSize: font.meta, fontWeight: "600" }}>
            {resolved ? t("overviewDecisionResolved") : t("overviewDecisionOpen")}
          </Text>
        </View>
      </View>
      {decision.blocking && !resolved ? (
        <Text style={{ color: colors.statusWarning, fontSize: font.meta, fontWeight: "600" }}>{t("overviewDecisionBlocking")}</Text>
      ) : null}
      {decision.context ? <Text style={{ color: colors.foregroundMuted, fontSize: font.small, lineHeight: 18 }}>{decision.context}</Text> : null}
      <View style={{ gap: 4 }}>
        {decision.options.map((option) => {
          const on = selected === option.id;
          return (
            <Pressable
              key={option.id}
              accessibilityRole="button"
              accessibilityLabel={option.label}
              accessibilityState={{ selected: on, disabled: readOnly }}
              disabled={readOnly}
              onPress={() => setSelected(option.id)}
              style={({ pressed }) => ({
                minHeight: 44,
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                paddingHorizontal: space.sm,
                paddingVertical: space.xs,
                borderRadius: radius.sm,
                borderWidth: 1,
                borderColor: on ? colors.accent : colors.border,
                backgroundColor: on ? colors.surface2 : pressed ? colors.surface1 : "transparent",
              })}
            >
              <View style={{ width: 18, height: 18, borderRadius: 9, borderWidth: 2, borderColor: on ? colors.accent : colors.border, alignItems: "center", justifyContent: "center" }}>
                {on ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.accent }} /> : null}
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text style={{ color: colors.foreground, fontSize: font.small, fontWeight: on ? "600" : "400" }}>
                  {option.label}
                  {option.recommended ? ` · ${t("overviewDecisionRecommended")}` : ""}
                </Text>
                {option.description ? <Text style={{ color: colors.foregroundMuted, fontSize: font.meta, lineHeight: 16 }}>{option.description}</Text> : null}
              </View>
            </Pressable>
          );
        })}
      </View>
      {error ? <Text style={{ color: colors.statusDanger, fontSize: font.meta }}>{t("overviewDecisionFailed", { error })}</Text> : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={resolved ? t("overviewUpdateDecision") : t("overviewResolveDecision")}
        accessibilityState={{ disabled: readOnly || busy, busy }}
        disabled={readOnly || busy}
        onPress={() => void submit()}
        style={({ pressed }) => ({
          minHeight: 44,
          alignItems: "center",
          justifyContent: "center",
          borderRadius: radius.md,
          backgroundColor: readOnly ? colors.surface2 : colors.accent,
          opacity: readOnly ? 0.5 : pressed || busy ? 0.8 : 1,
        })}
      >
        {busy ? (
          <ActivityIndicator size="small" color={colors.accentForeground} />
        ) : (
          <Text style={{ color: readOnly ? colors.foregroundMuted : colors.accentForeground, fontSize: font.body, fontWeight: "600" }}>
            {resolved ? t("overviewUpdateDecision") : t("overviewResolveDecision")}
          </Text>
        )}
      </Pressable>
    </View>
  );
}
