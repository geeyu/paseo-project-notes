import { t } from "../shared/text";
import {
  stageRole, validateWorkflowConfig, workflowsConfigSchema,
  type Workflow, type WorkflowConfig, type WorkflowIssue, type WorkflowStage,
} from "../shared/workflows";

/** The four settings tabs; issues jump to the tab that owns the broken field. */
export type WorkflowTab = "space" | "roles" | "workflows" | "templates";
export type IssueLevel = "error" | "warning";

export function issueTab(issue: Pick<WorkflowIssue, "code" | "path">): WorkflowTab {
  if (issue.path.startsWith("space.") || issue.path === "space") return "space";
  if (issue.path.startsWith("roles.")) return "roles";
  if (issue.path.startsWith("skills.") || issue.path.startsWith("templates.")) return "templates";
  if (issue.code === "role.unmapped") return "roles";
  if (issue.code.startsWith("skill.") || issue.code.startsWith("template.")) return "templates";
  if (issue.code === "profile.missing" && issue.path.endsWith(".role")) return "roles";
  if (issue.path.startsWith("workflows.") || issue.path.startsWith("workflows/")) return "workflows";
  return issueTabByCode(issue.code);
}

function issueTabByCode(code: string): WorkflowTab {
  if (code === "role.unmapped") return "roles";
  if (code.startsWith("skill.") || code.startsWith("template.")) return "templates";
  return "workflows";
}

/** Structural problems block launches; reference and prompt problems are softer warnings in the list. */
export function issueLevel(issue: Pick<WorkflowIssue, "code">): IssueLevel {
  switch (issue.code) {
    case "skill.missing":
    case "skill.invalid":
    case "template.empty":
    case "template.invalid_variable":
      return "warning";
    default:
      return "error";
  }
}

export function issueLevelLabel(level: IssueLevel): string {
  return level === "error" ? t("workflowSettings.levelError") : t("workflowSettings.levelWarning");
}

export function issueTabLabel(tab: WorkflowTab): string {
  switch (tab) {
    case "space": return t("workflowSettings.tabsSpace");
    case "roles": return t("workflowSettings.tabsRoles");
    case "workflows": return t("workflowSettings.tabsWorkflows");
    case "templates": return t("workflowSettings.tabsTemplates");
  }
}

