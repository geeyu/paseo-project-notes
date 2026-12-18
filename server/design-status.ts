import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DesignStatus } from "../shared/launch";
import { daemonHome } from "./steerable-providers";

const run = promisify(execFile);
/** A design read must never delay the board: git answers within this, or the branch is simply unknown. */
const GIT_TIMEOUT_MS = 5_000;
const BRANCH_TTL_MS = 60_000;
const MAX_ITEMS = 100;

/** The board shows which branch and commit a note's design is on; this plugin's canvas registry owns the index. */
interface RegistryEntry { noteId?: unknown; lastCommit?: unknown; updatedAt?: unknown; state?: unknown }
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
  return join(home, "plugin-data", "project-notes", "canvas-registry.json");
}

function legacyDesignRegistryFile(home = daemonHome()): string {
  return join(home, "plugin-data", "design-canvas", "registry.json");
}

/**
 * Design status per note, from the design canvas's registry (read-only: that plugin owns the file) and the design
 * repository's current branch. Anything unavailable — no registry, no entry, no repository — is null, never an error:
 * the board must render with or without a design.
 */
export class DesignStatusService {
  private readonly branches = new Map<string, { value: string | null; at: number }>();
  private readonly registryFile: () => string;
  private readonly defaultRepo: () => string;
  private readonly now: () => number;
  private readonly noteWorkspaces: () => Promise<Map<string, Set<string>>>;

  constructor(options: { registryFile?: () => string; defaultRepo?: () => string; now?: () => number; noteWorkspaces?: () => Promise<Map<string, Set<string>>> } = {}) {
    this.registryFile = options.registryFile ?? (() => designRegistryFile());
    this.defaultRepo = options.defaultRepo ?? (() => join(daemonHome(), "plugin-data", "project-notes", "designs-workspace"));
    this.now = options.now ?? Date.now;
    this.noteWorkspaces = options.noteWorkspaces ?? defaultNoteWorkspaces;
  }

  async status(itemIds: readonly string[]): Promise<Record<string, DesignStatus | null>> {
    const ids = [...new Set(itemIds.filter(id => typeof id === "string" && id.length > 0))].slice(0, MAX_ITEMS);
    const result: Record<string, DesignStatus | null> = {};
    for (const id of ids) result[id] = null;
    if (!ids.length) return result;
    const primary = this.registryFile();
    const files = primary === designRegistryFile() ? [primary, legacyDesignRegistryFile()] : [primary];
    let registry: RegistryFile | null = null;
    for (let index = 0; index < files.length && !registry; index += 1) {
      const file = files[index]!;
      let raw: string;
      try { raw = await readFile(file, "utf8"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && index < files.length - 1) continue;
        return result;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        registry = isObject(parsed) ? parsed : null;
      } catch { return result; }
    }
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
      result[id] = { branch, commit: text(entry.lastCommit), updatedAt: text(entry.updatedAt) };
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
