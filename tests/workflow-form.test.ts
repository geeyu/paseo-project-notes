import { describe, expect, it } from "vitest";
import { DEFAULT_WORKFLOW_CONFIG } from "../server/workflows";
import { defaultWorkflowStartsDesign, designWorkflowId, issueLevel, workflowHasDesignStage, workflowStages } from "../client/workflow-form";
import type { WorkflowConfig } from "../shared/workflows";

const config = (): WorkflowConfig => structuredClone(DEFAULT_WORKFLOW_CONFIG);

describe("workflow helpers", () => {
  it("classifies blockers vs warnings", () => {
    expect(issueLevel({ code: "role.unmapped" })).toBe("error");
    expect(issueLevel({ code: "skill.missing" })).toBe("warning");
    expect(issueLevel({ code: "template.empty" })).toBe("warning");
  });

  it("ships role-based defaults that follow remapped roles and a design brief template", () => {
    const base = config();
    expect(base.roles).toEqual({ orchestrator: "auto", designer: "auto" });
    expect(base.workflows.items.direct?.stages[0]).toMatchObject({ role: "orchestrator" });
    expect(base.workflows.items.direct?.stages[0]?.agent).toBeUndefined();
    expect(base.workflows.items["design-first"]?.stages[0]).toMatchObject({ role: "designer", labels: { "design-canvas/enabled": "true" } });
    expect(base.workflows.items["design-first"]?.stages[1]).toMatchObject({ role: "orchestrator", after: "design" });
    expect(base.templates.designDoc).toContain("design_create");
  });

  it("detects design-first workflows and default workflow resolution", () => {
    const base = config();
    expect(defaultWorkflowStartsDesign(base)).toBe(false);
    expect(workflowHasDesignStage(base.workflows.items["design-first"]!)).toBe(true);
    expect(workflowHasDesignStage(base.workflows.items.direct!)).toBe(false);
    expect(workflowStages(base, "design-first")).toMatchObject({ id: "design-first" });
    expect(workflowStages(base, "missing")).toMatchObject({ id: "direct" });
    expect(workflowStages(undefined, "direct")).toBeNull();
    expect(defaultWorkflowStartsDesign(undefined)).toBe(false);
  });

  it("resolves the workflow for 新建设计, preferring design-first and falling back to any design-stage workflow", () => {
    const base = config();
    expect(designWorkflowId(base)).toBe("design-first");
    expect(designWorkflowId(undefined)).toBe("design-first");
    const noDesignFirst = { ...base, workflows: { default: "direct", items: { direct: base.workflows.items.direct! } } };
    expect(designWorkflowId(noDesignFirst)).toBeUndefined();
    const custom = { ...base, workflows: { default: "custom", items: { custom: { name: "自定义", stages: [{ id: "draft", role: "designer" as const, labels: { "design-canvas/enabled": "true" } }] } } } };
    expect(designWorkflowId(custom)).toBe("custom");
  });
});