/** Merge server-only checks (skills, profiles) with live local checks of the draft, without duplicates. */
export function mergeIssues(local: readonly WorkflowIssue[], server: readonly WorkflowIssue[]): WorkflowIssue[] {
  const seen = new Set<string>();
  const result: WorkflowIssue[] = [];
  for (const issue of [...local, ...server]) {
    const key = `${issue.code}\0${issue.path}\0${issue.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(issue);
  }
  return result;
}

export type WorkflowIssueGroup = { key: string; code: string; path: string; message: string; count: number };

/** Same code + message across several workflows/roles is one problem: show it once with a count. */
export function groupIssues(issues: readonly WorkflowIssue[]): WorkflowIssueGroup[] {
  const groups = new Map<string, WorkflowIssueGroup>();
  for (const issue of issues) {
    const key = `${issue.code}\0${issue.message}`;
    const existing = groups.get(key);
    if (existing) existing.count++;
    else groups.set(key, { key, code: issue.code, path: issue.path, message: issue.message, count: 1 });
  }
  return [...groups.values()];
}

export function validateDraft(config: WorkflowConfig, availableProfiles?: readonly string[]): WorkflowIssue[] {
  return validateWorkflowConfig(config, availableProfiles);
}

export function parseImportedConfig(text: string): { ok: true; config: WorkflowConfig } | { ok: false; error: string } {
  let raw: unknown;
  try { raw = JSON.parse(text); }
  catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  const parsed = workflowsConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map(issue => `${issue.path.join(".") || "config"}: ${issue.message}`).join("; ") };
  }
  return { ok: true, config: parsed.data };
}

export function exportConfig(config: WorkflowConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

export function updateSpace(config: WorkflowConfig, patch: Partial<WorkflowConfig["space"]>): WorkflowConfig {
  return { ...config, space: { ...config.space, ...patch } };
}

export function knownRoles(config: WorkflowConfig): string[] {
  const keys = Object.keys(config.roles);
  for (const name of ["orchestrator", "designer", "reviewer"]) if (!keys.includes(name)) keys.push(name);
  return keys;
}

export function roleLabel(role: string): string {
  switch (role) {
    case "orchestrator": return t("workflowSettings.rolesOrchestrator");
    case "designer": return t("workflowSettings.rolesDesigner");
    case "reviewer": return t("workflowSettings.rolesReviewer");
    default: return role;
  }
}

export function setRole(config: WorkflowConfig, role: string, profileId: string): WorkflowConfig {
  return { ...config, roles: { ...config.roles, [role]: profileId } };
}

export function addRole(config: WorkflowConfig, name: string): WorkflowConfig {
  const role = name.trim();
  if (!role || Object.prototype.hasOwnProperty.call(config.roles, role)) return config;
  return { ...config, roles: { ...config.roles, [role]: "" } };
}

export function setDefaultWorkflow(config: WorkflowConfig, workflowId: string): WorkflowConfig {
  if (!config.workflows.items[workflowId]) return config;
  return { ...config, workflows: { ...config.workflows, default: workflowId } };
}

export function renameWorkflow(config: WorkflowConfig, workflowId: string, name: string): WorkflowConfig {
  const workflow = config.workflows.items[workflowId];
  if (!workflow) return config;
  return { ...config, workflows: { ...config.workflows, items: { ...config.workflows.items, [workflowId]: { ...workflow, name } } } };
}

export function addWorkflow(config: WorkflowConfig): { config: WorkflowConfig; id: string } {
  let sequence = Object.keys(config.workflows.items).length + 1;
  let id = `workflow-${sequence}`;
  while (config.workflows.items[id]) id = `workflow-${++sequence}`;
  const role = Object.keys(config.roles)[0] ?? "orchestrator";
  const workflow: Workflow = { name: t("workflowSettings.workflowsNewName"), stages: [{ id: t("workflowSettings.workflowsNewStage"), role }] };
  return {
    id,
    config: { ...config, workflows: { ...config.workflows, items: { ...config.workflows.items, [id]: workflow } } },
  };
}

export function deleteWorkflow(config: WorkflowConfig, workflowId: string): WorkflowConfig {
  const ids = Object.keys(config.workflows.items);
  if (!config.workflows.items[workflowId] || ids.length <= 1) return config;
  const items = { ...config.workflows.items };
  delete items[workflowId];
  const nextDefault = config.workflows.default === workflowId ? Object.keys(items)[0]! : config.workflows.default;
  return { ...config, workflows: { default: nextDefault, items } };
}

function updateWorkflow(config: WorkflowConfig, workflowId: string, change: (workflow: Workflow) => Workflow): WorkflowConfig {
  const workflow = config.workflows.items[workflowId];
  if (!workflow) return config;
  return { ...config, workflows: { ...config.workflows, items: { ...config.workflows.items, [workflowId]: change(workflow) } } };
}

export function updateStage(config: WorkflowConfig, workflowId: string, index: number, patch: Partial<WorkflowStage>): WorkflowConfig {
  return updateWorkflow(config, workflowId, workflow => ({
    ...workflow,
    stages: workflow.stages.map((stage, at) => at === index ? { ...stage, ...patch } : stage),
  }));
}

export function renameStage(config: WorkflowConfig, workflowId: string, index: number, nextId: string): WorkflowConfig {
  return updateWorkflow(config, workflowId, workflow => {
    const previous = workflow.stages[index];
    if (!previous) return workflow;
    return {
      ...workflow,
      stages: workflow.stages.map((stage, at) => {
        if (at === index) return { ...stage, id: nextId };
        return stage.after === previous.id ? { ...stage, after: nextId } : stage;
      }),
    };
  });
}

export function addStage(config: WorkflowConfig, workflowId: string): WorkflowConfig {
  return updateWorkflow(config, workflowId, workflow => {
    let sequence = workflow.stages.length + 1;
    let id = `stage-${sequence}`;
    while (workflow.stages.some(stage => stage.id === id)) id = `stage-${++sequence}`;
    const role = Object.keys(config.roles)[0] ?? "orchestrator";
    return { ...workflow, stages: [...workflow.stages, { id, role }] };
  });
}

export function deleteStage(config: WorkflowConfig, workflowId: string, index: number): WorkflowConfig {
  return updateWorkflow(config, workflowId, workflow => {
    const removed = workflow.stages[index];
    if (!removed) return workflow;
    return {
      ...workflow,
      stages: workflow.stages.filter((_, at) => at !== index).map(stage => {
        if (stage.after !== removed.id) return stage;
        const { after: _after, ...rest } = stage;
        return rest;
      }),
    };
  });
}

export function textToList(text: string): string[] {
  return text.split(/[,，]/).map(value => value.trim()).filter(Boolean);
}

export function listToText(list: readonly string[] | undefined): string {
  return (list ?? []).join(", ");
}

export function textToLines(text: string): string[] {
  return text.split(/\r?\n/).map(value => value.trim()).filter(Boolean);
}

export function linesToText(list: readonly string[] | undefined): string {
  return (list ?? []).join("\n");
}

export function textToLabels(text: string): Record<string, string> | undefined {
  const entries = textToLines(text).map(line => {
    const at = line.indexOf("=");
    if (at <= 0) return null;
    const key = line.slice(0, at).trim(), value = line.slice(at + 1).trim();
    return key ? [key, value] as const : null;
  }).filter((entry): entry is readonly [string, string] => entry !== null);
  if (!entries.length) return undefined;
  return Object.fromEntries(entries);
}

export function labelsToText(labels: Record<string, string> | undefined): string {
  return Object.entries(labels ?? {}).map(([key, value]) => `${key}=${value}`).join("\n");
}

export function stageRoleKey(stage: WorkflowStage): string | undefined {
  return stageRole(stage);
}

export function isDesignStage(stage: WorkflowStage): boolean {
  return stage.id.toLowerCase().includes("design") || stageRole(stage) === "designer";
}

export function workflowStages(config: WorkflowConfig | undefined, workflowId: string | undefined): { id: string; workflow: Workflow } | null {
  if (!config) return null;
  const id = workflowId && config.workflows.items[workflowId] ? workflowId : config.workflows.default;
  const workflow = config.workflows.items[id];
  return workflow ? { id, workflow } : null;
}

/** True when one-click start uses the default workflow and its first stage is a design stage. */
export function defaultWorkflowStartsDesign(config: WorkflowConfig | undefined): boolean {
  if (!config) return false;
  const entry = workflowStages(config, config.workflows.default);
  const first = entry?.workflow.stages[0];
  return Boolean(first && isDesignStage(first));
}

export function workflowHasDesignStage(workflow: Workflow): boolean {
  return workflow.stages.some(isDesignStage);
}
