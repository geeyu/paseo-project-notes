import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, existsSync, type BigIntStats } from "node:fs";
import { mkdir, open, readdir, readFile, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import pLimit from "p-limit";
import PQueue from "p-queue";
import { z } from "zod";
import type { PaseoWorkspaceHandle } from "@getpaseo/client";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { BoardItem } from "../shared/board";
import { INBOX_PROJECT_ID } from "../shared/board";
import { t as i18nT } from "../shared/i18n";
import {
  launchInputSchema,
  launchReceiptSchema,
  NO_REPO_ID,
  type ChatNote,
  type LaunchAgent,
  type LaunchInput,
  type LaunchOptions,
  type LaunchReceipt,
  type LaunchRecord,
} from "../shared/launch";
import { fileReferences } from "../shared/files";
import { WORKSPACE_META_KEYS } from "../shared/space-checklist-schema";
import type { SpaceEntry } from "../shared/spaces";
import { t } from "../shared/text";
import { atomicWriteFile, statKey } from "./atomic-io";
import { withTimeout, type ProjectDirectory } from "./dashboard";
import { fileMeta } from "./files";
import { withFileLock } from "./file-lock";
import { syntheticLinkLaunchId } from "./launch-bind";
import { agentPresets, clip, loadLaunchOptions, MAX_ERROR_CHARS } from "./launch-presets";
import type { LinkStore } from "./links";
import type { SpacesService } from "./spaces";
import { type BoardStore, pluginDataRoot } from "./store";
import type { LaunchJournalStage } from "./statechart";
import {
  deleteStateDocument,
  openUnifiedDb,
  readStateDocument,
  unifiedDbPath,
  withUnifiedTx,
  writeStateDocument,
} from "./unified-db";

type Paseo = PluginHandlerContext["paseo"];
const execFileAsync = promisify(execFile);

export const journalSchema = launchReceiptSchema.omit({ replayed: true }).extend({
  inputHash: z.string(),
  projectId: launchInputSchema.shape.projectId.optional(),
  isolation: launchInputSchema.shape.isolation.optional(),
  // Since 0.12: the note it started from and when, for the status on task cards. Older records lack them.
  itemId: launchInputSchema.shape.itemId.optional(),
  sourceProjectId: launchInputSchema.shape.sourceProjectId.optional(),
  createdAt: z.string().max(40).optional(),
  /** When finishing its task archived this launch, so undoing completion knows what to bring back. */
  archivedAt: z.string().max(40).nullable().optional(),
  labels: launchInputSchema.shape.labels,
  poolId: launchInputSchema.shape.poolId,
  poolName: launchInputSchema.shape.poolName,
  /** A workspace the person linked to the note; it was not created by this plugin and is never archived by it. */
  bound: z.boolean().optional(),
});

export type Journal = z.infer<typeof journalSchema>;

export type LaunchAttachment =
  | { type: "text"; mimeType: "text/plain"; contextKind?: string; title?: string; text: string }
  | { type: "uploaded_file"; id: string; fileName: string; mimeType: string; size: number; path: string };

export interface WorkspaceOwnershipInfo {
  workspaceId: string;
  records: LaunchRecord[];
  hasBoundRecord: boolean;
  hasManagedJournal: boolean;
  isPluginManaged: boolean;
  spaceEntry: SpaceEntry | null;
  linkedTaskIds: string[];
}

/** Launch records are a few hundred bytes; anything far larger is not one of ours and is skipped. */
export const MAX_JOURNAL_BYTES = 64 * 1024;
export const MAX_LISTED_RECORDS = 500;
export const JOURNAL_FILE = /^[a-zA-Z0-9_-]{8,100}\.json$/;
const LAUNCH_ID_PATTERN = /^[a-zA-Z0-9_-]{8,100}$/;

interface LaunchRow {
  launch_id: string;
  item_id: string;
  workspace_id: string | null;
  agent_id: string | null;
  status: string | null;
  updated_at: string;
  payload_json: string;
}

export interface LaunchStoreOptions {
  /** Override the SQLite unified DB directory (defaults to parent dir when root ends with `/launches`, else root). */
  dbRoot?: string;
  /** Mirror JSON files under `root` for backward compatibility with external readers/tests (default true). */
  mirrorJson?: boolean;
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export const launchSuffix = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 12);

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

export function toLaunchRecord(journal: Journal, fallbackAt?: string): LaunchRecord {
  return {
    launchId: journal.launchId,
    itemId: journal.itemId ?? null,
    stage: journal.stage,
    workspaceId: journal.workspaceId,
    agentId: journal.agentId,
    error: journal.error === null ? null : clip(journal.error, MAX_ERROR_CHARS + 100),
    at: journal.createdAt ?? fallbackAt ?? new Date().toISOString(),
    archivedAt: journal.archivedAt ?? null,
    bound: journal.bound,
    ...(journal.spaceId !== undefined ? { spaceId: journal.spaceId } : {}),
    ...(journal.pageId !== undefined ? { pageId: journal.pageId } : {}),
    ...(journal.defId !== undefined ? { defId: journal.defId } : {}),
    ...(journal.workflowStage !== undefined ? { workflowStage: journal.workflowStage } : {}),
    ...(journal.workflowVersion !== undefined ? { workflowVersion: journal.workflowVersion } : {}),
  };
}

export function toLaunchReceipt(record: Journal, replayed = false): LaunchReceipt {
  const {
    inputHash: _hash,
    projectId: _project,
    isolation: _isolation,
    itemId: _item,
    sourceProjectId: _source,
    createdAt: _created,
    archivedAt: _archived,
    labels: _labels,
    poolId: _poolId,
    poolName: _poolName,
    ...receipt
  } = record;
  return { ...receipt, error: receipt.error === null ? null : clip(receipt.error, MAX_ERROR_CHARS + 100), replayed };
}

export interface PreparedLaunch {
  project: LaunchOptions["projects"][number] | null;
  note: BoardItem;
  attachments: LaunchAttachment[];
  options?: Record<string, unknown>;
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
  const metas = await Promise.all(references.map(reference => fileMeta(reference.path)));
  for (const [index, reference] of references.entries()) {
    const meta = metas[index];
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

function queuedDocNamespace(launchId: string): string {
  return `launch_queued:${launchId}`;
}

/**
 * SQLite WAL-backed launch journal store (`launch_records` table with `item_id` / `workspace_id` / `status` indexes)
 * plus automatic legacy `launches/*.json` import, compatibility mirroring, and ledger query projections.
 */
export class LaunchStore {
  readonly root: string;
  readonly dbRoot: string;
  private readonly mirrorJson: boolean;
  private readonly writeQueues = new Map<string, PQueue>();
  private readonly syncedFiles = new Map<string, { key: string; launchId: string | null }>();
  private syncInFlight: Promise<void> | null = null;

  constructor(root: string, options: LaunchStoreOptions = {}) {
    this.root = path.resolve(root);
    this.dbRoot = path.resolve(
      options.dbRoot ?? (path.basename(this.root) === "launches" ? path.dirname(this.root) : this.root),
    );
    this.mirrorJson = options.mirrorJson !== false;
  }

  private db(): DatabaseSync {
    return openUnifiedDb(this.dbRoot);
  }

  private assertValidId(id: string): void {
    if (!LAUNCH_ID_PATTERN.test(id)) throw new Error(t("serverLaunch.invalidId"));
  }

  file(id: string): string {
    this.assertValidId(id);
    return path.join(this.root, `${id}.json`);
  }

  journalLock(id: string): string {
    this.assertValidId(id);
    return path.join(this.root, `${id}.journal.lock`);
  }

  runLock(id: string): string {
    this.assertValidId(id);
    return path.join(this.root, `${id}.run.lock`);
  }

  queuedFile(id: string): string {
    this.assertValidId(id);
    return path.join(this.root, `${id}.queued.json`);
  }

  private enqueueRecord<T>(id: string, fn: () => Promise<T>): Promise<T> {
    let queue = this.writeQueues.get(id);
    if (!queue) {
      queue = new PQueue({ concurrency: 1 });
      this.writeQueues.set(id, queue);
    }
    return queue.add(fn).finally(() => {
      if (queue!.size === 0 && queue!.pending === 0 && this.writeQueues.get(id) === queue) {
        this.writeQueues.delete(id);
      }
    });
  }

  invalidateRecord(name: string): void {
    const fileName = name.endsWith(".json") ? name : `${name}.json`;
    const launchId = fileName.slice(0, -5);
    this.syncedFiles.delete(fileName);
    if (this.mirrorJson && LAUNCH_ID_PATTERN.test(launchId) && !existsSync(path.join(this.root, fileName))) {
      this.deleteRow(launchId);
    }
  }

  private upsertRow(record: Journal, fallbackAt?: string): void {
    const db = this.db();
    const updatedAt = record.createdAt ?? fallbackAt ?? new Date().toISOString();
    withUnifiedTx(db, () => {
      db.prepare(
        `INSERT INTO launch_records
           (launch_id, item_id, workspace_id, agent_id, status, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(launch_id) DO UPDATE SET
           item_id = excluded.item_id,
           workspace_id = excluded.workspace_id,
           agent_id = excluded.agent_id,
           status = excluded.status,
           updated_at = excluded.updated_at,
           payload_json = excluded.payload_json`,
      ).run(
        record.launchId,
        record.itemId ?? "",
        record.workspaceId ?? null,
        record.agentId ?? null,
        record.stage,
        updatedAt,
        JSON.stringify(record),
      );
    });
  }

  private deleteRow(launchId: string): void {
    const db = this.db();
    withUnifiedTx(db, () => {
      db.prepare("DELETE FROM launch_records WHERE launch_id = ?").run(launchId);
    });
  }

  private parseRowToJournal(row: LaunchRow): { journal: Journal; updatedAt: string } | null {
    try {
      return {
        journal: journalSchema.parse(JSON.parse(row.payload_json)),
        updatedAt: row.updated_at,
      };
    } catch {
      return null;
    }
  }

  /** Reads one journal by `launchId`, auto-syncing external edits on `<launchId>.json` into SQLite. */
  async read(id: string): Promise<Journal | null> {
    const filePath = this.file(id);
    const fileName = `${id}.json`;

    if (this.mirrorJson) {
      let info: BigIntStats | null = null;
      try {
        info = await stat(filePath, { bigint: true });
      } catch (error) {
        if (!isEnoent(error)) throw new Error(t("serverLaunch.journalReadFailed"));
      }

      if (info && info.isFile()) {
        const key = statKey(info);
        const synced = this.syncedFiles.get(fileName);
        if (synced?.key === key) {
          const row = this.db()
            .prepare("SELECT * FROM launch_records WHERE launch_id = ?")
            .get(id) as LaunchRow | undefined;
          if (row) {
            const parsed = this.parseRowToJournal(row);
            if (parsed) return parsed.journal;
          }
        }
        let raw: string;
        try {
          raw = await readFile(filePath, "utf8");
        } catch (error) {
          if (isEnoent(error)) return null;
          throw new Error(t("serverLaunch.journalReadFailed"));
        }
        try {
          const journal = journalSchema.parse(JSON.parse(raw));
          this.upsertRow(journal, info.mtime.toISOString());
          this.syncedFiles.set(fileName, { key, launchId: journal.launchId });
          return journal;
        } catch {
          throw new Error(t("serverLaunch.journalReadFailed"));
        }
      }

      if (this.syncedFiles.has(fileName)) {
        this.syncedFiles.delete(fileName);
        this.deleteRow(id);
        return null;
      }
      if (existsSync(this.root) && !this.writeQueues.has(id)) {
        if (existsSync(unifiedDbPath(this.dbRoot))) {
          const existing = this.db()
            .prepare("SELECT 1 FROM launch_records WHERE launch_id = ?")
            .get(id);
          if (existing) this.deleteRow(id);
        }
        return null;
      }
    }

    const row = this.db()
      .prepare("SELECT * FROM launch_records WHERE launch_id = ?")
      .get(id) as LaunchRow | undefined;
    if (!row) return null;
    const parsed = this.parseRowToJournal(row);
    if (!parsed) throw new Error(t("serverLaunch.journalReadFailed"));
    return parsed.journal;
  }

  private async writeRecordLocked(record: Journal, owned?: () => Promise<void>): Promise<void> {
    const fileName = `${record.launchId}.json`;
    if (this.mirrorJson) {
      const target = this.file(record.launchId);
      await atomicWriteFile(target, JSON.stringify(record, null, 2) + "\n", {
        fsync: true,
        fsyncDir: true,
        mode: 0o600,
        dirMode: 0o700,
        beforeRename: owned,
      });
      const info = await stat(target, { bigint: true }).catch(() => null);
      this.upsertRow(record, info?.mtime.toISOString());
      if (info?.isFile()) {
        this.syncedFiles.set(fileName, { key: statKey(info), launchId: record.launchId });
      } else {
        this.syncedFiles.delete(fileName);
      }
      return;
    }

    await owned?.();
    this.upsertRow(record);
  }

  /**
   * Persists a journal record atomically under a per-record lock + `p-queue`, preserving concurrent
   * `archivedAt` / migrated `spaceId` / `workspaceId` updates over stale in-memory snapshots.
   */
  async save(record: Journal): Promise<void> {
    this.file(record.launchId);
    return this.enqueueRecord(record.launchId, () =>
      withFileLock(this.journalLock(record.launchId), async owned => {
        const current = await this.read(record.launchId).catch(() => null);
        const assigningWorkspace = record.stage === "workspace_ready" && Boolean(record.workspaceId);
        const preserveSpaceId = !assigningWorkspace && Boolean(current?.spaceId) && current!.spaceId !== record.spaceId;
        const preserveWorkspaceId = !assigningWorkspace && Boolean(current?.workspaceId) && current!.workspaceId !== record.workspaceId;
        const next: Journal = current ? {
          ...record,
          ...(current.archivedAt !== record.archivedAt ? { archivedAt: current.archivedAt } : {}),
          ...(preserveSpaceId ? { spaceId: current.spaceId } : {}),
          ...(preserveWorkspaceId ? { workspaceId: current.workspaceId } : {}),
        } : record;
        await this.writeRecordLocked(next, owned);
      }),
    );
  }

  /** Read-modify-write of one journal under its per-record lock, so concurrent edits never drop each other. */
  async updateJournal(id: string, change: (record: Journal) => Journal | null): Promise<Journal | null> {
    this.file(id);
    return this.enqueueRecord(id, () =>
      withFileLock(this.journalLock(id), async owned => {
        const current = await this.read(id);
        if (!current) return null;
        const next = change(current);
        if (!next) return current;
        await this.writeRecordLocked(next, owned);
        return next;
      }),
    );
  }

  /** Removes a launch record from SQLite and (when present) its JSON mirror on disk. */
  async deleteRecord(id: string): Promise<void> {
    this.file(id);
    await this.enqueueRecord(id, () =>
      withFileLock(this.journalLock(id), async () => {
        this.deleteRow(id);
        this.syncedFiles.delete(`${id}.json`);
        if (this.mirrorJson) {
          await unlink(this.file(id)).catch(error => {
            if (!isEnoent(error)) throw error;
          });
        }
      }),
    );
  }

  /** Directly upserts a journal record into SQLite `launch_records` (and mirror when enabled). */
  async upsert(record: Journal): Promise<void> {
    const validated = journalSchema.parse(record);
    if (this.mirrorJson) {
      await this.save(validated);
      return;
    }
    this.upsertRow(validated);
  }

  // ---- Queued Launch Input Persistence -----------------------------------------------

  async saveQueuedInput(input: LaunchInput): Promise<void> {
    const validated = launchInputSchema.parse(input);
    writeStateDocument(this.db(), queuedDocNamespace(validated.launchId), validated);
    if (this.mirrorJson) {
      await atomicWriteFile(this.queuedFile(validated.launchId), JSON.stringify(validated), { dirMode: 0o700 });
    }
  }

  async readQueuedInput(id: string): Promise<LaunchInput | null> {
    this.assertValidId(id);
    if (this.mirrorJson) {
      try {
        const raw = await readFile(this.queuedFile(id), "utf8");
        const parsed = launchInputSchema.parse(JSON.parse(raw));
        writeStateDocument(this.db(), queuedDocNamespace(id), parsed);
        return parsed;
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
    }
    const stored = readStateDocument<unknown>(this.db(), queuedDocNamespace(id));
    if (!stored) return null;
    return launchInputSchema.parse(stored.payload);
  }

  async clearQueuedInput(id: string): Promise<void> {
    this.assertValidId(id);
    deleteStateDocument(this.db(), queuedDocNamespace(id));
    await unlink(this.queuedFile(id)).catch(() => undefined);
  }

  // ---- Legacy Disk Sync & Indexed SQLite Queries -------------------------------------

  /**
   * Synchronizes any new, modified, or deleted `launches/*.json` files into SQLite `launch_records`.
   * Unchanged files (identical `statKey`) skip disk reads completely; symlinks and corrupt/oversized
   * files are safely ignored.
   */
  async syncDiskToSqlite(): Promise<void> {
    if (!this.mirrorJson) return;
    if (this.syncInFlight) return this.syncInFlight;
    const run = (async () => {
      let names: string[];
      try {
        names = (await readdir(this.root)).filter(name => JOURNAL_FILE.test(name));
      } catch (error) {
        if (isEnoent(error)) {
          if (this.syncedFiles.size > 0) {
            for (const entry of this.syncedFiles.values()) {
              if (entry.launchId) this.deleteRow(entry.launchId);
            }
            this.syncedFiles.clear();
          }
          return;
        }
        throw error;
      }

      const seen = new Set(names);
      for (const [name, entry] of [...this.syncedFiles.entries()]) {
        if (!seen.has(name)) {
          this.syncedFiles.delete(name);
          if (entry.launchId && !this.writeQueues.has(entry.launchId) && !existsSync(path.join(this.root, name))) {
            this.deleteRow(entry.launchId);
          }
        }
      }

      // Reconcile orphan SQLite rows whose `<launchId>.json` was externally deleted before this process scanned disk.
      if (existsSync(unifiedDbPath(this.dbRoot))) {
        const db = this.db();
        const persistedRows = db
          .prepare("SELECT launch_id FROM launch_records")
          .all() as Array<{ launch_id: string }>;
        const staleIds: string[] = [];
        for (const row of persistedRows) {
          const launchId = row.launch_id;
          if (!LAUNCH_ID_PATTERN.test(launchId)) continue;
          const fileName = `${launchId}.json`;
          if (seen.has(fileName) || this.writeQueues.has(launchId)) continue;
          if (!existsSync(path.join(this.root, fileName))) {
            staleIds.push(launchId);
          }
        }
        if (staleIds.length > 0) {
          withUnifiedTx(db, () => {
            const stmt = db.prepare("DELETE FROM launch_records WHERE launch_id = ?");
            for (const launchId of staleIds) {
              stmt.run(launchId);
              this.syncedFiles.delete(`${launchId}.json`);
            }
          });
        }
      }

      const limit = pLimit(12);
      await Promise.all(names.map(name => limit(() => this.syncOneFile(name))));
    })();
    this.syncInFlight = run;
    try {
      await run;
    } finally {
      if (this.syncInFlight === run) this.syncInFlight = null;
    }
  }

  private async syncOneFile(name: string): Promise<void> {
    const full = path.join(this.root, name);
    let info: BigIntStats;
    try {
      info = await stat(full, { bigint: true });
    } catch {
      const prior = this.syncedFiles.get(name);
      this.syncedFiles.delete(name);
      if (prior?.launchId) this.deleteRow(prior.launchId);
      return;
    }
    if (!info.isFile() || info.size > BigInt(MAX_JOURNAL_BYTES)) {
      const prior = this.syncedFiles.get(name);
      this.syncedFiles.delete(name);
      if (prior?.launchId) this.deleteRow(prior.launchId);
      return;
    }
    const key = statKey(info);
    const cached = this.syncedFiles.get(name);
    if (cached?.key === key) return;

    let handle;
    try {
      handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      this.syncedFiles.delete(name);
      return;
    }
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || statKey(opened) !== key) {
        this.syncedFiles.delete(name);
        return;
      }
      let launchId: string | null = null;
      try {
        const journal = journalSchema.parse(JSON.parse(await handle.readFile("utf8")));
        if (`${journal.launchId}.json` === name) {
          this.upsertRow(journal, info.mtime.toISOString());
          launchId = journal.launchId;
        }
      } catch {
        /* Not a launch record (or half-written by an older version): leave it out. */
      }
      this.syncedFiles.set(name, { key, launchId });
    } finally {
      await handle.close();
    }
  }

  /** Fast indexed lookup of all launch records, newest first (`updated_at DESC, launch_id ASC`). */
  async scanRecords(): Promise<LaunchRecord[]> {
    await this.syncDiskToSqlite();
    return this.queryRecordsSql("SELECT * FROM launch_records ORDER BY updated_at DESC, launch_id ASC");
  }

  /** Indexed O(log N) lookup by `item_id` using `idx_launch_records_item_id`. */
  async listByItemId(itemId: string): Promise<LaunchRecord[]> {
    await this.syncDiskToSqlite();
    return this.queryRecordsSql(
      "SELECT * FROM launch_records WHERE item_id = ? ORDER BY updated_at DESC, launch_id ASC",
      itemId,
    );
  }

  /** Indexed O(log N) lookup by `workspace_id` using `idx_launch_records_workspace_id`. */
  async listByWorkspaceId(workspaceId: string): Promise<LaunchRecord[]> {
    await this.syncDiskToSqlite();
    return this.queryRecordsSql(
      "SELECT * FROM launch_records WHERE workspace_id = ? ORDER BY updated_at DESC, launch_id ASC",
      workspaceId,
    );
  }

  /** Indexed O(log N) lookup by `status` (stage) using `idx_launch_records_status`. */
  async listByStatus(status: LaunchRecord["stage"]): Promise<LaunchRecord[]> {
    await this.syncDiskToSqlite();
    return this.queryRecordsSql(
      "SELECT * FROM launch_records WHERE status = ? ORDER BY updated_at ASC, launch_id ASC",
      status,
    );
  }

  /** Direct PK lookup by `launch_id` without scanning the directory. */
  async getRecordByLaunchId(launchId: string): Promise<LaunchRecord | null> {
    const journal = await this.read(launchId).catch(() => null);
    if (!journal) return null;
    const row = this.db()
      .prepare("SELECT updated_at FROM launch_records WHERE launch_id = ?")
      .get(launchId) as { updated_at: string } | undefined;
    return toLaunchRecord(journal, row?.updated_at);
  }

  // ---- Ledger Projections & Bulk Mutations -------------------------------------------

  /** Unifies SQLite `launch_records` with `links` (`space_task`) into a sorted ledger with revision hash. */
  async buildUnifiedLedger(
    links: LinkStore,
    resolveStage: (record: LaunchRecord) => LaunchJournalStage,
  ): Promise<{ revision: string; records: LaunchRecord[] }> {
    const [scanned, spaceTaskEdges] = await Promise.all([
      this.scanRecords(),
      links.list({ relation: "space_task" }).catch(() => []),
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

  /** Unbounded ownership inspection for one `workspaceId` across SQLite `launch_records`, `spaces`, and `links`. */
  async inspectWorkspaceOwnership(
    workspaceId: string,
    links: LinkStore,
    spaces: SpacesService,
    resolveStage: (record: LaunchRecord) => LaunchJournalStage,
  ): Promise<WorkspaceOwnershipInfo> {
    const wsId = workspaceId.trim();
    const [matchingRaw, spaceTaskEdges, spacesFile] = await Promise.all([
      this.listByWorkspaceId(wsId),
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
  async loadNotesForWorkspace(workspaceId: string, boards: BoardStore, links: LinkStore): Promise<ChatNote[]> {
    const [records, linkIndex] = await Promise.all([
      this.listByWorkspaceId(workspaceId).catch(() => []),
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

  /** Migrates non-bound launch records from an archived Space to its rebuilt workspace. */
  async migrateWorkspace(fromWorkspaceId: string, toWorkspaceId: string): Promise<number> {
    if (fromWorkspaceId === toWorkspaceId) return 0;
    let moved = 0;
    for (const record of await this.listByWorkspaceId(fromWorkspaceId)) {
      if (record.bound) continue;
      const updated = await this.updateJournal(record.launchId, journal => {
        if (journal.workspaceId !== fromWorkspaceId || journal.bound) return null;
        return { ...journal, workspaceId: toWorkspaceId, spaceId: toWorkspaceId };
      }).catch(() => null);
      if (updated && updated.workspaceId === toWorkspaceId) moved++;
    }
    return moved;
  }

  /** Stamps `archivedAt` on one launch record. */
  async markArchived(launchId: string, archived: boolean): Promise<void> {
    await this.updateJournal(launchId, record => ({ ...record, archivedAt: archived ? new Date().toISOString() : null }));
  }

  /** Updates `archivedAt` on all non-bound launch records matching `workspaceId`. */
  async markArchivedByWorkspaceId(workspaceId: string, archived: boolean): Promise<number> {
    const wsId = workspaceId.trim();
    if (!wsId) return 0;
    const at = archived ? new Date().toISOString() : null;
    let updatedCount = 0;
    for (const record of await this.listByWorkspaceId(wsId)) {
      if (record.bound) continue;
      const alreadyMatches = archived ? Boolean(record.archivedAt) : !record.archivedAt;
      if (alreadyMatches) continue;
      let changed = false;
      await this.updateJournal(record.launchId, journal => {
        if (journal.workspaceId !== wsId || journal.bound) return null;
        const currentMatches = archived ? Boolean(journal.archivedAt) : !journal.archivedAt;
        if (currentMatches) return null;
        changed = true;
        return { ...journal, archivedAt: at };
      }).catch(() => null);
      if (changed) updatedCount++;
    }
    return updatedCount;
  }

  private queryRecordsSql(sql: string, ...params: Array<string | number>): LaunchRecord[] {
    const rows = this.db().prepare(sql).all(...params) as unknown as LaunchRow[];
    const records: LaunchRecord[] = [];
    for (const row of rows) {
      const parsed = this.parseRowToJournal(row);
      if (!parsed) continue;
      records.push(toLaunchRecord(parsed.journal, parsed.updatedAt));
    }
    return records;
  }
}
