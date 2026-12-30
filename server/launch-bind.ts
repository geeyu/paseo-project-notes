import { createHash, randomUUID } from "node:crypto";
import pLimit from "p-limit";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AnalyzeInput, AnalyzeResult } from "../shared/analyze";
import { INBOX_PROJECT_ID } from "../shared/board";
import {
  resolvePoolDisplayName,
  resolveSpaceDisplayTitle,
  sanitizeDisplayTitle,
} from "../shared/display-labels";
import { inferFields } from "../shared/infer";
import type { BindableWorkspace, LaunchRecord } from "../shared/launch";
import { designRef, parseDesignRef } from "../shared/links";
import { WORKSPACE_META_KEYS } from "../shared/space-checklist-schema";
import { t } from "../shared/text";
import { keyFromDirectory } from "./canvas/paths";
import { fetchDaemonWorkspace, fetchDaemonWorkspacesByIds, type DaemonWorkspaceSnapshot } from "./daemon-rpc";
import { withTimeout } from "./dashboard";
import { listDesignsForKeys, updateDesignMeta } from "./design-library";
import type { LinkStore } from "./links";
import {
  isSubagentLike,
  paseoHostGateway,
  wrapPaseoHost,
  type HostAgentSnapshot,
} from "./paseo-host-gateway";
import type { BoardStore } from "./store";
import { enqueueWorkspaceOp } from "./workspace-sync";
import { getDefaultWorkspaceTitleCache, type WorkspaceTitleCache } from "./workspace-titles";

type Paseo = PluginHandlerContext["paseo"];

const SPACE_DRAFT_TITLE_MAX = 20;
const PLACEHOLDER_TITLES = /^(?:新对话|new chat|未命名(?:对话)?|untitled)(?:\s*\d+)?$/i;

export interface BoundJournalRecord {
  launchId: string;
  stage: "started";
  workspaceId: string;
  agentId: string | null;
  error: null;
  inputHash: string;
  itemId: string;
  sourceProjectId: string;
  projectId?: string;
  createdAt: string;
  archivedAt: null;
  bound: true;
}

export interface LaunchBindRuntime {
  boards: BoardStore;
  links: LinkStore;
  scanRecords(): Promise<LaunchRecord[]>;
  save(record: BoundJournalRecord): Promise<void>;
  deleteRecord(id: string): Promise<void>;
  read(id: string): Promise<{ bound?: boolean; workspaceId: string | null; itemId?: string } | null>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** A real conversation title, never an opaque internal ID or placeholder the app assigns to an empty chat. */
function usableAgentTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = sanitizeDisplayTitle(raw, { allowPlaceholder: false });
  return clean && !PLACEHOLDER_TITLES.test(clean) ? clean : null;
}

function extractProjectFromAgent(agent: HostAgentSnapshot): { projectId: string | null; projectName: string | null } {
  const project = isRecord(agent.raw.project) ? agent.raw.project : null;
  const projectId = nonEmptyString(project?.projectId) ?? nonEmptyString(agent.raw.projectId);
  const projectName = nonEmptyString(project?.projectDisplayName) ?? nonEmptyString(project?.name);
  return { projectId, projectName };
}

function agentActivityStamp(agent: HostAgentSnapshot): string {
  return agent.lastUserMessageAt ?? agent.updatedAt ?? agent.createdAt ?? "";
}

/** Reads the agent's own Paseo title and project ID through `PaseoHostGateway`. */
async function readAgentContext(paseo: Paseo, agentId: string): Promise<{ title: string | null; projectId: string | null }> {
  const agent = await paseoHostGateway.inspectAgent(paseo, agentId, {
    timeoutMs: 1_500,
    fallbackToList: true,
    includeArchivedInList: false,
  });
  if (!agent) return { title: null, projectId: null };
  const { projectId } = extractProjectFromAgent(agent);
  return { title: usableAgentTitle(agent.title), projectId };
}

