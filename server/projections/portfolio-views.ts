import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  formatEntityUid,
  savedViewFiltersSchema,
  savedViewLayoutSchema,
  type EntityNode,
  type EntityRelationEdge,
  type PortfolioBlockingDecision,
  type PortfolioEvidenceItem,
  type PortfolioHealth,
  type PortfolioProjectRollup,
  type PortfolioRollupOutput,
  type SavedView,
  type SavedViewFilters,
  type SavedViewLane,
  type SavedViewLayout,
  type SavedViewQueryOutput,
  type SavedViewTreeItem,
} from "../../shared/entity-graph-schema";
import { resolvePoolDisplayName } from "../../shared/display-labels";
import { designRef, parseDesignRef } from "../../shared/links";
import { INBOX_PROJECT_ID } from "../../shared/schema";
import { designLibraryRoot, REPORT_LIBRARY_KEY } from "../design-library";
import { listDesignsWithMetaForRoot } from "../design-library/meta";
import type { WorkspaceStateBus } from "../state-bus";
import { pluginDataRoot } from "../store";
import { enqueueUnifiedDbWrite, openUnifiedDb, unifiedDbPath, withUnifiedTx } from "../unified-db";
import type { EntityNodeProjection } from "./entity-node-projection";

const MAX_SAVED_VIEWS = 50;
const BUILTIN_VIEW_PREFIX = "builtin-";

