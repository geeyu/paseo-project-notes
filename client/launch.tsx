import { currentLanguage } from "../shared/i18n";
import { t } from "../shared/text";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal, copyText, ScrollView, useToast } from "@getpaseo/plugin/client/react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { INBOX_PROJECT_ID, type BoardItem } from "../shared/board";
import { launchOptionsRpc, launchRpc, launchStatusRpc, type LaunchInput, type LaunchOptions, type LaunchReceipt } from "../shared/launch";
import { spacePanelRpc } from "../shared/spaces";
import { stageRole, workflowsReadRpc } from "../shared/workflows";
import { fileReferences } from "../shared/files";
import { Banner, Button, Chip, Divider, aria, MetaLine, ProjectMark, SearchField, Segmented, Skeleton, Spacer, fontSize, hairline, radius, space, toneColor, type Tone } from "./kit";
import { FieldLabel, FormField, PickerButton } from "./ui";
import { useForeground } from "./visibility";
import { workflowHasDesignStage } from "./workflow-form";

type Form = { projectId: string; title: string; prompt: string; isolation: "local" | "worktree"; baseBranch: string; profileId: string | null; provider: string; model: string; modeId: string; thinkingOptionId: string; workflow: string };
type LaunchSession = { launchId: string; form: Form; input: LaunchInput | null; receipt: LaunchReceipt | null; error: string | null; initialized: boolean; autoOpened: boolean; options: LaunchOptions | null; optionsProjectId: string | null; catalogProjectId: string | null; sourceRevision: number; sourceTitle: string; sourceBody: string; emptyStatusCount: number };
const sessions = new Map<string, LaunchSession>();
let launchSequence = 0;
const stageRank: Record<LaunchReceipt["stage"] | "rejected", number> = { prepared: 0, creating_workspace: 1, workspace_ready: 2, queued: 3, creating_agent: 4, agent_ready: 5, sending: 6, rejected: 7, uncertain: 7, started: 8 };
const stageLabels = (): Record<LaunchReceipt["stage"] | "rejected", string> => ({ prepared: t("launchUi.prepared"), creating_workspace: t("launchUi.creatingWorkspace"), workspace_ready: t("launchUi.workspaceReady"), queued: t("launchUi.queued"), creating_agent: t("launchUi.creatingAgent"), agent_ready: t("launchUi.agentReady"), sending: t("launchUi.sending"), started: t("launchUi.started"), uncertain: t("launchUi.uncertain"), rejected: t("launchUi.rejected") });
/** Blue while it runs, green once started, amber when the outcome needs checking, red when rejected. */
const stageTones: Record<"running" | "started" | "uncertain" | "rejected", Tone> = { running: "info", started: "success", uncertain: "warning", rejected: "danger" };
const stageIcons = { started: "CircleCheck", uncertain: "TriangleAlert", rejected: "CircleX" } as const;
/** Worktree and project directory keep their colors wherever the choice shows. */
const isolationTones = { worktree: "teal", local: "indigo" } as const;
function newLaunchId() { return `launch-${Date.now().toString(36)}-${(++launchSequence).toString(36)}-${Math.random().toString(36).slice(2, 11)}`; }
/** The preset a launch starts with when the workflow's first role is not mapped: 实现 for tasks, else the first ready one. */
function defaultPresetId(options: LaunchOptions, kind: BoardItem["kind"]): string | null {
  const taskDefault = options.agents.find(agent => agent.id === "implementation" && agent.provider === "omp") ?? options.agents.find(agent => agent.provider === "omp");
  if (kind === "task" && taskDefault) return taskDefault.id;
  const ready = options.agents.find(agent => options.providers.some(provider => provider.id === agent.provider && provider.status === "ready" && provider.models.length > 0));
  return (ready ?? taskDefault ?? options.agents[0])?.id ?? null;
}
function message(error: unknown) { return error instanceof Error ? error.message : t("launchUi.requestFailed"); }
/** Provider ids and errors come from Paseo; known status words are plugin display text. */
function providerStatus(status: string): string {
  switch (status) {
    case "ready": return t("launchUi.providerReady");
    case "loading": return t("launchUi.providerLoading");
    case "error": return t("launchUi.providerError");
    case "unavailable": return t("launchUi.providerUnavailable");
    case "disabled": return t("launchUi.providerDisabled");
    default: return status;
  }
}
const canResetOptions = (receipt: LaunchReceipt | null) => Boolean(receipt?.stage === "rejected" && !receipt.workspaceId && !receipt.agentId);

function sessionFor(hostId: string, item: BoardItem, initialRepoId: string | null = null): LaunchSession {
  const key = `${hostId}:${item.projectId}:${item.id}`;
  const existing = sessions.get(key);
  if (existing) return existing;
  const session: LaunchSession = {
    launchId: newLaunchId(),
    form: { projectId: initialRepoId ?? item.repoId ?? (item.projectId === INBOX_PROJECT_ID ? "" : item.projectId), title: item.title, prompt: `${item.title}\n\n${item.body}`.trim(), isolation: "local", baseBranch: "", profileId: null, provider: "", model: "", modeId: "", thinkingOptionId: "", workflow: "" },
    input: null, receipt: null, error: null, initialized: false, autoOpened: false, options: null, optionsProjectId: null, catalogProjectId: null, sourceRevision: item.revision, sourceTitle: item.title, sourceBody: item.body, emptyStatusCount: 0,
  };
  sessions.set(key, session);
  return session;
}

