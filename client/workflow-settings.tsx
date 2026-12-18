import { currentLanguage } from "../shared/i18n";
import { t } from "../shared/text";
import { launchOptionsRpc } from "../shared/launch";
import {
  TEMPLATE_VARIABLES, templateVariables, workflowsReadRpc, workflowsWriteRpc,
  type WorkflowConfig, type WorkflowIssue, type WorkflowStage, type WorkflowTemplateKey,
} from "../shared/workflows";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, copyText, useToast } from "@getpaseo/plugin/client/react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { ActionMenu, Badge, Banner, Button, Chip, Divider, IconButton, Segmented, Tabs, fontSize, hairline, radius, space, toneColor, type MenuAction } from "./kit";
import { FormField } from "./ui";
import {
  addRole, addStage, addWorkflow, deleteStage, deleteWorkflow, exportConfig, groupIssues, issueLevel, issueLevelLabel, issueTab, issueTabLabel,
  knownRoles, labelsToText, linesToText, listToText, mergeIssues, parseImportedConfig, renameStage, renameWorkflow, roleLabel,
  setDefaultWorkflow, setRole, stageRoleKey, textToLabels, textToLines, textToList, updateSpace, updateStage, validateDraft,
  type WorkflowTab,
} from "./workflow-form";

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error ?? "");

/** Keeps raw typing (trailing separators, partial lines) while committing a parsed value; resyncs on external rewrites. */
function useParsedField(external: string, parse: (text: string) => string) {
  const [text, setText] = useState(external);
  const emitted = useRef(external);
  useEffect(() => {
    if (external === emitted.current) return;
    emitted.current = external;
    setText(external);
  }, [external]);
  const onType = (next: string) => {
    setText(next);
    const normalized = parse(next);
    emitted.current = normalized;
    return normalized;
  };
  return { text, onType };
}

function LabelsField({ theme, value, onChange }: { theme: PluginTheme; value: Record<string, string> | undefined; onChange: (value: Record<string, string> | undefined) => void }) {
  const field = useParsedField(labelsToText(value), next => labelsToText(textToLabels(next)));
  return <FormField theme={theme} label={t("workflowSettings.workflowsStageLabels")} value={field.text} placeholder={t("workflowSettings.workflowsStageLabelsPlaceholder")} multiline minHeight={64}
    onChangeText={next => onChange(textToLabels(field.onType(next)))} />;
}

function TextListField({ theme, label, value, onChange, hint, placeholder, minHeight }: {
  theme: PluginTheme; label: string; value: readonly string[]; onChange: (value: string[]) => void; hint?: string; placeholder?: string; minHeight?: number;
}) {
  const field = useParsedField(listToText(value), text => listToText(textToList(text)));
  return <FormField theme={theme} label={label} value={field.text} placeholder={placeholder} minHeight={minHeight} footer={hint ? { text: hint } : null}
    onChangeText={next => onChange(textToList(field.onType(next)))} />;
}

function LinesField({ theme, label, value, onChange, hint }: { theme: PluginTheme; label: string; value: readonly string[]; onChange: (value: string[]) => void; hint?: string }) {
  const field = useParsedField(linesToText(value), text => linesToText(textToLines(text)));
  return <FormField theme={theme} label={label} value={field.text} multiline minHeight={84} footer={hint ? { text: hint } : null}
    onChangeText={next => onChange(textToLines(field.onType(next)))} />;
}

