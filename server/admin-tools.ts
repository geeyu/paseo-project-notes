import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  adminDesignCheckInputSchema,
  adminDesignCreateInputSchema,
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
import { sanitizeDisplayTitle } from "../shared/display-labels";
import type { BoardProject } from "../shared/schema";
import { designMutateInputSchema } from "./admin/design-ops";
import { ADMIN_TOOL_DESCRIPTIONS, AdminService, type AdminContext, type AdminServiceDeps } from "./admin-service";
export { ADMIN_TOOL_DESCRIPTIONS };
import { agentLabels, designKeyFromLabels } from "./canvas/repo";
import { resolvePluginDirs } from "./canvas/tools";
import type { LinkStore } from "./links";
import type { TransactionalOutbox } from "./outbox";
import { isWorkspaceArchived, paseoHostGateway, type PaseoHostLike } from "./paseo-host-gateway";
import type { PromptStore } from "./prompt-store";
import type { WorkspaceStateBus } from "./state-bus";
import type { BoardStore } from "./store";
import type { TaxonomyStore } from "./taxonomy";
import { getDefaultWorkspaceTitleCache } from "./workspace-titles";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function cleanWorkspaceName(title: unknown, name: unknown): string | null {
  const rawTitle = nonEmptyString(title);
  const rawName = nonEmptyString(name);
  return (
    sanitizeDisplayTitle(rawTitle, { allowPlaceholder: false })
    ?? sanitizeDisplayTitle(rawName, { allowPlaceholder: false })
    ?? sanitizeDisplayTitle(rawTitle, { allowPlaceholder: true })
    ?? sanitizeDisplayTitle(rawName, { allowPlaceholder: true })
  );
}

function ok(summary: string, data: unknown) {
  return { text: summary, structuredContent: data };
}