function mergeReceipt(previous: LaunchReceipt | null, incoming: LaunchReceipt | null) {
  if (!incoming) return previous;
  if (previous && stageRank[previous.stage] > stageRank[incoming.stage]) return previous;
  return incoming;
}

function providerDefaults(provider: LaunchOptions["providers"][number] | undefined) {
  const model = provider?.models.find(value => value.isDefault) ?? provider?.models[0];
  return { provider: provider?.id ?? "", model: model?.id ?? "", modeId: provider?.defaultModeId ?? "", thinkingOptionId: model?.defaultThinkingOptionId ?? "" };
}

/** Fill an Agent 配置's missing pieces from the provider defaults; the profile keeps its own provider/model/mode. */
function profileDefaults(agent: LaunchOptions["agents"][number], providers: LaunchOptions["providers"]) {
  const provider = providers.find(value => value.id === agent.provider);
  const defaults = providerDefaults(provider);
  const model = agent.model ?? defaults.model;
  return {
    provider: agent.provider, model, modeId: agent.modeId ?? defaults.modeId,
    thinkingOptionId: agent.thinkingOptionId ?? provider?.models.find(value => value.id === model)?.defaultThinkingOptionId ?? "",
  };
}

type Theme = PluginSurfaceProps["theme"];
type Hover = { pressed: boolean; hovered?: boolean };

/** Labelled picker that expands inline (no nested modal): searchable past seven options. */
function Select({ theme, label, value, options, onChange, disabled, hint }: {
  theme: Theme; label: string; value: string;
  options: { id: string; label: string; detail?: string; leading?: ReactNode }[]; onChange: (id: string) => void; disabled?: boolean; hint?: string;
}) {
  const { colors } = theme;
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState("");
  const selected = options.find(option => option.id === value);
  const rows = options.filter(option => `${option.label} ${option.id} ${option.detail ?? ""}`.toLowerCase().includes(search.toLowerCase()));
  return <View style={{ gap: space.xs + 2 }}>
    <FieldLabel theme={theme}>{label}</FieldLabel>
    <PickerButton theme={theme} block leading={selected?.leading} label={selected?.label ?? (value || t("launchUi.choose"))} placeholder={!selected} expanded={expanded} disabled={disabled} accessibilityLabel={label} trailingIcon={expanded ? "ChevronUp" : "ChevronsUpDown"} onPress={() => setExpanded(!expanded)} />
    {hint ? <Hint theme={theme}>{hint}</Hint> : null}
    {expanded && !disabled ? <View style={{ borderWidth: hairline, borderColor: colors.border, borderRadius: radius.md, padding: space.xs, gap: space.xs }}>
      {options.length > 7 ? <SearchField theme={theme} value={search} onChangeText={setSearch} placeholder={t("launchUi.searchOptions")} accessibilityLabel={t("launchUi.searchLabel", { label })} /> : null}
      <View>{rows.slice(0, 60).map(option => <Pressable key={option.id} accessibilityRole="button" accessibilityLabel={option.label} accessibilityState={{ selected: option.id === value }} {...aria({ selected: option.id === value })} onPress={() => { onChange(option.id); setExpanded(false); setSearch(""); }}
        style={state => ({ minHeight: 40, paddingHorizontal: 10, paddingVertical: 6, borderRadius: radius.sm, flexDirection: "row", alignItems: "center", gap: space.sm, backgroundColor: option.id === value ? colors.surface2 : (state as Hover).hovered || (state as Hover).pressed ? colors.surface1 : "transparent" })}>
        {option.leading}
        <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body }}>{option.label}</Text>
          {option.detail ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{option.detail}</Text> : null}
        </View>
        {option.id === value ? <Icon name="Check" size={14} color={toneColor(theme, "accent")} /> : null}
      </Pressable>)}
      {rows.length === 0 ? <Hint theme={theme} padded>{t("launchUi.noOptions")}</Hint> : null}
      {rows.length > 60 ? <Hint theme={theme} padded>{t("launchUi.truncatedOptions")}</Hint> : null}</View>
    </View> : null}
  </View>;
}

function Hint({ theme, children, padded = false }: { theme: Theme; children: string; padded?: boolean }) {
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17, ...(padded ? { padding: 10 } : {}) }}>{children}</Text>;
}

const stageHints = (): Partial<Record<LaunchReceipt["stage"], string>> => ({ uncertain: t("launchUi.uncertainHint"), rejected: t("launchUi.rejectedHint"), started: t("launchUi.startedHint") });

