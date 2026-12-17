import { describe, expect, it } from "vitest";
import type { BoardItem } from "../shared/schema";
import type { WorkflowConfig } from "../shared/workflows";
import {
  PAGE_PILL_TONES, agentRoles, defaultNotesFilters, hasActiveFilters, matchesFilters, pagePillState, spaceKeyOfItem,
  type NotesFilters,
} from "../client/store";

const item = (patch: Partial<BoardItem> = {}): BoardItem => ({
  id: "00000000-0000-4000-8000-000000000001", projectId: "prj", revision: 1,
  kind: "task", title: "任务", body: "", status: "todo", priority: "normal", pinned: false,
  createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", deletedAt: null,
  ...patch,
});

const filters = (patch: Partial<NotesFilters> = {}): NotesFilters => ({ ...defaultNotesFilters(), ...patch });

describe("notes filters", () => {
  it("starts empty and reports active filters", () => {
    expect(hasActiveFilters(defaultNotesFilters())).toBe(false);
    expect(hasActiveFilters(filters({ status: "doing" }))).toBe(true);
    expect(hasActiveFilters(filters({ includeTrash: true }))).toBe(true);
    expect(hasActiveFilters(filters({ tag: "线上" }))).toBe(true);
  });

  it("matches kind, status, work type, priority and tags", () => {
    const task = item({ workType: "bug", priority: "high", tags: ["线上"] });
    expect(matchesFilters(task, filters({ kind: "task" }))).toBe(true);
    expect(matchesFilters(task, filters({ kind: "prompt" }))).toBe(false);
    expect(matchesFilters(task, filters({ status: "todo" }))).toBe(true);
    expect(matchesFilters(task, filters({ status: "doing" }))).toBe(false);
    expect(matchesFilters(item({ kind: "idea", status: "done" }), filters({ status: "done" }))).toBe(false);
    expect(matchesFilters(task, filters({ workType: "bug" }))).toBe(true);
    expect(matchesFilters(task, filters({ workType: "chore" }))).toBe(false);
    expect(matchesFilters(item({ tags: ["缺陷"] }), filters({ workType: "bug" }))).toBe(true);
    expect(matchesFilters(task, filters({ priority: "high" }))).toBe(true);
    expect(matchesFilters(item(), filters({ priority: "high" }))).toBe(false);
    expect(matchesFilters(task, filters({ tag: "线上" }))).toBe(true);
    expect(matchesFilters(task, filters({ tag: "其他" }))).toBe(false);
  });

  it("hides trash unless asked for and reads external page facts", () => {
    const trashed = item({ deletedAt: "2026-12-02T00:00:00.000Z" });
    expect(matchesFilters(trashed, filters())).toBe(false);
    expect(matchesFilters(trashed, filters({ includeTrash: true }))).toBe(true);
    expect(matchesFilters(item(), filters({ hasDesign: true }), { hasDesign: true })).toBe(true);
    expect(matchesFilters(item(), filters({ hasDesign: true }))).toBe(false);
    expect(matchesFilters(item(), filters({ waiting: true }), { waiting: true })).toBe(true);
    expect(matchesFilters(item(), filters({ waiting: true }))).toBe(false);
  });

  it("matches Space keys and deadlines against today", () => {
    expect(spaceKeyOfItem(item({ poolId: "pool_1" }))).toBe("pool:pool_1");
    expect(spaceKeyOfItem(item({ repoId: "repo_1" }))).toBe("repo:repo_1");
    expect(spaceKeyOfItem(item())).toBeNull();
    expect(matchesFilters(item({ poolId: "pool_1" }), filters({ spaceKey: "pool:pool_1" }))).toBe(true);
    expect(matchesFilters(item({ poolId: "pool_1" }), filters({ spaceKey: "pool:pool_2" }))).toBe(false);
    const today = "2026-12-17";
    expect(matchesFilters(item({ due: "2026-12-17" }), filters({ due: "today" }), { today })).toBe(true);
    expect(matchesFilters(item({ due: "2026-12-16" }), filters({ due: "overdue" }), { today })).toBe(true);
    expect(matchesFilters(item({ due: "2026-12-16", status: "done" }), filters({ due: "overdue" }), { today })).toBe(false);
    expect(matchesFilters(item({ due: "2026-12-23" }), filters({ due: "week" }), { today })).toBe(true);
    expect(matchesFilters(item({ due: "2026-12-24" }), filters({ due: "week" }), { today })).toBe(false);
    expect(matchesFilters(item(), filters({ due: "today" }), { today })).toBe(false);
  });
});

describe("agent roles", () => {
  const config = {
    version: 1,
    space: { mode: "per-pool", isolation: "local", concurrent: 1, title: "{{pool.name}}" },
    roles: { orchestrator: "implementation" },
    skills: { roots: [], default: [] },
    workflows: { default: "direct", items: { direct: { name: "直接", stages: [{ id: "implement", role: "orchestrator" }, { id: "design", role: "designer" }] } } },
    templates: { task: "", parent: "", syncNote: "", analyze: "" },
  } as unknown as WorkflowConfig;

  it("maps configured roles and keeps stage-only roles with a label fallback", () => {
    expect(agentRoles(null)).toEqual({});
    expect(agentRoles(config)).toEqual({
      orchestrator: { profileId: "implementation", label: "implementation" },
      designer: { profileId: null, label: "designer" },
    });
  });
});

describe("page pill states", () => {
  it("maps launch phases and live workspace states to pill states and tones", () => {
    expect(pagePillState("running")).toBe("running");
    expect(pagePillState("initializing")).toBe("running");
    expect(pagePillState("queued")).toBe("queued");
    expect(pagePillState("waiting")).toBe("waiting");
    expect(pagePillState("needs")).toBe("waiting");
    expect(pagePillState("failed")).toBe("failed");
    expect(pagePillState("rejected")).toBe("rejected");
    expect(pagePillState("idle")).toBe("idle");
    expect(pagePillState("done")).toBe("done");
    expect(pagePillState("archived")).toBe("archived");
    expect(pagePillState("something-else")).toBe("other");
    expect(PAGE_PILL_TONES.running).toBe("info");
    expect(PAGE_PILL_TONES.queued).toBe("warning");
    expect(PAGE_PILL_TONES.failed).toBe("danger");
  });
});
