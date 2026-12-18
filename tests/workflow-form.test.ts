import { describe, expect, it } from "vitest";
import { DEFAULT_WORKFLOW_CONFIG } from "../server/workflows";
import {
  addRole, addStage, addWorkflow, defaultWorkflowStartsDesign, deleteStage, deleteWorkflow, exportConfig, issueLevel, issueTab,
  knownRoles, labelsToText, linesToText, listToText, mergeIssues, parseImportedConfig, renameStage, renameWorkflow, setDefaultWorkflow,
  setRole, textToLabels, textToLines, textToList, updateSpace, updateStage, validateDraft, workflowHasDesignStage, workflowStages,
} from "../client/workflow-form";
import type { WorkflowConfig } from "../shared/workflows";

const config = (): WorkflowConfig => structuredClone(DEFAULT_WORKFLOW_CONFIG);

describe("workflow settings form helpers", () => {
  it("updates space values and keeps unrelated fields", () => {
    const next = updateSpace(config(), { mode: "per-repo", isolation: "worktree", concurrent: 3 });
    expect(next.space).toEqual({ mode: "per-repo", isolation: "worktree", concurrent: 3, title: "{{pool.name}}" });
    expect(next.workflows.default).toBe("direct");
  });

  it("maps roles, adds unknown roles and keeps known roles selectable", () => {
    expect(knownRoles(config())).toEqual(["orchestrator", "designer", "reviewer"]);
    const mapped = setRole(config(), "designer", "design");
    expect(mapped.roles.designer).toBe("design");
    const added = addRole(mapped, "tester");
    expect(added.roles.tester).toBe("");
    expect(addRole(added, "tester")).toBe(added);
    expect(addRole(added, "  ")).toBe(added);
  });

  it("adds, renames and deletes workflows without losing the default", () => {
    const first = config();
    const added = addWorkflow(first);
    expect(added.config.workflows.items[added.id]?.stages).toHaveLength(1);
    expect(added.config.workflows.items[added.id]?.stages[0]?.agent).toBe("implementation");
    expect(added.config.workflows.items[added.id]?.stages[0]?.role).toBeUndefined();
    const renamed = renameWorkflow(added.config, added.id, "发布流程");
    expect(renamed.workflows.items[added.id]?.name).toBe("发布流程");
    expect(setDefaultWorkflow(renamed, added.id).workflows.default).toBe(added.id);
    const deleted = deleteWorkflow(setDefaultWorkflow(renamed, added.id), added.id);
    expect(deleted.workflows.items[added.id]).toBeUndefined();
    expect(deleted.workflows.default).toBe("direct");
    // The last workflow cannot be deleted.
    const single: WorkflowConfig = { ...first, workflows: { default: "direct", items: { direct: first.workflows.items.direct! } } };
    expect(deleteWorkflow(single, "direct").workflows.items.direct).toBeDefined();
  });

  it("renames a stage along with its after references, drops references on delete and allocates unique ids", () => {
    const base = config();
    const renamed = renameStage(base, "design-first", 0, "sketch");
    expect(renamed.workflows.items["design-first"]?.stages[0]?.id).toBe("sketch");
    expect(renamed.workflows.items["design-first"]?.stages[1]?.after).toBe("sketch");
    const deleted = deleteStage(renamed, "design-first", 0);
    expect(deleted.workflows.items["design-first"]?.stages).toHaveLength(1);
    expect(deleted.workflows.items["design-first"]?.stages[0]?.after).toBeUndefined();
    const added = addStage(base, "direct");
    expect(added.workflows.items.direct?.stages.map(stage => stage.id)).toEqual(["implement", "stage-2"]);
    const second = addStage(added, "direct");
    expect(second.workflows.items.direct?.stages.map(stage => stage.id)).toEqual(["implement", "stage-2", "stage-3"]);
  });

  it("patch-updates a single stage field", () => {
    const next = updateStage(config(), "direct", 0, { syncNote: false, skills: ["review"] });
    expect(next.workflows.items.direct?.stages[0]).toMatchObject({ id: "implement", syncNote: false, skills: ["review"] });
  });

  it("converts comma lists, lines and key=value labels both ways", () => {
    expect(textToList(" a, b，c ,, ")).toEqual(["a", "b", "c"]);
    expect(listToText(["a", "b"])).toBe("a, b");
    expect(textToLines(" one \n\n two ")).toEqual(["one", "two"]);
    expect(linesToText(["one", "two"])).toBe("one\ntwo");
    expect(textToLabels("a=1\nbad\nb = two")).toEqual({ a: "1", b: "two" });
    expect(textToLabels("bad\n=1")).toBeUndefined();
    expect(labelsToText({ "design-canvas/enabled": "true" })).toBe("design-canvas/enabled=true");
  });

  it("round-trips an exported config and rejects invalid JSON or schema", () => {
    const original = config();
    const parsed = parseImportedConfig(exportConfig(original));
    expect(parsed.ok && parsed.config).toEqual(original);
    expect(parseImportedConfig("{")).toMatchObject({ ok: false });
    const bad = parseImportedConfig(JSON.stringify({ version: 2 }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toContain("version");
  });

  it("locates issues to the tab that owns them and classifies blockers vs warnings", () => {
    expect(issueTab({ code: "template.invalid_variable", path: "space.title" })).toBe("space");
    expect(issueTab({ code: "role.unmapped", path: "workflows.items.direct.stages.0.role" })).toBe("roles");
    expect(issueTab({ code: "profile.missing", path: "workflows.items.direct.stages.0.role" })).toBe("roles");
    expect(issueTab({ code: "profile.missing", path: "workflows.items.direct.stages.0.agent" })).toBe("workflows");
    expect(issueTab({ code: "skill.missing", path: "workflows.items.direct.stages.0.skills" })).toBe("templates");
    expect(issueTab({ code: "workflow.default_missing", path: "workflows/default" })).toBe("workflows");
    expect(issueLevel({ code: "role.unmapped" })).toBe("error");
    expect(issueLevel({ code: "skill.missing" })).toBe("warning");
    expect(issueLevel({ code: "template.empty" })).toBe("warning");
  });

  it("validates a draft and merges server-only issues without duplicates", () => {
    const broken = updateStage(config(), "direct", 0, { agent: "missing", role: undefined });
    const local = validateDraft(broken, ["implementation"]);
    expect(local.some(issue => issue.code === "profile.missing")).toBe(true);
    const server = [{ code: "skill.missing", path: "workflows.items.direct.stages.0.skills", message: "技能 demo 缺失" }];
    const merged = mergeIssues(local, server);
    expect(merged.some(issue => issue.code === "skill.missing")).toBe(true);
    expect(mergeIssues(merged, server).length).toBe(merged.length);
    expect(validateDraft(config(), ["implementation", "design", "review"])).toEqual([]);
  });

  it("ships role-based defaults that follow remapped roles and a design brief template", () => {
    const base = config();
    expect(base.roles).toEqual({ orchestrator: "implementation", designer: "implementation", reviewer: "review" });
    expect(base.workflows.items.direct?.stages[0]).toMatchObject({ role: "orchestrator" });
    expect(base.workflows.items.direct?.stages[0]?.agent).toBeUndefined();
    expect(base.workflows.items["design-first"]?.stages[0]).toMatchObject({ role: "designer", labels: { "design-canvas/enabled": "true" } });
    expect(base.workflows.items["design-first"]?.stages[1]).toMatchObject({ role: "orchestrator", after: "design" });
    expect(base.templates.designDoc).toContain("design_create");
  });

  it("detects design-first workflows and default workflow resolution", () => {
    const base = config();
    expect(defaultWorkflowStartsDesign(base)).toBe(false);
    const designDefault = setDefaultWorkflow(base, "design-first");
    expect(defaultWorkflowStartsDesign(designDefault)).toBe(true);
    expect(workflowHasDesignStage(designDefault.workflows.items["design-first"]!)).toBe(true);
    expect(workflowHasDesignStage(designDefault.workflows.items.direct!)).toBe(false);
    expect(workflowStages(designDefault, "missing")).toMatchObject({ id: "design-first" });
    expect(workflowStages(undefined, "direct")).toBeNull();
    expect(defaultWorkflowStartsDesign(undefined)).toBe(false);
  });
});