/** One concise line from what the user said: filler lead-ins stripped, first clause, capped so it never reads as a transcript. */
function conciseDraftTitle(said: readonly string[]): string {
  const first = said[0] ?? "";
  let text = first.replace(/\s+/g, " ").trim();
  const lead = /^(?:请你|请|你|帮我|麻烦你|麻烦|能不能|可以|现在|先|查一查|看一下|看看|分析一下|整理一下|总结一下|处理一下|一下)[，,、:：\s]*/u;
  for (let i = 0; i < 4; i += 1) {
    const next = text.replace(lead, "").trim();
    if (next === text) break;
    text = next;
  }
  const clause = text.split(/[，,。；;！!？?\n]/).map(part => part.trim()).find(part => part.length > 0) ?? text;
  return Array.from(clause).slice(0, SPACE_DRAFT_TITLE_MAX).join("").trim();
}

function finalizeBindableWorkspace(
  workspace: BindableWorkspace,
  cachedTitle: string | null | undefined,
  titleCache: WorkspaceTitleCache,
): BindableWorkspace {
  const displayTitle = resolveSpaceDisplayTitle({
    wsTitle: workspace.title,
    wsName: workspace.name,
    cachedTitle,
    agentTitle: workspace.agentTitle,
    untitledFallback: t("boot.spaceUntitled"),
  });
  titleCache.remember(workspace.id, workspace.title, workspace.name, workspace.agentTitle);
  return {
    ...workspace,
    name: sanitizeDisplayTitle(workspace.name, { allowPlaceholder: true }) ?? displayTitle,
    title: displayTitle,
    projectName: resolvePoolDisplayName(workspace.projectId, {
      poolName: workspace.projectName,
      fallback: null,
    }),
    agentTitle: sanitizeDisplayTitle(workspace.agentTitle, { allowPlaceholder: true }),
  };
}

function daemonSnapshotToBindable(
  snap: DaemonWorkspaceSnapshot,
  workspaceId: string,
): BindableWorkspace | null {
  if (snap.internal === true || snap.archivedAt || Boolean(snap.archivingAt) || snap.status === "archived") {
    return null;
  }
  const id = nonEmptyString(snap.id) ?? workspaceId;
  return {
    id,
    name: nonEmptyString(snap.name) ?? nonEmptyString(snap.title) ?? "",
    title: nonEmptyString(snap.title),
    projectId: nonEmptyString(snap.projectId),
    projectName: nonEmptyString(snap.projectDisplayName),
    directory: nonEmptyString(snap.workspaceDirectory),
    status: nonEmptyString(snap.status) ?? "idle",
    activityAt: nonEmptyString(snap.activityAt),
    agentId: null,
    agentTitle: null,
    provider: null,
  };
}

/**
 * Fetches a single workspace descriptor through `PaseoHostGateway` (supporting projectless/managed
 * workspaces omitted from `workspaces.list()`). Returns `"rejected"` when archived/internal.
 */
async function fetchWorkspaceDescriptorById(
  paseo: Paseo,
  workspaceId: string,
  includeDaemonFallback = false,
): Promise<BindableWorkspace | "rejected" | null> {
  const gateway = wrapPaseoHost(paseo);
  const snap = await gateway.hydrateWorkspace(paseo, workspaceId, {
    strategy: "ref-first",
    timeoutMs: 2_000,
    includeDaemonFallback,
  });
  if (!snap.found) {
    const rec = await gateway.getWorkspaceRecord(workspaceId, {
      timeoutMs: 2_000,
      includeDaemonFallback,
    });
    if (!rec) return null;
    if (rec.archivedAt) return "rejected";
    return {
      id: rec.id,
      name: rec.name ?? rec.title ?? "",
      title: rec.title ?? null,
      projectId: rec.projectId ?? null,
      projectName: null,
      directory: rec.cwd ?? rec.worktreePath ?? null,
      status: "idle",
      activityAt: null,
      agentId: null,
      agentTitle: null,
      provider: null,
    };
  }
  if (snap.internal === true || snap.archivedAt || snap.archivingAt || snap.status === "archived") {
    return "rejected";
  }
  return {
    id: snap.id,
    name: snap.name ?? snap.title ?? "",
    title: snap.title,
    projectId: snap.projectId,
    projectName: snap.projectDisplayName,
    directory: snap.workspaceDirectory ?? snap.projectRootPath,
    status: snap.status ?? "idle",
    activityAt: null,
    agentId: null,
    agentTitle: null,
    provider: null,
  };
}

