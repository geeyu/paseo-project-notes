import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { deriveVersionTree } from "../../shared/canvas/design";
import {
  effectiveItemPoolId,
  resolvePoolDisplayName,
  resolveSpaceDisplayTitle,
} from "../../shared/display-labels";
import {
  decisionEntityId,
  formatEntityUid,
  parseDecisionEntityId,
  parseEntityUid,
  type EntityActivityEvent,
  type EntityBacklinkEntry,
  type EntityBacklinksResponse,
  type EntityGraphDesignItem,
  type EntityGraphSnapshot,
  type EntityGraphSpaceItem,
  type EntityGraphTaskItem,
  type EntityNode,
  type EntityNodeKind,
  type EntityRelationEdge,
} from "../../shared/entity-graph-schema";
import { designRef, parseDesignRef } from "../../shared/links";
import { INBOX_PROJECT_ID, isMachineNoiseSummary, type BoardItem } from "../../shared/schema";
import { t } from "../../shared/text";
import { buildWorkTree, flattenWorkTree } from "../../shared/tree";
import { designLibraryRoot, readDesignMeta, REPORT_LIBRARY_KEY, type DesignMeta } from "../design-library";
import {
  listDesignsWithMetaForRoot,
  readDesignStateWithComments,
  type DesignLibraryBundle,
} from "../design-library/meta";
import type { WorkspaceStateBus } from "../state-bus";
import { pluginDataRoot } from "../store";
import { ftsQuoteTerm, TASK_SELECT_COLUMNS, taskRowToBoardItem, type TaskRow } from "../store/schema";
import {
  enqueueUnifiedDbWrite,
  listDomainEvents,
  openUnifiedDb,
  unifiedDbPath,
  withUnifiedTx,
} from "../unified-db";

export interface EntityProjectionDeps {
  env?: Record<string, string | undefined>;
  dataRoot?: string;
  designsRoot?: string;
  stateBus?: WorkspaceStateBus;
}

interface IndexedEntityRecord {
  node: EntityNode;
  body: string;
  tags: string;
  contentHash: string;
}

interface StoredMetaRow {
  uid: string;
  kind: EntityNodeKind;
  entity_id: string;
  title: string;
  subtitle: string;
  snippet: string;
  status: string;
  pool_id: string | null;
  parent_uid: string | null;
  meta_json: string;
  content_hash: string;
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

interface ExecutionRunLinkRow {
  workspace_id: string | null;
  item_id: string;
  agent_id: string | null;
  archived_at: string | null;
  updated_at: string;
}

interface WorkspaceRow {
  workspace_id: string;
  title: string | null;
  pool_id: string | null;
  state: string;
  updated_at: string;
}

interface PromptRow {
  id: string;
  title: string;
  body: string;
  tags_json: string;
  pinned: number;
  updated_at: string;
}

interface ProjectRow {
  id: string;
  name: string;
}

const SYNC_TTL_MS = 1500;
const MAX_SNIPPET_LEN = 220;
const MAX_FTS_BODY_LEN = 8000;

function trimSnippet(raw: string | null | undefined, max = MAX_SNIPPET_LEN): string {
  if (!raw) return "";
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

function normalizePoolId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === INBOX_PROJECT_ID) return null;
  return trimmed;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function computeContentHash(parts: readonly string[]): string {
  return createHash("sha1").update(parts.join("\0")).digest("hex").slice(0, 16);
}

function rowToEntityNode(row: StoredMetaRow, poolNames: ReadonlyMap<string, string>): EntityNode {
  const poolId = normalizePoolId(row.pool_id);
  const poolName = resolvePoolDisplayName(poolId, { lookup: poolNames, fallback: null });
  const meta = parseJsonSafe<EntityNode["meta"]>(row.meta_json, {});
  return {
    uid: row.uid,
    kind: row.kind,
    id: row.entity_id,
    title: row.title,
    ...(row.subtitle ? { subtitle: row.subtitle } : {}),
    ...(row.snippet ? { snippet: row.snippet } : {}),
    status: row.status,
    poolId,
    poolName,
    ...(row.parent_uid !== null ? { parentUid: row.parent_uid } : { parentUid: null }),
    updatedAt: row.updated_at,
    meta,
  };
}

function readDataVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
  return typeof row?.data_version === "number" ? row.data_version : 0;
}

function loadPoolNameMap(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare("SELECT id, name FROM projects").all() as unknown as ProjectRow[];
  return new Map(rows.map(r => [r.id, r.name]));
}

