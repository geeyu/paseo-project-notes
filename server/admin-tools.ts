import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import {
  adminDesignCheckInputSchema,
  adminDesignCreateInputSchema,
  adminDesignMutateInputSchema,
  adminDesignShareInputSchema,
  adminDesignTransitionInputSchema,
  pmGetInputSchema,
  pmIdeaPromptInputSchema,
  pmLinkInputSchema,
  pmOverviewInputSchema,
  pmProjectInputSchema,
  pmQueryInputSchema,
  pmTaskInputSchema,
} from "../shared/admin-contract";
import type { BoardProject } from "../shared/schema";
import { ADMIN_TOOL_DESCRIPTIONS, AdminService, type AdminContext, type AdminServiceDeps } from "./admin-service";
export { ADMIN_TOOL_DESCRIPTIONS };
import { agentLabels, designKeyFromLabels } from "./canvas/repo";
import { resolvePluginDirs } from "./canvas/tools";
import type { LinkStore } from "./links";
import type { PromptStore } from "./prompt-store";
import type { WorkspaceStateBus } from "./state-bus";
import type { BoardStore } from "./store";
import type { TaxonomyStore } from "./taxonomy";

function ok(summary: string, data: unknown) {
  return { text: summary, structuredContent: data };
}

function fail(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return { text: message, isError: true };
}

export interface CreateAdminToolsOptions {
  boards?: BoardStore;
  taxonomy?: TaxonomyStore;
  links?: LinkStore;
  prompts?: PromptStore;
  stateBus?: WorkspaceStateBus;
  launches?: AdminServiceDeps["launches"];
  designs?: AdminServiceDeps["designs"];
  onTaskDone?: (itemId: string) => Promise<void>;
  onTaskTransition?: AdminServiceDeps["onTaskTransition"];
  resolveCliPath?: (paseo: unknown) => Promise<string | null>;
  now?: () => number;
}

/**
 * 12 orthogonal high-cohesion Paseo agent tools injected into every interactive agent,
 * backed by the unified AdminService (same contract as CLI & MCP).
 */