/** Reads an individual active agent's basic display fields via `PaseoHostGateway`. */
async function fetchAgentDescriptorById(
  paseo: Paseo,
  agentId: string,
): Promise<{
  id: string;
  workspaceId: string | null;
  cwd: string | null;
  status: string | null;
  title: string | null;
  provider: string | null;
  projectId: string | null;
  projectName: string | null;
} | null> {
  const agent = await paseoHostGateway.inspectAgent(paseo, agentId, {
    timeoutMs: 1_500,
    fallbackToList: true,
    includeArchivedInList: false,
  });
  if (!agent || agent.archivedAt) return null;
  const { projectId, projectName } = extractProjectFromAgent(agent);
  return {
    id: agent.id,
    workspaceId: agent.workspaceId,
    cwd: agent.cwd,
    status: agent.status,
    title: agent.title,
    provider: agent.provider,
    projectId,
    projectName,
  };
}

function bindableFromAgent(workspaceId: string, agent: HostAgentSnapshot): BindableWorkspace {
  const { projectId, projectName } = extractProjectFromAgent(agent);
  return {
    id: workspaceId,
    name: agent.title ?? "",
    title: agent.title,
    projectId,
    projectName,
    directory: agent.cwd,
    status: agent.status ?? "idle",
    activityAt: agentActivityStamp(agent) || null,
    agentId: agent.id,
    agentTitle: agent.title,
    provider: agent.provider,
  };
}

