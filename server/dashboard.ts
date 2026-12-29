import { t } from "../shared/text";
import { createHash } from "node:crypto";
import { LRUCache } from "lru-cache";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  getInboxDescription,
  INBOX_PROJECT_ID,
  type BoardItem,
  type BoardProject,
  type BoardSnapshot,
  type DashboardUpdate,
  type UnavailableBoard,
} from "../shared/board";
import { isRawInternalId } from "../shared/display-labels";
import type { BoardEntry, BoardOverviewHeader, BoardStore, SkippedBoard } from "./store";
import { withTimeout } from "./timeout";

export { withTimeout };

type Paseo = PluginHandlerContext["paseo"];
export type PaseoProject = Awaited<ReturnType<Paseo["projects"]["list"]>>["projects"][number];
const PROJECTS_KEY = "\u0000projects";
const VIEW_KEY = "\u0000view";
const UNAVAILABLE_KEY = "\u0000unavailable:";
const SUMMARY_BODY_LIMIT = 240;
const DEFAULT_HISTORY_LIMIT = 512;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

function truncateSummaryBody(body: string, max = SUMMARY_BODY_LIMIT): string {
  if (body.length <= max) return body;
  const lastCode = body.charCodeAt(max - 1);
  // Avoid splitting a UTF-16 surrogate pair at the truncation boundary.
  const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? max - 1 : max;
  return body.slice(0, end);
}

function projectItemSummary(item: BoardItem): BoardItem {
  const hasBody = item.body.length > 0;
  const bodyTruncated = item.body.length > SUMMARY_BODY_LIMIT;
  const body = bodyTruncated ? truncateSummaryBody(item.body, SUMMARY_BODY_LIMIT) : item.body;
  const { snapshot: _snapshot, ...rest } = item;
  return {
    ...rest,
    body,
    hasBody,
    ...(bodyTruncated ? { bodyTruncated: true } : {}),
  };
}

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

export interface DashboardReadOptions {
  projection?: "full" | "summary";
  includeTrash?: boolean;
}

/**
 * Dashboard reads with two-phase header revisions:
 * - Phase 1 reads only SQLite board headers (`revision`, `token`, `approx_bytes`) with zero `item_json` parsing
 *   and returns `{ unchanged: true, revision }` immediately when nothing changed.
 * - Phase 2 loads only changed boards on delta reads (or all eligible boards on full reads) and optionally projects
 *   them into lightweight `"summary"` / `includeTrash: false` snapshots.
 */
export class DashboardService {
  /** Recent revisions → per-board tokens, so a delta can be computed against any of them. */
  private readonly history: LRUCache<string, Map<string, string>>;
  /** Cached projected board snapshots keyed by `(projectId, projection, includeTrash)` + raw board token. */
  private readonly projectedBoards = new LRUCache<string, { rawToken: string; snapshot: BoardSnapshot }>({ max: 512 });
  private readonly excludePrompts: boolean;
  constructor(
    private readonly store: BoardStore,
    private readonly projects: ProjectDirectory,
    historyLimitOrOptions: number | DashboardServiceOptions = DEFAULT_HISTORY_LIMIT,
  ) {
    const historyLimit = Math.max(
      1,
      typeof historyLimitOrOptions === "number"
        ? historyLimitOrOptions
        : (historyLimitOrOptions.historyLimit ?? DEFAULT_HISTORY_LIMIT),
    );
    this.excludePrompts = typeof historyLimitOrOptions === "number"
      ? false
      : Boolean(historyLimitOrOptions.excludePrompts);
    this.history = new LRUCache<string, Map<string, string>>({ max: historyLimit });
  }

  private projectEntry(
    entry: BoardEntry,
    projection: "full" | "summary",
    includeTrash: boolean,
  ): BoardSnapshot {
    if (!this.excludePrompts && projection === "full" && includeTrash) {
      return entry.snapshot;
    }
    const cacheKey = `${entry.snapshot.projectId}\0${projection}\0${includeTrash ? "1" : "0"}`;
    const cached = this.projectedBoards.get(cacheKey);
    if (cached && cached.rawToken === entry.token) {
      return cached.snapshot;
    }
    let items = this.excludePrompts
      ? entry.snapshot.items.filter(item => item.kind !== "prompt")
      : entry.snapshot.items;
    let trashCount: number | undefined;
    if (!includeTrash) {
      let trashed = 0;
      const active: BoardItem[] = [];
      for (const item of items) {
        if (item.deletedAt !== null) trashed += 1;
        else active.push(item);
      }
      trashCount = trashed;
      items = active;
    }
    if (projection === "summary") {
      items = items.map(projectItemSummary);
    }
    const snapshot: BoardSnapshot = {
      projectId: entry.snapshot.projectId,
      revision: entry.snapshot.revision,
      items,
      ...(trashCount !== undefined ? { trashCount } : {}),
    };
    this.projectedBoards.set(cacheKey, { rawToken: entry.token, snapshot });
    return snapshot;
  }

