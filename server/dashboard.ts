import { t } from "../shared/text";
import { createHash } from "node:crypto";
import { LRUCache } from "lru-cache";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { getInboxDescription, INBOX_PROJECT_ID, type BoardProject, type DashboardUpdate, type UnavailableBoard } from "../shared/board";
import { isRawInternalId } from "../shared/display-labels";
import type { BoardEntry, BoardStore } from "./store";
import { withTimeout } from "./timeout";

export { withTimeout };

type Paseo = PluginHandlerContext["paseo"];
export type PaseoProject = Awaited<ReturnType<Paseo["projects"]["list"]>>["projects"][number];
const PROJECTS_KEY = "\u0000projects";
const UNAVAILABLE_KEY = "\u0000unavailable:";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * Paseo project list shared by every RPC. `project.update` events invalidate it immediately;
 * the TTL covers events missed while the plugin session reconnects.
 */
export class ProjectDirectory {
  private value: { at: number; projects: PaseoProject[] } | null = null;
  /** Last resolved list preserved across TTL expiry and invalidations for non-blocking stale-while-revalidate reads. */
  private last: PaseoProject[] | null = null;
  private pending: Promise<PaseoProject[]> | null = null;
  private generation = 0;
  private unsubscribe: (() => void) | null = null;
  constructor(private readonly options: { ttlMs?: number; timeoutMs?: number; now?: () => number } = {}) {}
  private watch(paseo: Paseo) {
    if (this.unsubscribe) return;
    try { this.unsubscribe = paseo.projects.subscribe(() => this.invalidate()); }
    catch { this.unsubscribe = () => {}; }
  }
  invalidate() { this.generation++; this.value = null; this.pending = null; }
  /** Returns the last known list synchronously without triggering I/O. */
  peek(): PaseoProject[] | null { return this.value?.projects ?? this.last; }
  /**
   * Returns fresh data immediately; if expired or invalidated after a prior load, returns the last known list at once
   * and refreshes in the background so latency-sensitive pickers (e.g. composer prompt search) never stall on daemon I/O.
   */
  listStaleWhileRevalidate(paseo: Paseo): Promise<PaseoProject[]> {
    this.watch(paseo);
    const now = this.options.now ?? Date.now;
    if (this.value && now() - this.value.at < (this.options.ttlMs ?? 30_000)) return Promise.resolve(this.value.projects);
    if (this.last) {
      void this.list(paseo).catch(() => undefined);
      return Promise.resolve(this.last);
    }
    return this.list(paseo);
  }
  /** `fresh` bypasses the cache (launch validation). A failed refresh falls back to the last list. */
  list(paseo: Paseo, fresh = false): Promise<PaseoProject[]> {
    this.watch(paseo);
    const now = this.options.now ?? Date.now;
    if (!fresh && this.value && now() - this.value.at < (this.options.ttlMs ?? 30_000)) return Promise.resolve(this.value.projects);
    if (!fresh && this.pending) return this.pending;
    const generation = this.generation, stale = this.value?.projects ?? this.last;
    const task = withTimeout(paseo.projects.list(), this.options.timeoutMs ?? 8_000, t("serverStore.projectsTimeout"))
      .then(result => {
        this.last = result.projects;
        if (generation === this.generation) this.value = { at: now(), projects: result.projects };
        return result.projects;
      }, error => { if (stale && !fresh) return stale; throw error; })
      .finally(() => { if (this.pending === task) this.pending = null; });
    if (!fresh) this.pending = task;
    return task;
  }
  stop() { this.unsubscribe?.(); this.unsubscribe = () => {}; }
}

const INTERNAL_PROJECT_PREFIX_RE = /^(?:prj|pool|wks)_|^(?:pool|repo):/i;

/** Friendly fallback display name for a retired project without leaking raw internal ID fragments. */
export function historicalProjectName(projectId: string): string {
  const trimmed = projectId.trim();
  if (!trimmed || isRawInternalId(trimmed) || INTERNAL_PROJECT_PREFIX_RE.test(trimmed)) {
    return t("serverComposer.historicalProject");
  }
  return t("serverStore.historicalProject", { id: trimmed.slice(0, 24) });
}

export function boardProjects(projects: readonly PaseoProject[]): BoardProject[] {
  return [{ id: INBOX_PROJECT_ID, name: t("serverStore.inbox"), path: getInboxDescription() }, ...projects.map(p => ({ id: p.projectId, name: p.projectDisplayName, path: p.projectRootPath }))];
}

export interface DashboardServiceOptions {
  historyLimit?: number;
  /** When true, omits legacy `kind === "prompt"` entries (which now live in `PromptStore`). Defaults to false for compatibility. */
  excludePrompts?: boolean;
}