/** Paseo's active workspaces and their most recently used agent, for linking one to a note. */
export async function bindableWorkspaces(
  paseo: Paseo,
  extraWorkspaceIds?: Iterable<string>,
  agentIdByWorkspace?: ReadonlyMap<string, string>,
  options?: { workspaceTitles?: WorkspaceTitleCache },
): Promise<BindableWorkspace[]> {
  const titleCache = options?.workspaceTitles ?? getDefaultWorkspaceTitleCache();
  const [wsResult, agentsResult, cachedTitles] = await Promise.all([
    paseoHostGateway.listWorkspaces(paseo, { pageLimit: 200, includeInternal: true, bypassCache: true }),
    paseoHostGateway.listAgents(paseo, { includeArchived: false, pageLimit: 200, bypassCache: true }),
    titleCache.snapshot().catch(() => new Map<string, string>()),
  ]);

  const latest = new Map<string, HostAgentSnapshot>();
  for (const agent of agentsResult.agents) {
    if (agent.archivedAt || !agent.workspaceId || isSubagentLike(agent)) continue;
    const previous = latest.get(agent.workspaceId);
    if (!previous || agentActivityStamp(agent) > agentActivityStamp(previous)) {
      latest.set(agent.workspaceId, agent);
    }
  }

  const byId = new Map<string, BindableWorkspace>();
  const rejectedIds = new Set<string>();
  for (const wsRecord of wsResult.workspaces) {
    const id = nonEmptyString(wsRecord.id);
    if (!id) continue;
    if (wsRecord.internal === true || wsRecord.archivedAt || wsRecord.archivingAt || wsRecord.status === "archived") {
      rejectedIds.add(id);
      continue;
    }
    const agent = latest.get(id) ?? null;
    byId.set(
      id,
      finalizeBindableWorkspace(
        {
          id,
          name: nonEmptyString(wsRecord.name) ?? nonEmptyString(wsRecord.title) ?? "",
          title: nonEmptyString(wsRecord.title),
          projectId: nonEmptyString(wsRecord.projectId),
          projectName: nonEmptyString(wsRecord.projectDisplayName),
          directory: nonEmptyString(wsRecord.workspaceDirectory) ?? nonEmptyString(wsRecord.projectRootPath),
          status: nonEmptyString(wsRecord.status) ?? "idle",
          activityAt: nonEmptyString(wsRecord.activityAt) ?? nonEmptyString(wsRecord.statusEnteredAt),
          agentId: agent?.id ?? null,
          agentTitle: agent?.title ?? null,
          provider: agent?.provider ?? null,
        },
        cachedTitles.get(id),
        titleCache,
      ),
    );
  }

  // Hydrate known active projectless/managed workspaces omitted from plugin `workspaces.list()`,
  // including any workspace observed via live top-level agents.
  const candidateIds = new Set<string>();
  if (extraWorkspaceIds) {
    for (const rawId of extraWorkspaceIds) {
      const id = rawId.trim();
      if (id && !byId.has(id) && !rejectedIds.has(id)) candidateIds.add(id);
    }
  }
  for (const wsId of latest.keys()) {
    if (!byId.has(wsId) && !rejectedIds.has(wsId)) candidateIds.add(wsId);
  }
  const missing = [...candidateIds].slice(0, 40);
  if (missing.length > 0) {
    const hydratedRaw = new Map<string, BindableWorkspace>();
    const limit = pLimit(6);
    await Promise.all(missing.map(id => limit(async () => {
      const fetched = await fetchWorkspaceDescriptorById(paseo, id, false);
      if (fetched === "rejected") {
        rejectedIds.add(id);
      } else if (fetched) {
        hydratedRaw.set(fetched.id, fetched);
      }
    })));

    const stillMissing = missing.filter(id => !hydratedRaw.has(id) && !rejectedIds.has(id));
    if (stillMissing.length > 0) {
      const daemonMap = await fetchDaemonWorkspacesByIds(stillMissing).catch(() => new Map<string, DaemonWorkspaceSnapshot>());
      for (const [id, snap] of daemonMap.entries()) {
        const converted = daemonSnapshotToBindable(snap, id);
        if (converted) {
          hydratedRaw.set(converted.id, converted);
        } else {
          rejectedIds.add(id);
        }
      }
    }

    // Final agent-derived fallback for projectless Spaces when both workspaces.ref() and daemon-rpc miss or truncate.
    const agentFallbackIds = missing.filter(id => !hydratedRaw.has(id) && !rejectedIds.has(id));
    if (agentFallbackIds.length > 0) {
      const fallbackLimit = pLimit(6);
      await Promise.all(agentFallbackIds.map(id => fallbackLimit(async () => {
        const listedAgent = latest.get(id);
        if (listedAgent) {
          hydratedRaw.set(id, bindableFromAgent(id, listedAgent));
          return;
        }
        const hintedAgentId = nonEmptyString(agentIdByWorkspace?.get(id));
        if (!hintedAgentId) return;
        const hydratedAgent = await fetchAgentDescriptorById(paseo, hintedAgentId);
        if (hydratedAgent && hydratedAgent.workspaceId === id) {
          hydratedRaw.set(id, {
            id,
            name: hydratedAgent.title ?? "",
            title: hydratedAgent.title,
            projectId: hydratedAgent.projectId,
            projectName: hydratedAgent.projectName,
            directory: hydratedAgent.cwd,
            status: hydratedAgent.status ?? "idle",
            activityAt: null,
            agentId: hydratedAgent.id,
            agentTitle: hydratedAgent.title,
            provider: hydratedAgent.provider,
          });
        }
      })));
    }

    const enrichLimit = pLimit(6);
    await Promise.all([...hydratedRaw.values()].map(fetched => enrichLimit(async () => {
      const id = fetched.id;
      const agent = latest.get(id) ?? null;
      let agentId = agent?.id ?? fetched.agentId;
      let agentTitle = agent?.title ?? fetched.agentTitle;
      let provider = agent?.provider ?? fetched.provider;
      if (!agentId) {
        const hintedAgentId = nonEmptyString(agentIdByWorkspace?.get(id));
        if (hintedAgentId) {
          const hydratedAgent = await fetchAgentDescriptorById(paseo, hintedAgentId);
          if (hydratedAgent) {
            agentId = hydratedAgent.id;
            agentTitle = hydratedAgent.title;
            provider = hydratedAgent.provider;
          }
        }
      }
      byId.set(
        id,
        finalizeBindableWorkspace(
          { ...fetched, agentId, agentTitle, provider },
          cachedTitles.get(id),
          titleCache,
        ),
      );
    })));
  }
  return [...byId.values()].sort((a, b) => (b.activityAt ?? "").localeCompare(a.activityAt ?? ""));
}

