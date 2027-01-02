import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildV1ContractSnapshot } from "../server/v1-contract-lock";

const REPO_ROOT = path.resolve(__dirname, "..");
const LOCK_PATH = path.join(REPO_ROOT, "contracts", "v1.0", "contract-lock.json");

describe("v1.0 SemVer Public Contract Lock & Multi-Provider Compatibility Matrix", () => {
  it("matches frozen contracts/v1.0/contract-lock.json 100% across MCP (12 tools), CLI, and Plugin RPCs", () => {
    expect(existsSync(LOCK_PATH), "contracts/v1.0/contract-lock.json must exist").toBe(true);
    const frozen = JSON.parse(readFileSync(LOCK_PATH, "utf8"));
    const live = buildV1ContractSnapshot(REPO_ROOT);

    expect(live.contractVersion).toBe("1.0.0");
    expect(live.pluginVersion).toBe("1.0.0");
    expect(live.mcpToolCount).toBe(12);
    expect(live).toEqual(frozen);
  });

  it("passes Claude, Gemini, and OpenAI tool schema & prompt protocol compatibility matrix", () => {
    const live = buildV1ContractSnapshot(REPO_ROOT);
    expect(live.providerCompatibility.issues).toEqual([]);
    expect(live.providerCompatibility.claude).toBe(true);
    expect(live.providerCompatibility.gemini).toBe(true);
    expect(live.providerCompatibility.openai).toBe(true);
  });

  it("locks all required v1.0 entity/portfolio/views/synergy/template RPC and CLI surfaces without unresolved placeholders", () => {
    const live = buildV1ContractSnapshot(REPO_ROOT);
    expect(live.rpcContracts.some(name => name.includes("${"))).toBe(false);
    expect(live.rpcSchemaSha256).toMatch(/^[0-9a-f]{24}$/);
    expect(live.cliSchemaSha256).toMatch(/^[0-9a-f]{24}$/);
    expect(live.rpcContracts).toEqual(
      expect.arrayContaining([
        "project-notes.deferred.cancel",
        "project-notes.entity.search",
        "project-notes.entity.backlinks",
        "project-notes.entity.graph",
        "project-notes.entity.timeline",
        "project-notes.entity.link",
        "project-notes.entity.portfolio",
        "project-notes.entity.views.list",
        "project-notes.entity.views.save",
        "project-notes.entity.views.delete",
        "project-notes.entity.views.query",
        "project-notes.task.fork_design_branch",
        "project-notes.design.templates.list",
        "project-notes.design.templates.save",
        "project-notes.design.templates.delete",
      ]),
    );
    expect(live.cliCommands.entity).toEqual(
      expect.arrayContaining(["search", "backlinks", "graph", "timeline", "reconcile", "portfolio", "views"]),
    );
    expect(live.cliCommands.task).toContain("fork-design");
    expect(live.cliCommands.design).toContain("templates");
  });
});
