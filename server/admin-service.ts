import { createHash } from "node:crypto";
import {
  buildAdminSchemaPayload,
  type AdminDesignCheckInput,
  type AdminDesignCreateInput,
  type AdminDesignMutateInput,
  type AdminDesignShareInput,
  type AdminDesignTransitionInput,
  type AdminSchemaManifest,
  type PmGetInput,
  type PmIdeaPromptInput,
  type PmLinkInput,
  type PmOverviewInput,
  type PmProjectInput,
  type PmQueryInput,
  type PmTaskInput,
} from "../shared/admin-contract";
import type { LinkEdge } from "../shared/links";
import type { BoardProject } from "../shared/schema";
import { mutateIdeaPrompt, mutateLink, mutateProject, mutateTask } from "./admin/board-ops";
import {
  checkDesign,
  createDesign,
  mutateDesign,
  shareDesign,
  transitionDesign,
  type ExtendedAdminDesignMutateInput,
} from "./admin/design-ops";
import {
  migrateHistoricalData,
  type MigrateHistoricalOptions,
  type MigrateHistoricalResult,
} from "./admin/migration";
import {
  AdminError,
  get,
  overview,
  query,
  resolveDesign,
  type AdminContext,
  type AdminRuntime,
  type EnrichedDesignRecord,
  type TaskTransitionEvent,
} from "./admin/read-queries";
import { LinkStore } from "./links";
import type { TransactionalOutbox } from "./outbox";
import { PromptStore } from "./prompt-store";
import { SpaceStore } from "./space-store";
import type { WorkspaceStateBus } from "./state-bus";
import { BoardStore, defaultStorageRoot, PLUGIN_ID, pluginDataRoot } from "./store";
import { TaxonomyStore } from "./taxonomy";

export const PLUGIN_VERSION = "0.24.0";

/**
 * Full agent-facing descriptions for the 12 core tools, shared identically by Paseo's in-session
 * `admin-tools.ts` and the external Stdio MCP server `mcp-stdio.ts`.
 */
export const ADMIN_TOOL_DESCRIPTIONS = {
  pm_overview:
    "Read a real-time compact snapshot of the current Space (project, hierarchical linked tasks & designs), projects, kanban counts, and active/pending-review designs. Call this first before creating tasks or designs to avoid duplicates and discover context.",
  pm_query:
    "List and filter projects, repos, tasks (WorkNodes with parentId/autoSummary/snapshot), ideas (inbox WorkNodes), global prompts, designs, spaces, links, reports, or active read-only shares.",
  pm_get:
    "Read full details, body/manifest, task hierarchy (ancestors, children, progress rollup), Space task tree & linked designs, workflow/decisions, open comments, reports, baseline/revision diff (`include: [\"diff\"]`, `diffFrom`, `diffTo`), archetype-tailored design authoring guide (`include: [\"guide\"]`), and bidirectional links for one project, task, idea, prompt, design, or Space. Accepts full UUIDs or unique 8+ hex char prefixes for tasks, ideas, and prompts.",
  pm_project:
    "Create, update, bind code repositories to, or delete logical projects (pools), or call `action: \"ensure_space\"` to bind/auto-create/switch the logical project of a Space (`confidence: \"high\"` auto-applies with a 1-click undo card; `\"low\"` emits a 1-click confirmation card when already bound elsewhere). Projects may hold 0 repositories for pure planning/design domains. Refuses deleting a project with active tasks or linked designs (PROJECT_IN_USE).",
  pm_task:
    "Manage unified infinite-depth WorkNode tasks (accepts full UUIDs or unique 8+ hex char prefixes for `id`, `parentId`, `targetSiblingId`): `create` (supports `parentId`, nested `children[]` batch creation up to 30 total nodes & depth 5, `status: inbox|todo|doing|done`, `autoSummary`, `snapshot` with auto-filled optional `updatedAt`/`source`, `linkDesignIds`; defaults `bindCurrentSpace=true` in active Paseo Spaces and auto-inherits project `poolId`), `update` (incrementally merges `snapshot` fields, cycle-checked `parentId`, `autoSummary`, `force`), `transition` (atomically updates `status` + `autoSummary` + incrementally merged `snapshot`), `reparent` (`mode: set_parent | promote | demote` with cycle guards), `delete`, and `restore`. Supports optimistic concurrency (`expectedRevision`) and idempotency (`requestId`).",
  pm_idea_prompt:
    "Capture or archive inbox WorkNode ideas (`idea_create` / `idea_archive`), promote an idea in-place to a `todo` task keeping the same UUID (`idea_to_task`, set `keepIdea=true` only to duplicate) or into a standalone design (`idea_to_design`), or manage and render decoupled global prompt templates (`{{var}}`) backed by PromptStore. Accepts full UUIDs or unique 8+ hex char prefixes.",
  pm_link:
    "Link, unlink, or list M:N relationships in the plugin SQLite graph (`space_project`, `design_task`, `design_project`, `design_space`, `space_task`, `idea_origin`), or run `sync_space_to_task` (accepts full UUID or 8+ hex char taskId prefix) to attach all designs of a Space to a task without moving files.",
  design_create:
    "Create a standalone or linked design (`archetype`: `diagram` for single SVG/flowchart/ER, `spec` for architecture/DB/API, `ui` for interactive screens; optional `theme` preset, spatial `connections`/`storyOrder`, and `taskIds` accepting full UUIDs or 8+ hex char prefixes) in an independent `dsn-<id>` folder inside the plugin library. Returns an archetype-tailored `authoringGuide` and writes `README.md` + valid starter artboards — read `authoringGuide` instead of guessing canvas conventions. Does NOT require a task or repository; automatically binds to the current Space (`bindCurrentSpace=true`) so it appears immediately in the chat footer. NEVER create a `design/` folder inside a business repository.",
  design_mutate:
    "Perform collaboration updates inside a design: `add_decision` (never overwrites user-resolved decisions), `converge_decision` (settles open decisions with evidence without overwriting human resolutions), `record_change`, `add_report` (markdown/html/compare), `resolve_comments`, `set_tweaks`, `add_reference` (compresses screenshot to WebP), `rename`, or manage immutable version trees (`save_version`, `fork_version`, `switch_version`, `set_primary_version`).",
  design_check:
    "Run deterministic HTML5/CSS/SVG/a11y checks over a design's artboards and local stylesheets (offline self-containment, duplicate page chrome in diagram/spec, SVG geometry/overflow/crossing/overlap, unlabeled button controls, data-dc-id anchors, 390px phone reflow, APCA/WCAG/OKLCH token contrast, reduced-motion, font size >= 12px) and return actionable `fixSummary` and `nextStep` guidance. Supports optional `categories` and `artboardId` filters. Fix all errors before submitting for review.",
  design_transition:
    "Move a design to `in_review` (`submit_review`), start a revision (`start_revision`), mark `implementing` (`start_implementing`) or `delivered` (`mark_delivered`), or toggle manual archive (`archive` / `unarchive`). Agents cannot approve or lock baselines; only the user can.",
  design_share:
    "Publish a sanitized offline-ready read-only LAN/local share URL for a design, list active shares, or stop a running share.",
} as const;
export type AdminToolName = keyof typeof ADMIN_TOOL_DESCRIPTIONS;