export function LaunchDialog({ item, open, onOpenChange, theme, host, layout, navigation, repoIds, defaultRepoId, onOpenSettings }: PluginSurfaceProps & { item: BoardItem; open: boolean; onOpenChange: (open: boolean) => void; repoIds?: readonly string[]; defaultRepoId?: string | null; onOpenSettings?: () => void }) {
  const [session] = useState(() => sessionFor(host.id, item, defaultRepoId ?? null));
  const [launchId, setLaunchId] = useState(session.launchId);
  const [form, setForm] = useState<Form>(() => session.form);
  const [receipt, setReceipt] = useState<LaunchReceipt | null>(() => session.receipt);
  const [submitted, setSubmitted] = useState(Boolean(session.input));
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(session.error);
  const [notice, setNotice] = useState<string | null>(null);
  const mounted = useRef(true);
  const submitting = useRef(false);
  // A hand-picked agent wins for this launch; switching workflow re-applies the new first stage's role preset.
  const agentTouched = useRef(false);
  const optionsRpc = useRpc(launchOptionsRpc);
  const launch = useRpc(launchRpc);
  const getStatus = useRpc(launchStatusRpc);
  const workflowsRpc = useRpc(workflowsReadRpc);
  const spacePanel = useRpc(spacePanelRpc);
  const queryClient = useQueryClient();
  const foreground = useForeground();
  const toast = useToast();
  const statusKey = useMemo(() => ["project-notes", "launch-status", host.id, launchId], [host.id, launchId]);
  const optionsProjectId = form.projectId;
  const options = useQuery({ queryKey: ["project-notes", "launch-options", host.id, currentLanguage(), optionsProjectId], queryFn: () => optionsRpc(optionsProjectId ? { projectId: optionsProjectId } : {}), enabled: open && !submitted, retry: false, refetchOnWindowFocus: false,
    // The catalog changes when a provider starts or stops, not between two launches; a cached dialog opens at once.
    staleTime: 5 * 60_000, placeholderData: session.optionsProjectId === optionsProjectId ? session.options ?? undefined : undefined });
  const workflows = useQuery({ queryKey: ["project-notes", "workflows", currentLanguage()], queryFn: () => workflowsRpc({}), enabled: open && !submitted, retry: false, refetchOnWindowFocus: false, staleTime: 30_000 });
  const workflowConfig = workflows.data?.config ?? null;
  const workflowEntries = useMemo(() => workflowConfig ? Object.entries(workflowConfig.workflows.items) : [], [workflowConfig]);
  const selectedWorkflowId = form.workflow || workflowConfig?.workflows.default || workflowEntries[0]?.[0] || "";
  const selectedWorkflow = workflowConfig?.workflows.items[selectedWorkflowId];
  const spaceQuery = useQuery({
    queryKey: ["project-notes", "space-panel", "launch", currentLanguage()],
    queryFn: () => spacePanel({}), enabled: open && !submitted && Boolean(workflowConfig), retry: false, refetchOnWindowFocus: false, staleTime: 10_000,
  });
  useEffect(() => {
    if (!workflowConfig || session.input || form.workflow) return;
    const preferred = workflowConfig.workflows.default;
    const id = workflowConfig.workflows.items[preferred] ? preferred : Object.keys(workflowConfig.workflows.items)[0] ?? "";
    if (!id) return;
    session.form = { ...session.form, workflow: id };
    setForm(previous => previous.workflow ? previous : { ...previous, workflow: id });
  }, [workflowConfig, form.workflow, session]);
  const status = useQuery({ queryKey: statusKey, queryFn: async () => {
    const value = await getStatus({ launchId });
    // A previous receipt query may settle after an explicit new intent began.
    if (session.launchId !== launchId) return value;
    session.emptyStatusCount = value ? 0 : session.emptyStatusCount + 1;
    session.receipt = mergeReceipt(session.receipt, value);
    return session.receipt;
  }, enabled: submitted, retry: false, staleTime: 1000, refetchOnWindowFocus: false, refetchInterval: query => {
    const stage = query.state.data?.stage ?? session.receipt?.stage;
    if (!foreground || stage === "started" || stage === "uncertain" || stage === "rejected") return false;
    // No durable receipt can also mean a delayed request: retain its exact input and bound polling.
    return stage ? 2000 : session.emptyStatusCount >= 4 ? false : Math.min(2000 * 2 ** session.emptyStatusCount, 15000);
  }, refetchIntervalInBackground: false });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!options.data || session.input) return;
    session.options = options.data; session.optionsProjectId = optionsProjectId;
    if (session.initialized && session.catalogProjectId === optionsProjectId) return;
    const project = options.data.projects.find(value => value.id === optionsProjectId && value.id !== INBOX_PROJECT_ID && value.path.trim());
    const provider = project ? options.data.providers.find(value => value.status === "ready" && value.models.length > 0) ?? options.data.providers.find(value => value.models.length > 0) : undefined;
    const agents = options.data.agents;
    const agent = project ? agents.find(value => value.id === defaultPresetId(options.data, item.kind)) ?? agents[0] : undefined;
    const initial = { ...session.form, ...(agent ? profileDefaults(agent, options.data.providers) : providerDefaults(provider)), profileId: agent?.id ?? null, projectId: project?.id ?? "", isolation: project?.kind === "git" ? "worktree" as const : "local" as const };
    session.form = initial; session.initialized = true; session.catalogProjectId = optionsProjectId; agentTouched.current = false; setForm(initial);
  }, [options.data, optionsProjectId, session]);
  // The first stage's logical role preselects its Paseo Agent 配置 until the person picks another one by hand.
  useEffect(() => {
    if (!options.data || !workflowConfig || session.input || agentTouched.current) return;
    const stage = selectedWorkflow?.stages[0];
    const role = stage ? stageRole(stage) : undefined;
    const profileId = role ? workflowConfig.roles[role] : stage?.agent;
    if (!profileId) return;
    const agent = options.data.agents.find(value => value.id === profileId);
    if (!agent || (session.form.profileId === agent.id && session.form.provider === agent.provider)) return;
    const next = { ...session.form, ...profileDefaults(agent, options.data.providers), profileId: agent.id };
    session.form = next; setForm(next);
  }, [options.data, workflowConfig, selectedWorkflow, session]);
  const sourceChanged = session.sourceTitle !== item.title || session.sourceBody !== item.body;
  const loadSource = () => {
    if (session.input || submitting.current) return;
    session.sourceRevision = item.revision; session.sourceTitle = item.title; session.sourceBody = item.body;
    session.form = { ...session.form, title: item.title, prompt: `${item.title}\n\n${item.body}`.trim() };
    setForm(session.form);
  };
  useEffect(() => { if (status.data && status.data.launchId === session.launchId) { session.receipt = mergeReceipt(session.receipt, status.data); session.error = session.receipt?.error ?? null; setReceipt(session.receipt); setError(session.error); } }, [status.data, session]);
  const openResult = (current: LaunchReceipt, auto = false) => {
    try {
      // The launch ran on this dialog's host; say so explicitly (0.9 serverId) in case the selection moved.
      if (current.agentId && navigation?.openAgent) navigation.openAgent({ agentId: current.agentId, serverId: host.id });
      else if (current.workspaceId && navigation?.openWorkspace) navigation.openWorkspace({ workspaceId: current.workspaceId, serverId: host.id });
      else { setNotice(t("launchUi.navigationUnavailable")); return; }
      onOpenChange(false);
    } catch (failure) { setError(t("launchUi.openFailed", { error: message(failure) })); }
  };
  useEffect(() => {
    if (!open || !mounted.current || receipt?.stage !== "started" || session.autoOpened) return;
    session.autoOpened = true;
    openResult(receipt, true);
  }, [receipt, open, navigation, session]);
  const update = (patch: Partial<Form>) => {
    if (session.input || submitting.current) return;
    setError(null);
    setForm(previous => { const next = { ...previous, ...patch }; session.form = next; return next; });
  };
  const available = options.data ?? (session.optionsProjectId === optionsProjectId ? session.options : null);
  const allowedRepos = repoIds?.length ? new Set(repoIds) : null;
  const projects = available?.projects.filter(project => project.id !== INBOX_PROJECT_ID && project.path.trim() && (!allowedRepos || allowedRepos.has(project.id))) ?? [];
  const selectedProject = projects.find(project => project.id === form.projectId);
  const selectedProvider = available?.providers.find(provider => provider.id === form.provider);
  const selectedModel = selectedProvider?.models.find(model => model.id === form.model);
  const modeAvailable = !form.modeId || selectedProvider?.modes.some(mode => mode.id === form.modeId);
  const thinkingAvailable = !form.thinkingOptionId || selectedModel?.thinkingOptions.some(option => option.id === form.thinkingOptionId);
  const firstStage = selectedWorkflow?.stages[0];
  const agentRole = firstStage ? stageRole(firstStage) : undefined;
  const validationItems = useMemo(() => {
    const items = new Map<string, { reason: string; settings: boolean }>();
    for (const issue of workflows.data?.issues ?? []) {
      if (!selectedWorkflowId || !issue.path.startsWith(`workflows.items.${selectedWorkflowId}.`)) continue;
      if (["skill.missing", "skill.invalid", "template.empty", "template.invalid_variable", "stage.after_missing"].includes(issue.code)) items.set(`${issue.code}:${issue.path}`, { reason: issue.message, settings: true });
    }
    if (workflowConfig && selectedWorkflow && firstStage) {
      const role = stageRole(firstStage);
      if (role && !workflowConfig.roles[role]) items.set(`role.unmapped:${role}`, { reason: t("launchUi.checkRoleMissing", { role }), settings: true });
      if (!role && !firstStage.agent) items.set(`stage.agent_missing:${firstStage.id}`, { reason: t("launchUi.checkStageMissing", { stage: firstStage.id }), settings: true });
      const profileId = role ? workflowConfig.roles[role] : firstStage.agent;
      const agents = options.data?.agents ?? [];
      if (profileId && agents.length > 0 && !agents.some(agent => agent.id === profileId)) items.set(`profile.missing:${profileId}`, { reason: t("launchUi.checkProfileMissing", { profile: profileId }), settings: true });
    }
    if (options.data && (!selectedProject || !selectedProvider || !selectedModel || !modeAvailable || !thinkingAvailable || (selectedProvider && ["error", "unavailable", "disabled"].includes(selectedProvider.status)))) {
      items.set("provider.missing", { reason: t("launchUi.checkProviderMissing"), settings: false });
    }
    return [...items.entries()].map(([key, value]) => ({ key, ...value }));
  }, [workflows.data?.issues, selectedWorkflowId, workflowConfig, selectedWorkflow, firstStage, options.data, selectedProject, selectedProvider, selectedModel, modeAvailable, thinkingAvailable]);
  const canLaunch = Boolean(session.catalogProjectId === optionsProjectId && !options.isFetching && selectedProject && selectedProvider && selectedModel && modeAvailable && thinkingAvailable && form.title.trim() && form.prompt.trim() && !["error", "unavailable", "disabled"].includes(selectedProvider.status) && validationItems.length === 0);
  const submit = async () => {
    if (submitting.current || (!session.input && !canLaunch)) return;
    const stage = selectedWorkflow?.stages[0];
    const workflowMeta = workflowConfig && selectedWorkflow && stage ? { defId: selectedWorkflowId, workflowStage: stage.id, workflowVersion: workflowConfig.version, ...(stage.labels ? { labels: stage.labels } : {}) } : {};
    const input: LaunchInput = session.input ?? { launchId, sourceProjectId: item.projectId, itemId: item.id, projectId: form.projectId, title: form.title.trim(), prompt: form.prompt.trim(), isolation: form.isolation, ...(form.isolation === "worktree" && form.baseBranch.trim() ? { baseBranch: form.baseBranch.trim() } : {}), profileId: form.profileId, provider: form.provider, model: form.model, modeId: form.modeId || null, thinkingOptionId: form.thinkingOptionId || null, ...workflowMeta };
    // A retry replays the sealed input, even if the first response was lost after acceptance.
    session.input = input; session.emptyStatusCount = 0; session.error = null;
    submitting.current = true; setSubmitted(true); setLaunching(true); setError(null);
    try {
      const result = await launch(input);
      // Task cards and the note's detail show the new launch.
      void queryClient.invalidateQueries({ queryKey: ["project-notes", "launches", host.id] });
      session.receipt = mergeReceipt(session.receipt, result); session.error = result.error;
      queryClient.setQueryData(statusKey, session.receipt);
      if (mounted.current) { setReceipt(session.receipt); setError(result.error); }
    } catch (failure) {
      session.error = message(failure);
      if (mounted.current) setError(session.error);
    } finally { submitting.current = false; if (mounted.current) { setLaunching(false); void status.refetch(); } }
  };
  const copy = async (value: string) => { try { await copyText(value); toast.show(t("launchUi.copied"), { variant: "success" }); } catch (failure) { setError(t("launchUi.copyFailed", { error: message(failure) })); } };
  const phase = receipt?.stage;
  const retryable = submitted && !launching && !submitting.current && (!receipt || Boolean(error)) && phase !== "started" && phase !== "uncertain" && phase !== "rejected";
  const missingReceipt = submitted && !receipt && !launching && status.isSuccess;
  const terminal = phase === "started" || phase === "uncertain" || phase === "rejected";
  const canChangeOptions = canResetOptions(receipt);
  // A receipt's error shows inside the tinted status panel; the banner is for local failures (copy, open, network).
  const receiptError = receipt?.error ?? null, localError = error && error !== receiptError ? error : null;
  const stageTone = missingReceipt ? "warning" : stageTones[phase === "started" || phase === "uncertain" || phase === "rejected" ? phase : "running"];
  // Stages fill the bar step by step; any outcome fills it in the outcome's color.
  const progress = terminal ? 1 : phase ? (stageRank[phase] + 1) / (stageRank.started + 1) : 0.06;
  const resetIntent = () => {
    const current = session.receipt;
    if (launching || submitting.current || !current || (current.stage !== "started" && !canResetOptions(current))) return;
    session.launchId = newLaunchId(); session.input = null; session.receipt = null; session.error = null; session.autoOpened = false; session.emptyStatusCount = 0;
    setLaunchId(session.launchId); setReceipt(null); setSubmitted(false); setLaunching(false); setError(null); setNotice(t("launchUi.canEditOptions"));
  };

  const worktree = form.isolation === "worktree";
  const openable = Boolean((receipt?.agentId && navigation?.openAgent) || (receipt?.workspaceId && navigation?.openWorkspace));
  const identifiers = [receipt?.workspaceId ? t("launchUi.workspaceId", { id: receipt.workspaceId }) : "", receipt?.agentId ? t("launchUi.agentId", { id: receipt.agentId }) : "", t("launchUi.launchId", { id: session.launchId })].filter(Boolean);
  // One preset per Paseo Agent 配置 (实现 / 审查 …): name plus its provider, model, mode and thinking level.
  const presets = useMemo(() => {
    const agents = available?.agents ?? [], providers = available?.providers ?? [];
    if (agents.length) return agents.map(agent => {
      const defaults = profileDefaults(agent, providers), provider = providers.find(value => value.id === agent.provider);
      const model = provider?.models.find(value => value.id === defaults.model);
      const detail = [provider?.label ?? agent.provider, model?.label ?? defaults.model,
        provider?.modes.find(value => value.id === defaults.modeId)?.label,
        model?.thinkingOptions.find(value => value.id === defaults.thinkingOptionId)?.label,
        provider && provider.status !== "ready" ? providerStatus(provider.status) : null].filter(Boolean).join(t("launchUi.summarySeparator"));
      return { id: agent.id, label: agent.name, detail, profileId: agent.id, defaults };
    });
    // No configured Agent: fall back to one provider-default preset each, so a first launch is still possible.
    return providers.filter(provider => provider.models.length > 0).map(provider => {
      const defaults = providerDefaults(provider), model = provider.models.find(value => value.id === defaults.model);
      const detail = [provider.status === "ready" ? null : providerStatus(provider.status), provider.error, model?.label,
        provider.modes.find(value => value.id === defaults.modeId)?.label,
        model?.thinkingOptions.find(value => value.id === defaults.thinkingOptionId)?.label].filter(Boolean).join(t("launchUi.summarySeparator"));
      return { id: provider.id, label: provider.label, detail, profileId: null, defaults };
    });
  }, [available]);
  const preset = presets.find(value => value.id === (form.profileId ?? form.provider));
  const agentSummary = preset ? [preset.label, preset.detail].filter(Boolean).join(t("launchUi.summarySeparator")) : "";
  const isolationLabel = form.isolation === "worktree" ? t("launchUi.worktree") : t("launchUi.local");
  const pageTitle = form.title.trim() || item.title;
  const spaceTarget = useMemo(() => {
    if (!workflowConfig) return null;
    const mode = workflowConfig.space.mode;
    if (mode === "per-task") return { kind: "per-task" as const, label: t("launchUi.spacePerTask", { isolation: isolationLabel, title: pageTitle }), hint: t("launchUi.spaceTargetNewHint"), existing: null };
    const key = mode === "per-pool" ? `pool:${item.poolId ?? item.projectId}` : `repo:${item.repoId ?? form.projectId}`;
    const existing = spaceQuery.data?.spaces.find(space => space.entry.key === key) ?? null;
    if (existing) {
      const name = existing.entry.title || existing.entry.workspaceId;
      const limit = workflowConfig.space.concurrent;
      const willQueue = existing.running >= limit;
      return { kind: "reuse" as const, name, label: t("launchUi.spaceReuse", { name, title: pageTitle }), hint: t("launchUi.spaceTargetExistingHint", { name }), existing, limit, running: existing.running, queued: existing.queued, willQueue, queuedPosition: existing.queued + 1 };
    }
    return { kind: "new" as const, label: t("launchUi.spaceNew", { isolation: isolationLabel, title: pageTitle }), hint: t("launchUi.spaceTargetNewHint"), existing: null };
  }, [workflowConfig, spaceQuery.data, item.poolId, item.projectId, item.repoId, form.projectId, isolationLabel, pageTitle]);
  const previewStages = selectedWorkflow?.stages ?? [];
  const stageTrigger = (after: string | undefined, index: number) => after === "user" ? t("launchUi.triggerUser") : after ? t("launchUi.triggerAfter", { stage: after }) : index === 0 ? t("launchUi.triggerInitial") : t("launchUi.triggerUser");
  const summarySpace = spaceTarget ? (spaceTarget.kind === "reuse" ? t("launchUi.summarySpaceReuse", { name: spaceTarget.name }) : spaceTarget.kind === "per-task" ? t("launchUi.summarySpacePerTask") : t("launchUi.summarySpaceNew")) : "";
  const actions = <View style={{ gap: space.sm }}>
    {!submitted ? <View style={{ gap: 2 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("launchUi.summaryLine", { space: summarySpace })}</Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("launchUi.summaryIdempotent")}</Text>
    </View> : null}
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
      <Button theme={theme} label={t("launchUi.copyTask")} icon="Copy" variant="ghost" size="sm" onPress={() => void copy(form.prompt)} />
      <Spacer />
      <Button theme={theme} label={submitted ? t("launchUi.close") : t("launchUi.cancel")} onPress={() => onOpenChange(false)} />
      {!submitted ? <Button theme={theme} label={t("launchUi.createAndStart")} icon="Play" variant="primary" busy={launching} disabled={!canLaunch || launching || options.isPending} onPress={() => void submit()} /> : null}
    </View>
  </View>;
  return <Modal title={`${t("launchUi.title")}${item.title ? ` · ${item.title}` : ""}`} open={open} onOpenChange={onOpenChange}>
    {/* A bounded body: the form scrolls, the primary action stays reachable on a desktop panel. */}
    <Modal.Content scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
      <View style={{ flex: 1, minHeight: 0 }}>
        <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ flexGrow: 1, padding: space.xl, gap: space.lg }}>
          <Hint theme={theme}>{t("launchUi.description", { host: host.label })}</Hint>
          {options.isPending && !submitted ? <Skeleton theme={theme} rows={3} /> : null}
          {options.isError && !submitted ? <Banner theme={theme} tone="danger" message={message(options.error)} action={{ label: t("launchUi.reload"), onPress: () => void options.refetch() }} /> : null}
          {submitted ? <View style={{ gap: space.xs }}>
            <Text numberOfLines={2} style={{ color: theme.colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{form.title}</Text>
            <MetaLine theme={theme} numberOfLines={2} parts={[selectedProject?.name ?? form.projectId, worktree ? t("launchUi.worktree") : t("launchUi.local"), selectedWorkflow?.name, agentSummary]} />
          </View> : null}
          {sourceChanged && !submitted ? <Banner theme={theme} tone="warning" message={t("launchUi.sourceChanged")} action={{ label: t("launchUi.loadLatest"), onPress: loadSource }} /> : null}
          {options.data && !submitted ? <>
            {workflowConfig && workflowEntries.length ? <View style={{ gap: space.xs + 2 }}>
              <Select theme={theme} label={t("launchUi.workflow")} value={selectedWorkflowId} options={workflowEntries.map(([id, workflow]) => ({ id, label: workflow.name || id, detail: workflow.stages.map(stage => stage.id).join(" → ") }))} onChange={workflow => { agentTouched.current = false; update({ workflow }); }} hint={t("launchUi.workflowHint")} />
              {selectedWorkflow ? <View style={{ gap: space.xs }}>
                <FieldLabel theme={theme}>{t("launchUi.stagePreview")}</FieldLabel>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                  {previewStages.map((stage, index) => {
                    const role = stageRole(stage);
                    const mapped = role ? workflowConfig.roles[role] ?? role : stage.agent;
                    const roleText = mapped ? t("launchUi.stageRole", { stage: stage.id, role: mapped }) : t("launchUi.stageNoRole", { stage: stage.id });
                    const skills = stage.skills ?? workflowConfig.skills.default;
                    const parts = [roleText, t("launchUi.stageSkills", { skills: skills.length ? skills.join(t("launchUi.listSeparator")) : t("launchUi.stageNone") }),
                      t("launchUi.stageTemplate", { template: stage.template ? t("launchUi.stageTemplateCustom") : t("launchUi.stageTemplateTask") }), stageTrigger(stage.after, index)];
                    return <Chip key={stage.id} theme={theme} label={parts.join(t("launchUi.summarySeparator"))} />;
                  })}
                </View>
                {workflowHasDesignStage(selectedWorkflow) ? <Hint theme={theme}>{t("launchUi.designFirst")}</Hint> : null}
              </View> : null}
            </View> : null}
            {spaceTarget ? <View style={{ gap: space.xs }}>
              <FieldLabel theme={theme}>{t("launchUi.spaceTarget")}</FieldLabel>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
                <Chip theme={theme} tone={spaceTarget.kind === "reuse" ? "success" : "info"} label={spaceTarget.label} selected />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta }}>{isolationLabel} · {t("launchUi.limitLabel", { limit: workflowConfig!.space.concurrent })}</Text>
              </View>
              <Hint theme={theme}>{spaceTarget.hint}</Hint>
              {workflowConfig!.space.concurrent > 1 ? <Hint theme={theme}>{t("launchUi.concurrentRisk")}</Hint> : null}
              {spaceTarget.kind === "reuse" && spaceTarget.willQueue ? <Banner theme={theme} tone="warning" message={t("launchUi.queueWarning", { running: spaceTarget.running, limit: spaceTarget.limit, position: spaceTarget.queuedPosition })} /> : null}
            </View> : null}
            {agentRole ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
              <FieldLabel theme={theme}>{t("launchUi.agent")}</FieldLabel>
              <Chip theme={theme} label={t("launchUi.roleChip", { role: agentRole })} selected />
            </View> : <FieldLabel theme={theme}>{t("launchUi.agent")}</FieldLabel>}
            <Select theme={theme} label={t("launchUi.agent")} value={form.profileId ?? form.provider} options={presets.map(value => ({ id: value.id, label: value.label, detail: value.detail }))} onChange={id => { const next = presets.find(value => value.id === id); if (next) { agentTouched.current = true; update({ ...next.defaults, profileId: next.profileId }); } }} hint={agentRole ? t("launchUi.roleAgentHint", { role: agentRole }) : t("launchUi.agentHint")} />
            <Divider theme={theme} />
            <Select theme={theme} label={t("launchUi.targetProject")} value={form.projectId} options={projects.map(project => ({ id: project.id, label: project.name, detail: project.path, leading: <ProjectMark theme={theme} name={project.name} /> }))} onChange={projectId => { const project = projects.find(value => value.id === projectId); agentTouched.current = false; update({ projectId, isolation: project?.kind === "git" ? "worktree" : "local", baseBranch: "", profileId: null, provider: "", model: "", modeId: "", thinkingOptionId: "" }); }} hint={!form.projectId ? t("launchUi.inboxHint") : undefined} />
            <FormField theme={theme} label={t("launchUi.workspaceTitle")} value={form.title} onChangeText={title => update({ title })} maxLength={160} />
            <View style={{ gap: space.xs + 2 }}>
              <FieldLabel theme={theme}>{t("launchUi.workspace")}</FieldLabel>
              {selectedProject && selectedProject.kind !== "git" ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: 28 }}>
                <Icon name="Folder" size={14} color={toneColor(theme, isolationTones.local, "mark")} />
                <Text style={{ color: theme.colors.foreground, fontSize: fontSize.body }}>{t("launchUi.local")}<Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta }}>{t("launchUi.nonGit")}</Text></Text>
              </View>
                : <Segmented theme={theme} value={form.isolation} accessibilityLabel={t("launchUi.workspace")} onChange={isolation => update({ isolation })}
                  options={[{ value: "worktree", label: t("launchUi.worktree"), icon: "GitBranch", tone: isolationTones.worktree }, { value: "local", label: t("launchUi.local"), icon: "Folder", tone: isolationTones.local }]} />}
              <Hint theme={theme}>{worktree ? t("launchUi.worktreeHint") : t("launchUi.localHint")}</Hint>
            </View>
            {worktree ? <FormField theme={theme} label={t("launchUi.baseBranch")} value={form.baseBranch} onChangeText={baseBranch => update({ baseBranch })} maxLength={200} placeholder={t("launchUi.basePlaceholder")} /> : null}
            <FormField theme={theme} label={t("launchUi.initialTask")} value={form.prompt} onChangeText={prompt => update({ prompt })} maxLength={32500} multiline minHeight={layout.compact ? 140 : 160} maxHeight={300} />
            {fileReferences(item.body).length ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
              <Icon name="Paperclip" size={13} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta }}>{t("launchUi.filesAttached", { count: fileReferences(item.body).length })}</Text>
            </View> : null}
            {selectedProvider?.error ? <Banner theme={theme} tone="danger" message={selectedProvider.error} /> : null}
            <View style={{ gap: space.xs }}>
              <FieldLabel theme={theme}>{t("launchUi.checklistTitle")}</FieldLabel>
              {validationItems.length === 0 ? <Text style={{ color: toneColor(theme, "success", "text"), fontSize: fontSize.small }}>{t("launchUi.checklistOk")}</Text> : validationItems.map(item => <View key={item.key} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.xs, paddingHorizontal: space.sm, borderRadius: radius.sm, borderWidth: hairline, borderColor: toneColor(theme, "warning", "line"), backgroundColor: toneColor(theme, "warning", "soft") }}>
                <Text style={{ flex: 1, minWidth: 0, color: theme.colors.foreground, fontSize: fontSize.meta, lineHeight: 17 }}>{item.reason}</Text>
                {item.settings ? <Button theme={theme} label={t("launchUi.goSettings")} size="sm" variant="ghost" onPress={() => { if (onOpenSettings) onOpenSettings(); else setNotice(t("launchUi.openSettingsHint")); }} /> : null}
              </View>)}
            </View>
          </> : null}
          {submitted ? <View style={{ gap: space.md, padding: space.lg, borderRadius: radius.md, borderWidth: hairline, borderColor: toneColor(theme, stageTone, "line"), backgroundColor: toneColor(theme, stageTone, "soft") }}>
            <View style={{ gap: space.sm }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                {phase === "started" || phase === "uncertain" || phase === "rejected" ? <Icon name={stageIcons[phase]} size={16} color={toneColor(theme, stageTone, "mark")} /> : <ActivityIndicator size="small" color={toneColor(theme, stageTone, "mark")} />}
                <Text style={{ flex: 1, color: theme.colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{receipt ? stageLabels()[receipt.stage] : missingReceipt ? t("launchUi.missingReceipt") : t("launchUi.waitingReceipt")}</Text>
              </View>
              <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ height: 4, borderRadius: 2, overflow: "hidden", backgroundColor: toneColor(theme, stageTone, "soft") }}>
                <View style={{ width: `${Math.round(progress * 100)}%`, height: 4, borderRadius: 2, backgroundColor: toneColor(theme, stageTone, "mark") }} />
              </View>
            </View>
            {/* The server's message already says what to do next, so it replaces the stage hint. */}
            {receiptError ? <Text selectable style={{ color: theme.colors.foreground, fontSize: fontSize.small, lineHeight: 19 }}>{receiptError}</Text>
              : <Hint theme={theme}>{missingReceipt ? t("launchUi.missingReceiptHint") : (phase && stageHints()[phase]) ?? t("launchUi.checkingStatus")}</Hint>}
            {phase === "uncertain" && !receipt?.workspaceId && !receipt?.agentId ? <Hint theme={theme}>{t("launchUi.missingIds")}</Hint> : null}
            <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{identifiers.join("\n")}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              {openable ? <Button theme={theme} label={receipt?.agentId && navigation?.openAgent ? t("launchUi.openSession") : t("launchUi.openWorkspace")} icon="ArrowUpRight" size="sm" variant={terminal ? "primary" : "secondary"} onPress={() => receipt && openResult(receipt)} /> : null}
              {retryable ? <Button theme={theme} label={t("launchUi.retryRequest")} icon="RefreshCw" size="sm" variant="primary" onPress={() => void submit()} /> : null}
              <Button theme={theme} label={status.isFetching ? t("launchUi.querying") : t("launchUi.queryStatus")} icon="RefreshCw" size="sm" disabled={status.isFetching} onPress={() => void status.refetch()} />
              <Button theme={theme} label={t("launchUi.copyIds")} icon="Copy" size="sm" variant="ghost" onPress={() => void copy(identifiers.map(line => line.replace(" ", ": ")).join("\n"))} />
              {canChangeOptions ? <Button theme={theme} label={t("launchUi.editAndRetry")} icon="Pencil" size="sm" disabled={launching} onPress={resetIntent} />
                : phase === "started" ? <Button theme={theme} label={t("launchUi.newTask")} icon="Plus" size="sm" disabled={launching} onPress={resetIntent} /> : null}
            </View>
            <Hint theme={theme}>{t("launchUi.reloadWarning")}</Hint>
          </View> : null}
          {localError ? <Banner theme={theme} tone="danger" message={localError} /> : null}
          {status.isError ? <Banner theme={theme} tone="danger" message={t("launchUi.statusFailed", { error: message(status.error) })} /> : null}
          {notice ? <Hint theme={theme}>{notice}</Hint> : null}
        </ScrollView>
        <View style={{ paddingHorizontal: space.xl, paddingVertical: space.md, borderTopWidth: hairline, borderTopColor: theme.colors.border, backgroundColor: theme.colors.surface0 }}>{actions}</View>
      </View>
    </Modal.Content>
  </Modal>;
}
