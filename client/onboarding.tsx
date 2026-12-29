import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { readDashboardRpc } from "../shared/board";
import { readTaxonomyRpc } from "../shared/taxonomy";
import { repoOptionsOf } from "./board-selectors";
import { Banner, Button, Skeleton, errorMessage, fontSize, hairline, iconSize, radius, space, toneColor } from "./kit";
import { readPref, writePref } from "./prefs";

const ONBOARDED_KEY = "project-notes.onboarded";

export function readOnboarded(): boolean {
  const pref = readPref(ONBOARDED_KEY);
  // Without readable Web Storage there is nowhere to remember the choice, so the guide is skipped.
  return !pref.available || pref.value === "1";
}

function markOnboarded(): void {
  writePref(ONBOARDED_KEY, "1");
}

interface CheckLine {
  ok: boolean;
  text: string;
  action?: { label: string; onPress(): void };
}

/** Repository binding checklist in the first-run guide: shows readiness and direct entry to project management (or projectless start on 0-repo hosts). */
export function ConfigChecklist({ theme, hostId = "default", compact = false, onManage, hasRepos = true, onStartSpace }: {
  theme: PluginTheme;
  hostId?: string;
  compact?: boolean;
  onManage?(): void;
  hasRepos?: boolean;
  onStartSpace?(): void;
}) {
  const { colors } = theme;
  const resolvedHostId = hostId || "default";
  const readTaxonomy = useRpc(readTaxonomyRpc);
  const taxonomyQuery = useQuery({
    queryKey: ["project-notes", "onboarding", "taxonomy", resolvedHostId],
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    queryFn: () => readTaxonomy({}),
  });
  const pending = taxonomyQuery.isPending;
  const failed = taxonomyQuery.isError;
  const lines = useMemo<CheckLine[]>(() => {
    if (!taxonomyQuery.data) return [];
    if (!hasRepos) {
      return [
        {
          ok: true,
          text: t("onboarding.checkPoolsMissing"),
          ...(onManage ? { action: { label: t("onboarding.checkPoolsAction"), onPress: onManage } } : {}),
        },
        {
          ok: true,
          text: t("editor.repoNoneHint"),
          ...(onStartSpace ? { action: { label: t("cockpit.instantStartSpace"), onPress: onStartSpace } } : {}),
        },
      ];
    }
    const boundPools = taxonomyQuery.data.pools.filter(pool => pool.repoIds.length > 0).length;
    return [
      boundPools > 0
        ? { ok: true, text: t("onboarding.checkPoolsOk", { count: boundPools }) }
        : { ok: false, text: t("onboarding.checkPoolsMissing"), ...(onManage ? { action: { label: t("onboarding.checkPoolsAction"), onPress: onManage } } : {}) },
    ];
  }, [taxonomyQuery.data, hasRepos, onManage, onStartSpace]);

  return <View style={{ gap: space.xs }}>
    <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("onboarding.checklistTitle")}</Text>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>
      {hasRepos ? t("onboarding.v2ChecklistSubtitle") : t("library.repoNone")}
    </Text>
    {pending ? <Skeleton theme={theme} rows={2} /> : failed ? <Banner theme={theme} tone="danger"
      message={t("onboarding.loadFailed", { message: errorMessage(taxonomyQuery.error, "") })}
      action={{ label: t("onboarding.retry"), onPress: () => { void taxonomyQuery.refetch(); } }} />
      : lines.map(line => {
        const tone = line.ok ? "success" : "info";
        return <View key={line.text} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.xs, paddingHorizontal: space.sm,
          borderRadius: radius.md, borderWidth: hairline, borderColor: toneColor(theme, tone, "line"),
          backgroundColor: toneColor(theme, tone, "soft") }}>
          <Icon name={line.ok ? "CircleCheck" : "Info"} size={iconSize.md} color={toneColor(theme, tone, "mark")} />
          <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>{line.text}</Text>
          {line.action ? <Pressable accessibilityRole="button" accessibilityLabel={line.action.label} onPress={line.action.onPress} hitSlop={compact ? 12 : 6}>
            <Text style={{ color: toneColor(theme, "accent", "text"), fontSize: fontSize.meta, fontWeight: "600" }}>{line.action.label}</Text>
          </Pressable> : null}
        </View>;
      })}
  </View>;
}

/**
 * First-run guide aligned with the Notion × Paseo unified WorkNode + Space Cockpit workflow.
 * Shows once on a fresh install; dismissing remembers the choice under `project-notes.onboarded`.
 */