export {
  AdminError,
  resolvePromptId,
  resolveTaskId,
  type AdminContext,
  type EnrichedDesignRecord,
  type TaskTransitionEvent,
} from "./admin/read-queries";
export {
  checkPoolDeletable,
  cleanupDeletedPoolData,
  syncSingleTaskDesignsToPool,
  type CleanupDeletedPoolDataInput,
  type CleanupDeletedPoolDataResult,
  type PoolDeletableCheckInput,
  type PoolDeletableCheckResult,
} from "./admin/board-ops";
export type { MigrateHistoricalOptions, MigrateHistoricalResult } from "./admin/migration";

export interface AdminServiceDeps {
  env?: Record<string, string | undefined>;
  boards?: BoardStore;
  taxonomy?: TaxonomyStore;
  links?: LinkStore;
  spaces?: SpaceStore;
  prompts?: PromptStore;
  stateBus?: WorkspaceStateBus;
  outbox?: Pick<TransactionalOutbox, "enqueue">;
  launches?: { taskIdsForWorkspace(wsId: string): Promise<string[]> };
  designs?: { statusForWorkspace(wsId: string, cwdKey?: string | null): Promise<{ count: number }> };
  onTaskDone?: (itemId: string) => Promise<void>;
  onTaskTransition?: (event: TaskTransitionEvent) => void | Promise<void>;
  onPoolDeleted?: (poolId: string, paseo?: unknown) => Promise<void>;
  onPoolUpdated?: (poolId: string, repoIds: readonly string[], paseo?: unknown) => Promise<void>;
  onHostObserved?: (paseo: unknown, workspaceId?: string | null) => void;
  extraWorkspaceIds?: () => Iterable<string>;
  cliPath?: string | null;
  resolveCliPath?: () => Promise<string | null>;
  loadRepos?: () => Promise<BoardProject[] | null>;
  loadWorkspaces?: () => Promise<Array<{ workspaceId: string; projectId?: string | null; name?: string | null; cwd: string; status?: string | null }>>;
  resolvePluginDirs?: () => Promise<string[]>;
  now?: () => number;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Deterministic self-describing contract manifest for automated Skill synchronization. */
export function getAdminSchemaManifest(): AdminSchemaManifest {
  const payload = buildAdminSchemaPayload(PLUGIN_ID, PLUGIN_VERSION);
  const schemaHash = `sha256:${createHash("sha256").update(stableStringify(payload)).digest("hex").slice(0, 16)}`;
  return { ...payload, schemaHash };
}

/**
 * Unified domain management service backing Paseo Agent Tools, CLI, and Stdio MCP.
 * Holds zero UI dependencies and enforces all safety invariants & cross-process locking.
 */
export class AdminService {
  readonly env: Record<string, string | undefined>;
  readonly boards: BoardStore;
  readonly taxonomy: TaxonomyStore;
  readonly links: LinkStore;
  readonly spaces: SpaceStore;
  readonly prompts: PromptStore;
  private readonly runtime: AdminRuntime;

