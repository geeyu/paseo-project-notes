import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  buildAdminSchemaPayload,
  pmGetInputSchema,
  pmIdeaPromptInputSchema,
  pmLinkInputSchema,
  pmOverviewInputSchema,
  pmProjectInputSchema,
  pmQueryInputSchema,
  pmTaskInputSchema,
  adminDesignCheckInputSchema,
  adminDesignCreateInputSchema,
  adminDesignMutateInputSchema,
  adminDesignShareInputSchema,
  adminDesignTransitionInputSchema,
  type AdminDesignCheckInput,
  type AdminDesignCreateInput,
  type AdminDesignMutateInput,
  type AdminDesignShareInput,
  type AdminDesignTransitionInput,
  type AdminErrorCode,
  type AdminSchemaManifest,
  type PmGetInput,
  type PmIdeaPromptInput,
  type PmLinkInput,
  type PmOverviewInput,
  type PmProjectInput,
  type PmQueryInput,
  type PmTaskInput,
} from "../shared/admin-contract";
import {
  artboardKind,
  CANVAS_FILE,
  compareReportBodySchema,
  designDecisionSchema,
  effectiveDesignArchetype,
  isOpen,
  manifestSchema,
  MANIFEST_FILE,
  REPORTS_DIR,
  type Artboard,
  type DesignArchetype,
  type DesignDecision,
  type DesignKind,
  type DesignLifecycleState,
  type Manifest,
} from "../shared/canvas/design";
import { inferDesignIntent } from "../shared/canvas/intent";
import { designRef, parseDesignRef, type LinkEdge } from "../shared/links";
import { INBOX_PROJECT_ID, fieldsSchema, type BoardItem, type BoardProject, type LockableTaskField } from "../shared/schema";
import { checkPages } from "./canvas/check";
import { UI_TOKEN_PRESET_CSS, type UiTokenTheme } from "./canvas/color-gate";
import { compressToWebp } from "./canvas/compress";
import { keyFromDirectory, resolveInside } from "./canvas/paths";
import * as canvasStore from "./canvas/store";
import {
  designLibraryRoot,
  listDesigns,
  readDesignMeta,
  readDesignState,
  renameLibraryDesign,
  REPORT_LIBRARY_KEY,
  updateDesignMeta,
  type DesignLibraryEntry,
  type DesignMeta,
} from "./design-library";
import { buildLinkIndex, generateDesignKey, LinkStore } from "./links";
import { listExportRecords, publishReport, readDesignComments, readDesignManifest, reportRoot, stopExport } from "./report";
import { SpaceStore } from "./space-store";
import type { WorkspaceStateBus } from "./state-bus";
import { BoardStore, defaultStorageRoot, PLUGIN_ID, pluginDataRoot } from "./store";
import { applyTaxonomyOperation, TaxonomyStore } from "./taxonomy";

export const PLUGIN_VERSION = "0.23.0";

/**
 * Full agent-facing descriptions for the 12 core tools, shared identically by Paseo's in-session
 * `admin-tools.ts` and the external Stdio MCP server `mcp-stdio.ts`.
 */
export const ADMIN_TOOL_DESCRIPTIONS = {
  pm_overview:
    "Read a real-time compact snapshot of the current Space (linked tasks & designs), projects, kanban counts, and active/pending-review designs. Call this first before creating tasks or designs to avoid duplicates and discover context.",
  pm_query:
    "List and filter projects, repos, tasks, ideas, prompts, designs, spaces, links, reports, or active read-only shares.",
  pm_get:
    "Read full details, body/manifest, workflow/decisions, open comments, reports, and bidirectional links for one project, task, idea, prompt, design, or Space.",
  pm_project:
    "Create, update, bind code repositories to, or delete logical projects (pools). Projects may hold 0 repositories for pure planning/design domains. Refuses deleting a project with active tasks or linked designs (PROJECT_IN_USE).",
  pm_task:
    "Create, edit, transition kanban status (todo/doing/done), delete, or restore tasks. Supports immediate linking to designs (`linkDesignIds`) or the current Space (`bindCurrentSpace`), optimistic concurrency (`expectedRevision`), and idempotency (`requestId`).",
  pm_idea_prompt:
    "Capture or archive ideas, promote an idea directly into a task (`idea_to_task`) or standalone design (`idea_to_design`), or create/update/render global prompt templates (`{{var}}`). Prompts are global and unaffected by project filters.",
  pm_link:
    "Link, unlink, or list M:N relationships in links.json (`design_task`, `design_project`, `design_space`, `space_task`, `idea_origin`), or run `sync_space_to_task` to attach all designs of a Space to a task without moving files.",
  design_create:
    "Create a standalone or linked design (`archetype`: `diagram` for single SVG/flowchart/ER, `spec` for architecture/DB/API, `ui` for interactive screens; optional `theme` preset and spatial `connections`/`storyOrder`) in an independent `dsn-<id>` folder inside the plugin library. Does NOT require a task or repository; automatically binds to the current Space (`bindCurrentSpace=true`) so it appears immediately in the chat footer. NEVER create a `design/` folder inside a business repository.",
  design_mutate:
    "Perform collaboration updates inside a design: `add_decision` (never overwrites user-resolved decisions), `record_change`, `add_report` (markdown/html/compare), `resolve_comments`, `set_tweaks`, `add_reference` (compresses screenshot to WebP), or `rename`.",
  design_check:
    "Run deterministic HTML5/CSS checks over a design's artboards and local stylesheets (offline self-containment, data-dc-id anchors, 390px phone reflow, APCA/WCAG/OKLCH token contrast, accessibility, reduced-motion, font size >= 12px). Fix all errors before submitting for review.",
  design_transition:
    "Move a design to `in_review` (`submit_review`), start a revision (`start_revision`), or toggle manual archive (`archive` / `unarchive`). Agents cannot approve or lock baselines; only the user can.",
  design_share:
    "Publish a sanitized offline-ready read-only LAN/local share URL for a design, list active shares, or stop a running share.",
} as const;
export type AdminToolName = keyof typeof ADMIN_TOOL_DESCRIPTIONS;

export class AdminError extends Error {
  constructor(readonly code: AdminErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "AdminError";
  }
}

export interface AdminContext {
  workspaceId?: string | null;
  agentId?: string | null;
  cwd?: string | null;
  parentAgentId?: string | null;
  background?: boolean;
}

export interface AdminServiceDeps {
  env?: Record<string, string | undefined>;
  boards?: BoardStore;
  taxonomy?: TaxonomyStore;
  links?: LinkStore;
  spaces?: SpaceStore;
  stateBus?: WorkspaceStateBus;
  onTaskDone?: (itemId: string) => Promise<void>;
  cliPath?: string | null;
  resolveCliPath?: () => Promise<string | null>;
  loadRepos?: () => Promise<BoardProject[]>;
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

function defaultKindForArchetype(archetype: DesignArchetype | undefined): DesignKind {
  if (archetype === "diagram" || archetype === "spec") return "one-pager";
  return "prototype";
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function placeholderHtml(title: string, artboardTitle: string, archetype: DesignArchetype, theme?: UiTokenTheme): string {
  const safeTitle = escapeHtml(title);
  const safeArtboard = escapeHtml(artboardTitle);
  const hint = archetype === "diagram"
    ? "Replace with a self-contained interactive SVG diagram + detail panel."
    : archetype === "spec"
      ? "Replace with structured technical specification artboard (flowchart / architecture / ER / API)."
      : "Replace with interactive HTML prototype artboard.";
  if (theme) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle} · ${safeArtboard}</title>
<link rel="stylesheet" href="tokens.css">
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background-color: var(--color-bg-canvas); color: var(--color-text-primary); font: var(--font-size-base)/var(--font-line-height-normal) system-ui, sans-serif; padding: var(--space-5); }
  main { max-width: 560px; text-align: center; background-color: var(--color-bg-surface); border: var(--border-width-default) solid var(--color-border-subtle); border-radius: var(--radius-lg); padding: var(--space-6); }
  p { color: var(--color-text-secondary); }
  @media (max-width: 820px) { body { padding: var(--space-4); } }
</style>
</head>
<body>
  <main data-dc-id="placeholder">
    <h1>${safeArtboard}</h1>
    <p>${hint}</p>
  </main>
</body>
</html>
`;
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle} · ${safeArtboard}</title>
<style>
  :root { --bg: #f6f5f1; --ink: #18181b; --muted: #57534e; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--ink); font: 15px/1.6 system-ui, sans-serif; padding: 20px; }
  main { max-width: 560px; text-align: center; }
  p { color: var(--muted); }
  @media (max-width: 820px) { body { padding: 14px; } }
</style>
</head>
<body>
  <main data-dc-id="placeholder">
    <h1>${safeArtboard}</h1>
    <p>${hint}</p>
  </main>
</body>
</html>
`;
}

function renderTemplateVars(template: string, vars: Record<string, string>): { rendered: string; missing: string[] } {
  const missing = new Set<string>();
  const rendered = template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, rawKey: string) => {
    const key = rawKey.trim();
    if (Object.prototype.hasOwnProperty.call(vars, key)) return vars[key]!;
    missing.add(key);
    return match;
  });
  return { rendered, missing: [...missing] };
}

function linkedStylesheets(html: string): string[] {
  const hrefs: string[] = [];
  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = match[1] ?? "";
    const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const relValue = rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? "";
    if (!relValue.toLowerCase().split(/\s+/).includes("stylesheet")) continue;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const value = href?.[1] ?? href?.[2] ?? href?.[3];
    if (value) hrefs.push(value.replace(/&amp;/g, "&"));
  }
  return hrefs;
}

function referenceArtboardId(title: string): string {
  const base = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56);
  return base || "reference";
}

