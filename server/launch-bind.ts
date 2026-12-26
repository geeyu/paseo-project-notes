import { createHash, randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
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
import { withFileLock } from "./file-lock";
import type { LinkStore } from "./links";
import type { BoardStore } from "./store";
import { enqueueWorkspaceOp, syncWorkspaceMetadataSafe, type PaseoWorkspaceSyncHost } from "./workspace-sync";
import { getDefaultWorkspaceTitleCache, type WorkspaceTitleCache } from "./workspace-titles";

type Paseo = PluginHandlerContext["paseo"];

const SPACE_DRAFT_TITLE_MAX = 20;
const PLACEHOLDER_TITLES = /^(?:新对话|new chat|未命名(?:对话)?|untitled)(?:\s*\d+)?$/i;

export function syntheticLinkLaunchId(workspaceId: string, taskId: string): string {
  return `link-${createHash("sha256").update(`${workspaceId}:${taskId}`).digest("hex").slice(0, 16)}`;
}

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
  invalidateRecord(name: string): void;
  file(id: string): string;
  journalLock(id: string): string;
  read(id: string): Promise<{ bound?: boolean; workspaceId: string | null; itemId?: string } | null>;
}

/** A real conversation title, never an opaque internal ID or placeholder the app assigns to an empty chat. */
function usableAgentTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = sanitizeDisplayTitle(raw, { allowPlaceholder: false });
  return clean && !PLACEHOLDER_TITLES.test(clean) ? clean : null;
}

/** Reads the agent's own Paseo title and project ID; a missing reader or failed lookup leaves each field null. */
async function readAgentContext(paseo: Paseo, agentId: string): Promise<{ title: string | null; projectId: string | null }> {
  const pick = (value: unknown): { title: string | null; projectId: string | null } | null => {
    if (!value || typeof value !== "object") return null;
    const record = ("agent" in value && value.agent && typeof value.agent === "object" ? value.agent : value) as Record<string, unknown>;
    const title = usableAgentTitle(record.title);
    const projectId = typeof record.projectId === "string" && record.projectId.trim() ? record.projectId.trim() : null;
    return title || projectId ? { title, projectId } : null;
  };
  try {
    const ref: unknown = paseo.agents.ref(agentId);
    if (ref && typeof ref === "object") {
      const read = "get" in ref && typeof ref.get === "function" ? ref.get
        : "refresh" in ref && typeof ref.refresh === "function" ? ref.refresh
        : null;
      if (read) {
        const found = pick(await withTimeout(Promise.resolve(read.call(ref)), 1_500, t("serverLaunch.timelineTimeout")));
        if (found) return found;
      }
    }
  } catch { /* try the directory next */ }
  try {
    const listed = await withTimeout(paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } }), 1_500, t("serverLaunch.timelineTimeout"));
    const entry = listed.entries?.find(candidate => candidate?.agent?.id === agentId);
    return (entry ? pick(entry.agent) : null) ?? { title: null, projectId: null };
  } catch { return { title: null, projectId: null }; }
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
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
 * Fetches a single workspace by ID directly via `workspaces.ref(id).refresh()` (`fetch_workspace_request`).
 * Required for projectless/managed workspaces (`projectId === null`), which Paseo 0.22.x plugin connections
 * omit from `workspaces.list()` because plugins do not advertise `CLIENT_CAPS.projectlessWorkspaces`.
 * Returns `"rejected"` when the workspace is explicitly archived or internal; `null` when missing/failed;
 * `undefined` when the host double does not implement `workspaces.ref().refresh()`.
 */