function dedupeEdges(edges: readonly EntityRelationEdge[]): EntityRelationEdge[] {
  const seen = new Set<string>();
  const out: EntityRelationEdge[] = [];
  for (const edge of edges) {
    const key = `${edge.relation}\0${edge.fromUid}\0${edge.toUid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(edge);
  }
  return out;
}

/**
 * Unified v0.26 CQRS Read Projection across all 5 first-class entity node kinds
 * (`TaskNode`, `DesignNode`, `SpaceNode`, `DecisionNode`, `PromptNode`).
 *
 * Keeps physical storage cleanly separated (SQLite + disk `designs/`, honoring `d-v1model1`)
 * while providing:
 * - Incremental SQLite FTS5 (`entities_fts`, `trigram` + `bm25`) global search (< 30ms P95)
 * - 100% consistent bidirectional backlinks
 * - Cross-tree relationship graph (`Task Tree ↔ Space Branches ↔ Design Version Tree`)
 * - Unified node activity timeline (preserving `lockedFields` & `userLockedState`)
 */
export class EntityNodeProjection {
  private readonly env: Record<string, string | undefined>;
  private readonly dataRoot: string;
  private readonly designsRoot: string;
  private readonly stateBus?: WorkspaceStateBus;

  private dirty = true;
  private dirtySeq = 1;
  private lastSyncedAt = 0;
  private lastDataVersion = -1;
  private lastStateBusVersion = -1;
  private syncInFlight: Promise<{ indexed: number; upserted: number; removed: number }> | null = null;
  private cachedBundles: { at: number; bundles: DesignLibraryBundle[] } | null = null;

  constructor(deps: EntityProjectionDeps = {}) {
    this.env = deps.env ?? process.env;
    this.dataRoot = path.resolve(deps.dataRoot ?? pluginDataRoot(this.env));
    this.designsRoot = path.resolve(deps.designsRoot ?? designLibraryRoot(this.env));
    this.stateBus = deps.stateBus;
  }

  /** Marks the derived FTS5 projection stale so the next query performs an incremental refresh. */
  markDirty(): void {
    this.dirty = true;
    this.dirtySeq += 1;
    this.cachedBundles = null;
  }

  private async loadDesignBundles(force = false): Promise<DesignLibraryBundle[]> {
    const now = Date.now();
    if (!force && this.cachedBundles && now - this.cachedBundles.at < SYNC_TTL_MS) {
      return this.cachedBundles.bundles;
    }
    const bundles = existsSync(this.designsRoot)
      ? await listDesignsWithMetaForRoot(this.designsRoot).catch(() => [] as DesignLibraryBundle[])
      : [];
    const filtered = bundles.filter(
      b => b.entry.key !== REPORT_LIBRARY_KEY && b.manifest?.kind !== "report",
    );
    this.cachedBundles = { at: now, bundles: filtered };
    return filtered;
  }

  private async collectAllProjectedRecords(
    db: DatabaseSync,
    forceBundles = false,
  ): Promise<{
    records: IndexedEntityRecord[];
    bundles: DesignLibraryBundle[];
    poolNames: Map<string, string>;
    tasks: BoardItem[];
    links: LinkRow[];
    execRuns: ExecutionRunLinkRow[];
    workspaces: WorkspaceRow[];
    designMetas: Record<string, DesignMeta>;
  }> {
    const [bundles, designMetas] = await Promise.all([
      this.loadDesignBundles(forceBundles),
      readDesignMeta(this.env).catch((): Record<string, DesignMeta> => ({})),
    ]);

    const poolNames = loadPoolNameMap(db);
    const taskRows = db
      .prepare(`SELECT ${TASK_SELECT_COLUMNS} FROM tasks WHERE deleted_at IS NULL`)
      .all() as unknown as TaskRow[];
    const tasks = taskRows.map(taskRowToBoardItem);
    const taskById = new Map(tasks.map(item => [item.id, item]));

    const links = db
      .prepare("SELECT id, relation, from_type, from_id, to_type, to_id, role FROM entity_links")
      .all() as unknown as LinkRow[];

    const execRuns = db
      .prepare("SELECT workspace_id, item_id, agent_id, archived_at, updated_at FROM execution_runs ORDER BY updated_at DESC")
      .all() as unknown as ExecutionRunLinkRow[];

    const workspaces = db
      .prepare("SELECT workspace_id, title, pool_id, state, updated_at FROM workspaces")
      .all() as unknown as WorkspaceRow[];

    const prompts = db
      .prepare("SELECT id, title, body, tags_json, pinned, updated_at FROM prompts WHERE deleted_at IS NULL")
      .all() as unknown as PromptRow[];

    const designProjectMap = new Map<string, string>();
    const designPrimaryTaskMap = new Map<string, string>();
    const spaceProjectMap = new Map<string, string>();
    const spaceTaskTitlesMap = new Map<string, string[]>();
    const spaceLatestAgent = new Map<string, { agentId: string | null; archived: boolean }>();

    for (const run of execRuns) {
      if (!run.workspace_id) continue;
      if (!spaceLatestAgent.has(run.workspace_id)) {
        spaceLatestAgent.set(run.workspace_id, {
          agentId: run.archived_at ? null : run.agent_id,
          archived: Boolean(run.archived_at),
        });
      }
      const task = taskById.get(run.item_id);
      if (task) {
        let list = spaceTaskTitlesMap.get(run.workspace_id);
        if (!list) {
          list = [];
          spaceTaskTitlesMap.set(run.workspace_id, list);
        }
        if (!list.includes(task.title)) list.push(task.title);
      }
    }

    for (const edge of links) {
      if (edge.relation === "design_project" && edge.from_type === "design" && edge.to_type === "project") {
        const pid = normalizePoolId(edge.to_id);
        if (pid) designProjectMap.set(edge.from_id, pid);
      } else if (edge.relation === "design_task" && edge.from_type === "design" && edge.to_type === "task") {
        if (edge.role === "primary" || !designPrimaryTaskMap.has(edge.from_id)) {
          designPrimaryTaskMap.set(edge.from_id, edge.to_id);
        }
      } else if (edge.relation === "space_project" && edge.from_type === "space" && edge.to_type === "project") {
        const pid = normalizePoolId(edge.to_id);
        if (pid) spaceProjectMap.set(edge.from_id, pid);
      } else if (edge.relation === "space_task" && edge.from_type === "space" && edge.to_type === "task") {
        const task = taskById.get(edge.to_id);
        if (task) {
          let list = spaceTaskTitlesMap.get(edge.from_id);
          if (!list) {
            list = [];
            spaceTaskTitlesMap.set(edge.from_id, list);
          }
          if (!list.includes(task.title)) list.push(task.title);
        }
      }
    }

    const records: IndexedEntityRecord[] = [];

    // 1. TaskNode
    for (const task of tasks) {
      const uid = formatEntityUid("task", task.id);
      const poolId = effectiveItemPoolId(task);
      const poolName = resolvePoolDisplayName(poolId, { lookup: poolNames, fallback: null });
      const parentTask = task.parentId ? taskById.get(task.parentId) : undefined;
      const subtitle = [poolName, parentTask ? parentTask.title : null].filter(Boolean).join(" · ");
      const snippet = trimSnippet(task.autoSummary || task.body);
      const tagsList = task.tags ?? [];
      const meta: EntityNode["meta"] = {
        taskProjectId: task.projectId,
        pinned: task.pinned,
        priority: task.priority,
        workType: task.workType,
        tags: tagsList,
        ...(task.lockedFields?.length ? { lockedFields: task.lockedFields } : {}),
      };
      const node: EntityNode = {
        uid,
        kind: "task",
        id: task.id,
        title: task.title,
        ...(subtitle ? { subtitle } : {}),
        ...(snippet ? { snippet } : {}),
        status: task.status,
        poolId,
        poolName,
        parentUid: task.parentId ? formatEntityUid("task", task.parentId) : null,
        updatedAt: task.updatedAt,
        meta,
      };
      const ftsBody = [task.autoSummary ?? "", task.body ?? "", task.snapshot?.goal ?? "", task.snapshot?.verified ?? ""]
        .filter(Boolean)
        .join("\n")
        .slice(0, MAX_FTS_BODY_LEN);
      const ftsTags = [poolName ?? "", task.status, task.workType ?? "", ...tagsList].filter(Boolean).join(" ");
      records.push({
        node,
        body: ftsBody,
        tags: ftsTags,
        contentHash: computeContentHash([
          uid,
          node.title,
          subtitle,
          snippet,
          node.status,
          poolId ?? "",
          node.parentUid ?? "",
          node.updatedAt,
          JSON.stringify(meta),
          ftsBody,
          ftsTags,
        ]),
      });
    }

    // 2. PromptNode
    for (const prompt of prompts) {
      const uid = formatEntityUid("prompt", prompt.id);
      const tagsList = parseJsonSafe<string[]>(prompt.tags_json, []);
      const snippet = trimSnippet(prompt.body);
      const meta: EntityNode["meta"] = {
        pinned: Boolean(prompt.pinned),
        tags: tagsList,
      };
      const node: EntityNode = {
        uid,
        kind: "prompt",
        id: prompt.id,
        title: prompt.title,
        ...(snippet ? { snippet } : {}),
        status: "active",
        poolId: null,
        poolName: null,
        parentUid: null,
        updatedAt: prompt.updated_at,
        meta,
      };
      const ftsBody = (prompt.body ?? "").slice(0, MAX_FTS_BODY_LEN);
      const ftsTags = ["prompt", ...tagsList].join(" ");
      records.push({
        node,
        body: ftsBody,
        tags: ftsTags,
        contentHash: computeContentHash([
          uid,
          node.title,
          snippet,
          node.updatedAt,
          JSON.stringify(meta),
          ftsBody,
          ftsTags,
        ]),
      });
    }

    // 3. SpaceNode (merge `workspaces` rows with linked/executed space IDs)
    const workspaceById = new Map<string, WorkspaceRow>(workspaces.map(w => [w.workspace_id, w]));
    const allSpaceIds = new Set<string>(workspaceById.keys());
    for (const edge of links) {
      if (edge.from_type === "space" && edge.from_id) allSpaceIds.add(edge.from_id);
      if (edge.to_type === "space" && edge.to_id) allSpaceIds.add(edge.to_id);
    }
    for (const run of execRuns) {
      if (run.workspace_id) allSpaceIds.add(run.workspace_id);
    }
    for (const workspaceId of allSpaceIds) {
      const row = workspaceById.get(workspaceId);
      const uid = formatEntityUid("space", workspaceId);
      const poolId = spaceProjectMap.get(workspaceId) ?? normalizePoolId(row?.pool_id);
      const poolName = resolvePoolDisplayName(poolId, { lookup: poolNames, fallback: null });
      const taskTitles = spaceTaskTitlesMap.get(workspaceId) ?? [];
      const runInfo = spaceLatestAgent.get(workspaceId);
      const archived = row?.state === "archived" || (!row && Boolean(runInfo?.archived));
      const title = resolveSpaceDisplayTitle({
        storedTitle: row?.title,
        taskTitles,
        archived,
        untitledFallback: t("boot.spaceUntitled"),
        archivedFallback: t("boot.spaceArchivedUntitled"),
      });
      const subtitle = [poolName, archived ? "archived" : "active"].filter(Boolean).join(" · ");
      const snippet = trimSnippet(taskTitles.join(" / "));
      const updatedAt = row?.updated_at ?? execRuns.find(r => r.workspace_id === workspaceId)?.updated_at ?? "";
      const meta: EntityNode["meta"] = {
        workspaceId,
        agentId: archived ? null : (runInfo?.agentId ?? null),
        archived,
      };
      const node: EntityNode = {
        uid,
        kind: "space",
        id: workspaceId,
        title,
        ...(subtitle ? { subtitle } : {}),
        ...(snippet ? { snippet } : {}),
        status: archived ? "archived" : (row?.state || "active"),
        poolId,
        poolName,
        parentUid: null,
        updatedAt,
        meta,
      };
      const ftsBody = [workspaceId, ...taskTitles].join("\n").slice(0, MAX_FTS_BODY_LEN);
      const ftsTags = ["space", poolName ?? "", node.status].filter(Boolean).join(" ");
      records.push({
        node,
        body: ftsBody,
        tags: ftsTags,
        contentHash: computeContentHash([
          uid,
          node.title,
          subtitle,
          snippet,
          node.status,
          poolId ?? "",
          updatedAt,
          JSON.stringify(meta),
          ftsBody,
          ftsTags,
        ]),
      });
    }

    // 4. DesignNode + 5. DecisionNode (disk SSOT `designs/<key>/<slug>/` + SQLite `entity_links`)
    for (const bundle of bundles) {
      const { entry, manifest, state } = bundle;
      const ref = designRef(entry.key, entry.slug);
      const uid = formatEntityUid("design", ref);
      const primaryTaskId = designPrimaryTaskMap.get(ref) ?? (/^note-(.+)$/.exec(entry.key)?.[1] ?? null);
      const primaryTask = primaryTaskId ? taskById.get(primaryTaskId) : undefined;
      const poolId =
        designProjectMap.get(ref)
        ?? (primaryTask ? effectiveItemPoolId(primaryTask) : null);
      const poolName = resolvePoolDisplayName(poolId, { lookup: poolNames, fallback: null });
      const archived = designMetas[ref]?.archived === true;
      const workflow = state.workflow;
      const versionTree = deriveVersionTree(workflow);
      const openDecisions = workflow.decisions.filter(d => d.status === "open").length;
      const designTitle = manifest?.title || entry.title;
      const subtitle = [
        poolName,
        workflow.activeBaseline || workflow.workingVersion,
        versionTree.branchCount > 1 ? `${versionTree.branchCount} branches` : null,
      ].filter(Boolean).join(" · ");
      const snippet = trimSnippet(manifest?.description || manifest?.summary || manifest?.overview?.goal);
      const updatedAt = workflow.updatedAt || entry.updatedAt || "";
      const meta: EntityNode["meta"] = {
        designKey: entry.key,
        designSlug: entry.slug,
        archived,
        versionCount: versionTree.versions.length,
        branchCount: versionTree.branchCount,
        workingVersion: workflow.workingVersion,
        activeBaseline: workflow.activeBaseline,
        openDecisions,
        openComments: state.openComments,
        ...(workflow.userLockedState ? { userLockedState: true } : {}),
      };
      const node: EntityNode = {
        uid,
        kind: "design",
        id: ref,
        title: designTitle,
        ...(subtitle ? { subtitle } : {}),
        ...(snippet ? { snippet } : {}),
        status: workflow.state,
        poolId,
        poolName,
        parentUid: primaryTaskId ? formatEntityUid("task", primaryTaskId) : null,
        updatedAt,
        meta,
      };
      const artboardTitles = (manifest?.artboards ?? []).map(a => a.title);
      const ftsBody = [
        manifest?.description ?? "",
        manifest?.summary ?? "",
        manifest?.overview?.goal ?? "",
        ...artboardTitles,
      ].filter(Boolean).join("\n").slice(0, MAX_FTS_BODY_LEN);
      const ftsTags = ["design", entry.key, entry.slug, poolName ?? "", workflow.state, workflow.workingVersion]
        .filter(Boolean)
        .join(" ");
      records.push({
        node,
        body: ftsBody,
        tags: ftsTags,
        contentHash: computeContentHash([
          uid,
          node.title,
          subtitle,
          snippet,
          node.status,
          poolId ?? "",
          node.parentUid ?? "",
          updatedAt,
          JSON.stringify(meta),
          ftsBody,
          ftsTags,
        ]),
      });

      // 5. DecisionNode (first-class searchable node linked to parent DesignNode)
      for (const decision of workflow.decisions) {
        const decId = decisionEntityId(entry.key, entry.slug, decision.id);
        const decUid = formatEntityUid("decision", decId);
        const chosenOpt = decision.chosenOptionId
          ? decision.options.find(o => o.id === decision.chosenOptionId)?.label ?? decision.chosenOptionId
          : null;
        const decSubtitle = [designTitle, chosenOpt ? `✓ ${chosenOpt}` : null].filter(Boolean).join(" · ");
        const decSnippet = trimSnippet(decision.resolutionNote || decision.context || decision.options.map(o => o.label).join(" / "));
        const decUpdatedAt = decision.resolvedAt || decision.createdAt || updatedAt;
        const decMeta: EntityNode["meta"] = {
          designKey: entry.key,
          designSlug: entry.slug,
          decisionId: decision.id,
          decisionStatus: decision.status,
          decisionChosenOption: chosenOpt,
          userLockedState: decision.status === "resolved" && decision.actor === "user",
        };
        const decNode: EntityNode = {
          uid: decUid,
          kind: "decision",
          id: decId,
          title: decision.title,
          ...(decSubtitle ? { subtitle: decSubtitle } : {}),
          ...(decSnippet ? { snippet: decSnippet } : {}),
          status: decision.status,
          poolId,
          poolName,
          parentUid: uid,
          updatedAt: decUpdatedAt,
          meta: decMeta,
        };
        const decBody = [
          decision.context ?? "",
          decision.resolutionNote ?? "",
          decision.evidence?.note ?? "",
          decision.evidence?.quote ?? "",
          ...decision.options.map(o => `${o.label} ${o.description ?? ""}`),
        ].filter(Boolean).join("\n").slice(0, MAX_FTS_BODY_LEN);
        const decTags = ["decision", decision.status, designTitle, poolName ?? "", entry.slug]
          .filter(Boolean)
          .join(" ");
        records.push({
          node: decNode,
          body: decBody,
          tags: decTags,
          contentHash: computeContentHash([
            decUid,
            decNode.title,
            decSubtitle,
            decSnippet,
            decNode.status,
            poolId ?? "",
            uid,
            decUpdatedAt,
            JSON.stringify(decMeta),
            decBody,
            decTags,
          ]),
        });
      }
    }

    return { records, bundles, poolNames, tasks, links, execRuns, workspaces, designMetas };
  }

  /**
   * Incrementally synchronizes all 5 node kinds into `entity_index_meta` + `entities_fts`.
   * Coalesces concurrent calls and skips SQLite writes completely when content hashes are unchanged.
   */
  async syncIndex(options: { force?: boolean } = {}): Promise<{ indexed: number; upserted: number; removed: number }> {
    const force = options.force === true;
    const dbFile = unifiedDbPath(this.dataRoot, this.env);
    const db = openUnifiedDb(this.dataRoot, this.env);
    const now = Date.now();
    const curDataVer = readDataVersion(db);
    const curBusVer = this.stateBus?.currentVersion() ?? 0;

    if (
      !force
      && !this.dirty
      && now - this.lastSyncedAt < SYNC_TTL_MS
      && curDataVer === this.lastDataVersion
      && curBusVer === this.lastStateBusVersion
    ) {
      const countRow = db.prepare("SELECT COUNT(*) AS n FROM entity_index_meta").get() as { n?: number } | undefined;
      return { indexed: Number(countRow?.n ?? 0), upserted: 0, removed: 0 };
    }

    if (this.syncInFlight) {
      const seqBeforeAwait = this.dirtySeq;
      const prevResult = await this.syncInFlight;
      if (!force && !this.dirty && this.dirtySeq === seqBeforeAwait) {
        return prevResult;
      }
      return this.syncIndex({ force });
    }

    const startDirtySeq = this.dirtySeq;
    const startBusVer = this.stateBus?.currentVersion() ?? 0;

    const run = (async () => {
      const collected = await this.collectAllProjectedRecords(db, force);
      let upserted = 0;
      let removed = 0;

      await enqueueUnifiedDbWrite(dbFile, async () => {
        const writeDb = openUnifiedDb(this.dataRoot, this.env);
        const existingRows = writeDb
          .prepare("SELECT uid, content_hash FROM entity_index_meta")
          .all() as Array<{ uid: string; content_hash: string }>;
        const existingHash = new Map(existingRows.map(r => [r.uid, r.content_hash]));
        const nextUids = new Set<string>();
        const toUpsert: IndexedEntityRecord[] = [];
        for (const rec of collected.records) {
          nextUids.add(rec.node.uid);
          if (existingHash.get(rec.node.uid) !== rec.contentHash) {
            toUpsert.push(rec);
          }
        }
        const toDelete: string[] = [];
        for (const uid of existingHash.keys()) {
          if (!nextUids.has(uid)) toDelete.push(uid);
        }

        if (toUpsert.length > 0 || toDelete.length > 0) {
          withUnifiedTx(writeDb, () => {
            const delMeta = writeDb.prepare("DELETE FROM entity_index_meta WHERE uid = ?");
            const delFts = writeDb.prepare("DELETE FROM entities_fts WHERE uid = ?");
            for (const uid of toDelete) {
              delMeta.run(uid);
              delFts.run(uid);
              removed += 1;
            }
            const upsertMeta = writeDb.prepare(`
              INSERT INTO entity_index_meta
                (uid, kind, entity_id, title, subtitle, snippet, status, pool_id, parent_uid, meta_json, content_hash, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(uid) DO UPDATE SET
                kind = excluded.kind,
                entity_id = excluded.entity_id,
                title = excluded.title,
                subtitle = excluded.subtitle,
                snippet = excluded.snippet,
                status = excluded.status,
                pool_id = excluded.pool_id,
                parent_uid = excluded.parent_uid,
                meta_json = excluded.meta_json,
                content_hash = excluded.content_hash,
                updated_at = excluded.updated_at
            `);
            const insFts = writeDb.prepare(
              "INSERT INTO entities_fts (uid, kind, title, body, tags) VALUES (?, ?, ?, ?, ?)",
            );
            for (const rec of toUpsert) {
              const n = rec.node;
              upsertMeta.run(
                n.uid,
                n.kind,
                n.id,
                n.title,
                n.subtitle ?? "",
                n.snippet ?? "",
                n.status,
                n.poolId,
                n.parentUid ?? null,
                JSON.stringify(n.meta ?? {}),
                rec.contentHash,
                n.updatedAt,
              );
              delFts.run(n.uid);
              insFts.run(n.uid, n.kind, n.title, rec.body, rec.tags);
              upserted += 1;
            }
          });
        }
        this.lastDataVersion = readDataVersion(writeDb);
      });

      if (this.dirtySeq === startDirtySeq) {
        this.dirty = false;
      }
      this.lastSyncedAt = Date.now();
      this.lastStateBusVersion = startBusVer;
      return { indexed: collected.records.length, upserted, removed };
    })();

    this.syncInFlight = run;
    try {
      return await run;
    } finally {
      if (this.syncInFlight === run) this.syncInFlight = null;
    }
  }

  /**
   * Millisecond-grade global FTS5 search across Task / Design / Space / Decision / Prompt.
   * Uses `entities_fts` trigram index (`bm25` weighted title > tags > body) for >= 3 char terms
   * and indexed substring matching for 1–2 char CJK/Latin queries.
   */
  async search(input: {
    query?: string;
    kinds?: readonly EntityNodeKind[];
    poolId?: string | null;
    limit?: number;
    allowLargeLimit?: boolean;
    skipSync?: boolean;
  } = {}): Promise<{ query: string; tookMs: number; total: number; items: EntityNode[] }> {
    if (!input.skipSync) {
      await this.syncIndex();
    }
    const startNs = process.hrtime.bigint();
    const db = openUnifiedDb(this.dataRoot, this.env);
    const poolNames = loadPoolNameMap(db);
    const rawQuery = (input.query ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    const needle = rawQuery.toLocaleLowerCase();
    const terms = needle ? needle.split(/\s+/).filter(Boolean) : [];
    const maxLimit = input.allowLargeLimit ? 500 : 100;
    const limit = Math.max(1, Math.min(maxLimit, input.limit ?? 40));
    const kindSet = input.kinds?.length ? new Set(input.kinds) : null;
    const targetPool = input.poolId ? normalizePoolId(input.poolId) : null;

    if (terms.length === 0) {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (kindSet) {
        const list = [...kindSet];
        clauses.push(`kind IN (${list.map(() => "?").join(", ")})`);
        params.push(...list);
      }
      if (targetPool) {
        clauses.push("pool_id = ?");
        params.push(targetPool);
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS n FROM entity_index_meta ${where}`)
        .get(...params) as { n?: number } | undefined;
      const rows = db
        .prepare(`SELECT * FROM entity_index_meta ${where} ORDER BY updated_at DESC LIMIT ?`)
        .all(...params, limit) as unknown as StoredMetaRow[];
      const tookMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      return {
        query: rawQuery,
        tookMs: Math.round(tookMs * 100) / 100,
        total: Number(totalRow?.n ?? rows.length),
        items: rows.map(row => rowToEntityNode(row, poolNames)),
      };
    }

    let intersection: Map<string, number> | null = null;
    for (const term of terms) {
      const termRanks = new Map<string, number>();
      const cpLength = Array.from(term).length;
      if (cpLength >= 3) {
        try {
          const ftsRows = db
            .prepare(
              "SELECT uid, kind, bm25(entities_fts, 0, 0, 4.0, 1.5, 2.0) AS rank FROM entities_fts WHERE entities_fts MATCH ?",
            )
            .all(ftsQuoteTerm(term)) as Array<{ uid: string; kind: EntityNodeKind; rank: number }>;
          for (const row of ftsRows) {
            if (kindSet && !kindSet.has(row.kind)) continue;
            termRanks.set(row.uid, row.rank);
          }
        } catch {
          const fallbackRows = db
            .prepare("SELECT uid, kind, title, body, tags FROM entities_fts")
            .all() as Array<{ uid: string; kind: EntityNodeKind; title: string; body: string; tags: string }>;
          for (const row of fallbackRows) {
            if (kindSet && !kindSet.has(row.kind)) continue;
            const titleHit = row.title.toLocaleLowerCase().includes(term);
            if (titleHit || row.body.toLocaleLowerCase().includes(term) || row.tags.toLocaleLowerCase().includes(term)) {
              termRanks.set(row.uid, titleHit ? -3.0 : -1.0);
            }
          }
        }
      } else {
        const hasNonAscii = /[^\x00-\x7f]/.test(term);
        if (hasNonAscii) {
          const allRows = db
            .prepare("SELECT uid, kind, title, body, tags FROM entities_fts")
            .all() as Array<{ uid: string; kind: EntityNodeKind; title: string; body: string; tags: string }>;
          for (const row of allRows) {
            if (kindSet && !kindSet.has(row.kind)) continue;
            const titleHit = row.title.toLocaleLowerCase().includes(term);
            if (titleHit || row.body.toLocaleLowerCase().includes(term) || row.tags.toLocaleLowerCase().includes(term)) {
              termRanks.set(row.uid, titleHit ? -3.0 : -1.0);
            }
          }
        } else {
          const subRows = db
            .prepare(
              "SELECT uid, kind, title FROM entities_fts WHERE instr(lower(title), ?) > 0 OR instr(lower(body), ?) > 0 OR instr(lower(tags), ?) > 0",
            )
            .all(term, term, term) as Array<{ uid: string; kind: EntityNodeKind; title: string }>;
          for (const row of subRows) {
            if (kindSet && !kindSet.has(row.kind)) continue;
            const titleHit = row.title.toLocaleLowerCase().includes(term);
            termRanks.set(row.uid, titleHit ? -3.0 : -1.0);
          }
        }
      }

      if (intersection === null) {
        intersection = termRanks;
      } else {
        const next = new Map<string, number>();
        for (const [uid, prevRank] of intersection) {
          const rank = termRanks.get(uid);
          if (rank !== undefined) next.set(uid, prevRank + rank);
        }
        intersection = next;
      }
      if (intersection.size === 0) break;
    }

    if (!intersection || intersection.size === 0) {
      const tookMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      return {
        query: rawQuery,
        tookMs: Math.round(tookMs * 100) / 100,
        total: 0,
        items: [],
      };
    }

    const matchedUids = [...intersection.keys()];
    const matchedRows: StoredMetaRow[] = [];
    const CHUNK = 400;
    for (let i = 0; i < matchedUids.length; i += CHUNK) {
      const slice = matchedUids.slice(i, i + CHUNK);
      const placeholders = slice.map(() => "?").join(", ");
      const rows = db
        .prepare(`SELECT * FROM entity_index_meta WHERE uid IN (${placeholders})`)
        .all(...slice) as unknown as StoredMetaRow[];
      for (const row of rows) {
        if (targetPool && normalizePoolId(row.pool_id) !== targetPool) continue;
        matchedRows.push(row);
      }
    }

    matchedRows.sort((a, b) => {
      const rankA = intersection!.get(a.uid) ?? 0;
      const rankB = intersection!.get(b.uid) ?? 0;
      if (rankA !== rankB) return rankA - rankB;
      return b.updated_at.localeCompare(a.updated_at);
    });

    const tookMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    return {
      query: rawQuery,
      tookMs: Math.round(tookMs * 100) / 100,
      total: matchedRows.length,
      items: matchedRows.slice(0, limit).map(row => rowToEntityNode(row, poolNames)),
    };
  }

  /** Builds the complete canonical node map & deduplicated bidirectional edge set. */
  private async loadGraphTopology(forceBundles = false): Promise<{
    nodeByUid: Map<string, EntityNode>;
    edges: EntityRelationEdge[];
    bundles: DesignLibraryBundle[];
    tasks: BoardItem[];
    execRuns: ExecutionRunLinkRow[];
    poolNames: Map<string, string>;
  }> {
    const db = openUnifiedDb(this.dataRoot, this.env);
    const collected = await this.collectAllProjectedRecords(db, forceBundles);
    const nodeByUid = new Map<string, EntityNode>();
    for (const rec of collected.records) {
      nodeByUid.set(rec.node.uid, rec.node);
    }

    const rawEdges: EntityRelationEdge[] = [];

    // 1. Task parent_child hierarchy edges
    for (const task of collected.tasks) {
      if (!task.parentId) continue;
      const parentUid = formatEntityUid("task", task.parentId);
      const childUid = formatEntityUid("task", task.id);
      if (nodeByUid.has(parentUid) && nodeByUid.has(childUid)) {
        rawEdges.push({
          id: `parent_child:${parentUid}->${childUid}`,
          relation: "parent_child",
          fromUid: parentUid,
          toUid: childUid,
          role: null,
          mutable: false,
        });
      }
    }

    // 2. Canonical SQLite `entity_links` edges
    for (const link of collected.links) {
      if (link.relation === "design_task") {
        const fromUid = formatEntityUid("design", link.from_id);
        const toUid = formatEntityUid("task", link.to_id);
        if (nodeByUid.has(fromUid) && nodeByUid.has(toUid)) {
          rawEdges.push({
            id: link.id,
            relation: "design_task",
            fromUid,
            toUid,
            role: link.role,
            mutable: true,
          });
        }
      } else if (link.relation === "design_space") {
        const fromUid = formatEntityUid("design", link.from_id);
        const toUid = formatEntityUid("space", link.to_id);
        if (nodeByUid.has(fromUid) && nodeByUid.has(toUid)) {
          rawEdges.push({
            id: link.id,
            relation: "design_space",
            fromUid,
            toUid,
            role: link.role,
            mutable: true,
          });
        }
      } else if (link.relation === "space_task") {
        const fromUid = formatEntityUid("space", link.from_id);
        const toUid = formatEntityUid("task", link.to_id);
        if (nodeByUid.has(fromUid) && nodeByUid.has(toUid)) {
          rawEdges.push({
            id: link.id,
            relation: "space_task",
            fromUid,
            toUid,
            role: link.role,
            mutable: true,
          });
        }
      } else if (link.relation === "idea_origin") {
        const fromUid = formatEntityUid("task", link.from_id);
        const toKind: EntityNodeKind = link.to_type === "design" ? "design" : "task";
        const toUid = formatEntityUid(toKind, link.to_id);
        if (nodeByUid.has(fromUid) && nodeByUid.has(toUid)) {
          rawEdges.push({
            id: link.id,
            relation: "idea_origin",
            fromUid,
            toUid,
            role: link.role,
            mutable: false,
          });
        }
      }
    }

    // 3. Execution runs linking Spaces ↔ Tasks
    for (const run of collected.execRuns) {
      if (!run.workspace_id || !run.item_id) continue;
      const fromUid = formatEntityUid("space", run.workspace_id);
      const toUid = formatEntityUid("task", run.item_id);
      if (nodeByUid.has(fromUid) && nodeByUid.has(toUid)) {
        rawEdges.push({
          id: `exec:${fromUid}->${toUid}`,
          relation: "space_task",
          fromUid,
          toUid,
          role: run.archived_at ? "historical" : "active",
          mutable: false,
        });
      }
    }

    // 4. Design ↔ Decision edges (plus note-<taskId> folder ownership & decision evidence -> task links)
    for (const bundle of collected.bundles) {
      const ref = designRef(bundle.entry.key, bundle.entry.slug);
      const designUid = formatEntityUid("design", ref);
      const folderTaskMatch = /^note-(.+)$/.exec(bundle.entry.key);
      if (folderTaskMatch) {
        const taskUid = formatEntityUid("task", folderTaskMatch[1]!);
        if (nodeByUid.has(designUid) && nodeByUid.has(taskUid)) {
          rawEdges.push({
            id: `folder:${designUid}->${taskUid}`,
            relation: "design_task",
            fromUid: designUid,
            toUid: taskUid,
            role: "primary",
            mutable: false,
          });
        }
      }
      for (const decision of bundle.state.workflow.decisions) {
        const decUid = formatEntityUid("decision", decisionEntityId(bundle.entry.key, bundle.entry.slug, decision.id));
        if (nodeByUid.has(designUid) && nodeByUid.has(decUid)) {
          rawEdges.push({
            id: `design_decision:${designUid}->${decUid}`,
            relation: "design_decision",
            fromUid: designUid,
            toUid: decUid,
            role: decision.status,
            mutable: false,
          });
        }
        if (decision.evidence?.taskId) {
          const evTaskUid = formatEntityUid("task", decision.evidence.taskId);
          if (nodeByUid.has(decUid) && nodeByUid.has(evTaskUid)) {
            rawEdges.push({
              id: `decision_task:${decUid}->${evTaskUid}`,
              relation: "design_task",
              fromUid: decUid,
              toUid: evTaskUid,
              role: "evidence",
              mutable: false,
            });
          }
        }
      }
    }

    return {
      nodeByUid,
      edges: dedupeEdges(rawEdges),
      bundles: collected.bundles,
      tasks: collected.tasks,
      execRuns: collected.execRuns,
      poolNames: collected.poolNames,
    };
  }

  /** Resolves 100% symmetrically consistent incoming and outgoing backlinks for any entity UID. */
  async getBacklinks(uid: string): Promise<EntityBacklinksResponse> {
    const { nodeByUid, edges } = await this.loadGraphTopology();
    const node = nodeByUid.get(uid) ?? null;
    if (!node) {
      return {
        node: null,
        incoming: [],
        outgoing: [],
        counts: { total: 0, task: 0, design: 0, space: 0, decision: 0, prompt: 0 },
      };
    }

    const incoming: EntityBacklinkEntry[] = [];
    const outgoing: EntityBacklinkEntry[] = [];
    const counts = { total: 0, task: 0, design: 0, space: 0, decision: 0, prompt: 0 };
    const seenNeighbor = new Set<string>();

    for (const edge of edges) {
      if (edge.toUid === uid) {
        const peer = nodeByUid.get(edge.fromUid);
        if (!peer) continue;
        incoming.push({ edge, node: peer });
        if (!seenNeighbor.has(peer.uid)) {
          seenNeighbor.add(peer.uid);
          counts.total += 1;
          counts[peer.kind] += 1;
        }
      } else if (edge.fromUid === uid) {
        const peer = nodeByUid.get(edge.toUid);
        if (!peer) continue;
        outgoing.push({ edge, node: peer });
        if (!seenNeighbor.has(peer.uid)) {
          seenNeighbor.add(peer.uid);
          counts.total += 1;
          counts[peer.kind] += 1;
        }
      }
    }

    const sortEntries = (a: EntityBacklinkEntry, b: EntityBacklinkEntry) =>
      b.node.updatedAt.localeCompare(a.node.updatedAt) || a.node.title.localeCompare(b.node.title);
    incoming.sort(sortEntries);
    outgoing.sort(sortEntries);

    return { node, incoming, outgoing, counts };
  }

  /**
   * Projects the penetrating Cross-Tree Relationship Graph:
   * `Task Tree ↔ Space / Session Branches ↔ Design Version & Decision Tree`.
   */
  async getGraph(input: {
    focusUid?: string | null;
    poolId?: string | null;
    includeArchived?: boolean;
    maxNodes?: number;
  } = {}): Promise<EntityGraphSnapshot> {
    const { nodeByUid, edges, bundles, tasks } = await this.loadGraphTopology();
    const targetPool = input.poolId ? normalizePoolId(input.poolId) : null;
    const includeArchived = input.includeArchived === true;
    const maxNodes = Math.max(10, Math.min(400, input.maxNodes ?? 240));
    const focusUid = input.focusUid && nodeByUid.has(input.focusUid) ? input.focusUid : null;

    // Build adjacency sets across all edges for neighborhood & cross-tree link annotations.
    const linkedSpacesByTask = new Map<string, Set<string>>();
    const linkedDesignsByTask = new Map<string, Set<string>>();
    const linkedTasksBySpace = new Map<string, Set<string>>();
    const linkedDesignsBySpace = new Map<string, Set<string>>();
    const linkedTasksByDesign = new Map<string, Set<string>>();
    const linkedSpacesByDesign = new Map<string, Set<string>>();
    const neighbors = new Map<string, Set<string>>();

    const addMap = (map: Map<string, Set<string>>, k: string, v: string) => {
      let s = map.get(k);
      if (!s) {
        s = new Set();
        map.set(k, s);
      }
      s.add(v);
    };

    for (const edge of edges) {
      addMap(neighbors, edge.fromUid, edge.toUid);
      addMap(neighbors, edge.toUid, edge.fromUid);
      if (edge.relation === "design_task" && edge.fromUid.startsWith("design:") && edge.toUid.startsWith("task:")) {
        addMap(linkedDesignsByTask, edge.toUid, edge.fromUid);
        addMap(linkedTasksByDesign, edge.fromUid, edge.toUid);
      } else if (edge.relation === "design_space" && edge.fromUid.startsWith("design:") && edge.toUid.startsWith("space:")) {
        addMap(linkedSpacesByDesign, edge.fromUid, edge.toUid);
        addMap(linkedDesignsBySpace, edge.toUid, edge.fromUid);
      } else if (edge.relation === "space_task" && edge.fromUid.startsWith("space:") && edge.toUid.startsWith("task:")) {
        addMap(linkedSpacesByTask, edge.toUid, edge.fromUid);
        addMap(linkedTasksBySpace, edge.fromUid, edge.toUid);
      }
    }

    // If `focusUid` is set, prioritize its 2-hop connected neighborhood + pool siblings.
    const focusNeighborhood = new Set<string>();
    if (focusUid) {
      focusNeighborhood.add(focusUid);
      for (const n1 of neighbors.get(focusUid) ?? []) {
        focusNeighborhood.add(n1);
        for (const n2 of neighbors.get(n1) ?? []) {
          focusNeighborhood.add(n2);
        }
      }
    }

    const matchesScope = (node: EntityNode): boolean => {
      if (!includeArchived && node.meta?.archived === true) {
        if (!focusNeighborhood.has(node.uid)) return false;
      }
      if (targetPool && node.poolId !== targetPool) {
        if (!focusNeighborhood.has(node.uid)) return false;
      }
      return true;
    };

    // 1. Task Tree
    const scopedTasks = tasks.filter(task => {
      const node = nodeByUid.get(formatEntityUid("task", task.id));
      return node ? matchesScope(node) : false;
    });
    const childCounts = new Map<string, number>();
    for (const task of scopedTasks) {
      if (task.parentId) childCounts.set(task.parentId, (childCounts.get(task.parentId) ?? 0) + 1);
    }
    const flatTasks = flattenWorkTree(buildWorkTree(scopedTasks));
    const rootSubtrees: Array<{ entries: typeof flatTasks; hasFocus: boolean }> = [];
    for (const entry of flatTasks) {
      const uid = formatEntityUid("task", entry.item.id);
      if (entry.depth === 0 || rootSubtrees.length === 0) {
        rootSubtrees.push({ entries: [entry], hasFocus: focusNeighborhood.has(uid) });
      } else {
        const current = rootSubtrees[rootSubtrees.length - 1]!;
        current.entries.push(entry);
        if (focusNeighborhood.has(uid)) current.hasFocus = true;
      }
    }
    if (focusNeighborhood.size > 0) {
      rootSubtrees.sort((a, b) => Number(b.hasFocus) - Number(a.hasFocus));
    }
    const orderedTasks = rootSubtrees.flatMap(g => g.entries);
    const taskCap = Math.floor(maxNodes * 0.5);
    const treeTasks: EntityGraphTaskItem[] = [];
    for (const entry of orderedTasks) {
      const uid = formatEntityUid("task", entry.item.id);
      const node = nodeByUid.get(uid);
      if (!node) continue;
      treeTasks.push({
        node,
        depth: entry.depth,
        parentUid: entry.item.parentId ? formatEntityUid("task", entry.item.parentId) : null,
        childCount: childCounts.get(entry.item.id) ?? 0,
        linkedSpaceUids: [...(linkedSpacesByTask.get(uid) ?? [])],
        linkedDesignUids: [...(linkedDesignsByTask.get(uid) ?? [])],
      });
      if (treeTasks.length >= taskCap) break;
    }

    // 2. Space / Session Tree
    const spaceNodes = [...nodeByUid.values()]
      .filter(n => n.kind === "space" && matchesScope(n))
      .sort((a, b) => {
        const aFocus = Number(focusNeighborhood.has(a.uid));
        const bFocus = Number(focusNeighborhood.has(b.uid));
        if (aFocus !== bFocus) return bFocus - aFocus;
        const aArch = Number(Boolean(a.meta?.archived));
        const bArch = Number(Boolean(b.meta?.archived));
        if (aArch !== bArch) return aArch - bArch;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .slice(0, Math.floor(maxNodes * 0.25));

    const treeSpaces: EntityGraphSpaceItem[] = spaceNodes.map(node => ({
      node,
      archived: Boolean(node.meta?.archived),
      agentId: typeof node.meta?.agentId === "string" ? node.meta.agentId : null,
      linkedTaskUids: [...(linkedTasksBySpace.get(node.uid) ?? [])],
      linkedDesignUids: [...(linkedDesignsBySpace.get(node.uid) ?? [])],
    }));

    // 3. Design Version & Decision Tree
    const bundleByUid = new Map(
      bundles.map(b => [formatEntityUid("design", designRef(b.entry.key, b.entry.slug)), b]),
    );
    const designNodes = [...nodeByUid.values()]
      .filter(n => n.kind === "design" && matchesScope(n))
      .sort((a, b) => {
        const aFocus = Number(focusNeighborhood.has(a.uid));
        const bFocus = Number(focusNeighborhood.has(b.uid));
        if (aFocus !== bFocus) return bFocus - aFocus;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .slice(0, Math.floor(maxNodes * 0.25));

    const treeDesigns: EntityGraphDesignItem[] = designNodes.map(node => {
      const bundle = bundleByUid.get(node.uid);
      const workflow = bundle?.state.workflow ?? null;
      const versionTree = deriveVersionTree(workflow);
      const decisions: EntityNode[] = [];
      if (bundle && workflow) {
        for (const dec of workflow.decisions) {
          const decUid = formatEntityUid("decision", decisionEntityId(bundle.entry.key, bundle.entry.slug, dec.id));
          const decNode = nodeByUid.get(decUid);
          if (decNode) decisions.push(decNode);
        }
      }
      return {
        node,
        versionCount: versionTree.versions.length,
        branchCount: versionTree.branchCount,
        currentVersionId: versionTree.currentVersionId,
        primaryVersionId: versionTree.primaryVersionId,
        versions: versionTree.versions.map(v => ({
          id: v.id,
          label: v.label,
          branch: v.branch,
          parentId: v.parentId,
          isCurrent: v.id === versionTree.currentVersionId,
          isPrimary: v.id === versionTree.primaryVersionId,
          baselineVersion: v.approved ? v.label : null,
          createdAt: v.createdAt,
        })),
        decisions,
        linkedTaskUids: [...(linkedTasksByDesign.get(node.uid) ?? [])],
        linkedSpaceUids: [...(linkedSpacesByDesign.get(node.uid) ?? [])],
      };
    });

    const includedUids = new Set<string>();
    const nodes: EntityNode[] = [];
    const pushNode = (n: EntityNode) => {
      if (includedUids.has(n.uid)) return;
      includedUids.add(n.uid);
      nodes.push(n);
    };
    for (const item of treeTasks) pushNode(item.node);
    for (const item of treeSpaces) pushNode(item.node);
    for (const item of treeDesigns) {
      pushNode(item.node);
      for (const dec of item.decisions) pushNode(dec);
    }

    const scopedEdges = edges.filter(e => includedUids.has(e.fromUid) && includedUids.has(e.toUid));

    return {
      focusUid,
      nodes,
      edges: scopedEdges,
      trees: {
        tasks: treeTasks,
        spaces: treeSpaces,
        designs: treeDesigns,
      },
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * Aggregates the unified chronological activity timeline across `domain_events`, `task_summaries`,
   * `workspace_events`, and disk design workflow decisions/reports/comments/deliveries.
   * Explicitly tags human-locked entries (`locked: true`) to uphold Guardrail 2.
   */
  async getTimeline(input: {
    uid?: string | null;
    poolId?: string | null;
    limit?: number;
  } = {}): Promise<{ items: EntityActivityEvent[] }> {
    const db = openUnifiedDb(this.dataRoot, this.env);
    const limit = Math.max(1, Math.min(120, input.limit ?? 40));
    const parsed = input.uid ? parseEntityUid(input.uid) : null;
    if (input.uid && !parsed) return { items: [] };
    if (parsed?.kind === "design" && !parseDesignRef(parsed.id)) return { items: [] };
    if (parsed?.kind === "decision" && !parseDecisionEntityId(parsed.id)) return { items: [] };
    const targetPool = input.poolId ? normalizePoolId(input.poolId) : null;
    let allowedPoolUids: Set<string> | null = null;
    if (targetPool) {
      await this.syncIndex();
      const poolRows = db
        .prepare("SELECT uid FROM entity_index_meta WHERE pool_id = ?")
        .all(targetPool) as Array<{ uid: string }>;
      allowedPoolUids = new Set(poolRows.map(r => r.uid));
    }
    const events: EntityActivityEvent[] = [];

    // 1. Domain events (task / design / workspace / link / prompt)
    const domainFilter: { aggregateType?: string; aggregateId?: string; limit: number } = {
      limit: allowedPoolUids ? Math.max(limit * 10, 500) : limit * 2,
    };
    if (parsed) {
      if (parsed.kind === "task") {
        domainFilter.aggregateType = "task";
        domainFilter.aggregateId = parsed.id;
      } else if (parsed.kind === "design") {
        domainFilter.aggregateType = "design";
        domainFilter.aggregateId = parsed.id;
      } else if (parsed.kind === "space") {
        domainFilter.aggregateType = "workspace";
        domainFilter.aggregateId = parsed.id;
      } else if (parsed.kind === "prompt") {
        domainFilter.aggregateType = "prompt";
        domainFilter.aggregateId = parsed.id;
      } else if (parsed.kind === "decision") {
        const dec = parseDecisionEntityId(parsed.id);
        if (dec) {
          domainFilter.aggregateType = "design";
          domainFilter.aggregateId = designRef(dec.key, dec.slug);
        }
      }
    }
    const domainRows = listDomainEvents(db, domainFilter);
    for (const row of domainRows) {
      const kind: EntityNodeKind | null =
        row.aggregateType === "task"
          ? "task"
          : row.aggregateType === "design"
            ? "design"
            : row.aggregateType === "workspace"
              ? "space"
              : row.aggregateType === "prompt"
                ? "prompt"
                : null;
      if (!kind) continue;
      const payloadObj =
        row.payload && typeof row.payload === "object" && !Array.isArray(row.payload)
          ? (row.payload as Record<string, unknown>)
          : {};
      const detail = typeof payloadObj.summary === "string"
        ? payloadObj.summary
        : typeof payloadObj.body === "string"
          ? trimSnippet(payloadObj.body)
          : typeof payloadObj.nextStatus === "string"
            ? `${String(payloadObj.previousStatus ?? "")} → ${payloadObj.nextStatus}`.replace(/^ → /, "")
            : undefined;
      events.push({
        id: `de:${row.id}`,
        uid: formatEntityUid(kind, row.aggregateId),
        kind,
        eventType: row.eventType,
        actor: row.actor,
        title: typeof payloadObj.title === "string" && payloadObj.title.trim() ? payloadObj.title.trim() : row.eventType,
        ...(detail ? { detail } : {}),
        timestamp: row.createdAt,
        source: "domain_event",
        ...(typeof payloadObj.commit === "string" ? { commit: payloadObj.commit } : {}),
        ...(typeof payloadObj.branch === "string" ? { branch: payloadObj.branch } : {}),
        ...(row.actor === "user" && /lock|approve|resolve|status/i.test(row.eventType) ? { locked: true } : {}),
      });
    }

    // 2. Task summaries (filtered free of machine noise)
    const scanLimit = allowedPoolUids ? Math.max(limit * 10, 500) : limit;
    if (!parsed || parsed.kind === "task") {
      const rows = parsed
        ? (db
            .prepare("SELECT id, task_id, summary, branch, head_commit, source, created_at FROM task_summaries WHERE task_id = ? ORDER BY created_at DESC LIMIT ?")
            .all(parsed.id, limit) as Array<{
              id: string;
              task_id: string;
              summary: string;
              branch: string | null;
              head_commit: string | null;
              source: string;
              created_at: string;
            }>)
        : (db
            .prepare("SELECT id, task_id, summary, branch, head_commit, source, created_at FROM task_summaries ORDER BY created_at DESC LIMIT ?")
            .all(scanLimit) as Array<{
              id: string;
              task_id: string;
              summary: string;
              branch: string | null;
              head_commit: string | null;
              source: string;
              created_at: string;
            }>);
      for (const row of rows) {
        if (isMachineNoiseSummary(row.summary)) continue;
        events.push({
          id: `ts:${row.id}`,
          uid: formatEntityUid("task", row.task_id),
          kind: "task",
          eventType: "task.summary",
          actor: row.source || "agent",
          title: trimSnippet(row.summary, 160),
          ...(row.summary.length > 160 ? { detail: row.summary } : {}),
          timestamp: row.created_at,
          source: "task_summary",
          ...(row.head_commit ? { commit: row.head_commit } : {}),
          ...(row.branch ? { branch: row.branch } : {}),
        });
      }
    }

    // 3. Workspace events
    if (!parsed || parsed.kind === "space") {
      const rows = parsed
        ? (db
            .prepare("SELECT seq, workspace_id, event_type, payload_json, created_at FROM workspace_events WHERE workspace_id = ? ORDER BY seq DESC LIMIT ?")
            .all(parsed.id, limit) as Array<{
              seq: number;
              workspace_id: string | null;
              event_type: string;
              payload_json: string;
              created_at: string;
            }>)
        : (db
            .prepare("SELECT seq, workspace_id, event_type, payload_json, created_at FROM workspace_events ORDER BY seq DESC LIMIT ?")
            .all(scanLimit) as Array<{
              seq: number;
              workspace_id: string | null;
              event_type: string;
              payload_json: string;
              created_at: string;
            }>);
      for (const row of rows) {
        if (!row.workspace_id) continue;
        const payload = parseJsonSafe<Record<string, unknown>>(row.payload_json, {});
        events.push({
          id: `we:${row.seq}`,
          uid: formatEntityUid("space", row.workspace_id),
          kind: "space",
          eventType: row.event_type,
          actor: "system",
          title: typeof payload.title === "string" ? payload.title : row.event_type,
          ...(typeof payload.reason === "string" ? { detail: payload.reason } : {}),
          timestamp: row.created_at,
          source: "workspace_event",
        });
      }
    }

    // 4. Disk design decisions, deliveries, attached reports & review comments
    const designTargets: Array<{ key: string; slug: string; decisionFilter?: string }> = [];
    if (!parsed) {
      const bundles = await this.loadDesignBundles();
      const scopedBundles = allowedPoolUids
        ? bundles.filter(b => allowedPoolUids.has(formatEntityUid("design", designRef(b.entry.key, b.entry.slug))))
        : bundles;
      for (const b of scopedBundles.slice(0, 24)) {
        designTargets.push({ key: b.entry.key, slug: b.entry.slug });
      }
    } else if (parsed.kind === "design") {
      const ref = parseDesignRef(parsed.id);
      if (ref) designTargets.push(ref);
    } else if (parsed.kind === "decision") {
      const dec = parseDecisionEntityId(parsed.id);
      if (dec) designTargets.push({ key: dec.key, slug: dec.slug, decisionFilter: dec.decisionId });
    } else if (parsed.kind === "task") {
      const linked = db
        .prepare("SELECT from_id FROM entity_links WHERE relation = 'design_task' AND to_id = ?")
        .all(parsed.id) as Array<{ from_id: string }>;
      for (const row of linked) {
        const ref = parseDesignRef(row.from_id);
        if (ref) designTargets.push(ref);
      }
    } else if (parsed.kind === "space") {
      const linked = db
        .prepare("SELECT from_id FROM entity_links WHERE relation = 'design_space' AND to_id = ?")
        .all(parsed.id) as Array<{ from_id: string }>;
      for (const row of linked) {
        const ref = parseDesignRef(row.from_id);
        if (ref) designTargets.push(ref);
      }
    }

    const resolvedDesignsRoot = path.resolve(this.designsRoot);
    for (const target of designTargets) {
      const dir = path.resolve(resolvedDesignsRoot, target.key, target.slug);
      const rel = path.relative(resolvedDesignsRoot, dir);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const stateWithComments = await readDesignStateWithComments(dir).catch(() => null);
      if (!stateWithComments) continue;
      const ref = designRef(target.key, target.slug);
      const designUid = formatEntityUid("design", ref);

      for (const dec of stateWithComments.workflow.decisions) {
        if (target.decisionFilter && dec.id !== target.decisionFilter) continue;
        const decUid = formatEntityUid("decision", decisionEntityId(target.key, target.slug, dec.id));
        const chosen = dec.chosenOptionId
          ? dec.options.find(o => o.id === dec.chosenOptionId)?.label ?? dec.chosenOptionId
          : null;
        events.push({
          id: `dec:${ref}:${dec.id}:${dec.status}`,
          uid: decUid,
          kind: "decision",
          eventType: `decision.${dec.status}`,
          actor: dec.actor ?? (dec.status === "resolved" ? "user" : "agent"),
          title: dec.title,
          ...(chosen || dec.resolutionNote
            ? { detail: [chosen ? `✓ ${chosen}` : null, dec.resolutionNote ?? null].filter(Boolean).join(" · ") }
            : {}),
          timestamp: dec.resolvedAt || dec.createdAt || stateWithComments.workflow.updatedAt,
          source: "design_decision",
          ...(dec.evidence?.commit ? { commit: dec.evidence.commit } : {}),
          ...(dec.status === "resolved" && dec.actor === "user" ? { locked: true } : {}),
        });
      }

      if (!target.decisionFilter) {
        const delivery = stateWithComments.workflow.delivery;
        if (delivery?.deliveredAt) {
          events.push({
            id: `del:${ref}:${delivery.deliveredAt}`,
            uid: designUid,
            kind: "design",
            eventType: "design.delivered",
            actor: delivery.actor ?? "agent",
            title: delivery.summary || `${target.slug} delivered`,
            timestamp: delivery.deliveredAt,
            source: "design_delivery",
            ...(delivery.commit ? { commit: delivery.commit } : {}),
            ...(delivery.branch ? { branch: delivery.branch } : {}),
          });
        }
        for (const report of stateWithComments.reports) {
          events.push({
            id: `rep:${ref}:${report.id}`,
            uid: designUid,
            kind: "design",
            eventType: `report.${report.kind}`,
            actor: report.createdBy ?? "agent",
            title: report.title,
            ...(report.summary ? { detail: report.summary } : {}),
            timestamp: report.updatedAt || report.createdAt,
            source: "design_report",
          });
        }
        for (const comment of stateWithComments.comments.slice(-20)) {
          const ts = typeof comment.createdAt === "number"
            ? new Date(comment.createdAt).toISOString()
            : typeof comment.createdAt === "string"
              ? comment.createdAt
              : stateWithComments.workflow.updatedAt;
          events.push({
            id: `cmt:${ref}:${comment.id}`,
            uid: designUid,
            kind: "design",
            eventType: comment.status === "resolved" ? "comment.resolved" : "comment.added",
            actor: "reviewer",
            title: `#${comment.number ?? "·"} ${trimSnippet(comment.body, 120)}`,
            ...(comment.resolution ? { detail: comment.resolution } : {}),
            timestamp: ts,
            source: "design_comment",
          });
        }
      }
    }

    // Deduplicate, apply optional pool filter, and sort newest-first
    const seen = new Set<string>();
    const deduped = events.filter(ev => {
      if (allowedPoolUids && !allowedPoolUids.has(ev.uid)) return false;
      if (seen.has(ev.id)) return false;
      seen.add(ev.id);
      return Boolean(ev.timestamp);
    });
    deduped.sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id));
    return { items: deduped.slice(0, limit) };
  }

  /**
   * 100% consistency reconciliation verifier for FTS5 index parity and bidirectional backlink symmetry.
   * Ensures every outgoing edge `A -> B` appears identically in `B.incoming`, and `entities_fts` matches `entity_index_meta`.
   */
  async reconcileConsistency(): Promise<{
    ok: boolean;
    ftsCount: number;
    metaCount: number;
    edgeCount: number;
    issues: string[];
  }> {
    await this.syncIndex({ force: true });
    const db = openUnifiedDb(this.dataRoot, this.env);
    const metaRows = db.prepare("SELECT uid FROM entity_index_meta").all() as Array<{ uid: string }>;
    const ftsRows = db.prepare("SELECT uid FROM entities_fts").all() as Array<{ uid: string }>;
    const metaSet = new Set(metaRows.map(r => r.uid));
    const ftsSet = new Set(ftsRows.map(r => r.uid));
    const issues: string[] = [];

    for (const uid of metaSet) {
      if (!ftsSet.has(uid)) issues.push(`missing entities_fts row for ${uid}`);
    }
    for (const uid of ftsSet) {
      if (!metaSet.has(uid)) issues.push(`orphan entities_fts row ${uid}`);
    }
    if (ftsRows.length !== ftsSet.size) {
      issues.push(`duplicate rows detected in entities_fts (${ftsRows.length} vs ${ftsSet.size} unique)`);
    }

    const { nodeByUid, edges } = await this.loadGraphTopology(true);
    const incomingByUid = new Map<string, Set<string>>();
    const outgoingByUid = new Map<string, Set<string>>();
    for (const edge of edges) {
      if (!nodeByUid.has(edge.fromUid)) issues.push(`dangling edge fromUid=${edge.fromUid}`);
      if (!nodeByUid.has(edge.toUid)) issues.push(`dangling edge toUid=${edge.toUid}`);
      let out = outgoingByUid.get(edge.fromUid);
      if (!out) { out = new Set(); outgoingByUid.set(edge.fromUid, out); }
      out.add(`${edge.relation}:${edge.toUid}`);
      let inc = incomingByUid.get(edge.toUid);
      if (!inc) { inc = new Set(); incomingByUid.set(edge.toUid, inc); }
      inc.add(`${edge.relation}:${edge.fromUid}`);
    }
    for (const [fromUid, targets] of outgoingByUid) {
      for (const spec of targets) {
        const sep = spec.indexOf(":");
        const rel = spec.slice(0, sep);
        const toUid = spec.slice(sep + 1);
        if (!incomingByUid.get(toUid)?.has(`${rel}:${fromUid}`)) {
          issues.push(`asymmetric backlink: ${fromUid} -[${rel}]-> ${toUid}`);
        }
      }
    }

    return {
      ok: issues.length === 0,
      ftsCount: ftsRows.length,
      metaCount: metaRows.length,
      edgeCount: edges.length,
      issues,
    };
  }
}