/** Resolves one target workspace for binding, supporting both project-owned and projectless/managed Spaces. */
async function resolveWorkspaceForBind(
  paseo: Paseo,
  workspaceId: string,
  hintAgentId?: string,
): Promise<BindableWorkspace | null> {
  // 1. Check active workspace directory first so project-owned Spaces keep full repo & agent metadata.
  const fromList = (await bindableWorkspaces(paseo).catch(() => [])).find(entry => entry.id === workspaceId) ?? null;
  if (fromList) {
    if (hintAgentId && !fromList.agentId) return { ...fromList, agentId: hintAgentId };
    return fromList;
  }

  // 2. Fallback to direct `PaseoHostGateway` hydration and daemon loopback for projectless/managed Spaces.
  const directRes = await fetchWorkspaceDescriptorById(paseo, workspaceId, false);
  if (directRes === "rejected") return null;
  let direct: BindableWorkspace | null = directRes;
  if (!direct) {
    const snap = await fetchDaemonWorkspace(workspaceId).catch(() => null);
    if (snap) {
      const converted = daemonSnapshotToBindable(snap, workspaceId);
      if (!converted) return null;
      direct = converted;
    }
  }

  let agentId = nonEmptyString(hintAgentId);
  let agentTitle: string | null = null;
  let provider: string | null = null;
  if (agentId) {
    const agent = await fetchAgentDescriptorById(paseo, agentId);
    if (agent) {
      agentId = agent.id;
      agentTitle = agent.title;
      provider = agent.provider;
      // 3a. Authoritative agent fallback via hinted agentId when workspaces.* and daemon-rpc omit projectless Space.
      if (!direct && agent.workspaceId === workspaceId) {
        direct = {
          id: workspaceId,
          name: agent.title ?? "",
          title: agent.title,
          projectId: agent.projectId,
          projectName: agent.projectName,
          directory: agent.cwd,
          status: agent.status ?? "idle",
          activityAt: null,
          agentId: agent.id,
          agentTitle: agent.title,
          provider: agent.provider,
        };
      }
    } else if (!direct) {
      agentId = null;
    }
  }

  // 3b. Scan active agents via `PaseoHostGateway` before failing `!direct`.
  if (!direct || !agentId) {
    const listed = await paseoHostGateway.listAgents(paseo, {
      includeArchived: false,
      pageLimit: 200,
      timeoutMs: 2_000,
      bypassCache: true,
    });
    if (listed.ok) {
      const best = listed.agents
        .filter(a => !a.archivedAt && a.workspaceId === workspaceId && !isSubagentLike(a))
        .sort((a, b) => agentActivityStamp(b).localeCompare(agentActivityStamp(a)))[0];
      if (best) {
        agentId ??= best.id;
        agentTitle ??= best.title;
        provider ??= best.provider;
        if (!direct) {
          direct = bindableFromAgent(workspaceId, best);
        }
      }
    }
  }
  if (!direct) return null;

  const titleCache = getDefaultWorkspaceTitleCache();
  const cachedTitle = await titleCache.get(direct.id).catch(() => null);
  return finalizeBindableWorkspace(
    { ...direct, agentId, agentTitle, provider },
    cachedTitle,
    titleCache,
  );
}