async function fetchWorkspaceDescriptorById(
  paseo: Paseo,
  workspaceId: string,
): Promise<BindableWorkspace | "rejected" | null | undefined> {
  const workspaces = isRecord(paseo) && isRecord(paseo.workspaces) ? paseo.workspaces : null;
  if (!workspaces || typeof workspaces.ref !== "function") return undefined;
  const ref = (workspaces.ref as (id: string) => unknown)(workspaceId);
  if (!isRecord(ref) || typeof ref.refresh !== "function") return undefined;
  try {
    const refreshed = await withTimeout(Promise.resolve((ref.refresh as () => unknown)()), 2_000, t("serverLaunch.workspaceLookupTimeout"));
    const candidate = isRecord(refreshed)
      ? refreshed
      : (typeof ref.current === "function" ? (ref.current as () => unknown)() : null);
    if (!isRecord(candidate)) return null;
    if (candidate.internal === true || candidate.archivedAt || Boolean(candidate.archivingAt) || candidate.status === "archived") {
      return "rejected";
    }
    const id = nonEmptyString(candidate.id) ?? workspaceId;
    const directory =
      nonEmptyString(candidate.workspaceDirectory)
      ?? nonEmptyString(candidate.directory)
      ?? nonEmptyString(candidate.projectRootPath)
      ?? (typeof ref.directory === "string" && ref.directory.trim() ? ref.directory.trim() : null);
    return {
      id,
      name: nonEmptyString(candidate.name) ?? nonEmptyString(candidate.title) ?? "",
      title: nonEmptyString(candidate.title),
      projectId: nonEmptyString(candidate.projectId),
      projectName: nonEmptyString(candidate.projectDisplayName),
      directory,
      status: nonEmptyString(candidate.status) ?? "idle",
      activityAt: nonEmptyString(candidate.activityAt) ?? nonEmptyString(candidate.statusEnteredAt) ?? nonEmptyString(candidate.updatedAt),
      agentId: null,
      agentTitle: null,
      provider: null,
    };
  } catch {
    return null;
  }
}

/** Reads an individual agent's basic display fields via `agents.ref(id).refresh()`, falling back to `agents.list()`. */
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
  const agents = isRecord(paseo) && isRecord(paseo.agents) ? paseo.agents : null;
  if (!agents) return null;
  const parseEntry = (raw: unknown): {
    id: string;
    workspaceId: string | null;
    cwd: string | null;
    status: string | null;
    title: string | null;
    provider: string | null;
    projectId: string | null;
    projectName: string | null;
  } | "archived" | null => {
    if (!isRecord(raw)) return null;
    const agent = isRecord(raw.agent) ? raw.agent : raw;
    const project = isRecord(raw.project) ? raw.project : null;
    if (agent.archivedAt) return "archived";
    return {
      id: nonEmptyString(agent.id) ?? agentId,
      workspaceId: nonEmptyString(agent.workspaceId),
      cwd: nonEmptyString(agent.cwd),
      status: nonEmptyString(agent.status),
      title: nonEmptyString(agent.title),
      provider: nonEmptyString(agent.provider),
      projectId: nonEmptyString(project?.projectId) ?? nonEmptyString(agent.projectId),
      projectName: nonEmptyString(project?.projectDisplayName) ?? nonEmptyString(project?.name),
    };
  };

  if (typeof agents.ref === "function") {
    const ref = (agents.ref as (id: string) => unknown)(agentId);
    if (isRecord(ref)) {
      const read = typeof ref.refresh === "function" ? ref.refresh : typeof ref.get === "function" ? ref.get : null;
      if (read) {
        try {
          const raw = await withTimeout(Promise.resolve((read as () => unknown).call(ref)), 1_500, t("serverLaunch.agentLookupTimeout"));
          const parsed = parseEntry(raw);
          if (parsed === "archived") return null;
          if (parsed) return parsed;
        } catch { /* fall back to agents.list() below */ }
      }
    }
  }

  if (typeof agents.list === "function") {
    try {
      const listed = await withTimeout(
        Promise.resolve((agents.list as (opts: unknown) => unknown)({ filter: { includeArchived: false }, page: { limit: 200 } })),
        1_500,
        t("serverLaunch.agentLookupTimeout"),
      );
      const entries = isRecord(listed) && Array.isArray(listed.entries) ? listed.entries : [];
      for (const entry of entries) {
        if (!isRecord(entry)) continue;
        const agent = isRecord(entry.agent) ? entry.agent : entry;
        if (nonEmptyString(agent.id) !== agentId) continue;
        const parsed = parseEntry(entry);
        return parsed === "archived" ? null : parsed;
      }
    } catch { /* ignore */ }
  }
  return null;
}