function formatToolError(error: unknown): string {
  if (error instanceof z.ZodError) {
    const detail = error.issues
      .map(issue => {
        const issuePath = issue.path.length > 0 ? issue.path.join(".") : "input";
        const msg = issue.message.replace(/\s+/g, " ").trim();
        return `${issuePath}: ${msg}`;
      })
      .join("; ");
    return `VALIDATION_ERROR: ${detail || "Invalid input"}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function fail(error: unknown) {
  return { text: formatToolError(error), isError: true };
}

export interface CreateAdminToolsOptions {
  boards?: BoardStore;
  taxonomy?: TaxonomyStore;
  links?: LinkStore;
  prompts?: PromptStore;
  stateBus?: WorkspaceStateBus;
  outbox?: Pick<TransactionalOutbox, "enqueue">;
  launches?: AdminServiceDeps["launches"];
  designs?: AdminServiceDeps["designs"];
  extraWorkspaceIds?: () => Iterable<string>;
  onPoolDeleted?: (poolId: string, paseo?: unknown) => Promise<void>;
  onPoolUpdated?: (poolId: string, repoIds: readonly string[], paseo?: unknown) => Promise<void>;
  onTaskDone?: (itemId: string) => Promise<void>;
  onTaskTransition?: AdminServiceDeps["onTaskTransition"];
  onHostObserved?: AdminServiceDeps["onHostObserved"];
  resolveCliPath?: (paseo: unknown) => Promise<string | null>;
  now?: () => number;
}

/**
 * 12 orthogonal high-cohesion Paseo agent tools injected into every interactive agent,
 * backed by the unified AdminService (same contract as CLI & MCP).
 */
export function createAdminTools(options: CreateAdminToolsOptions = {}): AgentToolDefinition[] {
  function serviceFor(paseo: unknown, ctx?: AdminContext): AdminService {
    const host = isRecord(paseo) ? (paseo as PaseoHostLike) : undefined;
    let service!: AdminService;
    const serviceDeps: AdminServiceDeps & {
      onPoolUpdated?: (poolId: string, repoIds: readonly string[], paseo?: unknown) => Promise<void>;
    } = {
      boards: options.boards,
      taxonomy: options.taxonomy,
      links: options.links,
      prompts: options.prompts,
      stateBus: options.stateBus,
      outbox: options.outbox,
      launches: options.launches,
      designs: options.designs,
      onHostObserved: options.onHostObserved,
      extraWorkspaceIds: options.extraWorkspaceIds,
      onPoolDeleted: options.onPoolDeleted
        ? (poolId: string, callPaseo?: unknown) => options.onPoolDeleted!(poolId, callPaseo ?? paseo)
        : undefined,
      onPoolUpdated: options.onPoolUpdated
        ? (poolId: string, repoIds: readonly string[], callPaseo?: unknown) =>
            options.onPoolUpdated!(poolId, repoIds, callPaseo ?? paseo)
        : undefined,
      onTaskDone: options.onTaskDone,
      onTaskTransition: options.onTaskTransition,
      resolveCliPath: options.resolveCliPath ? () => options.resolveCliPath!(paseo) : undefined,
      now: options.now,
      loadRepos: async (): Promise<BoardProject[]> => {
        const listed = (await Promise.resolve(host?.projects?.list?.()).catch(() => null)) as
          | { projects?: Array<{ projectId: string; projectDisplayName: string; projectRootPath: string }> }
          | null
          | undefined;
        return (listed?.projects ?? []).map(p => ({ id: p.projectId, name: p.projectDisplayName, path: p.projectRootPath }));
      },
      loadWorkspaces: async () => {
        type WorkspaceRow = { workspaceId: string; projectId?: string | null; name?: string | null; cwd: string; status?: string | null };
        const titleCache = getDefaultWorkspaceTitleCache();
        const byId = new Map<string, WorkspaceRow>();
        const rejectedByHost = new Map<string, { status: "internal" | "archived"; projectId: string | null; name: string | null }>();
        const recordRejected = (
          id: string,
          internal: boolean,
          projectId: string | null,
          title: unknown,
          name: unknown,
        ) => {
          rejectedByHost.set(id, {
            status: internal ? "internal" : "archived",
            projectId: internal ? null : projectId,
            name: internal ? null : cleanWorkspaceName(title, name),
          });
        };

        // 1. Collect candidate workspace IDs (active Space, extraWorkspaceIds, LinkStore edges).
        const candidateIds: string[] = [];
        const seenCandidates = new Set<string>();
        const pushCandidate = (rawId: string | null | undefined) => {
          const clean = nonEmptyString(rawId);
          if (!clean || seenCandidates.has(clean)) return;
          seenCandidates.add(clean);
          candidateIds.push(clean);
        };
        pushCandidate(ctx?.workspaceId);
        if (options.extraWorkspaceIds) {
          try {
            for (const id of options.extraWorkspaceIds()) pushCandidate(id);
          } catch { /* ignore */ }
        }
        const linkIndex = await service.links.snapshotIndex().catch(() => null);
        if (linkIndex) {
          for (const id of linkIndex.projectBySpace.keys()) pushCandidate(id);
          for (const id of linkIndex.tasksBySpace.keys()) pushCandidate(id);
          for (const id of linkIndex.designsBySpace.keys()) pushCandidate(id);
        }

        // 2. Hydrate workspaces via PaseoHostGateway (list -> ref.refresh -> loopback daemon fallback).
        const hydratedMap = await paseoHostGateway.hydrateWorkspacesBatch(paseo, candidateIds, {
          listTimeoutMs: 2_500,
          refTimeoutMs: 1_500,
          maxHydrate: 40,
          concurrency: 6,
        });
        for (const snap of hydratedMap.values()) {
          if (snap.internal === true || isWorkspaceArchived(snap)) {
            recordRejected(snap.id, snap.internal === true, snap.projectId, snap.title, snap.name);
            continue;
          }
          const cwd =
            snap.workspaceDirectory
            ?? snap.projectRootPath
            ?? (ctx?.workspaceId === snap.id ? (ctx.cwd ?? "") : "");
          const cleanName = cleanWorkspaceName(snap.title, snap.name);
          titleCache.remember(snap.id, snap.title, snap.name);
          byId.set(snap.id, {
            workspaceId: snap.id,
            projectId: snap.projectId,
            name: cleanName,
            cwd,
            status: snap.status ?? "active",
          });
        }

        // Always keep the active agent's own workspace discoverable when not rejected as internal/archived.
        const activeWsId = nonEmptyString(ctx?.workspaceId);
        if (activeWsId && !byId.has(activeWsId) && !rejectedByHost.has(activeWsId)) {
          byId.set(activeWsId, {
            workspaceId: activeWsId,
            projectId: null,
            name: null,
            cwd: ctx?.cwd ?? "",
            status: "active",
          });
        }

        // Include host-rejected (internal / archived) markers so read-queries can filter them strictly
        // and never revive them as `status: "active"` via `extraSpaceIds`.
        for (const [id, rejected] of rejectedByHost.entries()) {
          if (byId.has(id)) continue;
          byId.set(id, {
            workspaceId: id,
            projectId: rejected.projectId,
            name: rejected.name,
            cwd: "",
            status: rejected.status,
          });
        }

        return [...byId.values()];
      },
      resolvePluginDirs: () => resolvePluginDirs(paseo as Parameters<typeof resolvePluginDirs>[0]),
    };
    service = new AdminService(serviceDeps);
    return service;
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
        const ctx = ctxOf(agent, paseo);
        const data = await serviceFor(paseo, ctx).overview(input, ctx);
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
    async execute(input, { agent, paseo }) {
      try {
        const ctx = ctxOf(agent, paseo);
        const data = await serviceFor(paseo, ctx).query(input, ctx);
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
        const ctx = ctxOf(agent, paseo);
        const data = await serviceFor(paseo, ctx).get(input, ctx);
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
        const ctx = ctxOf(agent, paseo);
        const data = await serviceFor(paseo, ctx).mutateProject(input, ctx);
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
        const ctx = ctxOf(agent, paseo);
        const data = await serviceFor(paseo, ctx).mutateTask(input, ctx);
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
        const ctx = ctxOf(agent, paseo);
        const data = await serviceFor(paseo, ctx).mutateIdeaPrompt(input, ctx);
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
        const ctx = ctxOf(agent, paseo);
        const data = await serviceFor(paseo, ctx).mutateLink(input, ctx);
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
        const ctx = ctxOf(agent, paseo);
        const service = serviceFor(paseo, ctx);
        let taskIds = input.taskIds;
        if (taskIds === undefined) {
          const labels = await agentLabels(paseo, agent.workspaceId, agent.id).catch(() => ({}));
          const key = designKeyFromLabels(labels);
          const inferredNote = key?.startsWith("note-") ? key.slice("note-".length) : null;
          if (inferredNote) {
            const hit = await service.boards.getItem(inferredNote).catch(() => null);
            if (hit && hit.item.deletedAt === null && hit.item.kind === "task" && hit.item.status !== "done") {
              taskIds = [inferredNote];
            }
          }
        }
        // When `taskIds` remains `undefined`, `service.createDesign` auto-links active tasks in `workspaceId`
        // (preferring `doing` tasks) and inherits `space_project` when `projectId` is omitted.
        const data = await service.createDesign({ ...input, ...(taskIds !== undefined ? { taskIds } : {}) }, ctx);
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
    title: "Mutate design decisions, comments, reports, tweaks, references, or version tree",
    description: ADMIN_TOOL_DESCRIPTIONS.design_mutate,
    input: designMutateInputSchema,
    async execute(input, { agent, paseo }) {
      try {
        const ctx = ctxOf(agent, paseo);
        const data = await serviceFor(paseo, ctx).mutateDesign(input, ctx);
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
        const ctx = ctxOf(agent, paseo);
        const data = await serviceFor(paseo, ctx).checkDesign(input, ctx);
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
        const ctx = ctxOf(agent, paseo);
        const data = await serviceFor(paseo, ctx).transitionDesign(input, ctx);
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
        const ctx = ctxOf(agent, paseo);
        const data = await serviceFor(paseo, ctx).shareDesign(input, ctx);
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
