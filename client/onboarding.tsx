import { t } from "../shared/text";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/react-native";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { readDashboardRpc } from "../shared/board";
import { readTaxonomyRpc } from "../shared/taxonomy";
import { workflowsReadRpc } from "../shared/workflows";
import { Banner, Button, Skeleton, fontSize, hairline, radius, space, toneColor } from "./kit";

const ONBOARDED_KEY = "project-notes.onboarded";

function readOnboarded(): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return true;
    return window.localStorage.getItem(ONBOARDED_KEY) === "1";
  } catch {
    return true;
  }
}

function markOnboarded(): void {
  try {
    if (typeof window !== "undefined" && window.localStorage) window.localStorage.setItem(ONBOARDED_KEY, "1");
  } catch { /* private mode or storage disabled: the guide simply shows again next time */ }
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

interface CheckLine {
  ok: boolean;
  text: string;
  action?: { label: string; onPress(): void };
}

/** Configuration checklist shared by the first-run guide and settings: every missing item names its reason and entry. */
export function ConfigChecklist({ theme, onOpenSettings }: { theme: PluginTheme; onOpenSettings?(): void }) {
  const { colors } = theme;
  const readTaxonomy = useRpc(readTaxonomyRpc);
  const readWorkflows = useRpc(workflowsReadRpc);
  const taxonomyQuery = useQuery({
    queryKey: ["project-notes", "onboarding", "taxonomy"],
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    queryFn: () => readTaxonomy({}),
  });
  const workflowsQuery = useQuery({
    queryKey: ["project-notes", "onboarding", "workflows"],
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    queryFn: () => readWorkflows({}),
  });
  const pending = taxonomyQuery.isPending || workflowsQuery.isPending;
  const failed = taxonomyQuery.isError || workflowsQuery.isError;
  const lines = useMemo<CheckLine[]>(() => {
    if (!taxonomyQuery.data || !workflowsQuery.data) return [];
    const { config, issues } = workflowsQuery.data;
    const pools = taxonomyQuery.data;
    const boundPools = pools.pools.filter(pool => pool.repoIds.length > 0).length;
    const roleIssues = issues.filter(issue => issue.code === "role.unmapped" || issue.code === "profile.missing");
    const missingRoles = [...new Set(roleIssues.map(issue => /role[^A-Za-z0-9]*([A-Za-z0-9_-]+)/.exec(issue.message)?.[1] ?? issue.message))];
    const skillIssues = issues.filter(issue => issue.code.startsWith("skill."));
    const workflowIssues = issues.filter(issue => issue.code.startsWith("workflow.") || issue.code === "stage.agent_missing" || issue.code === "stage.duplicate" || issue.code === "stage.after_missing");
    const templateIssues = issues.filter(issue => issue.code.startsWith("template."));
    return [
      { ok: true, text: t("onboarding.checkSpace", { mode: config.space.mode, isolation: config.space.isolation, concurrent: config.space.concurrent }) },
      pools.pools.length > 0 && boundPools > 0
        ? { ok: true, text: t("onboarding.checkPoolsOk", { count: boundPools }) }
        : { ok: false, text: t("onboarding.checkPoolsMissing"), ...(onOpenSettings ? { action: { label: t("onboarding.checkPoolsAction"), onPress: onOpenSettings } } : {}) },
      roleIssues.length === 0
        ? { ok: true, text: t("onboarding.checkRolesOk") }
        : { ok: false, text: t("onboarding.checkRolesMissing", { roles: missingRoles.join("、") }), ...(onOpenSettings ? { action: { label: t("onboarding.checkRolesAction"), onPress: onOpenSettings } } : {}) },
      skillIssues.length === 0
        ? { ok: true, text: t("onboarding.checkSkillsOk") }
        : { ok: false, text: t("onboarding.checkSkillsMissing", { count: skillIssues.length }), ...(onOpenSettings ? { action: { label: t("onboarding.checkSkillsAction"), onPress: onOpenSettings } } : {}) },
      workflowIssues.length === 0
        ? { ok: true, text: t("onboarding.checkWorkflowsOk", { workflow: config.workflows.default }) }
        : { ok: false, text: t("onboarding.checkWorkflowsMissing", { count: workflowIssues.length }), ...(onOpenSettings ? { action: { label: t("onboarding.checkWorkflowsAction"), onPress: onOpenSettings } } : {}) },
      templateIssues.length === 0
        ? { ok: true, text: t("onboarding.checkTemplatesOk") }
        : { ok: false, text: t("onboarding.checkTemplatesMissing", { count: templateIssues.length }), ...(onOpenSettings ? { action: { label: t("onboarding.checkTemplatesAction"), onPress: onOpenSettings } } : {}) },
    ];
  }, [taxonomyQuery.data, workflowsQuery.data, onOpenSettings]);

  return <View style={{ gap: space.xs }}>
    <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("onboarding.checklistTitle")}</Text>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("onboarding.checklistSubtitle")}</Text>
    {pending ? <Skeleton theme={theme} rows={3} /> : failed ? <Banner theme={theme} tone="danger"
      message={t("onboarding.loadFailed", { message: errorMessage(taxonomyQuery.error ?? workflowsQuery.error, "") })}
      action={{ label: t("onboarding.retry"), onPress: () => { void taxonomyQuery.refetch(); void workflowsQuery.refetch(); } }} />
      : lines.map(line => <View key={line.text} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.xs, paddingHorizontal: space.sm,
        borderRadius: radius.md, borderWidth: hairline, borderColor: line.ok ? toneColor(theme, "success", "line") : toneColor(theme, "warning", "line"),
        backgroundColor: line.ok ? toneColor(theme, "success", "soft") : toneColor(theme, "warning", "soft") }}>
        <Icon name={line.ok ? "CircleCheck" : "TriangleAlert"} size={15} color={line.ok ? toneColor(theme, "success", "mark") : toneColor(theme, "warning", "mark")} />
        <Text style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>{line.text}</Text>
        {line.action ? <Pressable accessibilityRole="button" accessibilityLabel={line.action.label} onPress={line.action.onPress} hitSlop={6}>
          <Text style={{ color: colors.accent, fontSize: fontSize.meta, fontWeight: "600" }}>{line.action.label}</Text>
        </Pressable> : null}
      </View>)}
  </View>;
}