/**
 * Dashboard reads with content revisions. A caller that sends its last revision gets
 * `{ unchanged: true }` or only what changed since then; unknown revisions get everything.
 * Boards the size limits leave out are listed in `unavailable` (part of the revision), never a failed overview.
 * Preserves full WorkNode `parentId` hierarchies and `inbox` status transparently from `BoardStore`.
 */
export class DashboardService {
  /** Recent revisions → per-board tokens, so a delta can be computed against any of them. */
  private readonly history: LRUCache<string, Map<string, string>>;
  /** Cached prompt-filtered board snapshots + tokens keyed by projectId and raw board token. */
  private readonly filteredEntries = new LRUCache<string, { rawToken: string; entry: BoardEntry }>({ max: 256 });
  private readonly excludePrompts: boolean;
  constructor(
    private readonly store: BoardStore,
    private readonly projects: ProjectDirectory,
    historyLimitOrOptions: number | DashboardServiceOptions = 64,
  ) {
    const historyLimit = Math.max(
      1,
      typeof historyLimitOrOptions === "number"
        ? historyLimitOrOptions
        : (historyLimitOrOptions.historyLimit ?? 64),
    );
    this.excludePrompts = typeof historyLimitOrOptions === "number"
      ? false
      : Boolean(historyLimitOrOptions.excludePrompts);
    this.history = new LRUCache<string, Map<string, string>>({ max: historyLimit });
  }
  async read(paseo: Paseo, known?: string, refreshProjectIds: readonly string[] = []): Promise<DashboardUpdate> {
    const [listed, { entries: rawEntries, unavailable: skipped }] = await Promise.all([this.projects.list(paseo), this.store.readEntries()]);
    const entries = this.excludePrompts
      ? rawEntries.map(entry => {
          const projectId = entry.snapshot.projectId;
          const cached = this.filteredEntries.get(projectId);
          if (cached && cached.rawToken === entry.token) return cached.entry;
          const items = entry.snapshot.items.filter(item => item.kind !== "prompt");
          const filtered: BoardEntry = items.length === entry.snapshot.items.length
            ? entry
            : (() => {
                const snapshot = { ...entry.snapshot, items };
                return { snapshot, token: hash(JSON.stringify(snapshot)).slice(0, 16) };
              })();
          this.filteredEntries.set(projectId, { rawToken: entry.token, entry: filtered });
          return filtered;
        })
      : rawEntries;
    const projects = boardProjects(listed);
    const knownIds = new Set(projects.map(p => p.id));
    const retiredProjectIds: string[] = [];
    // Notes of a removed project stay visible under a stand-in name.
    const keep = (projectId: string) => {
      if (knownIds.has(projectId)) return;
      projects.push({ id: projectId, name: historicalProjectName(projectId), path: t("serverStore.removedProject") });
      retiredProjectIds.push(projectId);
      knownIds.add(projectId);
    };
    for (const { snapshot } of entries) keep(snapshot.projectId);
    // Boards left out by the size limits: name them from the project list when this process has not read them.
    const byFile = skipped.length ? new Map(projects.map(p => [this.store.boardFile(p.id), p.id])) : new Map<string, string>();
    const unavailable: UnavailableBoard[] = skipped.map(board => ({ projectId: board.projectId ?? byFile.get(board.file) ?? null, bytes: board.bytes, reason: board.reason }));
    for (const board of unavailable) if (board.projectId) keep(board.projectId);
    const tokens = new Map([
      [PROJECTS_KEY, hash(JSON.stringify(projects)).slice(0, 16)], ...entries.map(e => [e.snapshot.projectId, e.token] as const),
      ...skipped.map((board, index) => [`${UNAVAILABLE_KEY}${board.file}`, `${board.reason}:${unavailable[index]!.projectId ?? ""}`] as const),
    ]);
    const revision = hash([...tokens].map(([key, token]) => `${key}\u0000${token}`).join("\n")).slice(0, 24);
    this.history.set(revision, tokens);
    const refresh = new Set(refreshProjectIds);
    if (known === revision && !refresh.size) return { unchanged: true, revision };
    const base = known ? this.history.get(known) : undefined;
    if (!base) return { mode: "full", revision, projects, boards: entries.map(e => e.snapshot), unavailable, ...(retiredProjectIds.length ? { retiredProjectIds } : {}) };
    return {
      mode: "delta", baseRevision: known,
      removedProjectIds: [...new Set([...base.keys(), ...refresh])].filter(key => !key.startsWith("\u0000") && !tokens.has(key)),
      revision, ...(base.get(PROJECTS_KEY) === tokens.get(PROJECTS_KEY) ? {} : { projects }),
      ...(retiredProjectIds.length ? { retiredProjectIds } : {}),
      boards: entries.filter(e => refresh.has(e.snapshot.projectId) || base.get(e.snapshot.projectId) !== e.token).map(e => e.snapshot), unavailable,
    };
  }
}