export function WorkflowSettings({ theme }: { theme: PluginTheme }) {
  const read = useRpc(workflowsReadRpc);
  const write = useRpc(workflowsWriteRpc);
  const optionsRpc = useRpc(launchOptionsRpc);
  const toast = useToast();
  const query = useQuery({
    queryKey: ["project-notes", "workflows", currentLanguage()],
    queryFn: () => read({}), retry: false, refetchOnWindowFocus: false, staleTime: 30_000,
  });
  const options = useQuery({
    queryKey: ["project-notes", "launch-options", "workflow-settings", currentLanguage()],
    queryFn: () => optionsRpc({}), retry: false, refetchOnWindowFocus: false, staleTime: 5 * 60_000,
  });
  const [draft, setDraft] = useState<WorkflowConfig | null>(null);
  const [revision, setRevision] = useState(0);
  const [baseline, setBaseline] = useState<WorkflowConfig | null>(null);
  const [defaults, setDefaults] = useState<WorkflowConfig | null>(null);
  const [serverIssues, setServerIssues] = useState<WorkflowIssue[]>([]);
  const [tab, setTab] = useState<WorkflowTab>("space");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [modal, setModal] = useState<"import" | "export" | null>(null);
  const [importText, setImportText] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [newRoleName, setNewRoleName] = useState("");
  const [addingRole, setAddingRole] = useState(false);
  const [pendingConcurrent, setPendingConcurrent] = useState<number | null>(null);
  const [selectedWorkflow, setSelectedWorkflow] = useState<string | null>(null);
  const [openStage, setOpenStage] = useState<string | null>(null);
  const [openAdvanced, setOpenAdvanced] = useState<string | null>(null);
  const [openTemplate, setOpenTemplate] = useState<WorkflowTemplateKey | null>(null);

  useEffect(() => {
    if (!query.data) return;
    setDraft(query.data.config);
    setBaseline(query.data.config);
    setRevision(query.data.revision);
    setDefaults(query.data.defaults);
    setServerIssues(query.data.issues);
  }, [query.data]);

  const agents = options.data?.agents ?? [];
  const profileIds = useMemo(() => agents.map(agent => agent.id), [agents]);
  const localIssues = useMemo(() => draft ? validateDraft(draft, options.data ? profileIds : undefined) : [], [draft, options.data, profileIds]);
  const issues = useMemo(() => mergeIssues(localIssues, serverIssues), [localIssues, serverIssues]);

  const change = (next: WorkflowConfig) => { setDraft(next); setError(null); setNotice(null); };

  const save = async () => {
    if (!draft || saving) return;
    setSaving(true); setError(null); setNotice(null);
    try {
      const result = await write({ expectedRevision: revision, config: draft });
      setDraft(result.config); setBaseline(result.config); setRevision(result.revision); setDefaults(result.defaults); setServerIssues(result.issues);
      setNotice(t("workflowSettings.saved"));
      toast.show(t("workflowSettings.saved"), { variant: "success" });
    } catch (failure) {
      setError(t("workflowSettings.saveFailed", { error: errorText(failure) }));
    } finally { setSaving(false); }
  };

  const restoreDefaults = () => {
    if (!defaults) return;
    setRestoreOpen(false);
    setDraft(defaults);
    setError(null);
    setNotice(t("workflowSettings.restoredNotice"));
  };

  const openImport = () => { setImportText(""); setImportError(null); setModal("import"); };
  const applyImport = () => {
    const parsed = parseImportedConfig(importText);
    if (!parsed.ok) { setImportError(t("workflowSettings.importInvalid", { error: parsed.error })); return; }
    change(parsed.config);
    setNotice(t("workflowSettings.importApplied"));
    setImportError(null);
    setModal(null);
  };
  const copyExport = async () => {
    try { await copyText(exportConfig(draft!)); toast.show(t("workflowSettings.copied"), { variant: "success" }); }
    catch (failure) { toast.error(t("workflowSettings.copyFailed", { error: errorText(failure) })); }
  };

  if (query.isPending && !draft) return <View style={{ gap: space.sm }}>
    <Text style={{ color: theme.colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("workflowSettings.title")}</Text>
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.small }}>{t("workflowSettings.loading")}</Text>
  </View>;
  if (query.isError && !draft) return <View style={{ gap: space.sm }}>
    <Text style={{ color: theme.colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{t("workflowSettings.title")}</Text>
    <Banner theme={theme} tone="danger" message={t("workflowSettings.loadFailed", { error: errorText(query.error) })} action={{ label: t("workflowSettings.reload"), onPress: () => void query.refetch() }} />
  </View>;
  if (!draft) return null;

  const { colors } = theme;
  const card: object = { gap: space.md, padding: space.md, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 };
  const groupTitle = (text: string) => <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "600" }}>{text}</Text>;
  const fieldLabel = (text: string) => <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{text}</Text>;
  const hint = (text: string) => <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{text}</Text>;

  const tabs = [
    { value: "space" as const, label: t("workflowSettings.tabsSpace") },
    { value: "roles" as const, label: t("workflowSettings.tabsRoles") },
    { value: "workflows" as const, label: t("workflowSettings.tabsWorkflows") },
    { value: "templates" as const, label: t("workflowSettings.tabsTemplates") },
  ];
  const chooseConcurrent = (count: number) => {
    if (count === draft.space.concurrent) return;
    if (count > 1 && draft.space.concurrent <= 1) { setPendingConcurrent(count); return; }
    change(updateSpace(draft, { concurrent: count }));
  };
  const templateKeys: { key: WorkflowTemplateKey; label: string }[] = [
    { key: "task", label: t("workflowSettings.templatesTask") },
    { key: "parent", label: t("workflowSettings.templatesParent") },
    { key: "syncNote", label: t("workflowSettings.templatesSyncNote") },
    { key: "analyze", label: t("workflowSettings.templatesAnalyze") },
  ];
  const workflowEntries = Object.entries(draft.workflows.items);
  const groupedIssues = groupIssues(issues);
  const activeWorkflowId = selectedWorkflow && draft.workflows.items[selectedWorkflow] ? selectedWorkflow
    : draft.workflows.default && draft.workflows.items[draft.workflows.default] ? draft.workflows.default : workflowEntries[0]?.[0] ?? null;
  const activeWorkflow = activeWorkflowId ? draft.workflows.items[activeWorkflowId] : null;

  const spaceTab = <View style={{ gap: space.md }}>
    <View style={card}>
      {groupTitle(t("workflowSettings.spaceModeLabel"))}
      <View style={{ gap: space.xs }}>
        <Segmented theme={theme} value={draft.space.mode} accessibilityLabel={t("workflowSettings.spaceModeLabel")}
          options={[
            { value: "per-pool", label: t("workflowSettings.spaceModePerPool") },
            { value: "per-repo", label: t("workflowSettings.spaceModePerRepo") },
            { value: "per-task", label: t("workflowSettings.spaceModePerTask") },
          ]} onChange={mode => change(updateSpace(draft, { mode }))} />
        {hint(t("workflowSettings.spaceModeHint"))}
      </View>
      <Divider theme={theme} />
      <View style={{ gap: space.xs }}>
        {fieldLabel(t("workflowSettings.spaceIsolationLabel"))}
        <Segmented theme={theme} value={draft.space.isolation} accessibilityLabel={t("workflowSettings.spaceIsolationLabel")}
          options={[
            { value: "local", label: t("workflowSettings.spaceIsolationLocal") },
            { value: "worktree", label: t("workflowSettings.spaceIsolationWorktree") },
          ]} onChange={isolation => change(updateSpace(draft, { isolation }))} />
        {hint(t("workflowSettings.spaceIsolationHint"))}
      </View>
    </View>
    <View style={card}>
      <View style={{ gap: space.xs }}>
        {fieldLabel(t("workflowSettings.spaceConcurrentLabel"))}
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs + 2 }}>
          {[1, 2, 3, 4, 5, 6, 7, 8].map(count => <Chip key={count} theme={theme} label={`${count}`} selected={draft.space.concurrent === count}
            onPress={() => chooseConcurrent(count)} />)}
          {hint(t("workflowSettings.spaceConcurrentHint"))}
        </View>
        {draft.space.concurrent > 1 ? <Banner theme={theme} tone="warning" message={t("workflowSettings.spaceConcurrentRisk")} /> : null}
      </View>
      <Divider theme={theme} />
      <FormField theme={theme} label={t("workflowSettings.spaceTitleLabel")} value={draft.space.title}
        footer={{ text: t("workflowSettings.spaceTitleHint", { vars: TEMPLATE_VARIABLES.spaceTitle.join(", ") }) }}
        onChangeText={title => change(updateSpace(draft, { title }))} />
    </View>
  </View>;

  const rolesTab = <View style={{ gap: space.sm }}>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 18 }}>{t("workflowSettings.rolesHint")}</Text>
    {options.isError ? <Banner theme={theme} tone="warning" message={t("workflowSettings.rolesAgentsFailed", { error: errorText(options.error) })} /> : null}
    {knownRoles(draft).map(role => {
      const current = draft.roles[role] ?? "";
      return <View key={role} style={{ gap: space.xs, padding: space.md, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{roleLabel(role)}</Text>
          {!current ? <Badge theme={theme} label={t("workflowSettings.rolesUnmapped")} tone="warning" />
            : profileIds.includes(current) ? <Badge theme={theme} label={t("workflowSettings.rolesAvailable")} tone="success" icon="Check" />
              : <Badge theme={theme} label={current} tone="danger" />}
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
          <Chip theme={theme} label={t("workflowSettings.rolesUnmapped")} selected={!current} onPress={() => change(setRole(draft, role, ""))} />
          {agents.map(agent => <Chip key={agent.id} theme={theme} label={agent.name || agent.id} selected={current === agent.id}
            onPress={() => change(setRole(draft, role, agent.id))} />)}
          {current && !profileIds.includes(current) ? <Chip theme={theme} label={current} selected tone="danger" onPress={() => undefined} /> : null}
        </View>
      </View>;
    })}
    {addingRole ? <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space.sm }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <FormField theme={theme} label={t("workflowSettings.rolesAdd")} value={newRoleName} placeholder={t("workflowSettings.rolesAddPlaceholder")} onChangeText={setNewRoleName} />
      </View>
      <Button theme={theme} label={t("workflowSettings.rolesAddConfirm")} disabled={!newRoleName.trim()} onPress={() => { change(addRole(draft, newRoleName)); setNewRoleName(""); setAddingRole(false); }} />
    </View> : <View style={{ flexDirection: "row" }}>
      <Button theme={theme} label={t("workflowSettings.rolesAdd")} icon="Plus" size="sm" variant="ghost" onPress={() => setAddingRole(true)} />
    </View>}
  </View>;

  const stageAdvancedConfigured = (stage: WorkflowStage) => Boolean(stage.skills?.length || stage.template || (stage.labels && Object.keys(stage.labels).length) || stage.syncNote);
  const workflowsTab = activeWorkflow && activeWorkflowId ? <View style={{ gap: space.md }}>
    <View style={{ gap: space.xs }}>
      {hint(t("workflowSettings.workflowsHint"))}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
        {workflowEntries.map(([id, workflow]) => <Chip key={id} theme={theme} icon={draft.workflows.default === id ? "Star" : undefined}
          label={workflow.name || id} selected={activeWorkflowId === id} onPress={() => { setSelectedWorkflow(id); setOpenStage(null); setOpenAdvanced(null); }} />)}
        <Chip theme={theme} icon="Plus" label={t("workflowSettings.workflowsAdd")} selected={false} onPress={() => {
          const added = addWorkflow(draft);
          change(added.config);
          const ids = Object.keys(added.config.workflows.items);
          setSelectedWorkflow(ids.find(id => !draft.workflows.items[id]) ?? null);
          setOpenStage(null);
        }} />
      </View>
    </View>
    <View style={card}>
      <FormField theme={theme} label={t("workflowSettings.workflowsName")} value={activeWorkflow.name} onChangeText={name => change(renameWorkflow(draft, activeWorkflowId, name))} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        {draft.workflows.default === activeWorkflowId ? <Badge theme={theme} label={t("workflowSettings.workflowsDefaultBadge")} tone="info" icon="Star" />
          : <Button theme={theme} label={t("workflowSettings.workflowsMakeDefault")} size="sm" variant="ghost" onPress={() => change(setDefaultWorkflow(draft, activeWorkflowId))} />}
        <View style={{ flex: 1 }} />
        <Button theme={theme} label={t("workflowSettings.workflowsDelete")} size="sm" variant="ghost" tone="danger" disabled={workflowEntries.length <= 1} onPress={() => {
          change(deleteWorkflow(draft, activeWorkflowId));
          setSelectedWorkflow(null);
          setOpenStage(null);
          setOpenAdvanced(null);
        }} />
      </View>
      <Divider theme={theme} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        {groupTitle(t("workflowSettings.workflowsStages"))}
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{activeWorkflow.stages.length}</Text>
      </View>
      {hint(t("workflowSettings.stageAfterHint"))}
      {activeWorkflow.stages.length === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("workflowSettings.workflowsNoStages")}</Text> : null}
      {activeWorkflow.stages.map((stage, index) => {
        const key = `${activeWorkflowId}:${index}`;
        const open = openStage === key;
        const advanced = openAdvanced === key;
        const role = stageRoleKey(stage);
        const trigger = !stage.after ? t("workflowSettings.stageAfterNone") : stage.after === "user" ? t("workflowSettings.stageAfterUser") : stage.after;
        const subtitle = [role ? roleLabel(role) : stage.agent ? stage.agent : t("workflowSettings.workflowsStageRoleUnset"), trigger].join(" · ");
        return <View key={key} style={{ borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={`${index + 1} ${stage.id || t("workflowSettings.workflowsNewStage")}`} accessibilityState={{ expanded: open }}
            onPress={() => setOpenStage(open ? null : key)} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm }}>
            <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{`${index + 1}. ${stage.id || t("workflowSettings.workflowsNewStage")}`}</Text>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{subtitle}</Text>
            </View>
            {!open && stageAdvancedConfigured(stage) ? <Badge theme={theme} label={t("workflowSettings.stageAdvanced")} /> : null}
          </Pressable>
          {open ? <View style={{ gap: space.md, padding: space.md, paddingTop: space.xs }}>
            <FormField theme={theme} label={t("workflowSettings.workflowsStageId")} value={stage.id} onChangeText={id => change(renameStage(draft, activeWorkflowId, index, id))} />
            <View style={{ gap: space.xs }}>
              {fieldLabel(t("workflowSettings.stageAfter"))}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
                <Chip theme={theme} label={t("workflowSettings.stageAfterNone")} selected={!stage.after} onPress={() => change(updateStage(draft, activeWorkflowId, index, { after: undefined }))} />
                <Chip theme={theme} label={t("workflowSettings.stageAfterUser")} selected={stage.after === "user"} onPress={() => change(updateStage(draft, activeWorkflowId, index, { after: "user" }))} />
                {activeWorkflow.stages.filter(entry => entry.id !== stage.id).map(entry => <Chip key={entry.id} theme={theme} label={entry.id} selected={stage.after === entry.id}
                  onPress={() => change(updateStage(draft, activeWorkflowId, index, { after: entry.id }))} />)}
              </View>
            </View>
            <View style={{ gap: space.xs }}>
              {fieldLabel(t("workflowSettings.workflowsStageRole"))}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>
                <Chip theme={theme} label={t("workflowSettings.workflowsStageRoleUnset")} selected={!role && !stage.agent}
                  onPress={() => change(updateStage(draft, activeWorkflowId, index, { role: undefined, agent: undefined }))} />
                {[...new Set([...knownRoles(draft), ...(role ? [role] : [])])].map(name => <Chip key={name} theme={theme} label={roleLabel(name)} selected={role === name}
                  onPress={() => change(updateStage(draft, activeWorkflowId, index, { role: name, agent: undefined }))} />)}
                {stage.agent && !role ? <Chip theme={theme} label={stage.agent} selected onPress={() => undefined} /> : null}
              </View>
              {role && draftRoleMissing(draft, role, agents) ? <Text style={{ color: colors.statusWarning, fontSize: fontSize.meta }}>{t("workflowSettings.rolesUnmapped")}</Text> : null}
            </View>
            <View style={{ gap: space.xs }}>
              <Pressable accessibilityRole="button" accessibilityLabel={t("workflowSettings.stageAdvanced")} accessibilityState={{ expanded: advanced }}
                onPress={() => setOpenAdvanced(advanced ? null : key)} style={{ flexDirection: "row", alignItems: "center", gap: space.xs + 2 }}>
                <Icon name={advanced ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{t("workflowSettings.stageAdvanced")}</Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{stageAdvancedConfigured(stage) ? t("workflowSettings.stageAdvancedConfigured") : t("workflowSettings.stageAdvancedHint")}</Text>
              </Pressable>
              {advanced ? <View style={{ gap: space.md, paddingTop: space.xs }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                  <Chip theme={theme} icon={stage.syncNote ? "Check" : undefined} label={t("workflowSettings.workflowsStageSyncNote")} selected={Boolean(stage.syncNote)}
                    onPress={() => change(updateStage(draft, activeWorkflowId, index, { syncNote: !stage.syncNote }))} />
                </View>
                <TextListField theme={theme} label={t("workflowSettings.workflowsStageSkills")} placeholder={t("workflowSettings.workflowsStageSkillsPlaceholder")}
                  value={stage.skills ?? []} onChange={list => change(updateStage(draft, activeWorkflowId, index, { skills: list.length ? list : undefined }))} />
                <FormField theme={theme} label={t("workflowSettings.workflowsStageTemplate")} value={stage.template ?? ""} placeholder={t("workflowSettings.workflowsStageTemplatePlaceholder")} multiline minHeight={72}
                  onChangeText={value => change(updateStage(draft, activeWorkflowId, index, { template: value ? value : undefined }))} />
                <LabelsField theme={theme} value={stage.labels} onChange={labels => change(updateStage(draft, activeWorkflowId, index, { labels }))} />
              </View> : null}
            </View>
            <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
              <Button theme={theme} label={t("workflowSettings.workflowsDeleteStage")} size="sm" variant="ghost" tone="danger" onPress={() => {
                change(deleteStage(draft, activeWorkflowId, index));
                setOpenStage(null);
                setOpenAdvanced(null);
              }} />
            </View>
          </View> : null}
        </View>;
      })}
      <View style={{ flexDirection: "row" }}>
        <Button theme={theme} label={t("workflowSettings.workflowsAddStage")} icon="Plus" size="sm" onPress={() => {
          change(addStage(draft, activeWorkflowId));
          setOpenStage(`${activeWorkflowId}:${activeWorkflow.stages.length}`);
        }} />
      </View>
    </View>
  </View> : null;

  const templatesTab = <View style={{ gap: space.md }}>
    <View style={card}>
      {templateKeys.map(({ key, label }) => {
        const open = openTemplate === key;
        const value = draft.templates[key];
        const preview = value.split("\n").find(line => line.trim())?.trim() ?? t("workflowSettings.templatesPreviewEmpty");
        return <View key={key} style={{ borderRadius: radius.sm, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0 }}>
          <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: open }} onPress={() => setOpenTemplate(open ? null : key)}
            style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm }}>
            <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{label}</Text>
              {!open ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{preview}</Text> : null}
            </View>
          </Pressable>
          {open ? <View style={{ padding: space.md, paddingTop: space.xs }}>
            <FormField theme={theme} label={label} value={value} multiline minHeight={120}
              footer={{ text: t("workflowSettings.templatesVariables", { vars: templateVariables(key, draft).join(", ") }) }}
              onChangeText={next => change({ ...draft, templates: { ...draft.templates, [key]: next } })} />
          </View> : null}
        </View>;
      })}
    </View>
    <View style={card}>
      {groupTitle(t("workflowSettings.skillsTitle"))}
      <LinesField theme={theme} label={t("workflowSettings.skillsRoots")} value={draft.skills.roots} hint={t("workflowSettings.skillsRootsHint")}
        onChange={roots => change({ ...draft, skills: { ...draft.skills, roots } })} />
      <TextListField theme={theme} label={t("workflowSettings.skillsDefaults")} value={draft.skills.default} hint={t("workflowSettings.skillsDefaultsHint")}
        onChange={list => change({ ...draft, skills: { ...draft.skills, default: list } })} />
    </View>
  </View>;

  const dirty = draft !== null && baseline !== null && JSON.stringify(draft) !== JSON.stringify(baseline);
  const moreActions: MenuAction[] = [
    { key: "import", section: t("workflowSettings.sectionConfig"), label: t("workflowSettings.importJson"), icon: "Upload", onPress: openImport, disabled: saving },
    { key: "export", section: t("workflowSettings.sectionConfig"), label: t("workflowSettings.exportJson"), icon: "Download", onPress: () => setModal("export"), disabled: saving },
    { key: "restore", section: t("workflowSettings.sectionReset"), label: t("workflowSettings.restoreDefault"), icon: "RotateCcw", tone: "warning", onPress: () => setRestoreOpen(true), disabled: saving || !defaults },
  ];
  return <View style={{ gap: space.lg }}>
    <View style={{ gap: space.xs }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>{t("workflowSettings.title")}</Text>
        {issues.length === 0 ? <Badge theme={theme} label={t("workflowSettings.issuesNone")} tone="success" icon="Check" /> : null}
        <View style={{ flex: 1 }} />
        {dirty ? <Text style={{ color: colors.statusWarning, fontSize: fontSize.meta }}>{t("workflowSettings.unsaved")}</Text> : null}
        <IconButton theme={theme} icon="Ellipsis" label={t("workflowSettings.more")} onPress={() => setMoreOpen(true)} disabled={saving} />
        <Button theme={theme} label={saving ? t("workflowSettings.saving") : t("workflowSettings.save")} icon="Save" variant="primary" size="sm" busy={saving} disabled={saving || !dirty} onPress={() => void save()} />
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("workflowSettings.headerSub")}</Text>
    </View>
    {error ? <Banner theme={theme} tone="danger" message={error} /> : null}
    {notice ? <Banner theme={theme} tone="info" message={notice} /> : null}
    {groupedIssues.length ? <View style={{ gap: space.xs }}>
      {groupedIssues.map(issue => {
        const level = issueLevel(issue);
        const target = issueTab(issue);
        return <View key={issue.key} style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.sm, paddingVertical: space.xs + 2, borderRadius: radius.sm,
          borderWidth: hairline, borderColor: toneColor(theme, level === "error" ? "danger" : "warning", "line"), backgroundColor: toneColor(theme, level === "error" ? "danger" : "warning", "soft") }}>
          <Badge theme={theme} label={issueLevelLabel(level)} tone={level === "error" ? "danger" : "warning"} />
          <Text selectable style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small, lineHeight: 18 }}>{issue.message}</Text>
          {issue.count > 1 ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("workflowSettings.issuesGroupCount", { count: issue.count })}</Text> : null}
          <Button theme={theme} label={t("workflowSettings.issuesGoto", { tab: issueTabLabel(target) })} size="sm" variant="ghost" onPress={() => setTab(target)} />
        </View>;
      })}
    </View> : null}
    <Tabs theme={theme} value={tab} options={tabs} onChange={setTab} />
    {tab === "space" ? spaceTab : tab === "roles" ? rolesTab : tab === "workflows" ? workflowsTab : templatesTab}
    <ActionMenu theme={theme} title={t("workflowSettings.more")} open={moreOpen} onClose={() => setMoreOpen(false)} actions={moreActions} />
    <Modal title={t("workflowSettings.restoreTitle")} open={restoreOpen} onOpenChange={open => { if (!open) setRestoreOpen(false); }}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        <Banner theme={theme} tone="warning" message={t("workflowSettings.restoreConfirm")} />
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button theme={theme} label={t("workflowSettings.close")} onPress={() => setRestoreOpen(false)} />
          <Button theme={theme} label={t("workflowSettings.restoreDefault")} tone="warning" variant="primary" onPress={restoreDefaults} />
        </View>
      </Modal.Content>
    </Modal>
    <Modal title={t("workflowSettings.concurrentConfirmTitle")} open={pendingConcurrent !== null} onOpenChange={open => { if (!open) setPendingConcurrent(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        <Banner theme={theme} tone="warning" message={pendingConcurrent ? t("workflowSettings.concurrentConfirmBody", { count: pendingConcurrent }) : ""} />
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
          <Button theme={theme} label={t("workflowSettings.concurrentCancel")} onPress={() => setPendingConcurrent(null)} />
          <Button theme={theme} label={t("workflowSettings.concurrentConfirm", { count: pendingConcurrent ?? 1 })} variant="primary" onPress={() => { if (pendingConcurrent) change(updateSpace(draft, { concurrent: pendingConcurrent })); setPendingConcurrent(null); }} />
        </View>
      </Modal.Content>
    </Modal>
    <Modal title={modal === "import" ? t("workflowSettings.importTitle") : t("workflowSettings.exportTitle")} open={modal !== null} onOpenChange={open => { if (!open) setModal(null); }}>
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        {modal === "import" ? <>
          <FormField theme={theme} label={t("workflowSettings.importPlaceholder")} value={importText} multiline minHeight={180} onChangeText={value => { setImportText(value); setImportError(null); }} />
          {importError ? <Banner theme={theme} tone="danger" message={importError} /> : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
            <Button theme={theme} label={t("workflowSettings.close")} onPress={() => setModal(null)} />
            <Button theme={theme} label={t("workflowSettings.importApply")} variant="primary" disabled={!importText.trim()} onPress={applyImport} />
          </View>
        </> : <>
          <Text selectable style={{ color: colors.foreground, fontSize: fontSize.meta, lineHeight: 18 }}>{exportConfig(draft)}</Text>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
            <Button theme={theme} label={t("workflowSettings.close")} onPress={() => setModal(null)} />
            <Button theme={theme} label={t("workflowSettings.copy")} icon="Copy" variant="primary" onPress={() => void copyExport()} />
          </View>
        </>}
      </Modal.Content>
    </Modal>
  </View>;
}

function draftRoleMissing(config: WorkflowConfig, role: string, agents: readonly { id: string }[]): boolean {
  const mapped = config.roles[role];
  if (!mapped) return true;
  return agents.length > 0 && !agents.some(agent => agent.id === mapped);
}