export function OnboardingGuide({ theme, hostId = "default", compact = false, onManage, onNewTask, onStartSpace, repos, manualOpen = false, onManualClose, onVisibleChange }: {
  theme: PluginTheme;
  hostId?: string;
  compact?: boolean;
  onManage?(): void;
  onNewTask?(): void;
  onStartSpace?(): void;
  repos?: readonly { id: string; name: string }[];
  manualOpen?: boolean;
  onManualClose?(): void;
  onVisibleChange?(visible: boolean): void;
}) {
  const { colors } = theme;
  const resolvedHostId = hostId || "default";
  const [open, setOpen] = useState(() => !readOnboarded());
  const dismiss = () => { markOnboarded(); setOpen(false); onManualClose?.(); };
  const manage = () => { dismiss(); onManage?.(); };
  const startSpace = onStartSpace ? () => { dismiss(); onStartSpace(); } : undefined;
  const readDashboard = useRpc(readDashboardRpc);
  const readTaxonomy = useRpc(readTaxonomyRpc);
  const active = open || manualOpen;
  const dashboardQuery = useQuery({
    queryKey: ["project-notes", "onboarding", "tasks", resolvedHostId],
    enabled: active,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    queryFn: () => readDashboard({}),
  });
  const taxonomyQuery = useQuery({
    queryKey: ["project-notes", "onboarding", "taxonomy", resolvedHostId],
    enabled: active,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    queryFn: () => readTaxonomy({}),
  });
  const dashboard = dashboardQuery.data;
  const resolvedRepos = useMemo(
    () => (repos !== undefined
      ? repos
      : dashboard && "projects" in dashboard && dashboard.projects
        ? repoOptionsOf(dashboard.projects)
        : []),
    [repos, dashboard],
  );
  const hasRepos = resolvedRepos.length > 0;
  const hasTasks = Boolean(
    dashboard && "boards" in dashboard && dashboard.boards?.some(
      board => board.items.some(item => (item.kind === "task" || item.kind === "idea") && item.deletedAt === null),
    ),
  );
  const hasAnyPool = Boolean(taxonomyQuery.data?.pools.length);
  const hasBoundPool = Boolean(taxonomyQuery.data?.pools.some(pool => pool.repoIds.length > 0));
  // On 0-repo hosts a pure-planning project already counts as configured; never block waiting for a repo binding.
  const hasReadyPool = hasRepos ? hasBoundPool : hasAnyPool;
  const loaded = dashboardQuery.isSuccess && taxonomyQuery.isSuccess;
  const visible = manualOpen || (open && loaded && !hasTasks && !hasReadyPool);
  useEffect(() => {
    onVisibleChange?.(visible);
    return () => { onVisibleChange?.(false); };
  }, [visible, onVisibleChange]);
  // A returning user on a new device already has board data: remember the choice silently and never block them.
  useEffect(() => {
    if (open && !manualOpen && loaded && (hasTasks || hasReadyPool)) { markOnboarded(); setOpen(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a completed lookup decides to retire the guide
  }, [open, manualOpen, loaded, hasTasks, hasReadyPool]);

  const steps: Array<{ icon: string; title: string; body: string; actions?: Array<{ label: string; onPress(): void }> }> = [
    {
      icon: "FolderTree",
      title: t("onboarding.v2Step1Title"),
      body: hasRepos ? t("onboarding.v2Step1Body") : t("library.repoNone"),
      actions: [{ label: t("onboarding.step1Action"), onPress: manage }],
    },
    {
      icon: "ListTree",
      title: t("onboarding.v2Step2Title"),
      body: t("onboarding.v2Step2Body"),
      actions: [{ label: t("onboarding.step3Action"), onPress: () => { dismiss(); onNewTask?.(); } }],
    },
    {
      icon: "LayoutDashboard",
      title: t("onboarding.v2Step3Title"),
      body: t("onboarding.v2Step3Body"),
      ...(!hasRepos && startSpace ? { actions: [{ label: t("cockpit.instantStartSpace"), onPress: startSpace }] } : {}),
    },
  ];

  return <Modal title={t("onboarding.title")} open={visible} onOpenChange={value => { if (!value) dismiss(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{t("onboarding.v2Subtitle")}</Text>
      <View style={{ gap: space.xs }}>
        {steps.map((step, index) => <View key={step.title} style={{ flexDirection: "row", gap: space.sm, paddingVertical: space.xs + 2, borderTopWidth: index === 0 ? 0 : hairline, borderTopColor: colors.border }}>
          <View style={{ width: 24, height: 24, borderRadius: radius.full, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, "accent", "soft") }}>
            <Icon name={step.icon} size={iconSize.md} color={toneColor(theme, "accent", "mark")} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{step.title}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{step.body}</Text>
            {step.actions?.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2, marginTop: space.xs }}>
              {step.actions.map(action => <Button key={action.label} theme={theme} size="sm" compact={compact} variant="secondary" label={action.label} onPress={action.onPress} />)}
            </View> : null}
          </View>
        </View>)}
      </View>
      <ConfigChecklist theme={theme} hostId={resolvedHostId} compact={compact} onManage={onManage ? manage : undefined} hasRepos={hasRepos} onStartSpace={startSpace} />
      <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap" }}>
        <Button theme={theme} label={t("onboarding.finish")} variant="primary" compact={compact} grow onPress={onManage ? manage : dismiss} />
        <Button theme={theme} label={t("onboarding.dismiss")} variant="ghost" compact={compact} onPress={dismiss} />
      </View>
    </Modal.Content>
  </Modal>;
}
