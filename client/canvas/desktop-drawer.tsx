import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { fontSize, radius, SingleLineText, space } from "../kit";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "../platform/key-scope";
import {
  useCanvasSession,
  useCanvasUi,
  type DesktopCommentFilter,
  type DesktopDrawerTab,
} from "./canvas-context";
import { DesktopBaselinesTab, DesktopTweaksTab } from "./desktop-drawer-history";
import {
  buildReviewSummaryMarkdown,
  DesktopCommentsTab,
  DesktopGateTab,
} from "./desktop-drawer-sections";
import { CanvasCountBadge, DecisionCard, WEB_SCROLL_Y } from "./shared-views";
import { copyLinkToClipboard } from "./use-design-workflow";

export type { DesktopCommentFilter, DesktopDrawerTab };

export function DesktopDrawer() {
  const session = useCanvasSession();
  const ui = useCanvasUi().desktop!;
  const {
    theme,
    t,
    view,
    workflow,
    versionNodes,
    isReadOnly,
    activeBaseline,
    openComments,
    resolvedComments,
    pendingComments,
    openDecisionCount,
    revisionRounds,
    snapshotRounds,
    actionBusy,
    gateResult,
    resolveDecision,
    reopenDecision,
    mutateComment,
    sendPendingComments,
    runGate,
    saveVersion,
    forkVersion,
    switchVersion,
    setPrimaryVersion,
  } = session;
  const {
    drawerOpen,
    setDrawerOpen,
    drawerTabs,
    drawerTab,
    setDrawerTab,
    baselineVersion,
    setBaselineVersion,
    selectedArtboard,
    commentFilter,
    setCommentFilter,
    shownComments,
    canSendPending,
    tweaks,
    tweakDraft,
    changedTweaks,
    roundExpanded,
    onChangeTweakDraft,
    onCommitTweak,
    onResetTweaks,
    onToggleRound,
    locateComment,
    onSummaryCopied,
    openReport,
    openBoard,
    openCompare,
    openMetaLinks,
    metaInfo,
    setMode,
  } = ui;

  useKeyScope(
    KEY_SCOPE_PRIORITY.PRESENT,
    (event) => {
      if (event.key !== "Escape") return false;
      event.preventDefault();
      event.stopPropagation();
      setDrawerOpen(false);
      return true;
    },
    drawerOpen,
  );

  const toast = useToast();
  const { colors } = theme;
  const muted = colors.foregroundMuted;

  const [commentQuery, setCommentQuery] = useState("");
  const [summaryCopied, setSummaryCopied] = useState(false);
  const [gateCategoryFilter, setGateCategoryFilter] = useState<string | null>(null);

  useEffect(() => {
    if (!summaryCopied) return;
    const id = setTimeout(() => setSummaryCopied(false), 2000);
    return () => clearTimeout(id);
  }, [summaryCopied]);

  useEffect(() => {
    setGateCategoryFilter(null);
  }, [gateResult?.checkedAt]);

  const filteredComments = useMemo(() => {
    const q = commentQuery.trim().toLowerCase();
    if (!q) return shownComments;
    return shownComments.filter((comment) => {
      const boardTitle = view?.artboards.find((a) => a.id === comment.anchor.artboardId)?.title ?? "";
      const hay = [
        `#${comment.number ?? ""}`,
        comment.body,
        comment.resolution ?? "",
        comment.anchor.text,
        comment.anchor.dcId ?? "",
        boardTitle,
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [commentQuery, shownComments, view?.artboards]);

  const gateCategories = useMemo(() => {
    if (!gateResult) return [];
    const counts = new Map<string, number>();
    if (gateResult.byCategory) {
      for (const [cat, count] of Object.entries(gateResult.byCategory)) {
        if (count > 0) counts.set(cat, count);
      }
    }
    if (counts.size === 0) {
      for (const issue of gateResult.issues) {
        const cat = issue.category ?? issue.source;
        counts.set(cat, (counts.get(cat) ?? 0) + 1);
      }
    }
    return [...counts.entries()];
  }, [gateResult]);

  const filteredGateIssues = useMemo(() => {
    if (!gateResult) return [];
    if (!gateCategoryFilter) return gateResult.issues;
    return gateResult.issues.filter((issue) => (issue.category ?? issue.source) === gateCategoryFilter);
  }, [gateCategoryFilter, gateResult]);

  const copySummary = async () => {
    if (!view) return;
    const markdown = buildReviewSummaryMarkdown(view, workflow, filteredComments, t);
    const ok = await copyLinkToClipboard(markdown);
    if (ok) {
      setSummaryCopied(true);
      onSummaryCopied();
    } else {
      toast?.show(t("drawerSummaryCopyFailed"), { variant: "error" });
    }
  };

  if (!drawerOpen) return null;

  return (
    <View style={{ width: 368, borderLeftWidth: 1, borderLeftColor: colors.border, backgroundColor: colors.surface1 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: space.xs,
          padding: space.sm,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
          {drawerTabs.map((tab) => {
            const label =
              tab === "comments"
                ? t("desktopTabComments")
                : tab === "decisions"
                  ? t("desktopTabDecisions")
                  : tab === "gate"
                    ? t("drawerTabGate")
                    : tab === "baselines"
                      ? t("desktopTabBaselines")
                      : t("desktopTabTweaks");
            const active = drawerTab === tab;
            const badge =
              tab === "comments"
                ? openComments.length
                : tab === "decisions"
                  ? openDecisionCount
                  : tab === "gate"
                    ? gateResult
                      ? gateResult.errors + gateResult.warnings
                      : 0
                    : tab === "baselines"
                      ? (versionNodes?.length ?? workflow?.baselines.length ?? 0) + revisionRounds.length
                      : changedTweaks;
            const badgeTone =
              tab === "gate"
                ? gateResult && gateResult.errors > 0
                  ? "danger"
                  : "warning"
                : tab === "comments" || tab === "decisions"
                  ? "warning"
                  : "neutral";
            return (
              <Pressable
                key={tab}
                accessibilityRole="tab"
                accessibilityLabel={label}
                onPress={() => setDrawerTab(tab)}
                style={{
                  flexGrow: 1,
                  flexShrink: 0,
                  flexBasis: "auto" as never,
                  paddingHorizontal: space.sm,
                  minHeight: 30,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: space.xs,
                  borderRadius: radius.sm,
                  backgroundColor: active ? colors.surface2 : "transparent",
                  borderWidth: 1,
                  borderColor: active ? colors.border : "transparent",
                }}
              >
                <SingleLineText style={{ color: active ? colors.foreground : muted, fontSize: fontSize.small, fontWeight: active ? "600" : "400" }}>
                  {label}
                </SingleLineText>
                <CanvasCountBadge theme={theme} count={badge} tone={badgeTone} />
              </Pressable>
            );
          })}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("desktopDrawerClose")}
          onPress={() => setDrawerOpen(false)}
          style={{ flexShrink: 0, width: 28, height: 28, alignItems: "center", justifyContent: "center", borderRadius: radius.sm }}
        >
          <Icon name="X" size={15} color={muted} />
        </Pressable>
      </View>

      <View style={{ flex: 1, minHeight: 0, padding: space.md, gap: space.sm, ...WEB_SCROLL_Y }}>
        {drawerTab === "comments" ? (
          <DesktopCommentsTab
            theme={theme}
            t={t}
            view={view}
            isReadOnly={isReadOnly}
            actionBusy={actionBusy}
            selectedArtboard={selectedArtboard}
            commentFilter={commentFilter}
            openComments={openComments}
            resolvedComments={resolvedComments}
            filteredComments={filteredComments}
            commentQuery={commentQuery}
            summaryCopied={summaryCopied}
            onSelectCommentFilter={setCommentFilter}
            onChangeQuery={setCommentQuery}
            onCopySummary={() => void copySummary()}
            onLocateComment={locateComment}
            onMutateComment={(id, action) => mutateComment?.(id, action)}
          />
        ) : null}

        {drawerTab === "decisions" && workflow ? (
          workflow.decisions.length === 0 ? (
            <Text style={{ color: muted, fontSize: fontSize.small }}>{t("desktopDecisionsEmpty")}</Text>
          ) : (
            [...workflow.decisions]
              .sort((a, b) => Number(a.status !== "open") - Number(b.status !== "open"))
              .map((decision) => (
                <DecisionCard
                  key={decision.id}
                  theme={theme}
                  t={t}
                  decision={decision}
                  density="desktop"
                  readOnly={isReadOnly || baselineVersion !== null}
                  busy={actionBusy === `decision:${decision.id}` || actionBusy === `reopen:${decision.id}`}
                  onResolve={resolveDecision}
                  onReopen={reopenDecision}
                />
              ))
          )
        ) : null}

        {drawerTab === "gate" ? (
          <DesktopGateTab
            theme={theme}
            t={t}
            view={view}
            isReadOnly={isReadOnly}
            actionBusy={actionBusy}
            gateResult={gateResult}
            gateCategories={gateCategories}
            gateCategoryFilter={gateCategoryFilter}
            filteredGateIssues={filteredGateIssues}
            onSelectCategory={setGateCategoryFilter}
            onRunGate={() => runGate?.(false)}
            onAttachGateReport={() => runGate?.(true)}
            onOpenGateReport={openReport}
            onJumpToArtboard={(id) => openBoard(id)}
          />
        ) : null}

        {drawerTab === "tweaks" ? (
          <DesktopTweaksTab
            theme={theme}
            t={t}
            tweaks={tweaks}
            tweakDraft={tweakDraft}
            changedTweaks={changedTweaks}
            isReadOnly={isReadOnly}
            actionBusy={actionBusy}
            onChangeTweakDraft={onChangeTweakDraft}
            onCommitTweak={onCommitTweak}
            onResetTweaks={onResetTweaks}
          />
        ) : null}

        {drawerTab === "baselines" && workflow ? (
          <DesktopBaselinesTab
            theme={theme}
            t={t}
            view={view}
            workflow={workflow}
            baselineVersion={baselineVersion}
            activeBaseline={activeBaseline}
            isReadOnly={isReadOnly}
            actionBusy={actionBusy}
            revisionRounds={revisionRounds}
            snapshotRounds={snapshotRounds}
            roundExpanded={roundExpanded}
            onViewBaseline={(version) => {
              setBaselineVersion(version);
              setMode({ kind: "overview" });
            }}
            onCompareBaseline={openCompare}
            onSaveVersion={saveVersion}
            onForkVersion={forkVersion}
            onSwitchVersion={switchVersion}
            onSetPrimaryVersion={setPrimaryVersion}
            onViewRevisionSnapshot={(snapshotId) => {
              setBaselineVersion(snapshotId);
              setMode({ kind: "present" });
            }}
            onToggleRound={onToggleRound}
            onLocateComment={locateComment}
          />
        ) : null}
      </View>

      {metaInfo && openMetaLinks ? (
        <View
          testID="drawer-meta-links-bar"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.xs,
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
            borderTopWidth: 1,
            borderTopColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          <Icon name="Link" size={13} color={muted} />
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: muted, fontSize: fontSize.meta }}>
            {`${metaInfo.poolName || t("metaUnassigned")} · ${
              metaInfo.taskLabels.length > 0 ? metaInfo.taskLabels.join(", ") : t("metaNoTasks")
            }`}
          </Text>
          <Pressable
            testID="drawer-edit-links-btn"
            accessibilityRole="button"
            accessibilityLabel={t("metaEditLinks")}
            onPress={openMetaLinks}
            style={{
              flexShrink: 0,
              minHeight: 24,
              paddingHorizontal: space.sm,
              justifyContent: "center",
              borderRadius: radius.sm,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            <SingleLineText style={{ color: colors.foreground, fontSize: fontSize.meta, fontWeight: "600" }}>
              {t("metaEditLinks")}
            </SingleLineText>
          </Pressable>
        </View>
      ) : null}

      {drawerTab === "comments" && canSendPending && pendingComments.length > 0 ? (
        <View
          style={{
            paddingHorizontal: space.md,
            paddingBottom: space.md,
            paddingTop: space.sm,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("desktopSendPending", { count: pendingComments.length })}
            disabled={actionBusy !== null}
            onPress={() => sendPendingComments?.()}
            style={{
              flexShrink: 0,
              minHeight: 34,
              paddingHorizontal: 10,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: radius.md,
              backgroundColor: colors.accent,
              opacity: actionBusy ? 0.5 : 1,
            }}
          >
            <SingleLineText style={{ color: colors.accentForeground, fontSize: fontSize.small, fontWeight: "600" }}>
              {t("desktopSendPending", { count: pendingComments.length })}
            </SingleLineText>
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