  private async readHeaderPhase(
    paseo: Paseo,
    projection: "full" | "summary",
    includeTrash: boolean,
  ): Promise<{
    projects: BoardProject[];
    retiredProjectIds: string[];
    eligible: BoardOverviewHeader[];
    unavailable: UnavailableBoard[];
    tokens: Map<string, string>;
    revision: string;
    fallbackEntries: BoardEntry[] | null;
  }> {
    let listed: PaseoProject[];
    let eligible: BoardOverviewHeader[];
    let skipped: SkippedBoard[];
    let fallbackEntries: BoardEntry[] | null = null;

    if (typeof this.store.readBoardOverviewHeaders === "function") {
      const [pList, headerOverview] = await Promise.all([
        this.projects.list(paseo),
        this.store.readBoardOverviewHeaders(),
      ]);
      listed = pList;
      eligible = headerOverview.eligible;
      skipped = headerOverview.unavailable;
    } else {
      const [pList, entriesOverview] = await Promise.all([
        this.projects.list(paseo),
        this.store.readEntries(),
      ]);
      listed = pList;
      fallbackEntries = entriesOverview.entries;
      eligible = entriesOverview.entries.map(e => ({
        projectId: e.snapshot.projectId,
        revision: e.snapshot.revision,
        token: e.token,
        approxBytes: 0,
      }));
      skipped = entriesOverview.unavailable;
    }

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
    for (const header of eligible) keep(header.projectId);
    // Boards left out by the size limits: name them from the project list when this process has not read them.
    const byFile = skipped.length
      ? new Map(projects.map(p => [this.store.boardFile(p.id), p.id]))
      : new Map<string, string>();
    const unavailable: UnavailableBoard[] = skipped.map(board => ({
      projectId: board.projectId ?? byFile.get(board.file) ?? null,
      bytes: board.bytes,
      reason: board.reason,
    }));
    for (const board of unavailable) if (board.projectId) keep(board.projectId);

    const tokens = new Map<string, string>([
      [PROJECTS_KEY, hash(JSON.stringify(projects)).slice(0, 16)],
      [VIEW_KEY, `${projection}:${includeTrash ? "1" : "0"}`],
      ...eligible.map(h => [h.projectId, h.token] as const),
      ...skipped.map(
        (board, index) => [`${UNAVAILABLE_KEY}${board.file}`, `${board.reason}:${unavailable[index]!.projectId ?? ""}`] as const,
      ),
    ]);
    const revision = hash([...tokens].map(([key, token]) => `${key}\u0000${token}`).join("\n")).slice(0, 24);
    this.history.set(revision, tokens);
    return { projects, retiredProjectIds, eligible, unavailable, tokens, revision, fallbackEntries };
  }

  /** Computes the current dashboard revision using Phase 1 board headers only (zero `item_json` parsing). */
  async currentRevision(paseo: Paseo, options?: DashboardReadOptions): Promise<string> {
    const projection = options?.projection ?? "full";
    const includeTrash = options?.includeTrash ?? true;
    const phase = await this.readHeaderPhase(paseo, projection, includeTrash);
    return phase.revision;
  }

  async read(
    paseo: Paseo,
    known?: string,
    refreshProjectIds: readonly string[] = [],
    options?: DashboardReadOptions,
  ): Promise<DashboardUpdate> {
    const projection = options?.projection ?? "full";
    const includeTrash = options?.includeTrash ?? true;
    const {
      projects,
      retiredProjectIds,
      eligible,
      unavailable,
      tokens,
      revision,
      fallbackEntries,
    } = await this.readHeaderPhase(paseo, projection, includeTrash);

    const refresh = new Set(refreshProjectIds);
    if (known === revision && !refresh.size) return { unchanged: true, revision };

    const rawBase = known ? this.history.get(known) : undefined;
    // Never serve a delta across mismatched projection/includeTrash modes.
    const base = rawBase && rawBase.get(VIEW_KEY) === tokens.get(VIEW_KEY) ? rawBase : undefined;

    if (!base) {
      const entries = fallbackEntries
        ?? (typeof this.store.readBoardEntries === "function"
          ? await this.store.readBoardEntries(eligible.map(h => h.projectId))
          : (await this.store.readEntries()).entries);
      return {
        mode: "full",
        revision,
        projects,
        boards: entries.map(entry => this.projectEntry(entry, projection, includeTrash)),
        unavailable,
        ...(retiredProjectIds.length ? { retiredProjectIds } : {}),
      };
    }

    const changedIds = eligible
      .filter(h => refresh.has(h.projectId) || base.get(h.projectId) !== h.token)
      .map(h => h.projectId);
    let changedEntries: BoardEntry[];
    if (changedIds.length === 0) {
      changedEntries = [];
    } else if (fallbackEntries) {
      const changedSet = new Set(changedIds);
      changedEntries = fallbackEntries.filter(entry => changedSet.has(entry.snapshot.projectId));
    } else if (typeof this.store.readBoardEntries === "function") {
      changedEntries = await this.store.readBoardEntries(changedIds);
    } else {
      const changedSet = new Set(changedIds);
      changedEntries = (await this.store.readEntries()).entries.filter(entry => changedSet.has(entry.snapshot.projectId));
    }

    return {
      mode: "delta",
      baseRevision: known,
      removedProjectIds: [...new Set([...base.keys(), ...refresh])].filter(
        key => !key.startsWith("\u0000") && !tokens.has(key),
      ),
      revision,
      ...(base.get(PROJECTS_KEY) === tokens.get(PROJECTS_KEY) ? {} : { projects }),
      ...(retiredProjectIds.length ? { retiredProjectIds } : {}),
      boards: changedEntries.map(entry => this.projectEntry(entry, projection, includeTrash)),
      unavailable,
    };
  }
}
