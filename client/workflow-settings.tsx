import { currentLanguage } from "../shared/i18n";
import { t } from "../shared/text";
import { launchOptionsRpc } from "../shared/launch";
import { diffWorkflowConfig, workflowsReadRpc, workflowsWriteRpc, type WorkflowConfig } from "../shared/workflows";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { Banner, Chip, Divider, Segmented, fontSize, hairline, radius, space } from "./kit";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error ?? "");

type WorkspaceChoice = "per-pool" | "per-repo" | "per-task";

/**
 * The lean act-once defaults: which Paseo Agent 配置 development and design start with, and how a task reuses a
 * Space. Every change saves immediately; the rest of the workflow configuration stays at its shipped defaults.
 */
export function WorkflowSettings({ theme }: { theme: PluginTheme }) {
  const read = useRpc(workflowsReadRpc);
  const write = useRpc(workflowsWriteRpc);
  const optionsRpc = useRpc(launchOptionsRpc);
  const toast = useToast();
  const queryClient = useQueryClient();
  const queryKey = ["project-notes", "workflows", currentLanguage()];
  const query = useQuery({ queryKey, queryFn: () => read({}), retry: false, refetchOnWindowFocus: false, staleTime: 30_000 });
  const options = useQuery({
    queryKey: ["project-notes", "launch-options", "workflow-settings", currentLanguage()],
    queryFn: () => optionsRpc({}), retry: false, refetchOnWindowFocus: false, staleTime: 5 * 60_000,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { colors } = theme;
  const config = query.data?.config;

  const persist = async (next: WorkflowConfig) => {
    const current = queryClient.getQueryData<NonNullable<typeof query.data>>(queryKey);
    if (!current || saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await write({ expectedRevision: current.revision, config: diffWorkflowConfig(current.defaults, next) });
      queryClient.setQueryData(queryKey, { ...result, issues: result.issues });
      toast.show(t("workflowSettings.saved"), { variant: "success" });
    } catch (failure) {
      setError(t("workflowSettings.saveFailed", { error: errorText(failure) }));
    } finally {
      setSaving(false);
    }
  };

  if (query.isPending && !config) return <View style={{ gap: space.xs }}>
    <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("workflowSettings.title")}</Text>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("workflowSettings.loading")}</Text>
  </View>;
  if (query.isError && !config) return <View style={{ gap: space.xs }}>
    <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("workflowSettings.title")}</Text>
    <Banner theme={theme} tone="danger" message={t("workflowSettings.loadFailed", { error: errorText(query.error) })}
      action={{ label: t("workflowSettings.reload"), onPress: () => void query.refetch() }} />
  </View>;
  if (!config) return null;

  const agents = options.data?.agents ?? [];
  const agentIds = new Set(agents.map(agent => agent.id));
  const rawDeveloper = config.roles.orchestrator ?? "auto";
  const developer = rawDeveloper === "auto" || !options.data || !agentIds.has(rawDeveloper) ? "auto" : rawDeveloper;
  const rawDesigner = config.roles.designer ?? "";
  const designer = !rawDesigner || rawDesigner === "auto" || rawDesigner === rawDeveloper || !options.data || !agentIds.has(rawDesigner)
    ? "same"
    : rawDesigner;

  const changeDeveloper = (value: string) => {
    const roles = { ...config.roles, orchestrator: value, ...(designer === "same" ? { designer: value } : {}) };
    void persist({ ...config, roles });
  };
  const changeDesigner = (value: string) => {
    const roles = { ...config.roles, designer: value === "same" ? developer : value };
    void persist({ ...config, roles });
  };

  const workspace: WorkspaceChoice = config.space.mode === "per-task" ? "per-task" : config.space.mode === "per-repo" ? "per-repo" : "per-pool";
  const changeWorkspace = (value: WorkspaceChoice) => {
    void persist({ ...config, space: { ...config.space, mode: value, isolation: value === "per-task" ? "worktree" : "local" } });
  };

  const card: object = { gap: space.md, padding: space.md, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 };
  const label = (text: string) => <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{text}</Text>;
  const hint = (text: string) => <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{text}</Text>;
  const agentChips = (current: string, select: (value: string) => void, extra: readonly { value: string; label: string }[] = []) =>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
      {[...extra, ...agents.map(agent => ({ value: agent.id, label: agent.name || agent.id }))].map(option =>
        <Chip key={option.value} theme={theme} label={option.label} selected={current === option.value} onPress={() => { if (!saving) select(option.value); }} />)}
    </View>;

  return <View style={{ gap: space.lg }}>
    <View style={{ gap: space.xs }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>{t("workflowSettings.title")}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("workflowSettings.description")}</Text>
    </View>
    {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
    <View style={card}>
      <View style={{ gap: space.xs }}>
        {label(t("workflowSettings.devAgent"))}
        {agentChips(developer, changeDeveloper, [{ value: "auto", label: t("workflowSettings.devAgentAuto") }])}
        {hint(t("workflowSettings.devAgentHint"))}
      </View>
      <Divider theme={theme} />
      <View style={{ gap: space.xs }}>
        {label(t("workflowSettings.designAgent"))}
        {agentChips(designer, changeDesigner, [{ value: "same", label: t("workflowSettings.designAgentSame") }])}
      </View>
      <Divider theme={theme} />
      <View style={{ gap: space.xs }}>
        {label(t("workflowSettings.workspaceMode"))}
        <Segmented theme={theme} value={workspace} accessibilityLabel={t("workflowSettings.workspaceMode")}
          options={[
            { value: "per-pool", label: t("workflowSettings.spaceModePerPool") },
            { value: "per-repo", label: t("workflowSettings.spaceModePerRepo") },
            { value: "per-task", label: t("workflowSettings.spaceModePerTask") },
          ]} onChange={value => { if (!saving) changeWorkspace(value); }} />
        {hint(t("workflowSettings.workspaceModeHint"))}
      </View>
    </View>
    {options.isError ? <Text style={{ color: colors.statusWarning, fontSize: fontSize.meta }}>{t("workflowSettings.agentsFailed", { error: errorText(options.error) })}</Text> : null}
  </View>;
}
