import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DesignStatus } from "../shared/launch";
import { daemonHome } from "./steerable-providers";
import { registryFile } from "./canvas/registry";
import { isImplementationStage, needsDevSyncFor, readDesignState } from "./design-library";

const run = promisify(execFile);
/** A design read must never delay the board: git answers within this, or the branch is simply unknown. */
const GIT_TIMEOUT_MS = 5_000;
const BRANCH_TTL_MS = 60_000;
const MAX_ITEMS = 100;

/** The board shows which branch and commit a note's design is on; this plugin's canvas registry owns the index. */
interface RegistryEntry { noteId?: unknown; lastCommit?: unknown; updatedAt?: unknown; state?: unknown; dir?: unknown; designKey?: unknown }
interface RegistryFile { repo?: unknown; entries?: unknown }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** note id → the Space workspace ids its launches ran in (`plugin-data/project-notes/launches/*.json`). */
async function defaultNoteWorkspaces(): Promise<Map<string, Set<string>>> {
  const map = new Map<string, Set<string>>();
  const dir = join(daemonHome(), "plugin-data", "project-notes", "launches");
  const files = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(files.filter(file => file.endsWith(".json")).map(async (file) => {
    try {
      const record: unknown = JSON.parse(await readFile(join(dir, file), "utf8"));
      if (!isObject(record) || record.archivedAt) return;
      const itemId = text(record.itemId), workspaceId = text(record.workspaceId);
      if (!itemId || !workspaceId) return;
      const set = map.get(itemId) ?? new Set<string>();
      set.add(workspaceId);
      map.set(itemId, set);
    } catch { /* one unreadable launch record must not hide the rest */ }
  }));
  return map;
}

/** `$PASEO_HOME/plugin-data/project-notes/canvas-registry.json`, where this plugin records its designs. */
export function designRegistryFile(home = daemonHome()): string {
  return registryFile({ PASEO_HOME: home });
}

export interface LaunchAgentRecordLite {
  itemId?: string | null;
  agentId?: string | null;
  workflowStage?: string | null;
  archivedAt?: string | null;
}

async function defaultNoteLaunchRecords(): Promise<LaunchAgentRecordLite[]> {
  const dir = join(daemonHome(), "plugin-data", "project-notes", "launches");
  const files = await readdir(dir).catch(() => [] as string[]);
  const records: LaunchAgentRecordLite[] = [];
  await Promise.all(files.filter(file => file.endsWith(".json")).map(async (file) => {
    try {
      const record: unknown = JSON.parse(await readFile(join(dir, file), "utf8"));
      if (!isObject(record)) return;
      records.push({
        itemId: text(record.itemId),
        agentId: text(record.agentId),
        workflowStage: text(record.workflowStage),
        archivedAt: text(record.archivedAt),
      });
    } catch { /* one unreadable launch record must not hide the rest */ }
  }));
  return records;
}

async function designFolderFor(repo: string | null, entry: RegistryEntry): Promise<{ slug: string; dir: string; title: string | null } | null> {
  const relative = text(entry.dir);
  if (!repo || !relative || relative.startsWith("/") || relative.includes("..")) return null;
  const root = join(repo, relative);
  const children = await readdir(root, { withFileTypes: true }).catch(() => []);
  const slugs = children.filter(child => child.isDirectory() && !child.name.startsWith(".")).map(child => child.name).sort();
  for (const slug of slugs) {
    const dir = join(root, slug);
    try {
      await readFile(join(dir, "design.json"), "utf8");
      let title: string | null = null;
      try {
        const manifest: unknown = JSON.parse(await readFile(join(dir, "design.json"), "utf8"));
        if (isObject(manifest) && typeof manifest.title === "string" && manifest.title.trim()) title = manifest.title.trim();
      } catch { /* keep the slug as title */ }
      return { slug, dir, title };
    } catch { /* not a design folder */ }
  }
  return null;
}

/**
 * Design status per note, from this plugin's canvas registry and the design repository's current branch.
 * Anything unavailable — no registry, no entry, no repository — is null, never an error: the board must render
 * with or without a design.
 */
export class DesignStatusService {
  private readonly branches = new Map<string, { value: string | null; at: number }>();
  private readonly registryFile: () => string;
  private readonly defaultRepo: () => string;
  private readonly now: () => number;
  private readonly noteWorkspaces: () => Promise<Map<string, Set<string>>>;
  private readonly noteLaunchRecords: () => Promise<LaunchAgentRecordLite[]>;