async function bindResolvedWorkspace(
  runtime: LaunchBindRuntime,
  input: { itemId: string; sourceProjectId: string; workspaceId: string; agentId?: string; syncDesigns?: boolean },
  workspace: BindableWorkspace,
  note: { poolId?: string | null },
  existingRecordsIn?: readonly LaunchRecord[],
): Promise<LaunchRecord> {
  const existingRecords = existingRecordsIn
    ?? (await runtime.scanRecords()).filter(record => record.workspaceId === input.workspaceId);
  const samePair = existingRecords.find(
    record => record.itemId === input.itemId && record.stage === "started" && !record.archivedAt,
  );
  if (samePair) return samePair;
  const launchId = `bind-${createHash("sha256").update(`${input.sourceProjectId}:${input.itemId}:${input.workspaceId}`).digest("hex").slice(0, 16)}`;
  const at = new Date().toISOString();
  const resolvedAgentId = workspace.agentId ?? nonEmptyString(input.agentId);
  const record: BoundJournalRecord = {
    launchId, stage: "started", workspaceId: input.workspaceId, agentId: resolvedAgentId, error: null,
    inputHash: createHash("sha256").update(`bind:${input.workspaceId}`).digest("hex"),
    itemId: input.itemId, sourceProjectId: input.sourceProjectId, ...(workspace.projectId ? { projectId: workspace.projectId } : {}), createdAt: at, archivedAt: null, bound: true,
  };
  await runtime.save(record);
  const linkIndexBefore = await runtime.links.snapshotIndex().catch(() => null);
  const existingLinkTaskIds = (linkIndexBefore?.tasksBySpace.get(input.workspaceId) ?? []).filter(id => id !== input.itemId);
  // Mirror Space <-> Task binding into SQLite `entity_links`.
  await runtime.links.link({
    relation: "space_task",
    fromType: "space",
    fromId: input.workspaceId,
    toType: "task",
    toId: input.itemId,
  }).catch(() => undefined);
  const hasOtherBoundTasks = existingRecords.some(r => r.itemId && r.itemId !== input.itemId) || existingLinkTaskIds.length > 0;
  const shouldSyncDesigns = input.syncDesigns !== undefined ? input.syncDesigns : !hasOtherBoundTasks;
  if (shouldSyncDesigns) {
    const legacyRefs: string[] = [];
    if (workspace.directory) {
      const wsKey = keyFromDirectory(workspace.directory);
      const wsEntries = await listDesignsForKeys([wsKey]).catch(() => []);
      for (const entry of wsEntries) legacyRefs.push(designRef(entry.key, entry.slug));
    }
    const synced = await runtime.links.syncSpaceToTask(input.workspaceId, input.itemId, { extraDesignRefs: legacyRefs }).catch(() => ({ syncedDesignIds: [] as string[], totalLinks: 0 }));
    const cleanNotePoolId = note.poolId && note.poolId !== INBOX_PROJECT_ID ? note.poolId : null;
    for (const ref of synced.syncedDesignIds) {
      const parsed = parseDesignRef(ref);
      if (!parsed) continue;
      await updateDesignMeta(parsed.key, parsed.slug, {
        noteId: input.itemId,
        ...(cleanNotePoolId ? { poolId: cleanNotePoolId } : {}),
      }).catch(() => undefined);
    }
  }
  return { launchId, itemId: input.itemId, stage: "started", workspaceId: input.workspaceId, agentId: resolvedAgentId, error: null, at, archivedAt: null, bound: true };
}

