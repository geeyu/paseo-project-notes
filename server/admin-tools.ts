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
import { AdminService, type AdminContext } from "./admin-service";
import { agentLabels, designKeyFromLabels } from "./canvas/repo";
import { resolvePluginDirs } from "./canvas/tools";
import type { LinkStore } from "./links";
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
  stateBus?: WorkspaceStateBus;
  onTaskDone?: (itemId: string) => Promise<void>;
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
      stateBus: options.stateBus,
      onTaskDone: options.onTaskDone,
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

  function ctxOf(agent: { id: string; workspaceId: string | null; cwd: string; parentAgentId?: string | null; background?: boolean }): AdminContext {
    return {
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      cwd: agent.cwd,
      parentAgentId: agent.parentAgentId ?? null,
      background: Boolean(agent.background),
    };
  }

  const pmOverview = defineAgentTool({
    name: "pm_overview",
    title: "Project & Design overview",
    description:
      "Read a real-time compact snapshot of the current Space (linked tasks & designs), projects, kanban counts, and active/pending-review designs. Call this first before creating tasks or designs to avoid duplicates and discover context.",
    input: pmOverviewInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).overview(input, ctxOf(agent));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmQuery = defineAgentTool({
    name: "pm_query",
    title: "Query projects, tasks, designs, spaces, or links",
    description:
      "List and filter projects, repos, tasks, ideas, prompts, designs, spaces, links, reports, or active read-only shares.",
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
    description:
      "Read full details, body/manifest, workflow/decisions, open comments, reports, and bidirectional links for one project, task, idea, prompt, design, or Space.",
    input: pmGetInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).get(input, ctxOf(agent));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmProject = defineAgentTool({
    name: "pm_project",
    title: "Manage projects",
    description:
      "Create, update, bind code repositories to, or delete logical projects (pools). Projects may hold 0 repositories for pure planning/design domains.",
    input: pmProjectInputSchema,
    async execute(input, { paseo }) {
      try {
        const data = await serviceFor(paseo).mutateProject(input);
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmTask = defineAgentTool({
    name: "pm_task",
    title: "Manage tasks and board status",
    description:
      "Create, edit, transition kanban status (todo/doing/done), delete, or restore tasks. Supports immediate linking to designs (`linkDesignIds`) or the current Space (`bindCurrentSpace`).",
    input: pmTaskInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).mutateTask(input, ctxOf(agent));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmIdeaPrompt = defineAgentTool({
    name: "pm_idea_prompt",
    title: "Manage ideas and global prompts",
    description:
      "Capture or archive ideas, promote an idea directly into a task (`idea_to_task`) or standalone design (`idea_to_design`), or create/update/render global prompt templates.",
    input: pmIdeaPromptInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).mutateIdeaPrompt(input, ctxOf(agent));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const pmLink = defineAgentTool({
    name: "pm_link",
    title: "Manage entity links",
    description:
      "Link, unlink, or list M:N relationships in links.json (`design_task`, `design_project`, `design_space`, `space_task`, `idea_origin`), or run `sync_space_to_task` to attach all designs of a Space to a task without moving files.",
    input: pmLinkInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).mutateLink(input, ctxOf(agent));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const designCreate = defineAgentTool({
    name: "design_create",
    title: "Create a design",
    description:
      "Create a standalone or linked design (`archetype`: `diagram` for single SVG/flowchart/ER, `spec` for architecture/DB/API, `ui` for interactive screens) in an independent `dsn-<id>` folder inside the plugin library. Does NOT require a task or repository; automatically binds to the current Space (`bindCurrentSpace=true`) so it appears immediately in the chat footer. NEVER create a `design/` folder inside a business repository.",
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
        const data = await serviceFor(paseo).createDesign({ ...input, ...(taskIds !== undefined ? { taskIds } : {}) }, ctxOf(agent));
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
    description:
      "Perform collaboration updates inside a design: `add_decision` (never overwrites user-resolved decisions), `record_change`, `add_report` (markdown/html/compare), `resolve_comments`, `set_tweaks`, `add_reference` (compresses screenshot to WebP), or `rename`.",
    input: adminDesignMutateInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).mutateDesign(input, ctxOf(agent));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const designCheck = defineAgentTool({
    name: "design_check",
    title: "Check a design's quality floor",
    description:
      "Run deterministic HTML5/CSS checks over a design's artboards and local stylesheets (offline self-containment, data-dc-id anchors, 390px phone reflow, accessibility, reduced-motion, font size >= 12px). Fix all errors before submitting for review.",
    input: adminDesignCheckInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).checkDesign(input, ctxOf(agent));
        if (data.findings.length === 0) {
          return ok(`Checked ${data.pages} page(s) and ${data.stylesheets} stylesheet(s) of "${data.designId}": 0 findings.`, data);
        }
        const lines = data.findings.map(f => `${f.file}:${f.line} [${f.level}] ${f.rule}: ${f.message}`);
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
    description:
      "Move a design to `in_review` (`submit_review`), start a revision (`start_revision`), or toggle manual archive (`archive` / `unarchive`). Agents cannot approve or lock baselines; only the user can.",
    input: adminDesignTransitionInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).transitionDesign(input, ctxOf(agent));
        return ok(JSON.stringify(data, null, 2), data);
      } catch (error) {
        return fail(error);
      }
    },
  });

  const designShare = defineAgentTool({
    name: "design_share",
    title: "Publish, list, or stop read-only design shares",
    description:
      "Publish a sanitized offline-ready read-only LAN/local share URL for a design, list active shares, or stop a running share.",
    input: adminDesignShareInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const data = await serviceFor(paseo).shareDesign(input, ctxOf(agent));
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