/** Paseo's active workspaces and their most recently used agent, for linking one to a note. */
export async function bindableWorkspaces(
  paseo: Paseo,
  extraWorkspaceIds?: Iterable<string>,
  agentIdByWorkspace?: ReadonlyMap<string, string>,
  options?: { workspaceTitles?: WorkspaceTitleCache },
): Promise<BindableWorkspace[]> {
  const titleCache = options?.workspaceTitles ?? getDefaultWorkspaceTitleCache();
  const [workspaces, agents, cachedTitles] = await Promise.all([
    paseo.workspaces.list({ page: { limit: 200 } }),
    paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } }),
    titleCache.snapshot().catch(() => new Map<string, string>()),
  ]);
  const latest = new Map<string, (typeof agents.entries)[number]["agent"]>();
  for (const { agent } of agents.entries) {
    if (agent.archivedAt || !agent.workspaceId || agent.background || agent.labels?.["paseo.parent-agent-id"]) continue;
    const previous = latest.get(agent.workspaceId);
    const stamp = (value: typeof agent) => value.lastUserMessageAt ?? value.updatedAt ?? value.createdAt ?? "";
    if (!previous || stamp(agent) > stamp(previous)) latest.set(agent.workspaceId, agent);
  }
  const byId = new Map<string, BindableWorkspace>();
  const rejectedIds = new Set<string>();
  for (const workspace of workspaces.entries) {
    const wsRecord = workspace as unknown as Record<string, unknown>;
    if (workspace.internal || wsRecord.archivedAt || wsRecord.archivingAt || wsRecord.status === "archived") {
      rejectedIds.add(workspace.id);
      continue;
    }
    const agent = latest.get(workspace.id) ?? null;
    byId.set(
      workspace.id,
      finalizeBindableWorkspace(
        {
          id: workspace.id,
          name: workspace.name,
          title: workspace.title ?? null,
          projectId: workspace.projectId ?? null,
          projectName: workspace.projectDisplayName ?? null,
          directory: workspace.workspaceDirectory ?? workspace.projectRootPath ?? null,
          status: workspace.status,
          activityAt: workspace.activityAt ?? workspace.statusEnteredAt ?? null,
          agentId: agent?.id ?? null,
          agentTitle: agent?.title ?? null,
          provider: agent?.provider ?? null,
        },
        cachedTitles.get(workspace.id),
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
      const fetched = await fetchWorkspaceDescriptorById(paseo, id);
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
          const rec = listedAgent as unknown as Record<string, unknown>;
          hydratedRaw.set(id, {
            id,
            name: nonEmptyString(listedAgent.title) ?? "",
            title: nonEmptyString(listedAgent.title),
            projectId: nonEmptyString(rec.projectId),
            projectName: null,
            directory: nonEmptyString(rec.cwd),
            status: nonEmptyString(listedAgent.status) ?? "idle",
            activityAt: nonEmptyString(listedAgent.lastUserMessageAt) ?? nonEmptyString(listedAgent.updatedAt) ?? nonEmptyString(listedAgent.createdAt),
            agentId: listedAgent.id,
            agentTitle: nonEmptyString(listedAgent.title),
            provider: nonEmptyString(listedAgent.provider),
          });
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

  // 2. Fallback to direct `workspaces.ref(id).refresh()` and then daemon loopback `fetchDaemonWorkspace(id)`
  //    for projectless/managed Spaces that Paseo 0.22.x plugin connections omit from `workspaces.list()`.
  const directRes = await fetchWorkspaceDescriptorById(paseo, workspaceId);
  if (directRes === "rejected") return null;
  let direct: BindableWorkspace | null = directRes ?? null;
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
      // Hinted agent could not prove the workspace exists; allow agents.list() scan below to locate a live agent.
      agentId = null;
    }
  }

  // 3b. Scan `paseo.agents.list()` BEFORE failing `!direct`: if an active agent matches `workspaceId`,
  //     reconstruct the projectless Space descriptor and enrich agent metadata in one pass.
  if ((!direct || !agentId) && isRecord(paseo) && isRecord(paseo.agents) && typeof paseo.agents.list === "function") {
    try {
      const agents = await withTimeout(
        paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } }),
        2_000,
        t("serverLaunch.agentLookupTimeout"),
      );
      const candidates = agents.entries
        .map(e => e.agent)
        .filter(a => !a.archivedAt && a.workspaceId === workspaceId && !a.background && !a.labels?.["paseo.parent-agent-id"]);
      const stamp = (a: (typeof candidates)[number]) => a.lastUserMessageAt ?? a.updatedAt ?? a.createdAt ?? "";
      const best = candidates.sort((a, b) => stamp(b).localeCompare(stamp(a)))[0];
      if (best) {
        agentId ??= best.id;
        agentTitle ??= best.title ?? null;
        provider ??= best.provider ?? null;
        if (!direct) {
          const bestRec = best as unknown as Record<string, unknown>;
          direct = {
            id: workspaceId,
            name: nonEmptyString(best.title) ?? "",
            title: nonEmptyString(best.title),
            projectId: nonEmptyString(bestRec.projectId),
            projectName: null,
            directory: nonEmptyString(bestRec.cwd),
            status: nonEmptyString(best.status) ?? "idle",
            activityAt: nonEmptyString(best.lastUserMessageAt) ?? nonEmptyString(best.updatedAt) ?? nonEmptyString(best.createdAt),
            agentId: best.id,
            agentTitle: nonEmptyString(best.title),
            provider: nonEmptyString(best.provider),
          };
        }
      }
    } catch { /* best-effort agent enrichment */ }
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
  runtime.invalidateRecord(`${launchId}.json`);
  const linkIndexBefore = await runtime.links.snapshotIndex().catch(() => null);
  const existingLinkTaskIds = (linkIndexBefore?.tasksBySpace.get(input.workspaceId) ?? []).filter(id => id !== input.itemId);
  // Always mirror the Space↔Task binding into links.json (single source of truth).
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
 * Links a workspace that already exists to a note. The record lives beside the plugin's launches so cards, the detail
 * and the status chip show it like any other session; `bound` keeps the task lifecycle from archiving someone else's
 * workspace when the note is completed.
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
      const ref = paseo.agents.ref(agentId) as { timeline?: { refetch?: (opts: unknown) => Promise<unknown> } } | null | undefined;
      if (!ref?.timeline || typeof ref.timeline.refetch !== "function") return null;
      return (await withTimeout(
        ref.timeline.refetch({ direction: "tail", limit: 60, projection: "projected" }),
        8_000,
        t("serverLaunch.timelineTimeout"),
      )) as { entries?: unknown[]; rows?: unknown[] } | null;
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
    const item = (row as { item?: { type?: unknown; text?: unknown } } | null)?.item;
    if (item?.type !== "user_message" || typeof item.text !== "string") continue;
    const text = item.text.trim();
    // Repeated user messages (same text twice) add nothing to the draft.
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
  });
  // If this Space had no project yet and the user explicitly filed the task into a real project pool, bind Space -> Pool.
  if (cleanPoolId) {
    await enqueueWorkspaceOp(input.workspaceId, async () => {
      const existingSpacePool = await runtime.links.spaceProjectOf(input.workspaceId).catch(() => null);
      if (!existingSpacePool) {
        await runtime.links.setSpaceProject(input.workspaceId, cleanPoolId).catch(() => undefined);
        await syncWorkspaceMetadataSafe(paseo as unknown as PaseoWorkspaceSyncHost, input.workspaceId, {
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

export async function unbindWorkspace(runtime: LaunchBindRuntime, launchId: string): Promise<{ workspaceId: string | null }> {
  runtime.file(launchId);
  if (launchId.startsWith("link-")) {
    const edges = await runtime.links.list({ relation: "space_task" });
    const matched = edges.find(edge => syntheticLinkLaunchId(edge.fromId, edge.toId) === launchId);
    if (!matched) throw new Error(t("serverLaunch.notBound"));
    await runtime.links.unlink({
      relation: "space_task",
      fromType: "space",
      fromId: matched.fromId,
      toType: "task",
      toId: matched.toId,
    });
    // Also clean up any matching `bind-*.json` journal for the same (workspaceId, itemId) pair.
    const matchingBindRecords = (await runtime.scanRecords().catch(() => [])).filter(
      record =>
        record.bound === true
        && record.launchId.startsWith("bind-")
        && record.workspaceId === matched.fromId
        && record.itemId === matched.toId,
    );
    for (const boundRecord of matchingBindRecords) {
      await withFileLock(runtime.journalLock(boundRecord.launchId), async () => {
        const current = await runtime.read(boundRecord.launchId).catch(() => null);
        if (!current || current.bound !== true) return;
        await unlink(runtime.file(boundRecord.launchId)).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
        runtime.invalidateRecord(`${boundRecord.launchId}.json`);
      }).catch(() => undefined);
    }
    return { workspaceId: matched.fromId };
  }
  const removed = await withFileLock(runtime.journalLock(launchId), async () => {
    const record = await runtime.read(launchId);
    if (!record || record.bound !== true) throw new Error(t("serverLaunch.notBound"));
    await unlink(runtime.file(launchId)).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
    runtime.invalidateRecord(`${launchId}.json`);
    return record;
  });
  if (runtime.links && removed.workspaceId && removed.itemId) {
    await runtime.links.unlink({
      relation: "space_task",
      fromType: "space",
      fromId: removed.workspaceId,
      toType: "task",
      toId: removed.itemId,
    }).catch(() => undefined);
  }
  return { workspaceId: removed.workspaceId ?? null };
}
