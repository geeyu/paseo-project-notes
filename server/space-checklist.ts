import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile, rename } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import {
  computeChecklistStats,
  emptySpaceChecklist,
  spaceChecklistFileSchema,
  spaceChecklistMutationOpSchema,
  type ChecklistItem,
  type SpaceChecklistFile,
  type SpaceChecklistMutationOp,
  type SpaceChecklistStats,
} from "../shared/space-checklist-schema";
import { INBOX_PROJECT_ID } from "../shared/schema";
import { atomicWriteJson } from "./atomic-io";
import { withFileLock } from "./file-lock";
import type { LinkStore } from "./links";
import type { WorkspaceStateBus } from "./state-bus";
import { pluginDataRoot, type BoardStore } from "./store";

const MAX_CHECKLIST_ITEMS = 60;
const MAX_SUGGESTED_ITEMS = 6;
const SAFE_CHECKLIST_FILE_RE = /^[a-z0-9_-]+\.json$/;

export interface SpaceChecklistStoreOptions {
  dir?: string;
  env?: Record<string, string | undefined>;
  boards?: BoardStore;
  links?: LinkStore;
  stateBus?: WorkspaceStateBus;
}

export interface MutateChecklistInput {
  workspaceId: string;
  expectedRevision?: number;
  op: SpaceChecklistMutationOp;
  resolveProjectId?: (
    workspaceId: string,
    poolId?: string | null,
  ) => Promise<{ projectId: string; poolId: string | null; repoId?: string | null }>;
}

export interface MutateChecklistResult {
  file: SpaceChecklistFile;
  stats: SpaceChecklistStats;
  promotedTaskId?: string | null;
  promotedProjectId?: string | null;
}

export interface ReconcilerChecklistUpsertInput {
  workspaceId: string;
  turnId?: string;
  headCommit?: string;
  summaryText?: string;
  completedMatches?: string[];
  suggestedTexts?: string[];
  /** Auto-populated live checklist items (source="reconciler", locked=false; auto-cleaned on archive). */
  autoItems?: Array<{ text: string; done?: boolean }>;
}

/**
 * Maps an arbitrary workspaceId into a strictly safe `[a-z0-9_-].json` file name
 * (safe slug + short sha256) so path traversal is impossible and distinct IDs never collide.
 */
export function safeWorkspaceFileName(workspaceId: string): string {
  const trimmed = workspaceId.trim();
  if (!trimmed) throw new Error("workspaceId must be non-empty");
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+|[_-]+$/g, "")
    .slice(0, 40) || "ws";
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
  const fileName = `${slug}-${hash}.json`;
  if (!SAFE_CHECKLIST_FILE_RE.test(fileName)) {
    throw new Error(`Invalid checklist file name generated for workspaceId: ${fileName}`);
  }
  return fileName;
}

function normalizeChecklistText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function matchesCompletedText(itemText: string, normalizedMatches: readonly string[]): boolean {
  const normItem = normalizeChecklistText(itemText);
  if (!normItem) return false;
  for (const needle of normalizedMatches) {
    if (!needle) continue;
    if (normItem === needle) return true;
    const shorter = Math.min(normItem.length, needle.length);
    if (shorter >= 4 && (normItem.includes(needle) || needle.includes(normItem))) return true;
  }
  return false;
}

function evictOldestUnlockedDone(items: ChecklistItem[]): boolean {
  let candidateIdx = -1;
  let candidateStamp = "";
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (!item.done || item.locked) continue;
    const stamp = item.updatedAt || item.createdAt;
    if (candidateIdx < 0 || stamp < candidateStamp) {
      candidateIdx = i;
      candidateStamp = stamp;
    }
  }
  if (candidateIdx < 0) return false;
  items.splice(candidateIdx, 1);
  return true;
}

/**
 * Persistent per-Space live checklist storage (`<pluginDataRoot>/checklists/<safe>.json`).
 * Serializes writes per workspaceId and writes atomically under a cross-process file lock.
 */
