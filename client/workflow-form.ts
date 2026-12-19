import { t } from "../shared/text";
import { stageRole, type Workflow, type WorkflowConfig, type WorkflowIssue } from "../shared/workflows";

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

export function issueLevelLabel(level: IssueLevel): string {
  return level === "error" ? t("workflowSettings.levelError") : t("workflowSettings.levelWarning");
}

function isDesignStage(stage: WorkflowConfig["workflows"]["items"][string]["stages"][number]): boolean {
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