/**
 * Links a workspace that already exists to a note. The record lives in `execution_runs` beside plugin launches
 * so cards, detail, and status chips render it uniformly while `bound: true` protects external workspaces from archiving.
 */
export async function bindWorkspace(
  runtime: LaunchBindRuntime,
  input: { itemId: string; sourceProjectId: string; workspaceId: string; agentId?: string; syncDesigns?: boolean },
  paseo: Paseo,
): Promise<LaunchRecord> {
  const board = await runtime.boards.read(input.sourceProjectId);
  const note = board.items.find(item => item.id === input.itemId && !item.deletedAt);
  if (!note) throw new Error(t("serverLaunch.noteMissing"));
  // Idempotent per (workspaceId, itemId) pair; ignore historical failed or archived records.
  const existingRecords = (await runtime.scanRecords()).filter(record => record.workspaceId === input.workspaceId);
  const samePair = existingRecords.find(
    record => record.itemId === input.itemId && record.stage === "started" && !record.archivedAt,
  );
  if (samePair) return samePair;
  const workspace = await resolveWorkspaceForBind(paseo, input.workspaceId, input.agentId);
  if (!workspace) throw new Error(t("serverLaunch.workspaceMissing"));
  return bindResolvedWorkspace(runtime, input, workspace, note, existingRecords);
}

/**
 * The conversation so far as a starting draft: deduplicated user messages, an AI-refined title/type/pool with the
 * agent's own title as the fast fallback. The person still edits and files the note before anything is written.
 */
export async function draftFromAgent(
  agentId: string,
  paseo: Paseo,
  options: { pools?: ReadonlyArray<{ id: string; name: string; repoIds?: readonly string[] }>; analyze?: (input: AnalyzeInput) => Promise<AnalyzeResult> } = {},
): Promise<{ title: string; body: string; workType: "requirement" | "bug" | "chore"; poolId: string | null }> {
  const fetchTimeline = async (): Promise<{ entries?: unknown[]; rows?: unknown[] } | null> => {
    try {
      const ref: unknown = paseo.agents?.ref?.(agentId);
      if (!isRecord(ref) || !isRecord(ref.timeline) || typeof ref.timeline.refetch !== "function") return null;
      const raw = await withTimeout(
        Promise.resolve((ref.timeline.refetch as (opts: unknown) => unknown)({ direction: "tail", limit: 60, projection: "projected" })),
        8_000,
        t("serverLaunch.timelineTimeout"),
      );
      return isRecord(raw) ? (raw as { entries?: unknown[]; rows?: unknown[] }) : null;
    } catch {
      return null;
    }
  };
  const [page, agentContext] = await Promise.all([
    fetchTimeline(),
    readAgentContext(paseo, agentId),
  ]);
  const said: string[] = [];
  const seen = new Set<string>();
  for (const row of page?.entries ?? page?.rows ?? []) {
    const item = isRecord(row) && isRecord(row.item) ? row.item : null;
    if (item?.type !== "user_message" || typeof item.text !== "string") continue;
    const text = item.text.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    said.push(text);
  }
  const body = said.join("\n\n").slice(0, 32000);
  const pools = options.pools ?? [];
  const agentTitle = agentContext.title;
  const localTitle = conciseDraftTitle(said);
  const fallbackTitle = agentTitle || localTitle || t("serverLaunch.newNoteTitle");
  const local = inferFields({ title: fallbackTitle, body, kind: "task", pools, knownTags: [] });
  const repoPoolId = agentContext.projectId
    ? pools.find(pool => pool.repoIds?.includes(agentContext.projectId!))?.id ?? null
    : null;
  let title = fallbackTitle;
  let workType = local.workType;
  let poolId = local.poolId ?? repoPoolId;
  if (options.analyze && body.trim()) {
    try {
      const result = await options.analyze({
        projectId: INBOX_PROJECT_ID,
        title: agentTitle ?? localTitle,
        body,
        kind: "task",
        pools: pools.map(({ id, name }) => ({ id, name })),
        knownTags: [],
      });
      if (result.source === "ai" && result.suggestion) {
        const refined = Array.from(result.suggestion.title.trim()).slice(0, SPACE_DRAFT_TITLE_MAX).join("").trim();
        if (refined) title = refined;
        workType = local.workType === "bug" ? "bug" : result.suggestion.workType;
        if (result.suggestion.poolId) poolId = result.suggestion.poolId;
      }
    } catch { /* fall back to the agent title or cleaned summary */ }
  }
  return { title, body, workType, poolId };
}

