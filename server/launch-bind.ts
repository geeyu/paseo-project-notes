import { createHash, randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { AnalyzeInput, AnalyzeResult } from "../shared/analyze";
import { INBOX_PROJECT_ID } from "../shared/board";
import { inferFields } from "../shared/infer";
import type { BindableWorkspace, LaunchRecord } from "../shared/launch";
import { designRef, parseDesignRef } from "../shared/links";
import { t } from "../shared/text";
import { keyFromDirectory } from "./canvas/paths";
import { withTimeout } from "./dashboard";
import { listDesignsForKeys, updateDesignMeta } from "./design-library";
import { withFileLock } from "./file-lock";
import type { LinkStore } from "./links";
import type { BoardStore } from "./store";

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

/** A real conversation title, never a placeholder the app assigns to an empty chat. */
function usableAgentTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const title = raw.trim();
  return title && !PLACEHOLDER_TITLES.test(title) ? title : null;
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

/** Paseo's active workspaces and their most recently used agent, for linking one to a note. */
export async function bindableWorkspaces(paseo: Paseo): Promise<BindableWorkspace[]> {
  const [workspaces, agents] = await Promise.all([
    paseo.workspaces.list({ page: { limit: 200 } }),
    paseo.agents.list({ filter: { includeArchived: false }, page: { limit: 200 } }),
  ]);
  const latest = new Map<string, (typeof agents.entries)[number]["agent"]>();
  for (const { agent } of agents.entries) {
    if (agent.archivedAt || !agent.workspaceId || agent.background || agent.labels?.["paseo.parent-agent-id"]) continue;
    const previous = latest.get(agent.workspaceId);
    const stamp = (value: typeof agent) => value.lastUserMessageAt ?? value.updatedAt ?? value.createdAt ?? "";
    if (!previous || stamp(agent) > stamp(previous)) latest.set(agent.workspaceId, agent);
  }
  return workspaces.entries.filter(workspace => !workspace.internal).map(workspace => {
    const agent = latest.get(workspace.id) ?? null;
    return {
      id: workspace.id, name: workspace.name, title: workspace.title ?? null,
      projectId: workspace.projectId ?? null, projectName: workspace.projectDisplayName ?? null,
      directory: workspace.workspaceDirectory ?? workspace.projectRootPath ?? null, status: workspace.status,
      activityAt: workspace.activityAt ?? workspace.statusEnteredAt ?? null,
      agentId: agent?.id ?? null, agentTitle: agent?.title ?? null, provider: agent?.provider ?? null,
    };
  }).sort((a, b) => (b.activityAt ?? "").localeCompare(a.activityAt ?? ""));
}

/**
 * Links a workspace that already exists to a note. The record lives beside the plugin's launches so cards, the detail
 * and the status chip show it like any other session; `bound` keeps the task lifecycle from archiving someone else's
 * workspace when the note is completed.
 */
export async function bindWorkspace(
  runtime: LaunchBindRuntime,
  input: { itemId: string; sourceProjectId: string; workspaceId: string; syncDesigns?: boolean },
  paseo: Paseo,
): Promise<LaunchRecord> {
  const board = await runtime.boards.read(input.sourceProjectId);
  const note = board.items.find(item => item.id === input.itemId && !item.deletedAt);
  if (!note) throw new Error(t("serverLaunch.noteMissing"));
  // Idempotent per (workspaceId, itemId) pair; a Space may link multiple tasks cleanly.
  const existingRecords = (await runtime.scanRecords()).filter(record => record.workspaceId === input.workspaceId);
  const samePair = existingRecords.find(record => record.itemId === input.itemId);
  if (samePair) return samePair;
  const workspace = (await bindableWorkspaces(paseo)).find(entry => entry.id === input.workspaceId);
  if (!workspace) throw new Error(t("serverLaunch.workspaceMissing"));
  const launchId = `bind-${createHash("sha256").update(`${input.sourceProjectId}:${input.itemId}:${input.workspaceId}`).digest("hex").slice(0, 16)}`;
  const at = new Date().toISOString();
  const record: BoundJournalRecord = {
    launchId, stage: "started", workspaceId: input.workspaceId, agentId: workspace.agentId, error: null,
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
    for (const ref of synced.syncedDesignIds) {
      const parsed = parseDesignRef(ref);
      if (!parsed) continue;
      await updateDesignMeta(parsed.key, parsed.slug, {
        noteId: input.itemId,
        ...(note.poolId ? { poolId: note.poolId } : {}),
      }).catch(() => undefined);
    }
  }
  return { launchId, itemId: input.itemId, stage: "started", workspaceId: input.workspaceId, agentId: workspace.agentId, error: null, at, archivedAt: null, bound: true };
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
  const [page, agentContext] = await Promise.all([
    withTimeout(paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 60, projection: "projected" }), 8_000, t("serverLaunch.timelineTimeout")) as
      Promise<{ entries?: unknown[]; rows?: unknown[] } | null>,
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
  input: { workspaceId: string; title: string; body: string; workType?: "requirement" | "bug" | "chore"; poolId?: string | null; syncDesigns?: boolean },
  paseo: Paseo,
): Promise<LaunchRecord> {
  const workspace = (await bindableWorkspaces(paseo)).find(entry => entry.id === input.workspaceId);
  if (!workspace) throw new Error(t("serverLaunch.workspaceMissing"));
  const created = await runtime.boards.write({
    projectId: INBOX_PROJECT_ID, requestId: `bindnew-${randomUUID()}`,
    operation: { type: "create", fields: {
      kind: "task", title: input.title, body: input.body, status: "doing", priority: "normal", pinned: false,
      ...(input.workType ? { workType: input.workType } : {}), poolId: input.poolId ?? null, ...(workspace.projectId ? { repoId: workspace.projectId } : {}),
    } },
  });
  return bindWorkspace(runtime, {
    itemId: created.itemId,
    sourceProjectId: INBOX_PROJECT_ID,
    workspaceId: input.workspaceId,
    ...(input.syncDesigns !== undefined ? { syncDesigns: input.syncDesigns } : {}),
  }, paseo);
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
