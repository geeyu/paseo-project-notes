import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import pLimit from "p-limit";
import type { PaseoWorkspaceHandle } from "@getpaseo/client";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { BoardItem } from "../../shared/board";
import { INBOX_PROJECT_ID } from "../../shared/board";
import { fileReferences } from "../../shared/files";
import { t as i18nT } from "../../shared/i18n";
import {
  NO_REPO_ID,
  type ChatNote,
  type LaunchAgent,
  type LaunchInput,
  type LaunchRecord,
} from "../../shared/launch";
import { WORKSPACE_META_KEYS } from "../../shared/space-checklist-schema";
import type { SpaceEntry } from "../../shared/spaces";
import { t } from "../../shared/text";
import { withTimeout, type ProjectDirectory } from "../dashboard";
import { fileMeta, isSensitivePath } from "../files";
import { syntheticLinkLaunchId } from "../launch-bind";
import { agentPresets, loadLaunchOptions } from "../launch-presets";
import type { LinkStore } from "../links";
import type { SpacesService } from "../spaces";
import type { LaunchJournalStage } from "../statechart";
import { type BoardStore, pluginDataRoot } from "../store";
import {
  launchSuffix,
  type LaunchAttachment,
  type PreparedLaunch,
  type WorkspaceOwnershipInfo,
} from "./sqlite-repo";

type Paseo = PluginHandlerContext["paseo"];
const execFileAsync = promisify(execFile);