  constructor(options: { registryFile?: () => string; defaultRepo?: () => string; now?: () => number; noteWorkspaces?: () => Promise<Map<string, Set<string>>>; noteLaunchRecords?: () => Promise<LaunchAgentRecordLite[]> } = {}) {
    this.registryFile = options.registryFile ?? (() => designRegistryFile());
    this.defaultRepo = options.defaultRepo ?? (() => join(daemonHome(), "plugin-data", "project-notes", "designs-workspace"));
    this.now = options.now ?? Date.now;
    this.noteWorkspaces = options.noteWorkspaces ?? defaultNoteWorkspaces;
    this.noteLaunchRecords = options.noteLaunchRecords ?? defaultNoteLaunchRecords;
  }

  async status(itemIds: readonly string[]): Promise<Record<string, DesignStatus | null>> {
    const ids = [...new Set(itemIds.filter(id => typeof id === "string" && id.length > 0))].slice(0, MAX_ITEMS);
    const result: Record<string, DesignStatus | null> = {};
    for (const id of ids) result[id] = null;
    if (!ids.length) return result;
    let raw: string;
    try { raw = await readFile(this.registryFile(), "utf8"); }
    catch { return result; }
    let registry: RegistryFile | null = null;
    try {
      const parsed: unknown = JSON.parse(raw);
      registry = isObject(parsed) ? parsed : null;
    } catch { return result; }
    if (!registry) return result;
    const entries = isObject(registry.entries) ? registry.entries : {};
    const byNote = new Map<string, RegistryEntry>();
    const byWorkspace = new Map<string, RegistryEntry>();
    for (const entry of Object.values(entries)) {
      if (!isObject(entry) || entry.state === "purged") continue;
      const noteId = text(entry.noteId);
      if (noteId) byNote.set(noteId, entry);
      for (const workspaceId of Array.isArray(entry.workspaceIds) ? entry.workspaceIds : []) {
        if (typeof workspaceId === "string" && workspaceId && !byWorkspace.has(workspaceId)) byWorkspace.set(workspaceId, entry);
      }
    }
    // A design bound to a task's Space (launch record) is that task's design even when it is keyed by the workspace.
    let workspaces: Map<string, Set<string>> | null = null;
    const pick = (id: string): RegistryEntry | undefined => {
      const direct = entries[`note-${id}`];
      if (isObject(direct) && direct.state !== "purged") return direct;
      const named = byNote.get(id);
      return named;
    };
    const repo = this.repoOf(registry);
    const branch = await this.branchOf(repo);
    let launchRecords: LaunchAgentRecordLite[] | null = null;
    for (const id of ids) {
      let entry = pick(id);
      if (!entry) {
        workspaces ??= await this.noteWorkspaces().catch(() => new Map<string, Set<string>>());
        for (const workspaceId of workspaces.get(id) ?? []) {
          entry = byWorkspace.get(workspaceId);
          if (entry) break;
        }
      }
      if (!entry) continue;
      const base: DesignStatus = { branch, commit: text(entry.lastCommit), updatedAt: text(entry.updatedAt) };
      const folder = await designFolderFor(repo, entry).catch(() => null);
      if (!folder) {
        result[id] = base;
        continue;
      }
      const state = await readDesignState(folder.dir).catch(() => null);
      if (!state) {
        result[id] = base;
        continue;
      }
      launchRecords ??= await this.noteLaunchRecords().catch(() => []);
      const activeImplementationAgentIds = [
        ...new Set(
          launchRecords
            .filter(record => record.itemId === id && !record.archivedAt && record.agentId && isImplementationStage(record.workflowStage))
            .map(record => record.agentId!)
        ),
      ];
      result[id] = {
        ...base,
        key: text(entry.designKey) ?? `note-${id}`,
        slug: folder.slug,
        title: folder.title ?? folder.slug,
        lifecycleState: state.workflow.state,
        activeBaseline: state.workflow.activeBaseline,
        workingVersion: state.workflow.workingVersion,
        openDecisions: state.workflow.decisions.filter(decision => decision.status === "open").length,
        openComments: state.openComments,
        reportCount: state.reports.length,
        needsDevSync: needsDevSyncFor(state.workflow, activeImplementationAgentIds),
      };
    }
    return result;
  }

  private repoOf(registry: RegistryFile): string | null {
    const configured = process.env.PASEO_DESIGN_REPO?.trim();
    if (configured) return configured;
    const recorded = text(registry.repo);
    if (recorded) return recorded;
    try { return this.defaultRepo(); } catch { return null; }
  }

  private async branchOf(repo: string | null): Promise<string | null> {
    if (!repo) return null;
    const at = this.now(), cached = this.branches.get(repo);
    if (cached && at - cached.at < BRANCH_TTL_MS) return cached.value;
    let value: string | null = null;
    try {
      const { stdout } = await run("git", ["-C", repo, "rev-parse", "--abbrev-ref", "HEAD"], { timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 });
      const branch = stdout.trim();
      value = branch && branch !== "HEAD" ? branch : null;
    } catch { value = null; }
    this.branches.set(repo, { value, at });
    return value;
  }
}