function looksLikeImage(head: Buffer): boolean {
  if (head.length >= 8 && head.readUInt32BE(0) === 0x89504e47) return true;
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
  if (head.length >= 12 && head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP") return true;
  if (head.length >= 12 && head.toString("ascii", 4, 8) === "ftyp") return /^(?:hei[cxms]|heis|mif1|msf1)$/.test(head.toString("ascii", 8, 12));
  return false;
}

export interface EnrichedDesignRecord {
  designId: string;
  key: string;
  slug: string;
  title: string;
  archetype: DesignArchetype;
  kind?: string;
  summary?: string;
  directory: string;
  projectId: string | null;
  projectName: string | null;
  taskIds: string[];
  workspaceIds: string[];
  lifecycleState: DesignLifecycleState;
  activeBaseline: string | null;
  workingVersion: string;
  openDecisions: number;
  openComments: number;
  reportCount: number;
  artboardCount: number;
  archived: boolean;
  updatedAt: string | null;
}

export interface MigrateHistoricalOptions {
  dryRun?: boolean;
}

export interface MigrateHistoricalResult {
  dryRun: boolean;
  scannedDesigns: number;
  linksAdded: number;
  designsLinkedToTasks: string[];
  designsLinkedToSpaces: string[];
  designsLinkedToProjects: string[];
  tasksPoolBackfilled: number;
  duplicatesArchived: string[];
  orphanedDesigns: string[];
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
  private readonly stateBus?: WorkspaceStateBus;
  private readonly onTaskDone?: (itemId: string) => Promise<void>;
  private readonly cliPath: string | null;
  private readonly resolveCliPath?: () => Promise<string | null>;
  private readonly loadRepos: () => Promise<BoardProject[]>;
  private readonly loadWorkspaces: () => Promise<Array<{ workspaceId: string; projectId?: string | null; name?: string | null; cwd: string; status?: string | null }>>;
  private readonly resolvePluginDirs: () => Promise<string[]>;
  private readonly now: () => number;

  constructor(deps: AdminServiceDeps = {}) {
    this.env = deps.env ?? process.env;
    this.boards = deps.boards ?? new BoardStore(defaultStorageRoot(this.env));
    this.taxonomy = deps.taxonomy ?? new TaxonomyStore(pluginDataRoot(this.env));
    this.links = deps.links ?? new LinkStore({ env: this.env });
    this.spaces = deps.spaces ?? new SpaceStore(pluginDataRoot(this.env));
    this.stateBus = deps.stateBus;
    this.onTaskDone = deps.onTaskDone;
    this.cliPath = deps.cliPath ?? null;
    this.resolveCliPath = deps.resolveCliPath;
    this.loadRepos = deps.loadRepos ?? (async () => []);
    this.loadWorkspaces = deps.loadWorkspaces ?? (async () => []);
    this.resolvePluginDirs = deps.resolvePluginDirs ?? (async () => []);
    this.now = deps.now ?? Date.now;
  }

  private designsRoot(): string {
    return designLibraryRoot(this.env);
  }

  private async allItems(): Promise<BoardItem[]> {
    const snapshots = await this.boards.readAll().catch(() => []);
    return snapshots.flatMap(snapshot => snapshot.items);
  }

  private async findItem(id: string): Promise<BoardItem | null> {
    const storeWithGetItem = this.boards as {
      getItem?: (itemId: string) => Promise<{ projectId: string; item: BoardItem } | null>;
    };
    if (typeof storeWithGetItem.getItem === "function") {
      const hit = await storeWithGetItem.getItem(id).catch(() => null);
      return hit?.item ?? null;
    }
    const items = await this.allItems();
    return items.find(item => item.id === id) ?? null;
  }

  private async listEnrichedDesigns(): Promise<EnrichedDesignRecord[]> {
    const root = this.designsRoot();
    const [entries, tax, meta, linkFile] = await Promise.all([
      listDesigns({ root }).catch(() => [] as DesignLibraryEntry[]),
      this.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      readDesignMeta(this.env).catch((): Record<string, DesignMeta> => ({})),
      this.links.read().catch(() => ({ version: 1 as const, revision: 0, edges: [], updatedAt: "" })),
    ]);
    const poolNames = new Map(tax.pools.map(pool => [pool.id, pool.name]));
    const index = buildLinkIndex(linkFile);
    const items = await this.allItems();
    const itemById = new Map(items.map(item => [item.id, item]));

    const records: EnrichedDesignRecord[] = [];
    for (const entry of entries) {
      if (entry.key === REPORT_LIBRARY_KEY) continue;
      const dir = path.join(root, entry.key, entry.slug);
      const ref = designRef(entry.key, entry.slug);
      const [manifest, state] = await Promise.all([
        readDesignManifest(dir).catch(() => null),
        readDesignState(dir).catch(() => null),
      ]);
      if (manifest?.kind === "report") continue;

      const entryMeta = meta[ref];
      const folderPool = meta[entry.key]?.poolId;
      const folderNoteId = /^note-(.+)$/.exec(entry.key)?.[1];
      const linkedTasks = index.tasksByDesign.get(ref) ?? [];
      const linkedSpaces = index.spacesByDesign.get(ref) ?? [];
      const linkedProject = index.projectByDesign.get(ref);

      const fallbackNoteId = entryMeta?.noteId !== undefined ? (entryMeta.noteId ?? undefined) : folderNoteId;
      const taskIds = [...new Set([...linkedTasks.map(t => t.taskId), ...(fallbackNoteId ? [fallbackNoteId] : [])])];
      const primaryTask = taskIds[0] ? itemById.get(taskIds[0]) : undefined;
      const projectId = linkedProject ?? (entryMeta?.poolId !== undefined ? entryMeta.poolId : folderPool !== undefined ? folderPool : (primaryTask?.poolId ?? null));
      const archetype = manifest?.archetype ?? effectiveDesignArchetype(manifest ? {
        kind: (manifest.kind as DesignKind) ?? "prototype",
        stages: manifest.stages?.map((s, i) => ({
          id: s.id,
          title: s.title,
          kind: (s.kind as "concept" | "structure" | "flow" | "screens" | "delivery" | "custom") ?? "custom",
          order: s.order ?? i,
        })),
        artboards: manifest.artboards.map(a => ({ id: a.id, title: a.title, file: a.file, width: a.width ?? 1440 })),
      } : null);

      records.push({
        designId: ref,
        key: entry.key,
        slug: entry.slug,
        title: manifest?.title || entry.title,
        archetype,
        ...(manifest?.kind ? { kind: manifest.kind } : {}),
        ...(manifest?.summary ? { summary: manifest.summary } : {}),
        directory: dir,
        projectId,
        projectName: projectId ? (poolNames.get(projectId) ?? projectId) : null,
        taskIds,
        workspaceIds: linkedSpaces,
        lifecycleState: state?.workflow.state ?? "drafting",
        activeBaseline: state?.workflow.activeBaseline ?? null,
        workingVersion: state?.workflow.workingVersion ?? "v1.0",
        openDecisions: state ? state.workflow.decisions.filter(d => d.status === "open").length : 0,
        openComments: state?.openComments ?? 0,
        reportCount: state?.reports.length ?? 0,
        artboardCount: manifest?.artboards.length ?? 0,
        archived: Boolean(entryMeta?.archived),
        updatedAt: entry.updatedAt,
      });
    }
    return records;
  }

  /** Resolves `<key>/<slug>` or unique `<slug>` against the design library with symlink/traversal guards. */
  async resolveDesign(designIdOrSlug: string, ctx: AdminContext = {}): Promise<{ key: string; slug: string; designId: string; dir: string }> {
    const raw = designIdOrSlug.trim();
    const root = this.designsRoot();
    const parsed = parseDesignRef(raw);
    if (parsed) {
      if (parsed.key === REPORT_LIBRARY_KEY) throw new AdminError("NOT_FOUND", `Design not found: ${raw}`);
      const candidate = path.join(root, parsed.key, parsed.slug);
      const keyStat = await lstat(path.join(root, parsed.key)).catch(() => null);
      const dirStat = await lstat(candidate).catch(() => null);
      if (!keyStat || keyStat.isSymbolicLink() || !dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new AdminError("NOT_FOUND", `Design not found: ${raw}`);
      }
      const safeDir = await resolveInside(root, root, path.join(parsed.key, parsed.slug)).catch(() => null);
      if (!safeDir) throw new AdminError("NOT_FOUND", `Design not found: ${raw}`);
      return { key: parsed.key, slug: parsed.slug, designId: designRef(parsed.key, parsed.slug), dir: safeDir };
    }
    const all = await listDesigns({ root }).catch(() => []);
    const matches = all.filter(entry => entry.slug === raw && entry.key !== REPORT_LIBRARY_KEY);
    if (matches.length === 1) {
      const hit = matches[0]!;
      return { key: hit.key, slug: hit.slug, designId: designRef(hit.key, hit.slug), dir: path.join(root, hit.key, hit.slug) };
    }
    if (matches.length > 1) {
      // Prefer a match attached to the caller's current Space or cwd key.
      const index = await this.links.snapshotIndex().catch(() => null);
      const spaceDesigns = ctx.workspaceId ? new Set(index?.designsBySpace.get(ctx.workspaceId) ?? []) : null;
      const cwdKey = ctx.cwd ? keyFromDirectory(ctx.cwd) : null;
      const scoped = matches.filter(entry =>
        (spaceDesigns?.has(designRef(entry.key, entry.slug))) || (cwdKey && entry.key === cwdKey),
      );
      if (scoped.length === 1) {
        const hit = scoped[0]!;
        return { key: hit.key, slug: hit.slug, designId: designRef(hit.key, hit.slug), dir: path.join(root, hit.key, hit.slug) };
      }
      throw new AdminError("VALIDATION_ERROR", `Ambiguous design slug "${raw}". Specify full designId: ${matches.map(m => designRef(m.key, m.slug)).join(", ")}`);
    }
    throw new AdminError("NOT_FOUND", `Design not found: ${raw}`);
  }

  // ---- 1. pm_overview ----------------------------------------------------------------

  async overview(raw: PmOverviewInput = {}, ctx: AdminContext = {}) {
    const input = pmOverviewInputSchema.parse(raw);
    const workspaceId = input.workspaceId ?? ctx.workspaceId ?? null;
    const include = new Set(input.include ?? (input.scope === "all"
      ? ["currentSpace", "projects", "boardSummary", "designs", "ideas", "prompts", "shares"]
      : ["currentSpace", "projects", "boardSummary", "designs"]));

    const [items, tax, designs, linkFile, exportsList] = await Promise.all([
      this.allItems(),
      this.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      this.listEnrichedDesigns(),
      this.links.read().catch(() => ({ version: 1 as const, revision: 0, edges: [], updatedAt: "" })),
      include.has("shares") ? listExportRecords({ root: reportRoot(this.env) }).catch(() => []) : Promise.resolve([]),
    ]);
    const index = buildLinkIndex(linkFile);
    const activeItems = items.filter(item => item.deletedAt === null);
    const tasks = activeItems.filter(item => item.kind === "task");
    const ideas = activeItems.filter(item => item.kind === "idea");
    const prompts = activeItems.filter(item => item.kind === "prompt");
    const activeDesigns = designs.filter(d => !d.archived);

    const out: Record<string, unknown> = {
      scope: input.scope,
      timestamp: new Date(this.now()).toISOString(),
    };

    if (include.has("currentSpace")) {
      const cwdKey = ctx.cwd ? keyFromDirectory(ctx.cwd) : null;
      const spaceTaskIds = workspaceId ? (index.tasksBySpace.get(workspaceId) ?? []) : [];
      const spaceDesignIds = new Set(workspaceId ? (index.designsBySpace.get(workspaceId) ?? []) : []);
      const spaceDesigns = activeDesigns.filter(d =>
        spaceDesignIds.has(d.designId)
        || (cwdKey && d.key === cwdKey)
        || spaceTaskIds.some(tid => d.taskIds.includes(tid)),
      );
      const spaceTasks = tasks.filter(t => spaceTaskIds.includes(t.id));
      out.currentSpace = {
        workspaceId,
        cwdDesignKey: cwdKey,
        linkedTasks: spaceTasks.map(t => ({
          id: t.id,
          title: t.title,
          status: t.status,
          workType: t.workType ?? "requirement",
          projectId: t.poolId ?? t.projectId,
          revision: t.revision,
          ...(t.origin ? { origin: t.origin } : {}),
          ...(t.lockedFields?.length ? { lockedFields: t.lockedFields } : {}),
          ...(t.snapshot ? { snapshot: t.snapshot } : {}),
        })),
        linkedDesigns: spaceDesigns.map(d => ({
          designId: d.designId, title: d.title, archetype: d.archetype, lifecycleState: d.lifecycleState,
          openDecisions: d.openDecisions, openComments: d.openComments,
        })),
      };
    }

    if (include.has("projects")) {
      out.projects = tax.pools.map(pool => {
        const poolTasks = tasks.filter(t => (t.poolId ?? t.projectId) === pool.id);
        const poolDesigns = activeDesigns.filter(d => d.projectId === pool.id);
        return {
          id: pool.id,
          name: pool.name,
          color: pool.color,
          repoIds: pool.repoIds,
          counts: {
            todo: poolTasks.filter(t => t.status === "todo").length,
            doing: poolTasks.filter(t => t.status === "doing").length,
            done: poolTasks.filter(t => t.status === "done").length,
            designs: poolDesigns.length,
          },
        };
      });
    }

    if (include.has("boardSummary")) {
      out.boardSummary = {
        tasks: {
          todo: tasks.filter(t => t.status === "todo").length,
          doing: tasks.filter(t => t.status === "doing").length,
          done: tasks.filter(t => t.status === "done").length,
          highPriorityActive: tasks.filter(t => t.status !== "done" && t.priority === "high").length,
        },
        ideas: ideas.length,
        prompts: prompts.length,
        designs: {
          total: activeDesigns.length,
          drafting: activeDesigns.filter(d => d.lifecycleState === "drafting").length,
          in_review: activeDesigns.filter(d => d.lifecycleState === "in_review").length,
          approved: activeDesigns.filter(d => d.lifecycleState === "approved").length,
          implementing: activeDesigns.filter(d => d.lifecycleState === "implementing").length,
          delivered: activeDesigns.filter(d => d.lifecycleState === "delivered").length,
          revising: activeDesigns.filter(d => d.lifecycleState === "revising").length,
          unlinked: activeDesigns.filter(d => d.taskIds.length === 0).length,
        },
      };
    }

    if (include.has("designs")) {
      const cap = input.scope === "all" ? 50 : 12;
      out.designs = activeDesigns.slice(0, cap).map(d => ({
        designId: d.designId,
        title: d.title,
        archetype: d.archetype,
        projectId: d.projectId,
        projectName: d.projectName,
        taskIds: d.taskIds,
        workspaceIds: d.workspaceIds,
        lifecycleState: d.lifecycleState,
        activeBaseline: d.activeBaseline,
        openDecisions: d.openDecisions,
        openComments: d.openComments,
        updatedAt: d.updatedAt,
      }));
    }

    if (include.has("ideas")) {
      out.ideas = ideas.slice(0, 20).map(i => ({ id: i.id, title: i.title, projectId: i.poolId ?? null, updatedAt: i.updatedAt }));
    }

    if (include.has("prompts")) {
      out.prompts = prompts.slice(0, 20).map(p => ({ id: p.id, title: p.title, tags: p.tags ?? [], pinned: p.pinned, updatedAt: p.updatedAt }));
    }

    if (include.has("shares")) {
      out.shares = exportsList.filter(e => e.status === "serving").map(e => ({ id: e.id, title: e.title, url: e.url, scope: e.scope, designKey: e.designKey, designSlug: e.designSlug }));
    }

    return out;
  }

  // ---- 2. pm_query -------------------------------------------------------------------

  async query(raw: PmQueryInput) {
    const input = pmQueryInputSchema.parse(raw);
    const needle = input.query?.trim().toLowerCase() ?? "";

    if (input.entity === "projects") {
      const tax = await this.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] }));
      let pools = tax.pools;
      if (needle) pools = pools.filter(p => `${p.name} ${p.id}`.toLowerCase().includes(needle));
      return { entity: "projects", total: pools.length, items: pools.slice(0, input.limit) };
    }

    if (input.entity === "repos") {
      let repos = await this.loadRepos().catch(() => []);
      if (needle) repos = repos.filter(r => `${r.name} ${r.id} ${r.path}`.toLowerCase().includes(needle));
      return { entity: "repos", total: repos.length, items: repos.slice(0, input.limit) };
    }

    if (input.entity === "links") {
      let edges = await this.links.list();
      if (input.taskId) {
        const taskId = input.taskId;
        edges = edges.filter(edge => edge.fromId === taskId || edge.toId === taskId);
      }
      if (input.workspaceId) {
        const workspaceId = input.workspaceId;
        edges = edges.filter(edge => edge.fromId === workspaceId || edge.toId === workspaceId);
      }
      if (input.projectId) {
        const projectId = input.projectId;
        edges = edges.filter(edge => edge.fromId === projectId || edge.toId === projectId);
      }
      if (needle) {
        edges = edges.filter(edge => `${edge.relation} ${edge.fromId} ${edge.toId}`.toLowerCase().includes(needle));
      }
      return { entity: "links", total: edges.length, items: edges.slice(0, input.limit) };
    }

    if (input.entity === "shares") {
      let records = await listExportRecords({ root: reportRoot(this.env) }).catch(() => []);
      if (!input.includeArchived) records = records.filter(r => r.status === "serving");
      if (needle) records = records.filter(r => `${r.title} ${r.id} ${r.designSlug ?? ""}`.toLowerCase().includes(needle));
      records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return { entity: "shares", total: records.length, items: records.slice(0, input.limit) };
    }

    if (input.entity === "spaces") {
      const [file, live, linkIndex] = await Promise.all([
        this.spaces.read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
        this.loadWorkspaces().catch(() => []),
        this.links.snapshotIndex().catch(() => null),
      ]);
      const byId = new Map<string, Record<string, unknown>>();
      for (const entry of Object.values(file.entries)) {
        if (!input.includeArchived && entry.state === "archived") continue;
        byId.set(entry.workspaceId, {
          workspaceId: entry.workspaceId,
          key: entry.key,
          title: entry.title,
          projectId: entry.poolId ?? entry.projectId,
          state: entry.state,
          taskIds: linkIndex?.tasksBySpace.get(entry.workspaceId) ?? [],
          designIds: linkIndex?.designsBySpace.get(entry.workspaceId) ?? [],
          updatedAt: entry.updatedAt,
        });
      }
      for (const ws of live) {
        const existing = byId.get(ws.workspaceId);
        byId.set(ws.workspaceId, {
          ...(existing ?? {}),
          workspaceId: ws.workspaceId,
          title: existing?.title ?? ws.name ?? ws.workspaceId,
          cwd: ws.cwd,
          cwdDesignKey: keyFromDirectory(ws.cwd),
          status: ws.status ?? "active",
          taskIds: linkIndex?.tasksBySpace.get(ws.workspaceId) ?? [],
          designIds: linkIndex?.designsBySpace.get(ws.workspaceId) ?? [],
        });
      }
      let rows = [...byId.values()];
      if (input.workspaceId) rows = rows.filter(r => r.workspaceId === input.workspaceId);
      if (input.taskId) rows = rows.filter(r => Array.isArray(r.taskIds) && r.taskIds.includes(input.taskId));
      if (needle) rows = rows.filter(r => JSON.stringify(r).toLowerCase().includes(needle));
      return { entity: "spaces", total: rows.length, items: rows.slice(0, input.limit) };
    }

    if (input.entity === "designs" || input.entity === "reports") {
      let designs = await this.listEnrichedDesigns();
      if (!input.includeArchived) designs = designs.filter(d => !d.archived);
      if (input.projectId) {
        designs = input.projectId === "unassigned"
          ? designs.filter(d => !d.projectId)
          : designs.filter(d => d.projectId === input.projectId);
      }
      if (input.lifecycleState) designs = designs.filter(d => d.lifecycleState === input.lifecycleState);
      if (input.archetype) designs = designs.filter(d => d.archetype === input.archetype);
      if (input.taskId) designs = designs.filter(d => d.taskIds.includes(input.taskId!));
      if (input.workspaceId) designs = designs.filter(d => d.workspaceIds.includes(input.workspaceId!));
      if (input.unlinkedOnly) designs = designs.filter(d => d.taskIds.length === 0);
      if (needle) {
        designs = designs.filter(d => `${d.title} ${d.slug} ${d.designId} ${d.summary ?? ""} ${d.projectName ?? ""}`.toLowerCase().includes(needle));
      }
      if (input.entity === "reports") {
        const allReports: Array<Record<string, unknown>> = [];
        for (const d of designs) {
          const state = await readDesignState(d.directory).catch(() => null);
          for (const report of state?.reports ?? []) {
            allReports.push({ ...report, designId: d.designId, designTitle: d.title, projectId: d.projectId });
          }
        }
        return { entity: "reports", total: allReports.length, items: allReports.slice(0, input.limit) };
      }
      return { entity: "designs", total: designs.length, items: designs.slice(0, input.limit) };
    }

    // tasks | ideas | prompts
    const wantKind = input.entity === "tasks" ? "task" : input.entity === "ideas" ? "idea" : "prompt";
    const [all, linkIndex] = await Promise.all([
      this.allItems(),
      this.links.snapshotIndex().catch(() => null),
    ]);
    let rows = all.filter(item => item.kind === wantKind);
    rows = rows.filter(item => (input.includeTrash ? item.deletedAt !== null : item.deletedAt === null));
    if (wantKind === "task") {
      if (input.status) rows = rows.filter(item => item.status === input.status);
      else if (!input.includeDone && !input.includeTrash) rows = rows.filter(item => item.status !== "done");
      if (input.workType) rows = rows.filter(item => (item.workType ?? "requirement") === input.workType);
    }
    if (input.projectId && wantKind !== "prompt") {
      rows = input.projectId === "unassigned"
        ? rows.filter(item => !item.poolId && item.projectId === INBOX_PROJECT_ID)
        : rows.filter(item => (item.poolId ?? item.projectId) === input.projectId);
    }
    if (input.workspaceId && wantKind === "task") {
      const wsTasks = new Set(linkIndex?.tasksBySpace.get(input.workspaceId) ?? []);
      rows = rows.filter(item => wsTasks.has(item.id));
    }
    if (needle) {
      rows = rows.filter(item => `${item.title} ${item.body} ${(item.tags ?? []).join(" ")}`.toLowerCase().includes(needle));
    }
    rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
    const projected = rows.slice(0, input.limit).map(item => ({
      id: item.id,
      kind: item.kind,
      title: item.title,
      status: item.kind === "task" ? item.status : undefined,
      workType: item.kind === "task" ? (item.workType ?? "requirement") : undefined,
      priority: item.priority,
      pinned: item.pinned,
      projectId: item.kind === "prompt" ? null : (item.poolId ?? (item.projectId === INBOX_PROJECT_ID ? null : item.projectId)),
      repoId: item.repoId ?? null,
      parentId: item.parentId ?? null,
      due: item.due ?? null,
      tags: item.tags ?? [],
      revision: item.revision,
      ...(item.kind === "task" ? { designIds: (linkIndex?.designsByTask.get(item.id) ?? []).map(d => d.designId) } : {}),
      updatedAt: item.updatedAt,
    }));
    return { entity: input.entity, total: rows.length, items: projected };
  }

  // ---- 3. pm_get ---------------------------------------------------------------------

  async get(raw: PmGetInput, ctx: AdminContext = {}) {
    const input = pmGetInputSchema.parse(raw);
    const include = new Set(input.include ?? ["links", "manifest", "workflow", "comments", "reports"]);

    if (input.entity === "project") {
      const tax = await this.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] }));
      const pool = tax.pools.find(p => p.id === input.id);
      if (!pool) throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
      const [tasks, designs] = await Promise.all([
        this.query({ entity: "tasks", projectId: pool.id, includeDone: false, limit: 100 }),
        this.query({ entity: "designs", projectId: pool.id, limit: 100 }),
      ]);
      return { project: pool, activeTasks: tasks.items, designs: designs.items };
    }

    if (input.entity === "space") {
      const [file, live, linkIndex] = await Promise.all([
        this.spaces.read().catch(() => ({ version: 1 as const, entries: {}, log: [] })),
        this.loadWorkspaces().catch(() => []),
        this.links.snapshotIndex().catch(() => null),
      ]);
      const stored = Object.values(file.entries).find(e => e.workspaceId === input.id || e.key === input.id);
      const ws = live.find(w => w.workspaceId === input.id);
      if (!stored && !ws) throw new AdminError("NOT_FOUND", `Space not found: ${input.id}`);
      const workspaceId = ws?.workspaceId ?? stored!.workspaceId;
      const cwdDesignKey = ws?.cwd ? keyFromDirectory(ws.cwd) : null;
      const designIds = new Set(linkIndex?.designsBySpace.get(workspaceId) ?? []);
      if (cwdDesignKey) {
        const legacy = await listDesigns({ root: this.designsRoot() }).catch(() => []);
        for (const d of legacy) if (d.key === cwdDesignKey) designIds.add(designRef(d.key, d.slug));
      }
      return {
        workspaceId,
        title: stored?.title ?? ws?.name ?? workspaceId,
        state: stored?.state ?? ws?.status ?? "active",
        cwd: ws?.cwd ?? null,
        cwdDesignKey,
        taskIds: linkIndex?.tasksBySpace.get(workspaceId) ?? [],
        designIds: [...designIds],
      };
    }

    if (input.entity === "design") {
      const resolved = await this.resolveDesign(input.id, ctx);
      const [manifestRead, state, comments, tweaks, linkIndex, meta] = await Promise.all([
        canvasStore.readManifest(resolved.dir, resolved.slug, resolved.key, this.env),
        readDesignState(resolved.dir),
        readDesignComments(resolved.dir).catch(() => []),
        canvasStore.readTweakValues(resolved.dir, resolved.slug, resolved.key, this.env).catch(() => ({})),
        this.links.snapshotIndex().catch(() => null),
        readDesignMeta(this.env).catch((): Record<string, DesignMeta> => ({})),
      ]);
      const manifest = manifestRead.manifest;
      const openComments = comments.filter(c => c.status !== "resolved");
      const entryMeta = meta[resolved.designId];
      const folderNoteId = /^note-(.+)$/.exec(resolved.key)?.[1];
      const linkedTasks = linkIndex?.tasksByDesign.get(resolved.designId) ?? [];
      const taskIds = [...new Set([...linkedTasks.map(t => t.taskId), ...(entryMeta?.noteId ? [entryMeta.noteId] : folderNoteId ? [folderNoteId] : [])])];
      return {
        designId: resolved.designId,
        key: resolved.key,
        slug: resolved.slug,
        directory: resolved.dir,
        archetype: effectiveDesignArchetype(manifest),
        archived: Boolean(entryMeta?.archived),
        ...(include.has("manifest") ? { manifest } : {}),
        ...(include.has("workflow") ? { workflow: state.workflow } : {}),
        ...(include.has("comments") ? { comments: include.has("resolvedComments") ? comments : openComments } : {}),
        ...(include.has("reports") ? { reports: state.reports } : {}),
        ...(include.has("tweaks") ? { tweakValues: tweaks } : {}),
        ...(include.has("links") ? {
          links: {
            projectId: linkIndex?.projectByDesign.get(resolved.designId) ?? entryMeta?.poolId ?? null,
            taskIds,
            workspaceIds: linkIndex?.spacesByDesign.get(resolved.designId) ?? [],
          },
        } : {}),
      };
    }

    // task | idea | prompt
    const item = await this.findItem(input.id);
    if (!item || item.kind !== input.entity) throw new AdminError("NOT_FOUND", `${input.entity} not found: ${input.id}`);
    const [linkIndex, all, history] = await Promise.all([
      this.links.snapshotIndex().catch(() => null),
      include.has("children") ? this.allItems() : Promise.resolve([]),
      include.has("history") ? this.boards.readHistory(item.projectId, item.id).catch(() => null) : Promise.resolve(null),
    ]);
    return {
      ...item,
      ...(include.has("children") && item.kind === "task" ? { children: all.filter(c => c.parentId === item.id && c.deletedAt === null).map(c => ({ id: c.id, title: c.title, status: c.status })) } : {}),
      ...(include.has("links") ? {
        links: item.kind === "task"
          ? {
            designIds: (linkIndex?.designsByTask.get(item.id) ?? []).map(d => d.designId),
            workspaceIds: linkIndex?.spacesByTask.get(item.id) ?? [],
            originIdeaIds: linkIndex?.originsByTarget.get(`task:${item.id}`) ?? [],
          }
          : item.kind === "idea"
            ? { promotedTo: linkIndex?.targetsByIdea.get(item.id) ?? [] }
            : {},
      } : {}),
      ...(history ? { history: history.versions } : {}),
    };
  }

  private assertWritableActor(ctx: AdminContext, domain = "project state"): void {
    if (ctx.background || ctx.parentAgentId) {
      throw new AdminError("FORBIDDEN_AGENT_ACTION", `Subagents and background helpers have read-only access to ${domain}`);
    }
  }

  // ---- 4. pm_project -----------------------------------------------------------------

  async mutateProject(raw: PmProjectInput, ctx: AdminContext = {}) {
    this.assertWritableActor(ctx, "projects");
    const input = pmProjectInputSchema.parse(raw);
    const current = await this.taxonomy.read();
    if (input.action === "create") {
      let createdId = "";
      const next = await this.taxonomy.write(current.revision, value => {
        const afterCreate = applyTaxonomyOperation(value, { type: "pool.create", name: input.name, ...(input.color ? { color: input.color } : {}) });
        const created = afterCreate.pools.find(p => !value.pools.some(old => old.id === p.id)) ?? afterCreate.pools.at(-1)!;
        createdId = created.id;
        return input.repoIds?.length
          ? applyTaxonomyOperation(afterCreate, { type: "pool.update", id: created.id, repoIds: input.repoIds })
          : afterCreate;
      });
      const finalPool = next.pools.find(p => p.id === createdId) ?? next.pools.at(-1)!;
      return { project: finalPool, revision: next.revision };
    }
    if (input.action === "update") {
      if (!current.pools.some(p => p.id === input.id)) throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
      const next = await this.taxonomy.write(current.revision, value =>
        applyTaxonomyOperation(value, {
          type: "pool.update",
          id: input.id,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.color !== undefined ? { color: input.color } : {}),
          ...(input.repoIds !== undefined ? { repoIds: input.repoIds } : {}),
        }),
      );
      return { project: next.pools.find(p => p.id === input.id), revision: next.revision };
    }
    // delete
    if (!current.pools.some(p => p.id === input.id)) throw new AdminError("NOT_FOUND", `Project not found: ${input.id}`);
    const [items, linkIndex] = await Promise.all([this.allItems(), this.links.snapshotIndex()]);
    const hasTasks = items.some(item => item.deletedAt === null && item.kind === "task" && (item.poolId ?? item.projectId) === input.id);
    const hasDesigns = (linkIndex.designsByProject.get(input.id)?.length ?? 0) > 0;
    if (hasTasks || hasDesigns) {
      throw new AdminError("PROJECT_IN_USE", `Project ${input.id} still has active tasks or linked designs`);
    }
    const next = await this.taxonomy.write(current.revision, value =>
      applyTaxonomyOperation(value, { type: "pool.delete", id: input.id }),
    );
    return { deleted: input.id, revision: next.revision };
  }

  // ---- 5. pm_task --------------------------------------------------------------------

  async mutateTask(raw: PmTaskInput, ctx: AdminContext = {}) {
    const input = pmTaskInputSchema.parse(raw);
    const requestId = input.requestId ?? `admin-${randomUUID()}`;
    this.assertWritableActor(ctx, "project tasks");

    if (input.action === "create") {
      const tax = await this.taxonomy.read().catch(() => null);
      const poolId = input.projectId === "unassigned" ? null : (input.projectId ?? null);
      if (poolId && tax && tax.pools.length > 0 && !tax.pools.some(p => p.id === poolId)) {
        throw new AdminError("VALIDATION_ERROR", `Unknown project/pool id: ${poolId}. Valid ids: ${tax.pools.map(p => p.id).join(", ")}`);
      }
      let repoId = input.repoId ?? null;
      if (!repoId && poolId) {
        const pool = tax?.pools.find(p => p.id === poolId);
        repoId = pool?.repoIds[0] ?? null;
      }
      const fields = fieldsSchema.parse({
        kind: "task",
        title: input.title,
        body: input.body,
        status: input.status,
        priority: input.priority,
        pinned: input.pinned,
        due: input.due ?? null,
        tags: input.tags ?? [],
        parentId: input.parentId ?? null,
        poolId,
        repoId,
        workType: input.workType,
        ...(input.origin ? { origin: input.origin } : {}),
        ...(input.snapshot !== undefined ? { snapshot: input.snapshot } : {}),
      });
      // Validate all design links up front so an invalid designId never leaves an orphan task.
      const resolvedDesigns = await Promise.all((input.linkDesignIds ?? []).map(arg => this.resolveDesign(arg, ctx)));
      const written = await this.boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId,
        operation: { type: "create", fields },
      });
      const linkedDesigns: string[] = [];
      for (const resolved of resolvedDesigns) {
        await this.links.link({ relation: "design_task", fromType: "design", fromId: resolved.designId, toType: "task", toId: written.itemId, role: "primary" });
        await updateDesignMeta(resolved.key, resolved.slug, { noteId: written.itemId, ...(poolId ? { poolId } : {}) }, this.env).catch(() => undefined);
        linkedDesigns.push(resolved.designId);
      }
      if (input.bindCurrentSpace && ctx.workspaceId) {
        const indexBefore = await this.links.snapshotIndex().catch(() => null);
        const existingSpaceTaskIds = (indexBefore?.tasksBySpace.get(ctx.workspaceId) ?? []).filter(id => id !== written.itemId);
        // Prevent cross-task design contamination when a second task is created inside an already-bound Space.
        const shouldSyncDesigns = input.syncDesigns !== undefined ? input.syncDesigns : existingSpaceTaskIds.length === 0;
        if (shouldSyncDesigns) {
          const synced = await this.links.syncSpaceToTask(ctx.workspaceId, written.itemId);
          for (const id of synced.syncedDesignIds) if (!linkedDesigns.includes(id)) linkedDesigns.push(id);
        } else {
          await this.links.link({
            relation: "space_task",
            fromType: "space",
            fromId: ctx.workspaceId,
            toType: "task",
            toId: written.itemId,
          });
        }
      }
      const item = written.board.items.find(i => i.id === written.itemId)!;
      this.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "board");
      return { task: item, replayed: written.replayed, linkedDesigns };
    }

    const existing = await this.findItem(input.id);
    if (!existing || existing.kind !== "task") throw new AdminError("NOT_FOUND", `Task not found: ${input.id}`);
    const expectedRevision = input.expectedRevision ?? existing.revision;
    if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
      throw new AdminError("CONFLICT_REVISION", `Task ${input.id} revision is ${existing.revision}, expected ${input.expectedRevision}`);
    }

    if (input.action === "delete" || input.action === "restore") {
      const written = await this.boards.write({
        projectId: existing.projectId,
        requestId,
        operation: { type: input.action, id: existing.id, expectedRevision },
      });
      this.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "board");
      return { task: written.board.items.find(i => i.id === existing.id), replayed: written.replayed };
    }

    const patch: Record<string, unknown> = {};
    const locked = new Set<LockableTaskField>(existing.lockedFields ?? []);
    if (input.action === "transition") {
      if (input.status !== existing.status && locked.has("status") && !input.force) {
        throw new AdminError("FORBIDDEN_AGENT_ACTION", "Task field 'status' was explicitly locked by the user; pass force=true only on explicit user instruction");
      }
      patch.status = input.status;
    } else {
      const checkLock = (field: LockableTaskField, changed: boolean) => {
        if (changed && locked.has(field) && !input.force) {
          throw new AdminError("FORBIDDEN_AGENT_ACTION", `Task field '${field}' was explicitly locked by the user; pass force=true only on explicit user instruction`);
        }
      };
      if (input.title !== undefined) { checkLock("title", input.title !== existing.title); patch.title = input.title; }
      if (input.body !== undefined) patch.body = input.body;
      if (input.projectId !== undefined) {
        const nextPoolId = input.projectId === "unassigned" ? null : input.projectId;
        checkLock("poolId", nextPoolId !== (existing.poolId ?? null));
        const tax = await this.taxonomy.read().catch(() => null);
        if (nextPoolId && tax && tax.pools.length > 0 && !tax.pools.some(p => p.id === nextPoolId)) {
          throw new AdminError("VALIDATION_ERROR", `Unknown project/pool id: ${nextPoolId}`);
        }
        patch.poolId = nextPoolId;
        if (input.repoId === undefined && nextPoolId && tax) {
          const nextPool = tax.pools.find(p => p.id === nextPoolId);
          if (nextPool && (!existing.repoId || !nextPool.repoIds.includes(existing.repoId))) {
            patch.repoId = nextPool.repoIds[0] ?? null;
          }
        }
      }
      if (input.repoId !== undefined) { checkLock("repoId", input.repoId !== (existing.repoId ?? null)); patch.repoId = input.repoId; }
      if (input.status !== undefined) { checkLock("status", input.status !== existing.status); patch.status = input.status; }
      if (input.workType !== undefined) { checkLock("workType", input.workType !== existing.workType); patch.workType = input.workType; }
      if (input.priority !== undefined) { checkLock("priority", input.priority !== existing.priority); patch.priority = input.priority; }
      if (input.pinned !== undefined) patch.pinned = input.pinned;
      if (input.due !== undefined) patch.due = input.due;
      if (input.tags !== undefined) patch.tags = input.tags;
      if (input.parentId !== undefined) patch.parentId = input.parentId;
      if (input.snapshot !== undefined) patch.snapshot = input.snapshot;
    }
    const written = await this.boards.write({
      projectId: existing.projectId,
      requestId,
      operation: { type: "update", id: existing.id, expectedRevision, fields: fieldsSchema.partial().parse(patch) },
    });
    const updatedTask = written.board.items.find(i => i.id === existing.id);
    // Keep single-task designs' project ownership aligned when a task moves pools.
    if (patch.poolId !== undefined && patch.poolId !== existing.poolId) {
      const nextPoolId = patch.poolId as string | null;
      const linkIndex = await this.links.snapshotIndex().catch(() => null);
      for (const link of linkIndex?.designsByTask.get(existing.id) ?? []) {
        const peerTasks = linkIndex?.tasksByDesign.get(link.designId) ?? [];
        if (peerTasks.length > 1) continue;
        const parsed = parseDesignRef(link.designId);
        if (!parsed) continue;
        await updateDesignMeta(parsed.key, parsed.slug, { poolId: nextPoolId }, this.env).catch(() => undefined);
        await this.links.unlink({ relation: "design_project", fromType: "design", fromId: link.designId }).catch(() => undefined);
        if (nextPoolId) {
          await this.links.link({ relation: "design_project", fromType: "design", fromId: link.designId, toType: "project", toId: nextPoolId }).catch(() => undefined);
        }
      }
    }
    const linkIndexAfter = await this.links.snapshotIndex().catch(() => null);
    const affectedSpaces = [...(linkIndexAfter?.spacesByTask.get(existing.id) ?? [])];
    if (ctx.workspaceId && !affectedSpaces.includes(ctx.workspaceId)) affectedSpaces.push(ctx.workspaceId);
    this.stateBus?.emit([...affectedSpaces, "*"], "board");
    if (existing.status !== "done" && updatedTask?.status === "done") {
      await this.onTaskDone?.(existing.id).catch(() => undefined);
    }
    return { task: updatedTask, replayed: written.replayed };
  }

  // ---- 6. pm_idea_prompt -------------------------------------------------------------

  async mutateIdeaPrompt(raw: PmIdeaPromptInput, ctx: AdminContext = {}) {
    this.assertWritableActor(ctx, "ideas and prompts");
    const input = pmIdeaPromptInputSchema.parse(raw);

    if (input.action === "idea_create") {
      const requestId = input.requestId ?? `admin-${randomUUID()}`;
      const fields = fieldsSchema.parse({
        kind: "idea",
        title: input.title,
        body: input.body,
        status: "todo",
        priority: input.priority,
        pinned: input.pinned,
        tags: input.tags ?? [],
        poolId: input.projectId === "unassigned" ? null : (input.projectId ?? null),
      });
      const written = await this.boards.write({ projectId: INBOX_PROJECT_ID, requestId, operation: { type: "create", fields } });
      return { idea: written.board.items.find(i => i.id === written.itemId), replayed: written.replayed };
    }

    if (input.action === "idea_archive") {
      const idea = await this.findItem(input.id);
      if (!idea || idea.kind !== "idea") throw new AdminError("NOT_FOUND", `Idea not found: ${input.id}`);
      const written = await this.boards.write({
        projectId: idea.projectId,
        requestId: input.requestId ?? `admin-${randomUUID()}`,
        operation: { type: "delete", id: idea.id, expectedRevision: idea.revision },
      });
      return { archived: idea.id, replayed: written.replayed };
    }

    if (input.action === "idea_to_task") {
      const idea = await this.findItem(input.id);
      if (!idea || idea.kind !== "idea" || idea.deletedAt !== null) throw new AdminError("NOT_FOUND", `Active idea not found: ${input.id}`);
      const created = await this.mutateTask({
        action: "create",
        title: idea.title,
        body: idea.body,
        projectId: input.projectId ?? idea.poolId ?? null,
        workType: input.workType,
        priority: idea.priority,
        tags: idea.tags,
        requestId: input.requestId,
      }, ctx);
      const createdTask = created.task!;
      await this.links.link({ relation: "idea_origin", fromType: "idea", fromId: idea.id, toType: "task", toId: createdTask.id });
      if (!input.keepIdea) {
        await this.boards.write({
          projectId: idea.projectId,
          requestId: `promote-${idea.id}`,
          operation: { type: "delete", id: idea.id, expectedRevision: idea.revision },
        }).catch(() => undefined);
      }
      return { sourceIdeaId: idea.id, task: createdTask, linkCreated: "idea_origin" };
    }

    if (input.action === "idea_to_design") {
      const idea = await this.findItem(input.id);
      if (!idea || idea.kind !== "idea" || idea.deletedAt !== null) throw new AdminError("NOT_FOUND", `Active idea not found: ${input.id}`);
      const slug = input.slug ?? `idea-${idea.id.slice(0, 8)}`;
      const created = await this.createDesign({
        slug,
        title: idea.title,
        archetype: input.archetype,
        description: idea.body.slice(0, 3900) || undefined,
        projectId: input.projectId ?? idea.poolId ?? null,
        taskIds: [],
        bindCurrentSpace: input.bindCurrentSpace,
        artboards: [{ id: "overview", title: idea.title, width: 1440, layout: input.archetype === "diagram" ? "diagram" : "flow" }],
      }, ctx);
      await this.links.link({ relation: "idea_origin", fromType: "idea", fromId: idea.id, toType: "design", toId: created.designId });
      if (!input.keepIdea) {
        await this.boards.write({
          projectId: idea.projectId,
          requestId: `promote-design-${idea.id}`,
          operation: { type: "delete", id: idea.id, expectedRevision: idea.revision },
        }).catch(() => undefined);
      }
      return { sourceIdeaId: idea.id, design: created, linkCreated: "idea_origin" };
    }

    if (input.action === "prompt_create") {
      const fields = fieldsSchema.parse({
        kind: "prompt",
        title: input.title,
        body: input.body,
        status: "todo",
        priority: "normal",
        pinned: input.pinned,
        tags: input.tags ?? [],
        poolId: null,
      });
      const written = await this.boards.write({
        projectId: INBOX_PROJECT_ID,
        requestId: input.requestId ?? `admin-${randomUUID()}`,
        operation: { type: "create", fields },
      });
      return { prompt: written.board.items.find(i => i.id === written.itemId), replayed: written.replayed };
    }

    const prompt = await this.findItem(input.id);
    if (!prompt || prompt.kind !== "prompt" || prompt.deletedAt !== null) throw new AdminError("NOT_FOUND", `Prompt not found: ${input.id}`);

    if (input.action === "prompt_render") {
      const template = prompt.body || prompt.title;
      const { rendered, missing } = renderTemplateVars(template, input.vars);
      return { id: prompt.id, title: prompt.title, rendered, missingVariables: missing };
    }

    if (input.action === "prompt_delete") {
      const written = await this.boards.write({
        projectId: prompt.projectId,
        requestId: input.requestId ?? `admin-${randomUUID()}`,
        operation: { type: "delete", id: prompt.id, expectedRevision: prompt.revision },
      });
      return { deleted: prompt.id, replayed: written.replayed };
    }

    const patch: Record<string, unknown> = {};
    if (input.title !== undefined) patch.title = input.title;
    if (input.body !== undefined) patch.body = input.body;
    if (input.tags !== undefined) patch.tags = input.tags;
    if (input.pinned !== undefined) patch.pinned = input.pinned;
    const written = await this.boards.write({
      projectId: prompt.projectId,
      requestId: input.requestId ?? `admin-${randomUUID()}`,
      operation: { type: "update", id: prompt.id, expectedRevision: prompt.revision, fields: fieldsSchema.partial().parse(patch) },
    });
    return { prompt: written.board.items.find(i => i.id === prompt.id), replayed: written.replayed };
  }

  // ---- 7. pm_link --------------------------------------------------------------------

  async mutateLink(raw: PmLinkInput, ctx: AdminContext = {}) {
    const input = pmLinkInputSchema.parse(raw);
    if (input.action !== "list") this.assertWritableActor(ctx, "project links");
    if (input.action === "list") {
      const edges = await this.links.list({
        ...(input.relation ? { relation: input.relation } : {}),
        ...(input.fromType ? { fromType: input.fromType } : {}),
        ...(input.fromId ? { fromId: input.fromId } : {}),
        ...(input.toType ? { toType: input.toType } : {}),
        ...(input.toId ? { toId: input.toId } : {}),
      });
      return { total: edges.length, edges };
    }

    if (input.action === "sync_space_to_task") {
      const task = await this.findItem(input.taskId);
      if (!task || task.kind !== "task" || task.deletedAt !== null) {
        throw new AdminError("NOT_FOUND", `Task not found: ${input.taskId}`);
      }
      const extraDesignRefs: string[] = [];
      const workspaces = await this.loadWorkspaces().catch(() => []);
      const ws = workspaces.find(w => w.workspaceId === input.workspaceId);
      const cwd = ws?.cwd ?? (ctx.workspaceId === input.workspaceId ? ctx.cwd : null);
      if (cwd) {
        const wsKey = keyFromDirectory(cwd);
        const legacy = await listDesigns({ root: this.designsRoot() }).catch(() => []);
        for (const entry of legacy) if (entry.key === wsKey) extraDesignRefs.push(designRef(entry.key, entry.slug));
      }
      const synced = await this.links.syncSpaceToTask(input.workspaceId, input.taskId, { extraDesignRefs, role: input.role });
      for (const ref of synced.syncedDesignIds) {
        const parsed = parseDesignRef(ref);
        if (parsed) {
          await updateDesignMeta(parsed.key, parsed.slug, { noteId: input.taskId, ...(task.poolId ? { poolId: task.poolId } : {}) }, this.env).catch(() => undefined);
        }
      }
      this.stateBus?.emit([input.workspaceId, "*"], "link");
      return { workspaceId: input.workspaceId, taskId: input.taskId, ...synced };
    }

    if (input.action === "link") {
      let fromId = input.fromId;
      let toId = input.toId;
      if (input.fromType === "design") fromId = (await this.resolveDesign(fromId, ctx)).designId;
      if (input.toType === "design") toId = (await this.resolveDesign(toId, ctx)).designId;
      const result = await this.links.link({
        relation: input.relation,
        fromType: input.fromType,
        fromId,
        toType: input.toType,
        toId,
        ...(input.role ? { role: input.role } : {}),
      });
      // Keep design-meta.json aligned for legacy readers.
      if (input.relation === "design_project" || input.relation === "design_task") {
        const parsed = parseDesignRef(fromId);
        if (parsed) {
          await updateDesignMeta(
            parsed.key,
            parsed.slug,
            input.relation === "design_project" ? { poolId: toId } : { noteId: toId },
            this.env,
          ).catch(() => undefined);
        }
      }
      if (input.fromType === "space") this.stateBus?.emit([fromId, "*"], "link");
      else if (input.toType === "space") this.stateBus?.emit([toId, "*"], "link");
      else if (ctx.workspaceId) this.stateBus?.emit([ctx.workspaceId, "*"], "link");
      else this.stateBus?.emitAll("link");
      return result;
    }

    // unlink
    let fromId = input.fromId;
    let toId = input.toId;
    if (input.fromType === "design" && fromId) fromId = (await this.resolveDesign(fromId, ctx).catch(() => ({ designId: fromId! }))).designId;
    if (input.toType === "design" && toId) toId = (await this.resolveDesign(toId, ctx).catch(() => ({ designId: toId! }))).designId;
    const removed = await this.links.unlink({
      ...(input.relation ? { relation: input.relation } : {}),
      ...(input.fromType ? { fromType: input.fromType } : {}),
      ...(fromId ? { fromId } : {}),
      ...(input.toType ? { toType: input.toType } : {}),
      ...(toId ? { toId } : {}),
    });
    const touchedDesigns = new Set<string>();
    const touchedSpaces = new Set<string>(["*"]);
    if (ctx.workspaceId) touchedSpaces.add(ctx.workspaceId);
    for (const edge of removed.removedEdges) {
      if (edge.fromType === "space") touchedSpaces.add(edge.fromId);
      if (edge.toType === "space") touchedSpaces.add(edge.toId);
      if (edge.fromType === "design" && (edge.relation === "design_project" || edge.relation === "design_task")) {
        touchedDesigns.add(edge.fromId);
      }
    }
    if (touchedDesigns.size > 0) {
      const index = await this.links.snapshotIndex();
      for (const ref of touchedDesigns) {
        const parsed = parseDesignRef(ref);
        if (!parsed) continue;
        const remainingTasks = index.tasksByDesign.get(ref) ?? [];
        await updateDesignMeta(parsed.key, parsed.slug, {
          poolId: index.projectByDesign.get(ref) ?? null,
          noteId: remainingTasks[0]?.taskId ?? null,
        }, this.env).catch(() => undefined);
      }
    }
    if (touchedSpaces.size > 1) this.stateBus?.emit([...touchedSpaces], "link");
    else this.stateBus?.emitAll("link");
    return { removed: removed.removed };
  }

  // ---- 8. design_create --------------------------------------------------------------

  async createDesign(raw: AdminDesignCreateInput, ctx: AdminContext = {}) {
    this.assertWritableActor(ctx, "designs");
    const input = adminDesignCreateInputSchema.parse(raw);
    const inferredIntent = inferDesignIntent(`${input.title} ${input.description ?? ""}`);
    const archetype: DesignArchetype = input.archetype ?? (input.kind === "one-pager" ? (inferredIntent.archetype === "diagram" ? "diagram" : "spec") : inferredIntent.archetype);
    const kind: DesignKind = input.kind ?? defaultKindForArchetype(archetype);
    const manifest: Manifest = manifestSchema.parse({
      version: 1,
      title: input.title,
      kind,
      archetype,
      ...(input.description ? { description: input.description } : {}),
      ...(input.overview ? { overview: input.overview } : {}),
      ...(input.stages ? { stages: input.stages } : {}),
      artboards: input.artboards.map(ab => ({ ...ab, file: ab.file ?? `${ab.id}.html` })),
      ...(input.connections?.length ? { connections: input.connections } : {}),
      ...(input.storyOrder?.length ? { storyOrder: input.storyOrder } : {}),
    });

    // Independent decoupled design key (`dsn-<8hex>`), never welded to task or cwd hash.
    const key = generateDesignKey();
    const keyRoot = path.join(this.designsRoot(), key);
    const dir = path.join(keyRoot, input.slug);
    await mkdir(keyRoot, { recursive: true });
    await writeFile(path.join(keyRoot, CANVAS_FILE), `${JSON.stringify({ version: 1, designKey: key }, null, 2)}\n`, "utf8");
    try {
      await mkdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new AdminError("ALREADY_EXISTS", `Design already exists at ${key}/${input.slug}`);
      throw error;
    }
    try {
      await writeFile(path.join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      if (input.theme) {
        await writeFile(path.join(dir, "tokens.css"), UI_TOKEN_PRESET_CSS[input.theme], "utf8");
      }
      for (const artboard of manifest.artboards) {
        if (artboardKind(artboard) !== "html") continue;
        await writeFile(path.join(dir, artboard.file), placeholderHtml(manifest.title, artboard.title, archetype, input.theme), "utf8");
      }
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    const ref = designRef(key, input.slug);
    const workspaceId = input.workspaceId ?? ctx.workspaceId ?? null;
    const projectId = input.projectId === "unassigned" ? null : (input.projectId ?? null);
    const taskIds = [...new Set(input.taskIds ?? [])];

    if (projectId) {
      await this.links.setDesignProject(ref, projectId);
    }
    if (taskIds.length) {
      await this.links.setDesignTasks(ref, taskIds, "primary");
    }
    if (input.bindCurrentSpace && workspaceId) {
      await this.links.bindDesignToSpace(ref, workspaceId, ctx.agentId ?? undefined);
    }
    await updateDesignMeta(key, input.slug, {
      ...(projectId ? { poolId: projectId } : {}),
      ...(taskIds[0] ? { noteId: taskIds[0] } : {}),
    }, this.env).catch(() => undefined);
    this.stateBus?.emit(workspaceId ? [workspaceId, "*"] : "*", "design");

    return {
      designId: ref,
      key,
      slug: input.slug,
      archetype,
      ...(input.theme ? { theme: input.theme, tokensFile: path.join(dir, "tokens.css") } : {}),
      directory: dir,
      manifest,
      links: {
        projectId,
        taskIds,
        workspaceIds: input.bindCurrentSpace && workspaceId ? [workspaceId] : [],
      },
    };
  }

  // ---- 9. design_mutate --------------------------------------------------------------

  async mutateDesign(raw: AdminDesignMutateInput, ctx: AdminContext = {}) {
    this.assertWritableActor(ctx, "designs");
    const input = adminDesignMutateInputSchema.parse(raw);
    const resolved = await this.resolveDesign(input.designId, ctx);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    if (input.op === "rename") {
      const renamed = await renameLibraryDesign(resolved.key, resolved.slug, input.title, this.env);
      this.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "design");
      return { designId: resolved.designId, title: renamed.title };
    }

    if (input.op === "converge_decision") {
      try {
        const res = await canvasStore.convergeDecision(
          resolved.dir,
          resolved.slug,
          {
            decisionId: input.decisionId,
            status: input.status,
            ...(input.chosenOptionId !== undefined ? { chosenOptionId: input.chosenOptionId } : {}),
            resolutionNote: input.resolutionNote,
            actor: "agent",
            ...(input.evidence ? { evidence: input.evidence } : {}),
          },
          nowIso,
          resolved.key,
          this.env,
        );
        this.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "design");
        return { designId: resolved.designId, ...res };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.includes("DECISION_RESOLVED")) throw new AdminError("FORBIDDEN_AGENT_ACTION", msg);
        throw error;
      }
    }

    if (input.op === "add_decision") {
      const id = input.id ?? `d-${randomBytes(4).toString("hex")}`;
      const decision: DesignDecision = designDecisionSchema.parse({
        id,
        title: input.title,
        ...(input.context ? { context: input.context } : {}),
        ...(input.stageId ? { stageId: input.stageId } : {}),
        ...(input.artboardId ? { artboardId: input.artboardId } : {}),
        blocking: input.blocking ?? true,
        options: input.options.map((opt, idx) => ({
          id: opt.id ?? `option-${idx + 1}`,
          label: opt.label,
          ...(opt.description ? { description: opt.description } : {}),
          ...(opt.recommended !== undefined ? { recommended: opt.recommended } : {}),
        })),
        status: "open",
        createdAt: nowIso,
      });
      try {
        return await canvasStore.addDecision(resolved.dir, resolved.slug, decision, nowIso, resolved.key, this.env);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.includes("DECISION_RESOLVED")) throw new AdminError("FORBIDDEN_AGENT_ACTION", msg);
        throw error;
      }
    }

    if (input.op === "record_change") {
      return canvasStore.recordRevisionChange(
        resolved.dir,
        resolved.slug,
        {
          ...(input.artboardId ? { artboardId: input.artboardId } : {}),
          ...(input.stageId ? { stageId: input.stageId } : {}),
          kind: input.kind,
          summary: input.summary,
        },
        nowIso,
        resolved.key,
        this.env,
      );
    }

    if (input.op === "add_report") {
      let content: string;
      if (input.format === "compare") {
        let parsedCompare: unknown = input.compare;
        if (!parsedCompare && input.content) {
          try { parsedCompare = JSON.parse(input.content); }
          catch { throw new AdminError("VALIDATION_ERROR", "format compare requires valid JSON content"); }
        }
        if (!parsedCompare) throw new AdminError("VALIDATION_ERROR", "format compare requires compare object or JSON content");
        const validated = compareReportBodySchema.parse(parsedCompare);
        content = `${JSON.stringify(validated, null, 2)}\n`;
      } else {
        if (!input.content?.trim()) throw new AdminError("VALIDATION_ERROR", `format ${input.format} requires non-empty content`);
        content = input.content;
      }
      const workflow = await canvasStore.readWorkflow(resolved.dir, resolved.slug, resolved.key, this.env);
      const report = await canvasStore.addReport(
        resolved.dir,
        resolved.slug,
        {
          id: input.id ?? `r-${randomBytes(4).toString("hex")}`,
          title: input.title,
          kind: input.kind,
          format: input.format,
          ...(input.summary ? { summary: input.summary } : {}),
          ...(input.stageId ? { stageId: input.stageId } : {}),
          baselineVersion: workflow.activeBaseline,
          createdBy: "agent",
          ...(input.fileName ? { fileName: input.fileName } : {}),
          content,
        },
        nowIso,
        resolved.key,
        this.env,
      );
      return { designId: resolved.designId, report, reportsDir: REPORTS_DIR };
    }

    if (input.op === "resolve_comments") {
      const result = await canvasStore.resolveComments(resolved.dir, resolved.slug, input.resolutions, nowMs, resolved.key, this.env);
      let revisionId: string | undefined;
      if (result.resolved.length > 0) {
        const summary = input.resolutions.map(r => r.note.trim()).filter(Boolean).slice(0, 3).join("; ").slice(0, 480);
        const snap = await canvasStore.captureRevisionSnapshot(
          resolved.dir,
          resolved.slug,
          { trigger: "resolve", commentNumbers: result.resolved, ...(summary ? { summary } : {}), now: nowMs },
          resolved.key,
          this.env,
        ).catch(() => null);
        revisionId = snap?.id;
      }
      return { designId: resolved.designId, ...result, ...(revisionId ? { revisionId } : {}) };
    }

    if (input.op === "set_tweaks") {
      const { unused } = await canvasStore.setTweaks(resolved.dir, resolved.slug, input.tweaks, resolved.key, this.env);
      return { designId: resolved.designId, count: input.tweaks.length, unused };
    }

    // add_reference
    if (!path.isAbsolute(input.source)) throw new AdminError("VALIDATION_ERROR", `source must be an absolute path: ${input.source}`);
    const ext = path.extname(input.source).toLowerCase();
    if (![".png", ".jpg", ".jpeg", ".webp", ".heic", ".heif"].includes(ext)) {
      throw new AdminError("VALIDATION_ERROR", `Unsupported image extension: ${ext || "(none)"}`);
    }
    const info = await stat(input.source).catch(() => null);
    if (!info?.isFile()) throw new AdminError("NOT_FOUND", `Reference file not found: ${input.source}`);
    if (info.size > 25 * 1024 * 1024) throw new AdminError("VALIDATION_ERROR", `Reference image exceeds 25 MB limit (${info.size} bytes)`);
    const magic = Buffer.alloc(16);
    const fh = await open(input.source, "r").catch(() => null);
    if (!fh) throw new AdminError("NOT_FOUND", `Reference file unreadable: ${input.source}`);
    try {
      const { bytesRead } = await fh.read(magic, 0, 16, 0);
      if (!looksLikeImage(magic.subarray(0, bytesRead))) {
        throw new AdminError("VALIDATION_ERROR", `File is not a supported image: ${input.source}`);
      }
    } finally {
      await fh.close().catch(() => undefined);
    }
    const read = await canvasStore.readManifest(resolved.dir, resolved.slug, resolved.key, this.env);
    if (!read.manifest) throw new AdminError("NOT_FOUND", read.error);
    const pair = input.pairWith ? read.manifest.artboards.find(a => a.id === input.pairWith) : undefined;
    if (input.pairWith && !pair) throw new AdminError("NOT_FOUND", `Artboard ${input.pairWith} not found in ${resolved.designId}`);
    const existingIds = new Set(read.manifest.artboards.map(a => a.id));
    let id = referenceArtboardId(input.title);
    for (let n = 2; existingIds.has(id); n++) id = `${referenceArtboardId(input.title)}-${n}`;
    const pluginDirs = await this.resolvePluginDirs().catch(() => []);
    const outFile = path.join(resolved.dir, "references", `${id}.webp`);
    const compressed = await compressToWebp(input.source, outFile, { pluginDirs, allowOriginalFallback: true });
    if (compressed.width < 160 || compressed.width > 4096 || compressed.height < 120 || compressed.height > 8192) {
      await rm(outFile, { force: true }).catch(() => undefined);
      throw new AdminError(
        "VALIDATION_ERROR",
        `Reference image is ${compressed.width}x${compressed.height}, outside the artboard range (160-4096 wide, 120-8192 high)`,
      );
    }
    const artboard: Artboard = {
      id,
      title: input.title,
      kind: "image",
      file: `references/${id}.webp`,
      width: compressed.width,
      height: compressed.height,
      group: pair?.group ?? pair?.title ?? input.title,
      ...(input.pairWith ? { pairWith: input.pairWith } : {}),
      ...(input.note ? { note: input.note } : {}),
    };
    await canvasStore.addArtboard(resolved.dir, resolved.slug, artboard, input.pairWith, resolved.key, this.env);
    return { designId: resolved.designId, artboardId: id, width: compressed.width, height: compressed.height, bytes: compressed.bytes };
  }

  // ---- 10. design_check --------------------------------------------------------------

  async checkDesign(raw: AdminDesignCheckInput, ctx: AdminContext = {}) {
    const input = adminDesignCheckInputSchema.parse(raw);
    const target = input.designId ?? input.slug;
    if (!target) throw new AdminError("VALIDATION_ERROR", "designId (or slug) is required");
    const resolved = await this.resolveDesign(target, ctx);
    const read = await canvasStore.readManifest(resolved.dir, resolved.slug, resolved.key, this.env);
    if (!read.manifest) throw new AdminError("NOT_FOUND", read.error);
    const realDir = await realpath(resolved.dir).catch(() => resolved.dir);
    const pages: { file: string; html: string; reflow: boolean }[] = [];
    const styles: { file: string; css: string }[] = [];
    const seenStyles = new Set<string>();
    for (const artboard of read.manifest.artboards) {
      if (artboardKind(artboard) !== "html") continue;
      const pagePath = await resolveInside(resolved.dir, resolved.dir, artboard.file).catch(() => null);
      if (!pagePath) continue;
      const html = await readFile(pagePath, "utf8").catch(() => null);
      if (html === null) continue;
      pages.push({ file: artboard.file, html, reflow: artboard.height == null });
      for (const href of linkedStylesheets(html)) {
        if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) continue;
        const clean = (href.split(/[?#]/)[0] ?? "").trim();
        if (!clean) continue;
        const abs = await resolveInside(resolved.dir, path.dirname(pagePath), clean).catch(() => null);
        if (!abs || seenStyles.has(abs)) continue;
        const rel = path.relative(realDir, abs);
        seenStyles.add(abs);
        const css = await readFile(abs, "utf8").catch(() => null);
        if (css !== null) styles.push({ file: rel.split(path.sep).join("/"), css });
      }
    }
    const archetype = effectiveDesignArchetype(read.manifest);
    const findings = checkPages([...pages, ...styles], { archetype });
    const errors = findings.filter(f => f.level === "error").length;
    const warnings = findings.length - errors;
    return { designId: resolved.designId, pages: pages.length, stylesheets: styles.length, errors, warnings, findings };
  }

  // ---- 11. design_transition ---------------------------------------------------------

  async transitionDesign(raw: AdminDesignTransitionInput, ctx: AdminContext = {}) {
    this.assertWritableActor(ctx, "designs");
    const input = adminDesignTransitionInputSchema.parse(raw);
    const resolved = await this.resolveDesign(input.designId, ctx);
    const ts = this.now();
    const nowIso = new Date(ts).toISOString();

    if (input.action === "submit_review") {
      const workflow = await canvasStore.submitReview(resolved.dir, resolved.slug, nowIso, resolved.key, this.env);
      const snap = await canvasStore.captureRevisionSnapshot(resolved.dir, resolved.slug, { trigger: "review", now: ts }, resolved.key, this.env).catch(() => null);
      this.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "design");
      return { designId: resolved.designId, state: workflow.state, workflow, ...(snap ? { revisionSnapshotId: snap.id } : {}) };
    }
    if (input.action === "start_revision") {
      const workflow = await canvasStore.startRevision(resolved.dir, resolved.slug, input.reason, nowIso, resolved.key, this.env);
      this.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "design");
      return { designId: resolved.designId, state: workflow.state, workflow };
    }
    if (input.action === "start_implementing") {
      const res = await canvasStore.reconcileDesignWorkflow(
        resolved.dir,
        resolved.slug,
        {
          targetState: "implementing",
          actor: "agent",
          reason: input.reason || input.summary || "Started implementation",
          evidence: {
            ...(input.commit ? { commit: input.commit } : {}),
            ...(input.taskId ? { taskId: input.taskId } : {}),
          },
          ...(input.force ? { force: true } : {}),
        },
        nowIso,
        resolved.key,
        this.env,
      );
      if (!res.changed && res.workflow.userLockedState && !input.force && res.workflow.state !== "implementing") {
        throw new AdminError("FORBIDDEN_AGENT_ACTION", `Design ${resolved.designId} state was locked by the user; pass force=true only on explicit user instruction`);
      }
      this.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "design");
      return { designId: resolved.designId, state: res.workflow.state, workflow: res.workflow };
    }
    if (input.action === "mark_delivered") {
      const res = await canvasStore.reconcileDesignWorkflow(
        resolved.dir,
        resolved.slug,
        {
          targetState: "delivered",
          actor: "agent",
          reason: input.summary || input.reason || "Design implemented and verified",
          evidence: {
            ...(input.commit ? { commit: input.commit } : {}),
            ...(input.taskId ? { taskId: input.taskId } : {}),
          },
          delivery: {
            ...(input.commit ? { commit: input.commit } : {}),
            ...(input.branch ? { branch: input.branch } : {}),
            ...(input.taskId ? { taskId: input.taskId } : {}),
            summary: input.summary || input.reason || "Design implemented and delivered",
          },
          convergeRemainingOpen: input.convergeOpenDecisions !== false,
          ...(input.force ? { force: true } : {}),
        },
        nowIso,
        resolved.key,
        this.env,
      );
      if (!res.changed && res.workflow.userLockedState && !input.force && res.workflow.state !== "delivered") {
        throw new AdminError("FORBIDDEN_AGENT_ACTION", `Design ${resolved.designId} state was locked by the user; pass force=true only on explicit user instruction`);
      }
      this.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "design");
      return { designId: resolved.designId, state: res.workflow.state, workflow: res.workflow, settledDecisionIds: res.settledDecisionIds };
    }
    const archived = input.action === "archive";
    const meta = await updateDesignMeta(resolved.key, resolved.slug, { archived }, this.env);
    this.stateBus?.emit(ctx.workspaceId ? [ctx.workspaceId, "*"] : "*", "design");
    return { designId: resolved.designId, archived: Boolean(meta.archived) };
  }

  // ---- 12. design_share --------------------------------------------------------------

  async shareDesign(raw: AdminDesignShareInput, ctx: AdminContext = {}) {
    const input = adminDesignShareInputSchema.parse(raw);
    if (input.action !== "list") this.assertWritableActor(ctx, "design shares");
    const root = reportRoot(this.env);
    if (input.action === "list") {
      const exports = await listExportRecords({ root });
      return { exports: exports.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
    }
    if (input.action === "stop") {
      return stopExport(input.exportId, { root });
    }
    const resolved = await this.resolveDesign(input.designId, ctx);
    const cliPath = this.cliPath ?? (this.resolveCliPath ? await this.resolveCliPath().catch(() => null) : null);
    return publishReport({
      root,
      env: this.env,
      ...(cliPath ? { cliPath } : {}),
      request: {
        scope: "design",
        designDir: resolved.dir,
        key: resolved.key,
        slug: resolved.slug,
        ...(input.title ? { title: input.title } : {}),
      },
      ...(input.local ? { local: true } : {}),
      ...(input.host ? { host: input.host } : {}),
      ...(input.port ? { port: input.port } : {}),
    });
  }

  // ---- Historical Data Washer (Idempotent Migration) ---------------------------------

  /**
   * Washes historical plugin data into `links.json` + consistent metadata:
   * 1) Maps every `note-<uuid>/<slug>` design to `design_task` + `design_project`
   * 2) Maps every `ws-<sha256(cwd)[:12]>/<slug>` design to its live Paseo `workspaceId` (`design_space`) and repo's `projectId`
   * 3) Maps all `launches/*.json` workspace <-> task records into `space_task` (and propagates Space designs to bound tasks)
   * 4) Backfills `poolId` on active/done tasks whose `projectId` maps cleanly to a pool's bound repo
   * 5) Optionally cleans/archives unlinked standalone duplicate folders whose exact slug already lives under a task.
   */
  async migrateHistoricalData(options: MigrateHistoricalOptions = {}): Promise<MigrateHistoricalResult> {
    const dryRun = options.dryRun === true;
    const root = this.designsRoot();

    const [entries, items, tax, workspaces, meta, linkFile] = await Promise.all([
      listDesigns({ root }).catch(() => [] as DesignLibraryEntry[]),
      this.allItems(),
      this.taxonomy.read().catch(() => ({ revision: 0, pools: [], filters: [] })),
      this.loadWorkspaces().catch(() => []),
      readDesignMeta(this.env).catch((): Record<string, DesignMeta> => ({})),
      this.links.read().catch(() => ({ version: 1 as const, revision: 0, edges: [], updatedAt: "" })),
    ]);

    const itemById = new Map(items.map(i => [i.id, i]));
    const poolByRepo = new Map<string, string>();
    for (const pool of [...tax.pools].sort((a, b) => a.order - b.order)) {
      for (const repoId of pool.repoIds) {
        if (!poolByRepo.has(repoId)) poolByRepo.set(repoId, pool.id);
      }
    }
    const wsByHash = new Map<string, { workspaceId: string; projectId?: string | null; cwd: string }>();
    for (const ws of workspaces) {
      if (!ws.cwd) continue;
      wsByHash.set(keyFromDirectory(ws.cwd), ws);
    }

    const existingIds = new Set(linkFile.edges.map(e => e.id));
    const result: MigrateHistoricalResult = {
      dryRun,
      scannedDesigns: 0,
      linksAdded: 0,
      designsLinkedToTasks: [],
      designsLinkedToSpaces: [],
      designsLinkedToProjects: [],
      tasksPoolBackfilled: 0,
      duplicatesArchived: [],
      orphanedDesigns: [],
    };

    const addEdge = async (edge: Parameters<LinkStore["link"]>[0]) => {
      const id = `${edge.relation}:${edge.fromId}->${edge.toId}`;
      if (existingIds.has(id)) return false;
      existingIds.add(id);
      result.linksAdded += 1;
      if (!dryRun) await this.links.link(edge);
      return true;
    };

    // Track slugs already owned by a task or workspace so standalone exact-slug duplicates can be identified cleanly.
    const canonicalSlugs = new Map<string, string>();
    for (const entry of entries) {
      const m = /^note-(.+)$/.exec(entry.key);
      if (m && itemById.has(m[1]!)) {
        canonicalSlugs.set(entry.slug, designRef(entry.key, entry.slug));
      } else if (entry.key.startsWith("ws-") && !canonicalSlugs.has(entry.slug)) {
        canonicalSlugs.set(entry.slug, designRef(entry.key, entry.slug));
      }
    }

    // 0. Ingest historical launches/*.json to link workspaceId <-> taskId (`space_task`)
    const taskByWorkspace = new Map<string, string>();
    const launchesDir = path.join(pluginDataRoot(this.env), "launches");
    const launchFiles = await readdir(launchesDir).catch(() => [] as string[]);
    for (const name of launchFiles) {
      if (!name.endsWith(".json")) continue;
      const raw = await readFile(path.join(launchesDir, name), "utf8").catch(() => null);
      if (!raw) continue;
      let parsed: { workspaceId?: unknown; itemId?: unknown; agentId?: unknown } | null = null;
      try { parsed = JSON.parse(raw) as { workspaceId?: unknown; itemId?: unknown; agentId?: unknown }; } catch { continue; }
      const wsId = typeof parsed?.workspaceId === "string" && parsed.workspaceId.trim() ? parsed.workspaceId.trim() : null;
      const itemId = typeof parsed?.itemId === "string" && parsed.itemId.trim() ? parsed.itemId.trim() : null;
      if (!wsId || !itemId || !itemById.has(itemId)) continue;
      taskByWorkspace.set(wsId, itemId);
      await addEdge({
        relation: "space_task",
        fromType: "space",
        fromId: wsId,
        toType: "task",
        toId: itemId,
        ...(typeof parsed?.agentId === "string" && parsed.agentId ? { agentId: parsed.agentId } : {}),
      });
    }

    for (const entry of entries) {
      if (entry.key === REPORT_LIBRARY_KEY) continue;
      result.scannedDesigns += 1;
      const ref = designRef(entry.key, entry.slug);
      const entryMeta = meta[ref];
      const folderNoteId = /^note-(.+)$/.exec(entry.key)?.[1];
      let linkedAny = false;

      // 1. Task link from note-<uuid> or design-meta.noteId
      const taskId = entryMeta?.noteId ?? folderNoteId ?? null;
      const task = taskId ? itemById.get(taskId) : undefined;
      if (taskId && task) {
        linkedAny = true;
        if (await addEdge({ relation: "design_task", fromType: "design", fromId: ref, toType: "task", toId: taskId, role: "primary" })) {
          result.designsLinkedToTasks.push(`${ref} -> ${taskId}`);
        }
        const taskPool = task.poolId ?? (task.repoId ? poolByRepo.get(task.repoId) : null) ?? (task.projectId !== INBOX_PROJECT_ID ? poolByRepo.get(task.projectId) ?? null : null);
        if (taskPool) {
          if (await addEdge({ relation: "design_project", fromType: "design", fromId: ref, toType: "project", toId: taskPool })) {
            result.designsLinkedToProjects.push(`${ref} -> ${taskPool}`);
          }
          if (!dryRun && entryMeta?.poolId === undefined) {
            await updateDesignMeta(entry.key, entry.slug, { poolId: taskPool, noteId: taskId }, this.env).catch(() => undefined);
          }
        }
      }

      // 2. Space link from ws-<hash> matched against live Paseo workspaces
      const matchedWs = wsByHash.get(entry.key);
      if (matchedWs) {
        linkedAny = true;
        if (await addEdge({ relation: "design_space", fromType: "design", fromId: ref, toType: "space", toId: matchedWs.workspaceId })) {
          result.designsLinkedToSpaces.push(`${ref} -> ${matchedWs.workspaceId}`);
        }
        const wsTaskId = !task ? taskByWorkspace.get(matchedWs.workspaceId) : undefined;
        const wsTask = wsTaskId ? itemById.get(wsTaskId) : undefined;
        if (wsTaskId && wsTask) {
          if (await addEdge({ relation: "design_task", fromType: "design", fromId: ref, toType: "task", toId: wsTaskId, role: "primary" })) {
            result.designsLinkedToTasks.push(`${ref} -> ${wsTaskId}`);
          }
        }
        const wsPool = (matchedWs.projectId ? poolByRepo.get(matchedWs.projectId) ?? null : null)
          ?? wsTask?.poolId
          ?? (wsTask?.repoId ? poolByRepo.get(wsTask.repoId) ?? null : null);
        if (wsPool && !entryMeta?.poolId) {
          if (await addEdge({ relation: "design_project", fromType: "design", fromId: ref, toType: "project", toId: wsPool })) {
            result.designsLinkedToProjects.push(`${ref} -> ${wsPool}`);
          }
          if (!dryRun) {
            await updateDesignMeta(entry.key, entry.slug, { poolId: wsPool, ...(wsTaskId ? { noteId: wsTaskId } : {}) }, this.env).catch(() => undefined);
          }
        }
      }

      // 3. Explicit poolId in design-meta.json or key-level meta
      const explicitPool = entryMeta?.poolId ?? meta[entry.key]?.poolId ?? null;
      if (explicitPool) {
        linkedAny = true;
        if (await addEdge({ relation: "design_project", fromType: "design", fromId: ref, toType: "project", toId: explicitPool })) {
          result.designsLinkedToProjects.push(`${ref} -> ${explicitPool}`);
        }
      }

      // 4. Standalone duplicate where key === slug and a task or workspace already owns the same slug
      // Non-destructive only: archive in design-meta.json, never permanently delete physical folders.
      if (!task && !matchedWs && entry.key === entry.slug && canonicalSlugs.has(entry.slug)) {
        result.duplicatesArchived.push(`${ref} (duplicate of ${canonicalSlugs.get(entry.slug)})`);
        if (!dryRun) {
          await updateDesignMeta(entry.key, entry.slug, { archived: true }, this.env).catch(() => undefined);
        }
        continue;
      }

      if (!linkedAny) result.orphanedDesigns.push(ref);
    }

    // 5. Backfill poolId on tasks that have poolId === null but a resolvable repo/project pool
    for (const item of items) {
      if (item.kind !== "task" || item.deletedAt !== null || item.poolId) continue;
      const inferredPool = (item.repoId ? poolByRepo.get(item.repoId) : null)
        ?? (item.projectId !== INBOX_PROJECT_ID ? poolByRepo.get(item.projectId) : null)
        ?? null;
      if (!inferredPool) continue;
      result.tasksPoolBackfilled += 1;
      if (!dryRun) {
        await this.boards.write({
          projectId: item.projectId,
          requestId: `migrate-pool-${item.id}`,
          operation: { type: "update", id: item.id, expectedRevision: item.revision, fields: { poolId: inferredPool } },
        }).catch(() => undefined);
      }
    }

    return result;
  }
}

export type { LinkEdge };