  constructor(deps: AdminServiceDeps = {}) {
    this.env = deps.env ?? process.env;
    const dataRoot = pluginDataRoot(this.env);
    this.boards = deps.boards ?? new BoardStore(defaultStorageRoot(this.env));
    this.taxonomy = deps.taxonomy ?? new TaxonomyStore(dataRoot);
    this.links = deps.links ?? new LinkStore({ env: this.env });
    this.spaces = deps.spaces ?? new SpaceStore(dataRoot);
    this.prompts = deps.prompts ?? new PromptStore(dataRoot, this.boards);
    this.runtime = {
      env: this.env,
      boards: this.boards,
      taxonomy: this.taxonomy,
      links: this.links,
      spaces: this.spaces,
      prompts: this.prompts,
      stateBus: deps.stateBus,
      outbox: deps.outbox,
      launches: deps.launches,
      designs: deps.designs,
      onTaskDone: deps.onTaskDone,
      onTaskTransition: deps.onTaskTransition,
      onPoolDeleted: deps.onPoolDeleted,
      onPoolUpdated: deps.onPoolUpdated,
      onHostObserved: deps.onHostObserved,
      extraWorkspaceIds: deps.extraWorkspaceIds,
      cliPath: deps.cliPath ?? null,
      resolveCliPath: deps.resolveCliPath,
      loadRepos: deps.loadRepos ?? (async () => null),
      loadWorkspaces: deps.loadWorkspaces ?? (async () => []),
      resolvePluginDirs: deps.resolvePluginDirs ?? (async () => []),
      now: deps.now ?? Date.now,
    };
  }

  /** Resolves `<key>/<slug>` or unique `<slug>` against the design library with symlink/traversal guards. */
  resolveDesign(designIdOrSlug: string, ctx: AdminContext = {}) {
    return resolveDesign(this.runtime, designIdOrSlug, ctx);
  }

  overview(raw: PmOverviewInput = {}, ctx: AdminContext = {}) {
    return overview(this.runtime, raw, ctx);
  }

  query(raw: PmQueryInput, ctx: AdminContext = {}) {
    return query(this.runtime, raw, ctx);
  }

  get(raw: PmGetInput, ctx: AdminContext = {}) {
    return get(this.runtime, raw, ctx);
  }

  mutateProject(raw: PmProjectInput, ctx: AdminContext = {}) {
    return mutateProject(this.runtime, raw, ctx);
  }

  mutateTask(raw: PmTaskInput, ctx: AdminContext = {}) {
    return mutateTask(this.runtime, raw, ctx);
  }

  mutateIdeaPrompt(raw: PmIdeaPromptInput, ctx: AdminContext = {}) {
    return mutateIdeaPrompt(this.runtime, raw, ctx);
  }

  mutateLink(raw: PmLinkInput, ctx: AdminContext = {}) {
    return mutateLink(this.runtime, raw, ctx);
  }

  createDesign(raw: AdminDesignCreateInput, ctx: AdminContext = {}) {
    return createDesign(this.runtime, raw, ctx);
  }

  mutateDesign(raw: AdminDesignMutateInput | ExtendedAdminDesignMutateInput, ctx: AdminContext = {}) {
    return mutateDesign(this.runtime, raw, ctx);
  }

  checkDesign(raw: AdminDesignCheckInput, ctx: AdminContext = {}) {
    return checkDesign(this.runtime, raw, ctx);
  }

  transitionDesign(raw: AdminDesignTransitionInput, ctx: AdminContext = {}) {
    return transitionDesign(this.runtime, raw, ctx);
  }

  shareDesign(raw: AdminDesignShareInput, ctx: AdminContext = {}) {
    return shareDesign(this.runtime, raw, ctx);
  }

  migrateHistoricalData(options: MigrateHistoricalOptions = {}): Promise<MigrateHistoricalResult> {
    return migrateHistoricalData(this.runtime, options);
  }
}

export type { LinkEdge };