/** Types a note in the Space itself: it is created in 收集箱 and linked in one step, so the Space is never left half bound. */
export async function bindNewWorkspace(
  runtime: LaunchBindRuntime,
  input: { workspaceId: string; agentId?: string; title: string; body: string; workType?: "requirement" | "bug" | "chore"; poolId?: string | null; syncDesigns?: boolean },
  paseo: Paseo,
): Promise<LaunchRecord> {
  const workspace = await resolveWorkspaceForBind(paseo, input.workspaceId, input.agentId);
  if (!workspace) throw new Error(t("serverLaunch.workspaceMissing"));
  const cleanPoolId = input.poolId && input.poolId !== INBOX_PROJECT_ID ? input.poolId : null;
  const created = await runtime.boards.write({
    projectId: INBOX_PROJECT_ID, requestId: `bindnew-${randomUUID()}`,
    operation: { type: "create", fields: {
      kind: "task", title: input.title, body: input.body, status: "doing", priority: "normal", pinned: false,
      ...(input.workType ? { workType: input.workType } : {}), poolId: cleanPoolId, ...(workspace.projectId ? { repoId: workspace.projectId } : {}),
    } },
  }, { deriveUserLocks: true });
  // If this Space had no project yet and the user explicitly filed the task into a real project pool, bind Space -> Pool.
  if (cleanPoolId) {
    await enqueueWorkspaceOp(input.workspaceId, async () => {
      const existingSpacePool = await runtime.links.spaceProjectOf(input.workspaceId).catch(() => null);
      if (!existingSpacePool) {
        await runtime.links.setSpaceProject(input.workspaceId, cleanPoolId).catch(() => undefined);
        await paseoHostGateway.setWorkspaceMetadata(paseo, input.workspaceId, {
          [WORKSPACE_META_KEYS.POOL_ID]: cleanPoolId,
          [WORKSPACE_META_KEYS.POOL_UNASSIGNED_BY_USER]: null,
        }).catch(() => undefined);
      }
    });
  }
  const createdNote = created.board.items.find(item => item.id === created.itemId) ?? { poolId: cleanPoolId };
  return bindResolvedWorkspace(
    runtime,
    {
      itemId: created.itemId,
      sourceProjectId: INBOX_PROJECT_ID,
      workspaceId: input.workspaceId,
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.syncDesigns !== undefined ? { syncDesigns: input.syncDesigns } : {}),
    },
    workspace,
    createdNote,
  );
}

/**
 * Unbinds a bound launch record atomically from SQLite `execution_runs` via `runtime.deleteRecord(launchId)`
 * and removes the corresponding `space_task` edge from `entity_links`.
 */
export async function unbindWorkspace(runtime: LaunchBindRuntime, launchId: string): Promise<{ workspaceId: string | null }> {
  const record = await runtime.read(launchId);
  if (!record || record.bound !== true) throw new Error(t("serverLaunch.notBound"));
  await runtime.deleteRecord(launchId);
  if (runtime.links && record.workspaceId && record.itemId) {
    await runtime.links.unlink({
      relation: "space_task",
      fromType: "space",
      fromId: record.workspaceId,
      toType: "task",
      toId: record.itemId,
    }).catch(() => undefined);
  }
  return { workspaceId: record.workspaceId ?? null };
}
