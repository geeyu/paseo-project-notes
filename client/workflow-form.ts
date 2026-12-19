import { stageKind, stageRole, type Workflow, type WorkflowConfig, type WorkflowIssue } from "../shared/workflows";

export type IssueLevel = "error" | "warning";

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
  return Boolean(first && stageKind(first.id, stageRole(first)) === "design");
}

export function workflowHasDesignStage(workflow: Workflow): boolean {
  return workflow.stages.some(stage => stageKind(stage.id, stageRole(stage)) === "design");
}

/** The workflow a 新建设计 request starts: design-first when configured, else any workflow with a design stage. */
export function designWorkflowId(config: WorkflowConfig | undefined): string | undefined {
  if (!config) return "design-first";
  const items = config.workflows.items;
  if (items["design-first"]) return "design-first";
  const defaultId = config.workflows.default;
  const fallback = workflowStages(config, undefined);
  if (fallback && workflowHasDesignStage(fallback.workflow)) return defaultId;
  return Object.keys(items).find(id => items[id] && workflowHasDesignStage(items[id]!));
}

/** The stage that hands a design to implementation, preferring the design-first workflow a design belongs to. */
export function implementStage(config: WorkflowConfig): { workflow: string; stage: string } | null {
  const items = config.workflows.items;
  const order = ["design-first", config.workflows.default, ...Object.keys(items)].filter((id, index, list) => items[id] && list.indexOf(id) === index);
  for (const workflowId of order) {
    const stage = items[workflowId]!.stages.find(candidate => stageKind(candidate.id, stageRole(candidate)) === "implement");
    if (stage) return { workflow: workflowId, stage: stage.id };
  }
  return null;
}