/** Best-effort short HEAD probe used to seed `WORKSPACE_META_KEYS.LAST_HEAD` on fresh Space creation. */
export async function probeGitHeadShort(cwd: string | null | undefined): Promise<string | null> {
  if (!cwd || cwd.startsWith("pn:")) return null;
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd,
      timeout: 2_000,
      maxBuffer: 64 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      encoding: "utf8",
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Creates a projectless Paseo managed workspace (`source: { kind: "managed_directory" }`).
 * On older daemons that do not yet advertise `features.projectlessWorkspaces`, gracefully falls back to
 * a dedicated directory under `<pluginDataRoot>/<scratchFolder>/<scratchPrefix>-<suffix>`.
 */
export async function createManagedWorkspace(
  paseo: Paseo,
  options: {
    idempotencyKey: string;
    title: string;
    metadata?: Record<string, string | number | boolean | null>;
    scratchFolder: string;
    scratchPrefix: string;
    suffix: string;
  },
): Promise<{ workspace: PaseoWorkspaceHandle; fallbackDir: string | null }> {
  try {
    const workspace = await paseo.workspaces.create({
      idempotencyKey: options.idempotencyKey,
      title: options.title,
      ...(options.metadata ? { metadata: options.metadata } : {}),
      source: { kind: "managed_directory" },
    });
    return { workspace, fallbackDir: null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error ?? "");
    const unsupported = /projectless|managed_directory|Update the host|invalid_union|Invalid discriminator/i.test(detail);
    if (!unsupported) throw error;
    const scratchDir = path.join(pluginDataRoot(), options.scratchFolder, `${options.scratchPrefix}-${options.suffix}`);
    await mkdir(scratchDir, { recursive: true });
    const workspace = await paseo.workspaces.create({
      idempotencyKey: `${options.idempotencyKey}:dir`,
      title: options.title,
      ...(options.metadata ? { metadata: options.metadata } : {}),
      source: { kind: "directory", path: scratchDir },
    });
    return { workspace, fallbackDir: scratchDir };
  }
}

/** The text a first prompt carries for a non-text attachment; the daemon renders uploaded_file the same way. */
export function attachmentText(attachment: LaunchAttachment): string {
  return attachment.type === "text"
    ? attachment.text
    : [`Uploaded file: ${attachment.fileName}`, `Path: ${attachment.path}`, `MIME: ${attachment.mimeType}`, `Size: ${attachment.size} bytes`].join("\n");
}

export function sourceAttachment(note: BoardItem, projectName: string) {
  const statusLabel = {
    inbox: i18nT("serverLaunch.statusInbox") || "Inbox",
    todo: t("serverLaunch.todo"),
    doing: t("serverLaunch.doing"),
    done: t("serverLaunch.done"),
  }[note.status];
  const lines = [
    t("serverLaunch.sourceText", {
      id: note.id,
      project: projectName,
      title: note.title,
      status: statusLabel,
      priority: note.priority === "high" ? t("serverLaunch.yes") : t("serverLaunch.no"),
    }),
  ];
  return {
    type: "text" as const,
    mimeType: "text/plain" as const,
    contextKind: "project-notes",
    title: t("serverLaunch.sourceTitle", { id: note.id.slice(0, 8), title: note.title }),
    text: lines.join("\n"),
  };
}

/** Validates launch input, resolves provider/preset options, and collects note + file attachments. */
export async function validateLaunchInput(
  input: LaunchInput,
  paseo: Paseo,
  boards: BoardStore,
  projects: ProjectDirectory,
): Promise<PreparedLaunch> {
  const board = await boards.read(input.sourceProjectId);
  const note = board.items.find(x => x.id === input.itemId && !x.deletedAt);
  if (!note) throw new Error(t("serverLaunch.noteMissing"));
  const isManaged = input.isolation === "managed" || input.projectId === null;
  const options = await loadLaunchOptions(
    paseo,
    isManaged ? NO_REPO_ID : input.projectId!,
    () => projects.list(paseo),
    { allowProjectless: isManaged },
  );
  if (!isManaged && !options.project) throw new Error(t("serverLaunch.projectMissing"));
  if (input.isolation === "worktree" && options.project?.kind !== "git") throw new Error(t("serverLaunch.worktreeUnsupported"));
  if (input.baseBranch && (input.baseBranch.startsWith("-") || /[\r\n\0]/.test(input.baseBranch))) throw new Error(t("serverLaunch.invalidBranch"));
  const provider = options.providers.find(p => p.id === input.provider && p.status === "ready");
  if (!provider) throw new Error(t("serverLaunch.providerUnavailable"));
  const model = provider.models.find(m => m.id === input.model);
  if (!model) throw new Error(t("serverLaunch.modelUnavailable"));
  if (input.modeId && !provider.modes.some(m => m.id === input.modeId)) throw new Error(t("serverLaunch.modeUnavailable"));
  if (input.thinkingOptionId && !model.thinkingOptions.some(m => m.id === input.thinkingOptionId)) throw new Error(t("serverLaunch.thinkingUnavailable"));
  const sourceProject = input.sourceProjectId === INBOX_PROJECT_ID
    ? t("serverLaunch.inbox")
    : options.projects.find(project => project.id === input.sourceProjectId)?.name ?? input.sourceProjectId;
  let providerOptions: Record<string, unknown> | undefined;
  if (input.profileId) {
    const presets = await agentPresets(paseo);
    const preset = presets.find(value => value.id === input.profileId);
    if (
      !preset || preset.provider !== input.provider || (preset.model && preset.model !== input.model)
      || (preset.modeId ?? null) !== (input.modeId ?? null) || (preset.thinkingOptionId ?? null) !== (input.thinkingOptionId ?? null)
    ) {
      throw new Error(t("serverLaunch.profileChanged"));
    }
    providerOptions = preset.options;
  }
  const attachments: LaunchAttachment[] = [sourceAttachment(note, sourceProject)];
  const missing: string[] = [];
  const references = [...new Map(fileReferences(note.body).map(reference => [reference.path, reference])).values()];
  const metas = await Promise.all(
    references.map(async reference => {
      if (isSensitivePath(reference.path)) return { sensitive: true as const, meta: null };
      const meta = await fileMeta(reference.path);
      if (!meta) return { sensitive: false as const, meta: null };
      const real = await realpath(meta.path).catch(() => meta.path);
      if (isSensitivePath(meta.path) || isSensitivePath(real)) {
        return { sensitive: true as const, meta: null };
      }
      return { sensitive: false as const, meta };
    }),
  );
  for (const [index, reference] of references.entries()) {
    const entry = metas[index]!;
    if (entry.sensitive) continue;
    const meta = entry.meta;
    if (!meta) { missing.push(reference.path); continue; }
    attachments.push({
      type: "uploaded_file",
      id: createHash("sha256").update(meta.path).digest("hex").slice(0, 16),
      fileName: meta.name,
      mimeType: meta.mime,
      size: meta.size,
      path: meta.path,
    });
  }
  if (missing.length) {
    attachments.push({ type: "text", mimeType: "text/plain", text: t("serverLaunch.filesMissing", { files: missing.join("\n") }) });
  }
  return { project: options.project, note, attachments, ...(providerOptions ? { options: providerOptions } : {}) };
}

/** Read-only daemon lookup for an agent created by an interrupted launch. */
export async function findAgentByLaunchLabel(
  paseo: Paseo,
  launchId: string,
  launchLabel: string,
): Promise<{ agentId: string; workspaceId: string | null } | null> {
  const result = await withTimeout(
    paseo.agents.list({ filter: { labels: { [launchLabel]: launchId }, includeArchived: true }, page: { limit: 5 } }),
    5_000,
    t("serverLaunch.agentLookupTimeout"),
  );
  const agent = result.entries.find(entry => entry.agent.labels?.[launchLabel] === launchId)?.agent;
  return agent ? { agentId: agent.id, workspaceId: agent.workspaceId ?? null } : null;
}

/** Read-only daemon lookup for a worktree workspace created by an interrupted launch. */
export async function findWorkspaceByLaunchSlug(paseo: Paseo, launchId: string, projectId?: string) {
  const end = Date.now() + 12_000, slug = `notes-${launchSuffix(launchId)}`;
  let cursor: string | undefined;
  const visited = new Set<string>();
  for (let page = 0; page < 100 && Date.now() < end; page++) {
    const result = await withTimeout(
      paseo.workspaces.list({
        ...(projectId ? { filter: { projectId } } : {}),
        page: { limit: 100, ...(cursor ? { cursor } : {}) },
      }),
      Math.min(5_000, end - Date.now()),
      t("serverLaunch.workspaceLookupTimeout"),
    );
    const workspace = result.entries.find(entry => entry.worktreeSlug === slug && (!projectId || entry.projectId === projectId));
    if (workspace) return { workspace, complete: true };
    if (!result.pageInfo.hasMore) return { workspace: null, complete: true };
    const next = result.pageInfo.nextCursor;
    if (!next || visited.has(next)) break;
    visited.add(next); cursor = next;
  }
  return { workspace: null, complete: false };
}

/** Probes worktree git HEAD and updates `WORKSPACE_META_KEYS.LAST_HEAD` when it differs from main repo HEAD. */
export async function syncWorktreeBaselineHead(
  paseo: Paseo,
  workspaceId: string,
  createdHandle: PaseoWorkspaceHandle | null,
  projectPath: string,
  baselineHead: string | null,
  onWarn: (error: unknown) => void,
): Promise<void> {
  const refHandle = paseo.workspaces.ref(workspaceId) as unknown as {
    directory?: string | null;
    current?: () => { workspaceDirectory?: string | null; directory?: string | null } | null;
    refresh?: () => Promise<{ workspaceDirectory?: string | null; directory?: string | null } | null | undefined>;
  } | null | undefined;
  const created = createdHandle as unknown as typeof refHandle;
  let wsDir = created?.directory ?? created?.current?.()?.workspaceDirectory ?? created?.current?.()?.directory
    ?? refHandle?.directory ?? refHandle?.current?.()?.workspaceDirectory ?? refHandle?.current?.()?.directory ?? null;
  if (!wsDir && typeof refHandle?.refresh === "function") {
    const refreshed = await withTimeout(Promise.resolve(refHandle.refresh()), 1_500, "workspace refresh").catch(() => null);
    wsDir = refreshed?.workspaceDirectory ?? refreshed?.directory ?? null;
  }
  const worktreeHead = wsDir && wsDir !== projectPath ? await probeGitHeadShort(wsDir) : null;
  if (worktreeHead && worktreeHead !== baselineHead) {
    try { await paseo.workspaces.ref(workspaceId).setMetadata({ [WORKSPACE_META_KEYS.LAST_HEAD]: worktreeHead }); }
    catch (error) { onWarn(error); }
  }
}

/** Hydrates one agent descriptor from `paseo.agents.ref(agentId)` when omitted by `agents.list()`. */
export async function readAgentSnapshotByRef(
  paseo: Paseo,
  agentId: string,
): Promise<Record<string, unknown> | null> {
  const refFn = (paseo.agents as unknown as {
    ref?: (id: string) => { refresh?: () => Promise<unknown>; get?: () => Promise<unknown> } | null | undefined;
  })?.ref;
  if (typeof refFn !== "function") return null;
  try {
    const ref = refFn.call(paseo.agents, agentId);
    const reader = ref && typeof ref.refresh === "function"
      ? ref.refresh
      : ref && typeof ref.get === "function"
        ? ref.get
        : null;
    if (!reader) return null;
    const raw = await withTimeout(Promise.resolve(reader.call(ref)), 2_000, t("serverLaunch.agentLookupTimeout"));
    if (!raw || typeof raw !== "object") return null;
    return ("agent" in raw && raw.agent && typeof raw.agent === "object" ? raw.agent : raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Lists all agents for an item (`ITEM_LABEL`), hydrating projectless launch agents omitted from `agents.list()`. */
export async function listItemAgents(
  paseo: Paseo,
  itemId: string,
  sourceRecords: readonly LaunchRecord[],
  labels: { launchLabel: string; itemLabel: string },
): Promise<LaunchAgent[]> {
  const result = await withTimeout(
    paseo.agents.list({ filter: { labels: { [labels.itemLabel]: itemId }, includeArchived: true }, page: { limit: 50 } }),
    5_000,
    t("serverLaunch.agentLookupTimeout"),
  );
  const listed: LaunchAgent[] = result.entries
    .filter(entry => entry.agent.labels?.[labels.itemLabel] === itemId)
    .map(({ agent }) => ({
      agentId: agent.id,
      launchId: agent.labels?.[labels.launchLabel] ?? null,
      workspaceId: agent.workspaceId ?? null,
      title: agent.title ?? null,
      provider: agent.provider,
      status: agent.status,
      archivedAt: agent.archivedAt ?? null,
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
    }));
  const seen = new Set(listed.map(agent => agent.agentId));
  const missingRecords = sourceRecords.filter(
    record => record.itemId === itemId && record.agentId && !record.archivedAt && !seen.has(record.agentId),
  );
  if (missingRecords.length > 0) {
    const limit = pLimit(6);
    const hydrated = await Promise.all(
      missingRecords.slice(0, 20).map(record => limit(async (): Promise<LaunchAgent | null> => {
        const agent = await readAgentSnapshotByRef(paseo, record.agentId!);
        if (!agent) return null;
        const id = typeof agent.id === "string" && agent.id ? agent.id : record.agentId!;
        if (seen.has(id)) return null;
        const agentLabels = agent.labels && typeof agent.labels === "object"
          ? agent.labels as Record<string, string>
          : undefined;
        const createdAt = typeof agent.createdAt === "string" ? agent.createdAt : record.at;
        const updatedAt = typeof agent.updatedAt === "string" ? agent.updatedAt : createdAt;
        return {
          agentId: id,
          launchId: agentLabels?.[labels.launchLabel] ?? record.launchId ?? null,
          workspaceId: typeof agent.workspaceId === "string" ? agent.workspaceId : record.workspaceId ?? null,
          title: typeof agent.title === "string" ? agent.title : null,
          provider: typeof agent.provider === "string" ? agent.provider : "",
          status: typeof agent.status === "string" ? agent.status : "idle",
          archivedAt: typeof agent.archivedAt === "string" ? agent.archivedAt : null,
          createdAt,
          updatedAt,
        };
      })),
    );
    for (const agent of hydrated) {
      if (agent && !seen.has(agent.agentId)) {
        seen.add(agent.agentId);
        listed.push(agent);
      }
    }
  }
  return listed;
}

/** Unifies SQLite `launch_records` (indexed by `item_id`) with `links` (`space_task`) for a single item. */
export async function buildItemLedgerProjection(
  itemId: string,
  listByItemId: (id: string) => Promise<LaunchRecord[]>,
  links: LinkStore,
  resolveStage: (record: LaunchRecord) => LaunchJournalStage,
): Promise<{ revision: string; records: LaunchRecord[] }> {
  const [scanned, spaceTaskEdges] = await Promise.all([
    listByItemId(itemId),
    links.list({ relation: "space_task", toType: "task", toId: itemId }).catch(() => []),
  ]);
  const journalRecords = scanned.map(record => ({ ...record, stage: resolveStage(record) }));
  const coveredPairs = new Set<string>();
  for (const record of journalRecords) {
    if (record.workspaceId && record.itemId) coveredPairs.add(`${record.workspaceId}\0${record.itemId}`);
  }
  const synthetic: LaunchRecord[] = [];
  for (const edge of spaceTaskEdges) {
    const workspaceId = edge.fromId;
    const taskId = edge.toId;
    if (!workspaceId || !taskId) continue;
    const pairKey = `${workspaceId}\0${taskId}`;
    if (coveredPairs.has(pairKey)) continue;
    coveredPairs.add(pairKey);
    synthetic.push({
      launchId: syntheticLinkLaunchId(workspaceId, taskId),
      itemId: taskId,
      stage: "started",
      workspaceId,
      agentId: null,
      error: null,
      at: edge.createdAt,
      archivedAt: null,
      bound: true,
    });
  }
  const records = synthetic.length > 0
    ? [...journalRecords, ...synthetic].sort((a, b) => b.at.localeCompare(a.at) || a.launchId.localeCompare(b.launchId))
    : journalRecords;
  const revision = createHash("sha256").update(JSON.stringify(records)).digest("hex").slice(0, 16);
  return { revision, records };
}

/** Unifies SQLite `launch_records` with `links` (`space_task`) into a sorted ledger with revision hash. */
export async function buildUnifiedLedgerProjection(
  scanRecords: () => Promise<LaunchRecord[]>,
  links: LinkStore,
  resolveStage: (record: LaunchRecord) => LaunchJournalStage,
): Promise<{ revision: string; records: LaunchRecord[] }> {
  const [scanned, linkIndex] = await Promise.all([
    scanRecords(),
    links.snapshotIndex().catch(() => null),
  ]);
  const journalRecords = scanned.map(record => ({ ...record, stage: resolveStage(record) }));
  const coveredPairs = new Set<string>();
  for (const record of journalRecords) {
    if (record.workspaceId && record.itemId) coveredPairs.add(`${record.workspaceId}\0${record.itemId}`);
  }
  const synthetic: LaunchRecord[] = [];
  const spaceTaskEdges = linkIndex?.edgesByRelation?.get("space_task");
  if (spaceTaskEdges) {
    for (const edge of spaceTaskEdges) {
      const workspaceId = edge.fromId;
      const taskId = edge.toId;
      if (!workspaceId || !taskId) continue;
      const pairKey = `${workspaceId}\0${taskId}`;
      if (coveredPairs.has(pairKey)) continue;
      coveredPairs.add(pairKey);
      synthetic.push({
        launchId: syntheticLinkLaunchId(workspaceId, taskId),
        itemId: taskId,
        stage: "started",
        workspaceId,
        agentId: null,
        error: null,
        at: edge.createdAt,
        archivedAt: null,
        bound: true,
      });
    }
  } else if (linkIndex) {
    for (const [workspaceId, taskIds] of linkIndex.tasksBySpace.entries()) {
      for (const taskId of taskIds) {
        if (!workspaceId || !taskId) continue;
        const pairKey = `${workspaceId}\0${taskId}`;
        if (coveredPairs.has(pairKey)) continue;
        coveredPairs.add(pairKey);
        synthetic.push({
          launchId: syntheticLinkLaunchId(workspaceId, taskId),
          itemId: taskId,
          stage: "started",
          workspaceId,
          agentId: null,
          error: null,
          at: "",
          archivedAt: null,
          bound: true,
        });
      }
    }
  }
  const records = synthetic.length > 0
    ? [...journalRecords, ...synthetic].sort((a, b) => b.at.localeCompare(a.at) || a.launchId.localeCompare(b.launchId))
    : journalRecords;
  const revision = createHash("sha256").update(JSON.stringify(records)).digest("hex").slice(0, 16);
  return { revision, records };
}

/** Unbounded ownership inspection for one `workspaceId` across SQLite `launch_records`, `spaces`, and `links`. */
export async function inspectWorkspaceOwnershipProjection(
  workspaceId: string,
  listByWorkspaceId: (wsId: string) => Promise<LaunchRecord[]>,
  links: LinkStore,
  spaces: SpacesService,
  resolveStage: (record: LaunchRecord) => LaunchJournalStage,
): Promise<WorkspaceOwnershipInfo> {
  const wsId = workspaceId.trim();
  const [matchingRaw, spaceTaskEdges, spacesFile] = await Promise.all([
    listByWorkspaceId(wsId),
    links.list({ relation: "space_task", fromType: "space", fromId: wsId }).catch(() => []),
    spaces.read().catch(() => ({ version: 1 as const, entries: {} as Record<string, SpaceEntry>, log: [] })),
  ]);
  const matchingJournals = matchingRaw.map(record => ({ ...record, stage: resolveStage(record) }));
  const spaceEntry = Object.values(spacesFile.entries).find(entry => entry.workspaceId === wsId) ?? null;
  const hasManagedJournal = matchingJournals.some(r => r.bound !== true);
  const isPluginManaged = hasManagedJournal || Boolean(spaceEntry);
  const coveredTaskIds = new Set(matchingJournals.map(r => r.itemId).filter((id): id is string => Boolean(id)));
  const synthetic: LaunchRecord[] = [];
  for (const edge of spaceTaskEdges) {
    if (!edge.toId || coveredTaskIds.has(edge.toId)) continue;
    coveredTaskIds.add(edge.toId);
    synthetic.push({
      launchId: syntheticLinkLaunchId(wsId, edge.toId),
      itemId: edge.toId,
      stage: "started",
      workspaceId: wsId,
      agentId: null,
      error: null,
      at: edge.createdAt,
      archivedAt: null,
      bound: !isPluginManaged,
    });
  }
  const records = [...matchingJournals, ...synthetic];
  const hasBoundRecord = records.some(r => r.bound === true);
  const linkedTaskIds = [...new Set([
    ...records.map(r => r.itemId).filter((id): id is string => Boolean(id)),
    ...spaceTaskEdges.map(e => e.toId).filter((id): id is string => Boolean(id)),
  ])];
  return { workspaceId: wsId, records, hasBoundRecord, hasManagedJournal, isPluginManaged, spaceEntry, linkedTaskIds };
}

/** Resolves all active (non-deleted) notes linked to a workspace via SQLite `launch_records` + `links`. */
export async function loadNotesForWorkspaceProjection(
  workspaceId: string,
  listByWorkspaceId: (wsId: string) => Promise<LaunchRecord[]>,
  boards: BoardStore,
  links: LinkStore,
): Promise<ChatNote[]> {
  const [records, linkIndex] = await Promise.all([
    listByWorkspaceId(workspaceId).catch(() => []),
    links.snapshotIndex().catch(() => null),
  ]);
  const order = new Map<string, string>();
  for (const record of records) {
    if (!record.itemId) continue;
    const prev = order.get(record.itemId);
    if (!prev || record.at > prev) order.set(record.itemId, record.at);
  }
  for (const taskId of linkIndex?.tasksBySpace.get(workspaceId) ?? []) {
    if (!order.has(taskId)) order.set(taskId, "");
  }
  if (order.size === 0) return [];

  const taskIds = [...order.keys()];
  let itemById: Map<string, { projectId: string; item: BoardItem }>;
  if (typeof boards.getItemsByIds === "function") {
    itemById = await boards.getItemsByIds(taskIds, { includeDeleted: false }).catch(() => new Map());
  } else if (typeof boards.getItem === "function") {
    const foundList = await Promise.all(taskIds.map(id => boards.getItem(id).catch(() => null)));
    itemById = new Map();
    for (const found of foundList) {
      if (found && found.item.deletedAt === null) itemById.set(found.item.id, found);
    }
  } else if (typeof boards.readAll === "function") {
    const snapshots = await boards.readAll().catch(() => []);
    itemById = new Map();
    for (const snapshot of snapshots) {
      for (const item of snapshot.items) {
        if (order.has(item.id) && item.deletedAt === null) itemById.set(item.id, { projectId: snapshot.projectId, item });
      }
    }
  } else {
    itemById = new Map();
  }

  const results: Array<{ sortKey: string; note: ChatNote }> = [];
  for (const [taskId, fallbackAt] of order.entries()) {
    const found = itemById.get(taskId);
    if (!found || found.item.deletedAt !== null) continue;
    const { projectId, item } = found;
    const sortKey = `${item.status === "done" ? "0" : "1"}:${item.updatedAt || fallbackAt}`;
    results.push({
      sortKey,
      note: {
        projectId,
        itemId: item.id,
        title: item.title,
        status: item.status,
        workType: item.workType ?? null,
        ...(item.origin ? { origin: item.origin } : {}),
        ...(item.snapshot ? { hasSnapshot: true } : {}),
      },
    });
  }
  return results.sort((a, b) => b.sortKey.localeCompare(a.sortKey)).map(r => r.note);
}