interface SavedViewRow {
  id: string;
  name: string;
  layout: SavedViewLayout;
  filters_json: string;
  pinned: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

interface StoredEntityRow {
  uid: string;
  kind: EntityNode["kind"];
  entity_id: string;
  title: string;
  subtitle: string;
  snippet: string;
  status: string;
  pool_id: string | null;
  parent_uid: string | null;
  meta_json: string;
  updated_at: string;
}

interface ProjectRow {
  id: string;
  name: string;
  color: string;
  sort_order: number;
  repo_ids_json: string;
  updated_at: string;
}

interface TaskRollupRow {
  id: string;
  title: string;
  status: "inbox" | "todo" | "doing" | "done";
  pool_id: string | null;
  due: string | null;
  snapshot_json: string | null;
  updated_at: string;
}

interface LinkRow {
  id: string;
  relation: string;
  from_type: string;
  from_id: string;
  to_type: string;
  to_id: string;
  role: string | null;
}

export const BUILTIN_SAVED_VIEWS: readonly SavedView[] = [
  {
    id: "builtin-blocking-decisions",
    name: "待拍板决策", // i18n-ignore
    layout: "list",
    filters: { kinds: ["decision"], statuses: ["open"], sortBy: "updated_desc" },
    pinned: true,
    sortOrder: -30,
    builtin: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "builtin-active-work",
    name: "进行中任务与设计", // i18n-ignore
    layout: "board",
    filters: { kinds: ["task", "design"], statuses: ["doing", "in_review", "todo", "drafting"], sortBy: "updated_desc" },
    pinned: true,
    sortOrder: -20,
    builtin: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "builtin-cross-tree",
    name: "跨树实体总览", // i18n-ignore
    layout: "canvas",
    filters: { kinds: ["task", "design", "space"], sortBy: "updated_desc" },
    pinned: false,
    sortOrder: -10,
    builtin: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
];

export interface PortfolioViewsDeps {
  entityNodeProjection: EntityNodeProjection;
  dataRoot?: string;
  designsRoot?: string;
  env?: Record<string, string | undefined>;
  stateBus?: WorkspaceStateBus;
  now?: () => Date;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function rowToSavedView(row: SavedViewRow): SavedView {
  const parsedFilters = savedViewFiltersSchema.safeParse(safeJsonParse(row.filters_json, {}));
  const parsedLayout = savedViewLayoutSchema.safeParse(row.layout);
  return {
    id: row.id,
    name: row.name,
    layout: parsedLayout.success ? parsedLayout.data : "list",
    filters: parsedFilters.success ? parsedFilters.data : {},
    pinned: row.pinned === 1,
    sortOrder: Number(row.sort_order ?? 0),
    builtin: false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToEntityNode(row: StoredEntityRow, poolNames: ReadonlyMap<string, string>): EntityNode {
  const meta = safeJsonParse<Record<string, unknown>>(row.meta_json, {});
  return {
    uid: row.uid,
    kind: row.kind,
    id: row.entity_id,
    title: row.title,
    ...(row.subtitle ? { subtitle: row.subtitle } : {}),
    ...(row.snippet ? { snippet: row.snippet } : {}),
    status: row.status,
    poolId: row.pool_id,
    poolName: row.pool_id ? (poolNames.get(row.pool_id) ?? resolvePoolDisplayName(row.pool_id)) : null,
    parentUid: row.parent_uid,
    updatedAt: row.updated_at,
    meta,
  };
}

function laneForStatus(status: string): { key: string; label: string; order: number } {
  const lower = status.toLowerCase();
  if (lower === "open" || lower === "blocked") return { key: "attention", label: "待拍板 / 阻塞", order: 0 }; // i18n-ignore
  if (lower === "doing" || lower === "in_review" || lower === "active" || lower === "implementing") {
    return { key: "active", label: "进行中 / 评审中", order: 1 }; // i18n-ignore
  }
  if (lower === "todo" || lower === "inbox" || lower === "drafting" || lower === "revising") {
    return { key: "queued", label: "待启动 / 草稿", order: 2 }; // i18n-ignore
  }
  if (lower === "done" || lower === "approved" || lower === "resolved" || lower === "delivered") {
    return { key: "completed", label: "已完成 / 已定版", order: 3 }; // i18n-ignore
  }
  return { key: "other", label: "其他 / 模板", order: 4 }; // i18n-ignore
}

function normalizePoolFilter(poolId: string | null | undefined): string | null {
  if (!poolId) return null;
  const trimmed = poolId.trim();
  if (!trimmed || trimmed === INBOX_PROJECT_ID || trimmed === "unassigned") return null;
  return trimmed;
}

/**
 * v1.0 Isomorphic Saved Views & Cross-Project Portfolio Rollup Projection.
 * Sits cleanly above `EntityNodeProjection` + SQLite + disk `designs/` without altering physical storage.
 */
export class PortfolioViewsService {
  constructor(private readonly deps: PortfolioViewsDeps) {}

  private env(): Record<string, string | undefined> {
    return this.deps.env ?? process.env;
  }

  private dataRoot(): string {
    return this.deps.dataRoot ?? pluginDataRoot(this.env());
  }

  private designsRoot(): string {
    return this.deps.designsRoot ?? designLibraryRoot(this.env());
  }

  private now(): Date {
    return this.deps.now ? this.deps.now() : new Date();
  }

  private openDb(): DatabaseSync {
    return openUnifiedDb(this.dataRoot(), this.env());
  }

  listViews(): SavedView[] {
    const db = this.openDb();
    const rows = db
      .prepare(
        "SELECT id, name, layout, filters_json, pinned, sort_order, created_at, updated_at FROM saved_views ORDER BY pinned DESC, sort_order ASC, updated_at DESC",
      )
      .all() as unknown as SavedViewRow[];
    return [...BUILTIN_SAVED_VIEWS, ...rows.map(rowToSavedView)];
  }

  async saveView(input: {
    id?: string;
    name: string;
    layout: SavedViewLayout;
    filters?: SavedViewFilters;
    pinned?: boolean;
    sortOrder?: number;
  }): Promise<SavedView> {
    const name = input.name.trim();
    if (!name) throw new Error("View name must be non-empty");
    const rawId = input.id?.trim();
    if (rawId && rawId.startsWith(BUILTIN_VIEW_PREFIX)) {
      throw new Error("Built-in views cannot be overwritten; save as a new custom view instead");
    }
    const id = rawId || `view-${randomUUID().slice(0, 12)}`;
    const filters = savedViewFiltersSchema.parse(input.filters ?? {});
    const layout = savedViewLayoutSchema.parse(input.layout);
    const nowIso = this.now().toISOString();
    const dbPath = unifiedDbPath(this.dataRoot(), this.env());

    const saved = await enqueueUnifiedDbWrite(dbPath, async () => {
      const db = this.openDb();
      return withUnifiedTx(db, () => {
        const existing = db
          .prepare("SELECT id, created_at, sort_order, pinned FROM saved_views WHERE id = ?")
          .get(id) as { id: string; created_at: string; sort_order: number; pinned: number } | undefined;
        if (!existing) {
          const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM saved_views").get() as { cnt: number };
          if ((countRow?.cnt ?? 0) >= MAX_SAVED_VIEWS) {
            throw new Error(`Maximum saved view limit (${MAX_SAVED_VIEWS}) reached`);
          }
        }
        const pinned = input.pinned !== undefined ? (input.pinned ? 1 : 0) : (existing?.pinned ?? 0);
        const sortOrder = input.sortOrder ?? existing?.sort_order ?? 0;
        const createdAt = existing?.created_at ?? nowIso;
        db.prepare(
          `INSERT INTO saved_views (id, name, layout, filters_json, pinned, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             layout = excluded.layout,
             filters_json = excluded.filters_json,
             pinned = excluded.pinned,
             sort_order = excluded.sort_order,
             updated_at = excluded.updated_at`,
        ).run(id, name, layout, JSON.stringify(filters), pinned, sortOrder, createdAt, nowIso);
        return {
          id,
          name,
          layout,
          filters,
          pinned: pinned === 1,
          sortOrder,
          builtin: false,
          createdAt,
          updatedAt: nowIso,
        } satisfies SavedView;
      });
    });

    this.deps.stateBus?.emit("*", "board");
    return saved;
  }

  async deleteView(id: string): Promise<boolean> {
    const cleanId = id.trim();
    if (!cleanId) return false;
    if (cleanId.startsWith(BUILTIN_VIEW_PREFIX)) {
      throw new Error("Built-in views cannot be deleted");
    }
    const dbPath = unifiedDbPath(this.dataRoot(), this.env());
    const deleted = await enqueueUnifiedDbWrite(dbPath, async () => {
      const db = this.openDb();
      return withUnifiedTx(db, () => {
        const res = db.prepare("DELETE FROM saved_views WHERE id = ?").run(cleanId);
        return Number(res.changes ?? 0) > 0;
      });
    });
    if (deleted) this.deps.stateBus?.emit("*", "board");
    return deleted;
  }

  async queryView(input: {
    viewId?: string;
    layout?: SavedViewLayout;
    filters?: SavedViewFilters;
    limit?: number;
  }): Promise<SavedViewQueryOutput> {
    await this.deps.entityNodeProjection.syncIndex();
    const limit = Math.max(1, Math.min(200, input.limit ?? 120));

    let baseView: SavedView | undefined;
    if (input.viewId) {
      baseView = this.listViews().find(v => v.id === input.viewId);
      if (!baseView) throw new Error(`Saved view "${input.viewId}" not found`);
    }
    const layout: SavedViewLayout = input.layout ?? baseView?.layout ?? "list";
    const filters: SavedViewFilters = savedViewFiltersSchema.parse({
      ...(baseView?.filters ?? {}),
      ...(input.filters ?? {}),
    });

    const db = this.openDb();
    const poolNames = new Map<string, string>();
    for (const row of db.prepare("SELECT id, name FROM projects").all() as unknown as Array<{ id: string; name: string }>) {
      poolNames.set(row.id, row.name);
    }

    let nodes: EntityNode[];
    const trimmedQuery = filters.query?.trim() ?? "";
    if (trimmedQuery) {
      const singlePoolPushdown =
        filters.poolIds?.length === 1 && filters.poolIds[0] !== "unassigned"
          ? filters.poolIds[0]
          : undefined;
      const searchRes = await this.deps.entityNodeProjection.search({
        query: trimmedQuery,
        ...(filters.kinds?.length ? { kinds: filters.kinds } : {}),
        ...(singlePoolPushdown ? { poolId: singlePoolPushdown } : {}),
        limit: 500,
        allowLargeLimit: true,
        skipSync: true,
      });
      nodes = searchRes.items;
    } else {
      const rows = db
        .prepare(
          "SELECT uid, kind, entity_id, title, subtitle, snippet, status, pool_id, parent_uid, meta_json, updated_at FROM entity_index_meta ORDER BY updated_at DESC",
        )
        .all() as unknown as StoredEntityRow[];
      nodes = rows.map(r => rowToEntityNode(r, poolNames));
    }

    const kindSet = filters.kinds?.length ? new Set(filters.kinds) : null;
    const statusSet = filters.statuses?.length ? new Set(filters.statuses.map(s => s.toLowerCase())) : null;
    const tagSet = filters.tags?.length ? new Set(filters.tags.map(t => t.toLowerCase())) : null;
    const poolFilterSet = filters.poolIds?.length ? new Set(filters.poolIds) : null;

    const filtered = nodes.filter(node => {
      if (kindSet && !kindSet.has(node.kind)) return false;
      if (statusSet && !statusSet.has(node.status.toLowerCase())) return false;
      if (poolFilterSet) {
        const key = node.poolId ?? "unassigned";
        if (!poolFilterSet.has(key)) return false;
      }
      if (tagSet) {
        const nodeTags = Array.isArray(node.meta.tags) ? node.meta.tags.map(t => String(t).toLowerCase()) : [];
        if (!nodeTags.some(t => tagSet.has(t))) return false;
      }
      return true;
    });

    const sortBy = filters.sortBy ?? "updated_desc";
    if (sortBy === "title_asc") {
      filtered.sort((a, b) => a.title.localeCompare(b.title));
    } else if (sortBy === "status") {
      filtered.sort((a, b) => {
        const la = laneForStatus(a.status).order;
        const lb = laneForStatus(b.status).order;
        if (la !== lb) return la - lb;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
    } else {
      filtered.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }

    const total = filtered.length;
    const items = filtered.slice(0, limit);
    const itemUidSet = new Set(items.map(n => n.uid));

    // Build status lanes for board layout.
    const laneMap = new Map<string, { label: string; order: number; items: EntityNode[] }>();
    for (const node of items) {
      const bucket = laneForStatus(node.status);
      let entry = laneMap.get(bucket.key);
      if (!entry) {
        entry = { label: bucket.label, order: bucket.order, items: [] };
        laneMap.set(bucket.key, entry);
      }
      entry.items.push(node);
    }
    const lanes: SavedViewLane[] = [...laneMap.entries()]
      .sort((a, b) => a[1].order - b[1].order)
      .map(([key, entry]) => ({ key, label: entry.label, items: entry.items }));

    // Build parent-child tree for tree layout (only respecting in-set parents; cycle-safe).
    const childrenByParent = new Map<string, EntityNode[]>();
    const roots: EntityNode[] = [];
    for (const node of items) {
      if (node.parentUid && node.parentUid !== node.uid && itemUidSet.has(node.parentUid)) {
        const list = childrenByParent.get(node.parentUid) ?? [];
        list.push(node);
        childrenByParent.set(node.parentUid, list);
      } else {
        roots.push(node);
      }
    }
    const tree: SavedViewTreeItem[] = [];
    const visited = new Set<string>();
    const walkTree = (node: EntityNode, depth: number, parentUid: string | null) => {
      if (visited.has(node.uid) || depth > 8) return;
      visited.add(node.uid);
      tree.push({ node, depth, parentUid });
      for (const child of childrenByParent.get(node.uid) ?? []) {
        walkTree(child, depth + 1, node.uid);
      }
    };
    for (const root of roots) walkTree(root, 0, null);
    for (const node of items) {
      if (!visited.has(node.uid)) walkTree(node, 0, null);
    }

    // Build cross-entity edges among matched items for canvas layout.
    const edges: EntityRelationEdge[] = [];
    const edgeIds = new Set<string>();
    const addEdge = (edge: EntityRelationEdge) => {
      if (edgeIds.has(edge.id) || edge.fromUid === edge.toUid) return;
      if (!itemUidSet.has(edge.fromUid) || !itemUidSet.has(edge.toUid)) return;
      edgeIds.add(edge.id);
      edges.push(edge);
    };

    for (const node of items) {
      if (node.parentUid && itemUidSet.has(node.parentUid)) {
        addEdge({
          id: `parent:${node.parentUid}->${node.uid}`,
          relation: node.kind === "decision" ? "design_decision" : "parent_child",
          fromUid: node.parentUid,
          toUid: node.uid,
          mutable: false,
        });
      }
    }

    const linkRows = db
      .prepare("SELECT id, relation, from_type, from_id, to_type, to_id, role FROM entity_links WHERE relation IN ('design_task', 'design_space', 'space_task', 'idea_origin')")
      .all() as unknown as LinkRow[];
    for (const row of linkRows) {
      const fromKind = row.from_type === "design" ? "design" : row.from_type === "space" ? "space" : "task";
      const toKind = row.to_type === "design" ? "design" : row.to_type === "space" ? "space" : "task";
      const fromUid = formatEntityUid(fromKind, row.from_id);
      const toUid = formatEntityUid(toKind, row.to_id);
      addEdge({
        id: row.id,
        relation: row.relation as EntityRelationEdge["relation"],
        fromUid,
        toUid,
        role: row.role,
        mutable: row.relation !== "idea_origin",
      });
    }

    return {
      layout,
      total,
      items,
      lanes,
      tree,
      edges,
      generatedAt: this.now().toISOString(),
    };
  }

  async buildPortfolioRollup(options: { includeUnassigned?: boolean } = {}): Promise<PortfolioRollupOutput> {
    await this.deps.entityNodeProjection.syncIndex();
    const includeUnassigned = options.includeUnassigned ?? true;
    const now = this.now();
    const nowIso = now.toISOString();
    const todayDate = nowIso.slice(0, 10);
    const db = this.openDb();

    const projectRows = db
      .prepare("SELECT id, name, color, sort_order, repo_ids_json, updated_at FROM projects ORDER BY sort_order ASC, id ASC")
      .all() as unknown as ProjectRow[];

    interface PoolAcc {
      poolId: string | null;
      poolName: string;
      color: string | null;
      sortOrder: number;
      repoCount: number;
      activeSpaceIds: Set<string>;
      inbox: number;
      todo: number;
      doing: number;
      done: number;
      overdue: number;
      drafting: number;
      inReview: number;
      approved: number;
      blockingDecisions: PortfolioBlockingDecision[];
      evidence: PortfolioEvidenceItem[];
      updatedAt: string;
    }

    const pools = new Map<string, PoolAcc>();
    const UNASSIGNED_KEY = "__unassigned__";
    const ensurePool = (poolId: string | null): PoolAcc => {
      const key = poolId ?? UNASSIGNED_KEY;
      const existing = pools.get(key);
      if (existing) return existing;
      const created: PoolAcc = {
        poolId,
        poolName: poolId ? (resolvePoolDisplayName(poolId) ?? poolId) : "未归属项目", // i18n-ignore
        color: null,
        sortOrder: poolId ? 999 : 1000,
        repoCount: 0,
        activeSpaceIds: new Set(),
        inbox: 0,
        todo: 0,
        doing: 0,
        done: 0,
        overdue: 0,
        drafting: 0,
        inReview: 0,
        approved: 0,
        blockingDecisions: [],
        evidence: [],
        updatedAt: "",
      };
      pools.set(key, created);
      return created;
    };

    const bumpUpdated = (acc: PoolAcc, ts: string | null | undefined) => {
      if (ts && ts > acc.updatedAt) acc.updatedAt = ts;
    };

    for (const p of projectRows) {
      const repos = safeJsonParse<unknown[]>(p.repo_ids_json, []);
      pools.set(p.id, {
        poolId: p.id,
        poolName: p.name,
        color: p.color,
        sortOrder: Number(p.sort_order ?? 0),
        repoCount: Array.isArray(repos) ? repos.length : 0,
        activeSpaceIds: new Set(),
        inbox: 0,
        todo: 0,
        doing: 0,
        done: 0,
        overdue: 0,
        drafting: 0,
        inReview: 0,
        approved: 0,
        blockingDecisions: [],
        evidence: [],
        updatedAt: p.updated_at,
      });
    }

    // 1. Aggregate active tasks & verified snapshot evidence.
    const taskRows = db
      .prepare("SELECT id, title, status, pool_id, due, snapshot_json, updated_at FROM tasks WHERE deleted_at IS NULL")
      .all() as unknown as TaskRollupRow[];
    const taskPoolById = new Map<string, string | null>();
    for (const row of taskRows) {
      const poolId = normalizePoolFilter(row.pool_id);
      taskPoolById.set(row.id, poolId);
      if (!poolId && !includeUnassigned) continue;
      const acc = ensurePool(poolId);
      if (row.status === "inbox") acc.inbox += 1;
      else if (row.status === "todo") acc.todo += 1;
      else if (row.status === "doing") acc.doing += 1;
      else if (row.status === "done") acc.done += 1;
      if (row.status !== "done" && row.due && row.due < todayDate) {
        acc.overdue += 1;
      }
      bumpUpdated(acc, row.updated_at);

      if (row.snapshot_json) {
        const snap = safeJsonParse<{ verified?: string; headCommit?: string; updatedAt?: string } | null>(row.snapshot_json, null);
        if (snap && (snap.verified?.trim() || snap.headCommit?.trim())) {
          acc.evidence.push({
            kind: "snapshot",
            title: `${row.title}${snap.verified ? ` · ${snap.verified.slice(0, 72)}` : ""}`,
            ref: snap.headCommit?.trim() || row.id.slice(0, 8),
            entityUid: formatEntityUid("task", row.id),
            updatedAt: snap.updatedAt || row.updated_at,
          });
        }
      }
    }

    // 2. Aggregate active spaces per project pool.
    const spacePoolByWs = new Map<string, string | null>();
    for (const row of db
      .prepare("SELECT from_id, to_id FROM entity_links WHERE relation = 'space_project'")
      .all() as unknown as Array<{ from_id: string; to_id: string }>) {
      spacePoolByWs.set(row.from_id, normalizePoolFilter(row.to_id));
    }
    for (const ws of db
      .prepare("SELECT workspace_id, pool_id, state, updated_at FROM workspaces")
      .all() as unknown as Array<{ workspace_id: string; pool_id: string | null; state: string; updated_at: string }>) {
      if (ws.state === "archived") continue;
      const poolId = spacePoolByWs.get(ws.workspace_id) ?? normalizePoolFilter(ws.pool_id);
      if (!poolId && !includeUnassigned) continue;
      const acc = ensurePool(poolId);
      acc.activeSpaceIds.add(ws.workspace_id);
      bumpUpdated(acc, ws.updated_at);
    }

    // 3. Aggregate designs, blocking open decisions, approved baselines & attached reports from disk SSOT.
    const designPoolFromLinks = new Map<string, string>();
    const designTasksFromLinks = new Map<string, string[]>();
    for (const row of db
      .prepare("SELECT relation, from_id, to_id FROM entity_links WHERE relation IN ('design_project', 'design_task')")
      .all() as unknown as Array<{ relation: string; from_id: string; to_id: string }>) {
      if (row.relation === "design_project") {
        const clean = normalizePoolFilter(row.to_id);
        if (clean) designPoolFromLinks.set(row.from_id, clean);
      } else {
        const list = designTasksFromLinks.get(row.from_id) ?? [];
        list.push(row.to_id);
        designTasksFromLinks.set(row.from_id, list);
      }
    }

    const archivedDesignIds = new Set<string>(
      (db.prepare("SELECT id FROM design_records WHERE archived = 1").all() as unknown as Array<{ id: string }>).map(r => r.id),
    );
    const bundles = await listDesignsWithMetaForRoot(this.designsRoot()).catch(() => []);
    for (const bundle of bundles) {
      const { key: designKey, slug: designSlug } = bundle.entry;
      if (designKey === REPORT_LIBRARY_KEY) continue;
      const ref = designRef(designKey, designSlug);
      if (archivedDesignIds.has(ref)) continue;

      let poolId = designPoolFromLinks.get(ref) ?? null;
      if (!poolId) {
        for (const tid of designTasksFromLinks.get(ref) ?? []) {
          const inherited = taskPoolById.get(tid);
          if (inherited) {
            poolId = inherited;
            break;
          }
        }
      }
      if (!poolId && !includeUnassigned) continue;
      const acc = ensurePool(poolId);

      const workflow = bundle.state.workflow;
      const designTitle = bundle.manifest?.title || designSlug;
      const designUid = formatEntityUid("design", ref);
      const rawState = String(workflow?.state ?? "drafting");
      if (rawState === "in_review") acc.inReview += 1;
      else if (rawState === "approved" || rawState === "implementing" || rawState === "delivered") acc.approved += 1;
      else acc.drafting += 1;
      bumpUpdated(acc, workflow?.updatedAt);

      for (const decision of workflow?.decisions ?? []) {
        if (decision.status === "open" && decision.blocking !== false) {
          acc.blockingDecisions.push({
            uid: formatEntityUid("decision", `${ref}#${decision.id}`),
            designId: ref,
            designKey,
            designSlug,
            designTitle,
            decisionId: decision.id,
            title: decision.title,
            updatedAt: decision.createdAt || workflow?.updatedAt || nowIso,
          });
        }
      }

      for (const baseline of workflow?.baselines ?? []) {
        acc.evidence.push({
          kind: "baseline",
          title: `${designTitle} (${baseline.version})`,
          ref: `${ref}@${baseline.version}`,
          entityUid: designUid,
          updatedAt: baseline.approvedAt || workflow?.updatedAt || nowIso,
        });
      }

      for (const report of bundle.state.reports ?? []) {
        acc.evidence.push({
          kind: "report",
          title: `${report.title} (${report.kind})`,
          ref: `${ref}/${report.id}`,
          entityUid: designUid,
          updatedAt: report.updatedAt || report.createdAt || nowIso,
        });
      }
    }

    // Remove empty synthetic unassigned bucket if it has zero activity.
    const unassigned = pools.get(UNASSIGNED_KEY);
    if (
      unassigned
      && unassigned.inbox + unassigned.todo + unassigned.doing + unassigned.done === 0
      && unassigned.drafting + unassigned.inReview + unassigned.approved === 0
      && unassigned.activeSpaceIds.size === 0
      && unassigned.blockingDecisions.length === 0
    ) {
      pools.delete(UNASSIGNED_KEY);
    }

    const projects: PortfolioProjectRollup[] = [];
    let blockedProjects = 0;
    let atRiskProjects = 0;
    let healthyProjects = 0;
    let totalActiveTasks = 0;
    let totalDoneTasks = 0;
    let totalDesigns = 0;
    let approvedDesigns = 0;
    let totalBlockingDecisions = 0;
    let totalEvidence = 0;

    for (const acc of pools.values()) {
      const taskTotal = acc.inbox + acc.todo + acc.doing + acc.done;
      const activeTasks = acc.inbox + acc.todo + acc.doing;
      const completionRate = taskTotal > 0 ? Math.round((acc.done / taskTotal) * 100) : 0;
      const designTotal = acc.drafting + acc.inReview + acc.approved;

      const healthReasons: string[] = [];
      let health: PortfolioHealth = "healthy";
      if (acc.blockingDecisions.length > 0) {
        health = "blocked";
        healthReasons.push(`${acc.blockingDecisions.length} 项阻塞决策待拍板`); // i18n-ignore
      }
      if (acc.overdue > 0) {
        if (health === "healthy") health = "at_risk";
        healthReasons.push(`${acc.overdue} 项任务已逾期`); // i18n-ignore
      }
      if (acc.inReview > 0) {
        if (health === "healthy") health = "at_risk";
        healthReasons.push(`${acc.inReview} 份设计待评审确认`); // i18n-ignore
      }

      if (health === "blocked") blockedProjects += 1;
      else if (health === "at_risk") atRiskProjects += 1;
      else healthyProjects += 1;

      totalActiveTasks += activeTasks;
      totalDoneTasks += acc.done;
      totalDesigns += designTotal;
      approvedDesigns += acc.approved;
      totalBlockingDecisions += acc.blockingDecisions.length;
      totalEvidence += acc.evidence.length;

      acc.blockingDecisions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      acc.evidence.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

      projects.push({
        poolId: acc.poolId,
        poolName: acc.poolName,
        color: acc.color,
        repoCount: acc.repoCount,
        activeSpaceCount: acc.activeSpaceIds.size,
        taskCounts: {
          inbox: acc.inbox,
          todo: acc.todo,
          doing: acc.doing,
          done: acc.done,
          total: taskTotal,
          overdue: acc.overdue,
          completionRate,
        },
        designCounts: {
          drafting: acc.drafting,
          inReview: acc.inReview,
          approved: acc.approved,
          total: designTotal,
        },
        blockingDecisions: acc.blockingDecisions.slice(0, 12),
        evidenceCount: acc.evidence.length,
        latestEvidence: acc.evidence.slice(0, 8),
        health,
        healthReasons,
        updatedAt: acc.updatedAt || nowIso,
      });
    }

    const healthOrder: Record<PortfolioHealth, number> = { blocked: 0, at_risk: 1, healthy: 2 };
    projects.sort((a, b) => {
      if (healthOrder[a.health] !== healthOrder[b.health]) {
        return healthOrder[a.health] - healthOrder[b.health];
      }
      if (a.poolId === null) return 1;
      if (b.poolId === null) return -1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    const overallTotal = totalActiveTasks + totalDoneTasks;
    const overallCompletionRate = overallTotal > 0 ? Math.round((totalDoneTasks / overallTotal) * 100) : 0;

    return {
      generatedAt: nowIso,
      summary: {
        totalProjects: projects.length,
        blockedProjects,
        atRiskProjects,
        healthyProjects,
        totalActiveTasks,
        totalDoneTasks,
        overallCompletionRate,
        totalDesigns,
        approvedDesigns,
        totalBlockingDecisions,
        totalEvidence,
      },
      projects,
    };
  }
}

export { parseDesignRef };