export class SpaceChecklistStore {
  readonly dir: string;
  private readonly boards?: BoardStore;
  private readonly links?: LinkStore;
  private readonly stateBus?: WorkspaceStateBus;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(options: SpaceChecklistStoreOptions = {}) {
    this.dir = path.resolve(options.dir ?? path.join(pluginDataRoot(options.env), "checklists"));
    this.boards = options.boards;
    this.links = options.links;
    this.stateBus = options.stateBus;
  }

  /** Resolves and verifies that the target JSON file stays strictly inside `this.dir`. */
  filePathFor(workspaceId: string): string {
    const fileName = safeWorkspaceFileName(workspaceId);
    const full = path.resolve(this.dir, fileName);
    const rel = path.relative(this.dir, full);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw new Error(`Checklist path escaped storage root: ${fileName}`);
    }
    return full;
  }

  private lockPathFor(filePath: string): string {
    return `${filePath}.lock`;
  }

  private enqueue<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    const key = workspaceId.trim();
    if (!key) return Promise.reject(new Error("workspaceId must be non-empty"));
    const prev = this.queues.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.then(() => undefined, () => undefined);
    this.queues.set(key, tail);
    return run.finally(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
  }

  private async readUnlocked(filePath: string, workspaceId: string): Promise<SpaceChecklistFile> {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptySpaceChecklist(workspaceId);
      throw error;
    }
    try {
      return spaceChecklistFileSchema.parse(JSON.parse(raw));
    } catch {
      return emptySpaceChecklist(workspaceId);
    }
  }

  private async readLocked(filePath: string, workspaceId: string): Promise<SpaceChecklistFile> {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptySpaceChecklist(workspaceId);
      throw error;
    }
    try {
      return spaceChecklistFileSchema.parse(JSON.parse(raw));
    } catch {
      await rename(filePath, `${filePath}.broken-${Date.now()}-${randomUUID().slice(0, 8)}`).catch(() => undefined);
      return emptySpaceChecklist(workspaceId);
    }
  }

  async read(workspaceId: string): Promise<SpaceChecklistFile> {
    const wsId = workspaceId.trim();
    if (!wsId) throw new Error("workspaceId must be non-empty");
    await this.queues.get(wsId)?.catch(() => undefined);
    return this.readUnlocked(this.filePathFor(wsId), wsId);
  }

  async readAll(): Promise<SpaceChecklistFile[]> {
    let entries;
    try {
      entries = await readdir(this.dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const names = entries
      .filter(entry => entry.isFile() && SAFE_CHECKLIST_FILE_RE.test(entry.name))
      .map(entry => entry.name)
      .sort();
    const limit = pLimit(12);
    const loaded = await Promise.all(
      names.map(name =>
        limit(async (): Promise<SpaceChecklistFile | null> => {
          try {
            const raw = await readFile(path.join(this.dir, name), "utf8");
            const parsed = spaceChecklistFileSchema.safeParse(JSON.parse(raw));
            return parsed.success ? parsed.data : null;
          } catch {
            return null;
          }
        }),
      ),
    );
    return loaded
      .filter((item): item is SpaceChecklistFile => item !== null)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async mutate(input: MutateChecklistInput): Promise<MutateChecklistResult> {
    const wsId = input.workspaceId.trim();
    if (!wsId) throw new Error("workspaceId must be non-empty");
    const op = spaceChecklistMutationOpSchema.parse(input.op);
    const filePath = this.filePathFor(wsId);

    return this.enqueue(wsId, () =>
      withFileLock(this.lockPathFor(filePath), async owned => {
        const current = await this.readLocked(filePath, wsId);
        if (input.expectedRevision !== undefined && current.revision !== input.expectedRevision) {
          throw new Error(`Checklist revision mismatch: expected ${input.expectedRevision}, actual ${current.revision}`);
        }
        const nowIso = new Date().toISOString();
        let changed = false;
        let boardChanged = false;
        let promotedTaskId: string | null | undefined;
        let promotedProjectId: string | null | undefined;

        switch (op.type) {
          case "add": {
            const source = op.source ?? "user";
            const kind = op.kind ?? "item";
            const locked = source === "user";
            if (current.items.length >= MAX_CHECKLIST_ITEMS && !evictOldestUnlockedDone(current.items)) {
              throw new Error(`Checklist limit (${MAX_CHECKLIST_ITEMS}) reached; clear completed items before adding more.`);
            }
            const item: ChecklistItem = {
              id: `chk_${randomUUID().slice(0, 12)}`,
              text: op.text.trim(),
              done: false,
              locked,
              source,
              kind,
              promotedTaskId: null,
              createdAt: nowIso,
              updatedAt: nowIso,
              lastTurnId: null,
            };
            current.items.push(item);
            changed = true;
            break;
          }
          case "toggle": {
            const item = current.items.find(entry => entry.id === op.id);
            if (!item) throw new Error(`Checklist item not found: ${op.id}`);
            item.done = op.done !== undefined ? op.done : !item.done;
            item.locked = true;
            item.updatedAt = nowIso;
            changed = true;
            break;
          }
          case "edit": {
            const item = current.items.find(entry => entry.id === op.id);
            if (!item) throw new Error(`Checklist item not found: ${op.id}`);
            item.text = op.text.trim();
            item.locked = true;
            item.updatedAt = nowIso;
            changed = true;
            break;
          }
          case "remove": {
            const index = current.items.findIndex(entry => entry.id === op.id);
            if (index >= 0) {
              current.items.splice(index, 1);
              changed = true;
            }
            break;
          }
          case "accept": {
            const item = current.items.find(entry => entry.id === op.id);
            if (!item) throw new Error(`Checklist item not found: ${op.id}`);
            item.kind = "item";
            item.locked = true;
            item.updatedAt = nowIso;
            changed = true;
            break;
          }
          case "dismiss": {
            const index = current.items.findIndex(entry => entry.id === op.id);
            if (index >= 0) {
              const target = current.items[index]!;
              if (target.kind !== "suggested") {
                throw new Error(`Only suggested checklist items can be dismissed: ${op.id}`);
              }
              current.items.splice(index, 1);
              changed = true;
            }
            break;
          }
          case "clear_done": {
            const before = current.items.length;
            current.items = current.items.filter(entry => !entry.done);
            changed = current.items.length !== before;
            break;
          }
          case "promote_task": {
            const item = current.items.find(entry => entry.id === op.id);
            if (!item) throw new Error(`Checklist item not found: ${op.id}`);
            if (item.promotedTaskId) {
              promotedTaskId = item.promotedTaskId;
              const existing = this.boards ? await this.boards.getItem(item.promotedTaskId).catch(() => null) : null;
              promotedProjectId = existing?.projectId ?? null;
              break;
            }
            if (!this.boards) {
              throw new Error("BoardStore is required to promote checklist items into board tasks");
            }
            const resolved = input.resolveProjectId
              ? await input.resolveProjectId(wsId, op.poolId)
              : {
                  projectId: INBOX_PROJECT_ID,
                  poolId: op.poolId !== undefined ? op.poolId : (await this.links?.spaceProjectOf(wsId).catch(() => null)) ?? null,
                  repoId: null,
                };
            const trimmedText = item.text.trim();
            const title = trimmedText.slice(0, 160);
            const body = trimmedText.length > 160 ? trimmedText : "";
            const created = await this.boards.write({
              projectId: resolved.projectId,
              requestId: `checklist-promote-${randomUUID()}`,
              operation: {
                type: "create",
                fields: {
                  kind: "task",
                  title,
                  body,
                  status: "todo",
                  priority: "normal",
                  pinned: false,
                  poolId: resolved.poolId ?? null,
                  ...(resolved.repoId ? { repoId: resolved.repoId } : {}),
                  workType: "requirement",
                  origin: "user",
                  lastActor: "user",
                },
              },
            });
            item.promotedTaskId = created.itemId;
            if (item.kind === "suggested") item.kind = "item";
            item.locked = true;
            item.updatedAt = nowIso;
            if (this.links) {
              await this.links.link({
                relation: "space_task",
                fromType: "space",
                fromId: wsId,
                toType: "task",
                toId: created.itemId,
              });
            }
            promotedTaskId = created.itemId;
            promotedProjectId = resolved.projectId;
            changed = true;
            boardChanged = true;
            break;
          }
        }

        let persisted = current;
        if (changed) {
          current.revision += 1;
          current.updatedAt = nowIso;
          persisted = spaceChecklistFileSchema.parse(current);
          await atomicWriteJson(filePath, persisted, { beforeRename: owned, mode: 0o600, dirMode: 0o700 });
          if (boardChanged) this.stateBus?.emit([wsId, "*"], "board");
          this.stateBus?.emit([wsId, "*"], "checklist");
        }
        return {
          file: persisted,
          stats: computeChecklistStats(persisted),
          ...(promotedTaskId !== undefined ? { promotedTaskId } : {}),
          ...(promotedProjectId !== undefined ? { promotedProjectId } : {}),
        };
      }),
    );
  }

  async upsertFromReconciler(
    input: ReconcilerChecklistUpsertInput,
  ): Promise<{ file: SpaceChecklistFile; stats: SpaceChecklistStats; changed: boolean }> {
    const wsId = input.workspaceId.trim();
    if (!wsId) throw new Error("workspaceId must be non-empty");
    const filePath = this.filePathFor(wsId);

    return this.enqueue(wsId, () =>
      withFileLock(this.lockPathFor(filePath), async owned => {
        const current = await this.readLocked(filePath, wsId);
        const nowIso = new Date().toISOString();
        let changed = false;

        // 1. Auto-complete only unlocked, open, non-suggested items that match objective completion evidence.
        const normalizedMatches = (input.completedMatches ?? [])
          .map(normalizeChecklistText)
          .filter(Boolean);
        if (normalizedMatches.length > 0) {
          for (const item of current.items) {
            if (item.locked || item.done || item.kind === "suggested") continue;
            if (matchesCompletedText(item.text, normalizedMatches)) {
              item.done = true;
              item.updatedAt = nowIso;
              if (input.turnId) item.lastTurnId = input.turnId;
              changed = true;
            }
          }
        }

        // 2. Append deduplicated live AI items (source="reconciler", locked=false) when explicitly summarized.
        const existingNormTexts = new Set(current.items.map(item => normalizeChecklistText(item.text)));
        let autoItemCount = current.items.filter(item => item.kind === "item" && !item.locked && item.source === "reconciler").length;
        const MAX_AUTO_ITEMS = 12;
        for (const rawEntry of input.autoItems ?? []) {
          if (autoItemCount >= MAX_AUTO_ITEMS) break;
          const clean = rawEntry.text.trim().slice(0, 300);
          if (!clean) continue;
          const norm = normalizeChecklistText(clean);
          if (!norm || existingNormTexts.has(norm)) continue;
          if (current.items.length >= MAX_CHECKLIST_ITEMS && !evictOldestUnlockedDone(current.items)) {
            break;
          }
          current.items.push({
            id: `ai_${randomUUID().slice(0, 12)}`,
            text: clean,
            done: Boolean(rawEntry.done),
            locked: false,
            source: "reconciler",
            kind: "item",
            promotedTaskId: null,
            createdAt: nowIso,
            updatedAt: nowIso,
            lastTurnId: input.turnId ?? null,
          });
          existingNormTexts.add(norm);
          autoItemCount += 1;
          changed = true;
        }

        // 3. Append deduplicated reconciler suggestions up to MAX_SUGGESTED_ITEMS (never touching locked items).
        let suggestedCount = current.items.filter(item => item.kind === "suggested").length;
        for (const rawText of input.suggestedTexts ?? []) {
          if (suggestedCount >= MAX_SUGGESTED_ITEMS) break;
          const clean = rawText.trim().slice(0, 300);
          if (!clean) continue;
          const norm = normalizeChecklistText(clean);
          if (!norm || existingNormTexts.has(norm)) continue;
          if (current.items.length >= MAX_CHECKLIST_ITEMS && !evictOldestUnlockedDone(current.items)) {
            break;
          }
          current.items.push({
            id: `sug_${randomUUID().slice(0, 12)}`,
            text: clean,
            done: false,
            locked: false,
            source: "reconciler",
            kind: "suggested",
            promotedTaskId: null,
            createdAt: nowIso,
            updatedAt: nowIso,
            lastTurnId: input.turnId ?? null,
          });
          existingNormTexts.add(norm);
          suggestedCount += 1;
          changed = true;
        }

        // 3. Update summary digest when a non-empty summaryText is provided.
        const cleanSummary = input.summaryText?.trim().slice(0, 400);
        if (cleanSummary) {
          const prev = current.summaryDigest;
          const sameDigest = Boolean(
            prev
            && prev.text === cleanSummary
            && (prev.turnId ?? undefined) === (input.turnId ?? undefined)
            && (prev.headCommit ?? undefined) === (input.headCommit ?? undefined),
          );
          if (!sameDigest) {
            current.summaryDigest = {
              text: cleanSummary,
              ...(input.turnId ? { turnId: input.turnId } : {}),
              ...(input.headCommit ? { headCommit: input.headCommit } : {}),
              at: nowIso,
            };
            changed = true;
          }
        }

        let persisted = current;
        if (changed) {
          current.revision += 1;
          current.updatedAt = nowIso;
          persisted = spaceChecklistFileSchema.parse(current);
          await atomicWriteJson(filePath, persisted, { beforeRename: owned, mode: 0o600, dirMode: 0o700 });
          this.stateBus?.emit([wsId, "*"], "checklist");
        }
        return { file: persisted, stats: computeChecklistStats(persisted), changed };
      }),
    );
  }

  async archiveCleanup(workspaceId: string): Promise<{ file: SpaceChecklistFile; removedAutoCount: number }> {
    const wsId = workspaceId.trim();
    if (!wsId) throw new Error("workspaceId must be non-empty");
    const filePath = this.filePathFor(wsId);

    return this.enqueue(wsId, () =>
      withFileLock(this.lockPathFor(filePath), async owned => {
        const current = await this.readLocked(filePath, wsId);
        const nowIso = new Date().toISOString();
        const before = current.items.length;
        // Remove only unlocked auto/suggested items; preserve all human-authored or human-locked items.
        current.items = current.items.filter(item => item.locked || item.source === "user");
        const removedAutoCount = before - current.items.length;
        current.archivedAt = nowIso;
        current.revision += 1;
        current.updatedAt = nowIso;
        const persisted = spaceChecklistFileSchema.parse(current);
        await atomicWriteJson(filePath, persisted, { beforeRename: owned, mode: 0o600, dirMode: 0o700 });
        this.stateBus?.emit([wsId, "*"], "checklist");
        return { file: persisted, removedAutoCount };
      }),
    );
  }

  async syncWorkspaceMetadata(
    paseo: unknown,
    workspaceId: string,
    patch: Partial<Record<string, unknown>>,
  ): Promise<void> {
    const wsId = workspaceId.trim();
    if (!wsId || !paseo || typeof paseo !== "object") return;
    try {
      const workspaces = (paseo as { workspaces?: { ref?: (id: string) => unknown } }).workspaces;
      if (!workspaces || typeof workspaces.ref !== "function") return;
      const handle = workspaces.ref(wsId) as { setMetadata?: (data: Record<string, unknown>) => unknown } | null | undefined;
      if (!handle || typeof handle.setMetadata !== "function") return;
      await handle.setMetadata(patch as Record<string, unknown>);
    } catch {
      /* Swallow unsupported entityMetadata or transient host errors so core writes never fail. */
    }
  }
}
