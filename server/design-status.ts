import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DesignStatus } from "../shared/launch";
import { daemonHome } from "./steerable-providers";

const run = promisify(execFile);
/** A design read must never delay the board: git answers within this, or the branch is simply unknown. */
const GIT_TIMEOUT_MS = 5_000;
const BRANCH_TTL_MS = 60_000;
const MAX_ITEMS = 100;
const DEFAULT_REPO = () => join(homedir(), "space/code/geeyu/paseo-designs");

/** The board shows which branch and commit a note's design is on; the design canvas owns the index. */
interface RegistryEntry { noteId?: unknown; lastCommit?: unknown; updatedAt?: unknown; state?: unknown }
interface RegistryFile { repo?: unknown; entries?: unknown }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** `$PASEO_HOME/plugin-data/design-canvas/registry.json`, where the design canvas records its designs. */
export function designRegistryFile(home = daemonHome()): string {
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

  constructor(options: { registryFile?: () => string; defaultRepo?: () => string; now?: () => number } = {}) {
    this.registryFile = options.registryFile ?? (() => designRegistryFile());
    this.defaultRepo = options.defaultRepo ?? DEFAULT_REPO;
    this.now = options.now ?? Date.now;
  }

  async status(itemIds: readonly string[]): Promise<Record<string, DesignStatus | null>> {
    const ids = [...new Set(itemIds.filter(id => typeof id === "string" && id.length > 0))].slice(0, MAX_ITEMS);
    const result: Record<string, DesignStatus | null> = {};
    for (const id of ids) result[id] = null;
    if (!ids.length) return result;
    let registry: RegistryFile | null = null;
    try {
      const parsed: unknown = JSON.parse(await readFile(this.registryFile(), "utf8"));
      registry = isObject(parsed) ? parsed : null;
    } catch { return result; }
    if (!registry) return result;
    const entries = isObject(registry.entries) ? registry.entries : {};
    const byNote = new Map<string, RegistryEntry>();
    for (const entry of Object.values(entries)) {
      if (!isObject(entry) || entry.state === "purged") continue;
      const noteId = text(entry.noteId);
      if (noteId) byNote.set(noteId, entry);
    }
    const pick = (id: string): RegistryEntry | undefined => {
      const direct = entries[`note-${id}`];
      if (isObject(direct) && direct.state !== "purged") return direct;
      return byNote.get(id);
    };
    const repo = this.repoOf(registry);
    const branch = await this.branchOf(repo);
    for (const id of ids) {
      const entry = pick(id);
      if (!entry) continue;
      result[id] = { branch, commit: text(entry.lastCommit), updatedAt: text(entry.updatedAt) };
    }
    return result;
  }

  private repoOf(registry: RegistryFile): string | null {
    const recorded = text(registry.repo);
    if (recorded) return recorded;
    const configured = process.env.PASEO_DESIGN_REPO?.trim();
    if (configured) return configured;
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