export function createAdminTools(options: CreateAdminToolsOptions = {}): AgentToolDefinition[] {
  function serviceFor(paseo: unknown): AdminService {
    const api = paseo as {
      projects?: { list?: () => Promise<{ projects?: Array<{ projectId: string; projectDisplayName: string; projectRootPath: string }> }> };
      workspaces?: { list?: (opts?: unknown) => Promise<{ entries?: Array<{ id: string; projectId?: string | null; name?: string | null; title?: string | null; workspaceDirectory?: string | null; projectRootPath?: string | null; status?: string | null }> }> };
    } | undefined;
    return new AdminService({
      boards: options.boards,
      taxonomy: options.taxonomy,
      links: options.links,
      prompts: options.prompts,
      stateBus: options.stateBus,
      launches: options.launches,
      designs: options.designs,
      onTaskDone: options.onTaskDone,
      onTaskTransition: options.onTaskTransition,
      resolveCliPath: options.resolveCliPath ? () => options.resolveCliPath!(paseo) : undefined,
      now: options.now,
      loadRepos: async (): Promise<BoardProject[]> => {
        const listed = await api?.projects?.list?.().catch(() => null);
        return (listed?.projects ?? []).map(p => ({ id: p.projectId, name: p.projectDisplayName, path: p.projectRootPath }));
      },
      loadWorkspaces: async () => {
        const listed = await api?.workspaces?.list?.({ page: { limit: 200 } }).catch(() => null);
        return (listed?.entries ?? []).flatMap(entry => {
          const cwd = entry.workspaceDirectory ?? entry.projectRootPath ?? "";
          if (!cwd) return [];
          return [{ workspaceId: entry.id, projectId: entry.projectId ?? null, name: entry.title ?? entry.name ?? null, cwd, status: entry.status ?? null }];
        });
      },
      resolvePluginDirs: () => resolvePluginDirs(paseo as Parameters<typeof resolvePluginDirs>[0]),
    });
  }

  function ctxOf(
    agent: { id: string; workspaceId: string | null; cwd: string; parentAgentId?: string | null; background?: boolean },
    paseo?: unknown,
  ): AdminContext {
    return {
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      cwd: agent.cwd,
      parentAgentId: agent.parentAgentId ?? null,
      background: Boolean(agent.background),
      ...(paseo ? { paseo: paseo as AdminContext["paseo"] } : {}),
    };
  }

  const pmOverview = defineAgentTool({
    name: "pm_overview",
    title: "Project & Design overview",
    description: ADMIN_TOOL_DESCRIPTIONS.pm_overview,
    input: pmOverviewInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).overview(input, ctxOf(agent, paseo));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmQuery = defineAgentTool({
    name: "pm_query",
    title: "Query projects, tasks, designs, spaces, or links",
    description: ADMIN_TOOL_DESCRIPTIONS.pm_query,
    input: pmQueryInputSchema,
    async execute(input, { paseo }) {
      try {
        const data = await serviceFor(paseo).query(input);
        return ok(`${data.entity}: ${data.items.length}/${data.total} item(s).\n${JSON.stringify(data.items, null, 2)}`, data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmGet = defineAgentTool({
    name: "pm_get",
    title: "Get entity details",
    description: ADMIN_TOOL_DESCRIPTIONS.pm_get,
    input: pmGetInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).get(input, ctxOf(agent, paseo));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmProject = defineAgentTool({
    name: "pm_project",
    title: "Manage projects & Space project binding",
    description: ADMIN_TOOL_DESCRIPTIONS.pm_project,
    input: pmProjectInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).mutateProject(input, ctxOf(agent, paseo));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmTask = defineAgentTool({
    name: "pm_task",
    title: "Manage hierarchical tasks (WorkNodes)",
    description: ADMIN_TOOL_DESCRIPTIONS.pm_task,
    input: pmTaskInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).mutateTask(input, ctxOf(agent, paseo));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmIdeaPrompt = defineAgentTool({
    name: "pm_idea_prompt",
    title: "Manage ideas and global prompts",
    description: ADMIN_TOOL_DESCRIPTIONS.pm_idea_prompt,
    input: pmIdeaPromptInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).mutateIdeaPrompt(input, ctxOf(agent, paseo));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmLink = defineAgentTool({
    name: "pm_link",
    title: "Manage entity links",
    description: ADMIN_TOOL_DESCRIPTIONS.pm_link,
    input: pmLinkInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).mutateLink(input, ctxOf(agent, paseo));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const designCreate = defineAgentTool({
    name: "design_create",
    title: "Create a design",
    description: ADMIN_TOOL_DESCRIPTIONS.design_create,
    input: adminDesignCreateInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        let taskIds = input.taskIds;
        if (taskIds === undefined) {
          const labels = await agentLabels(paseo, agent.workspaceId, agent.id).catch(() => ({}));
          const key = designKeyFromLabels(labels);
          const inferredNote = key?.startsWith("note-") ? key.slice("note-".length) : null;
          if (inferredNote) taskIds = [inferredNote];
        }
        const data = await serviceFor(paseo).createDesign({ ...input, ...(taskIds !== undefined ? { taskIds } : {}) }, ctxOf(agent, paseo));
        const files = data.manifest.artboards.map(ab => `- ${data.directory}/${ab.file} (${ab.title}, ${ab.width}px)`);
        return ok(
          [
            `Created design ${data.designId} (${data.archetype}) at ${data.directory}/.`,
            "Replace each placeholder page with the offline self-contained design (stable data-dc-id on controls, 390px responsive media query, zero CDN/fetch):",
            ...files,
            "Run design_check (0 errors) then design_transition(action='submit_review') when ready.",
          ].join("\n"),
          data,
        );
      } catch (error) {
        return fail(error);
      }
    },
  });

  const designMutate = defineAgentTool({
    name: "design_mutate",
    title: "Mutate design decisions, comments, reports, tweaks, or references",
    description: ADMIN_TOOL_DESCRIPTIONS.design_mutate,
    input: adminDesignMutateInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).mutateDesign(input, ctxOf(agent, paseo));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const designCheck = defineAgentTool({
    name: "design_check",
    title: "Check a design's quality floor",
    description: ADMIN_TOOL_DESCRIPTIONS.design_check,
    input: adminDesignCheckInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).checkDesign(input, ctxOf(agent, paseo));
        if (data.findings.length === 0) {
          return ok(`Checked ${data.pages} page(s) and ${data.stylesheets} stylesheet(s) of "${data.designId}": 0 findings.`, data);
        }
        const lines = data.findings.map(
          f => `${f.file}:${f.line} [${f.level}/${f.category}] ${f.rule}: ${f.message}${f.hint ? `\n  hint: ${f.hint}` : ""}`,
        );
        return {
          text: `Checked "${data.designId}": ${data.errors} error(s), ${data.warnings} warning(s).\n\n${lines.join("\n")}`,
          structuredContent: data,
          isError: data.errors > 0,
        };
      } catch (error) {
        return fail(error);
      }
    },
  });

  const designTransition = defineAgentTool({
    name: "design_transition",
    title: "Transition design lifecycle or archive state",
    description: ADMIN_TOOL_DESCRIPTIONS.design_transition,
    input: adminDesignTransitionInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).transitionDesign(input, ctxOf(agent, paseo));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const designShare = defineAgentTool({
    name: "design_share",
    title: "Publish, list, or stop read-only design shares",
    description: ADMIN_TOOL_DESCRIPTIONS.design_share,
    input: adminDesignShareInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).shareDesign(input, ctxOf(agent, paseo));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  return [
    pmOverview,
    pmQuery,
    pmGet,
    pmProject,
    pmTask,
    pmIdeaPrompt,
    pmLink,
    designCreate,
    designMutate,
    designCheck,
    designTransition,
    designShare,
  ];
}