/**
 * Three-step first-run guide (pools & repositories → role agents → first task) with the config checklist.
 * Shows once on a fresh install; "skip" remembers the choice under `project-notes.onboarded`.
 */
export function OnboardingGuide({ theme, onOpenSettings, onNewTask }: {
  theme: PluginTheme;
  onOpenSettings?(): void;
  onNewTask?(): void;
}) {
  const { colors } = theme;
  const [open, setOpen] = useState(() => !readOnboarded());
  const dismiss = () => { markOnboarded(); setOpen(false); };
  const readDashboard = useRpc(readDashboardRpc);
  const readTaxonomy = useRpc(readTaxonomyRpc);
  const dashboardQuery = useQuery({
    queryKey: ["project-notes", "onboarding", "tasks"],
    enabled: open,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    queryFn: () => readDashboard({}),
  });
  const taxonomyQuery = useQuery({
    queryKey: ["project-notes", "onboarding", "taxonomy"],
    enabled: open,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    queryFn: () => readTaxonomy({}),
  });
  const dashboard = dashboardQuery.data;
  const hasTasks = Boolean(dashboard && "boards" in dashboard && dashboard.boards?.some(board => board.items.some(item => item.kind === "task" && item.deletedAt === null)));
  const hasBoundPool = Boolean(taxonomyQuery.data?.pools.some(pool => pool.repoIds.length > 0));
  const steps: Array<{ title: string; body: string; actions: Array<{ label: string; primary?: boolean; onPress(): void }> }> = [
    {
      title: t("onboarding.step1Title"),
      body: t("onboarding.step1Body"),
      actions: [{ label: t("onboarding.step1Action"), onPress: () => onOpenSettings?.() }],
    },
    {
      title: t("onboarding.step2Title"),
      body: t("onboarding.step2Body"),
      actions: [
        { label: t("onboarding.step2Action"), onPress: () => onOpenSettings?.() },
        { label: t("onboarding.step2Later"), onPress: dismiss },
      ],
    },
    {
      title: t("onboarding.step3Title"),
      body: t("onboarding.step3Body"),
      actions: [{ label: t("onboarding.step3Action"), primary: true, onPress: () => { dismiss(); onNewTask?.(); } }],
    },
  ];
  return <Modal title={t("onboarding.title")} open={open} onOpenChange={value => { if (!value) dismiss(); }}>
    <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 19 }}>{t("onboarding.subtitle")}</Text>
      <View style={{ gap: space.xs }}>
        {steps.map((step, index) => <View key={step.title} style={{ flexDirection: "row", gap: space.sm, paddingVertical: space.xs, borderTopWidth: index === 0 ? 0 : hairline, borderTopColor: colors.border }}>
          <View style={{ width: 22, height: 22, borderRadius: radius.full, alignItems: "center", justifyContent: "center", backgroundColor: toneColor(theme, "accent", "soft") }}>
            <Text style={{ color: colors.accent, fontSize: fontSize.meta, fontWeight: "700" }}>{index + 1}</Text>
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{step.title}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{step.body}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2, marginTop: space.xs }}>
              {step.actions.map(action => <Button key={action.label} theme={theme} size="sm" variant={action.primary ? "primary" : "secondary"} label={action.label} onPress={action.onPress} />)}
            </View>
          </View>
        </View>)}
      </View>
      <ConfigChecklist theme={theme} {...(onOpenSettings ? { onOpenSettings } : {})} />
      {!hasTasks ? <View style={{ borderWidth: hairline, borderStyle: "dashed", borderColor: colors.border, borderRadius: radius.md, padding: space.md, gap: space.xs }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("onboarding.emptyBoardTitle")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("onboarding.emptyBoardBody")}</Text>
        <View style={{ flexDirection: "row", gap: space.xs, marginTop: space.xs }}>
          <Button theme={theme} size="sm" variant="primary" label={t("onboarding.step3Action")} onPress={() => { dismiss(); onNewTask?.(); }} />
        </View>
      </View> : null}
      {taxonomyQuery.data && !hasBoundPool ? <View style={{ borderWidth: hairline, borderStyle: "dashed", borderColor: colors.border, borderRadius: radius.md, padding: space.md, gap: space.xs }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{t("onboarding.emptyPoolTitle")}</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("onboarding.emptyPoolBody")}</Text>
        {onOpenSettings ? <View style={{ flexDirection: "row", gap: space.xs, marginTop: space.xs }}>
          <Button theme={theme} size="sm" label={t("onboarding.checkPoolsAction")} onPress={onOpenSettings} />
        </View> : null}
      </View> : null}
      <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap" }}>
        <Button theme={theme} label={t("onboarding.finish")} grow onPress={dismiss} />
        <Button theme={theme} label={t("onboarding.dismiss")} variant="ghost" onPress={dismiss} />
      </View>
    </Modal.Content>
  </Modal>;
}
