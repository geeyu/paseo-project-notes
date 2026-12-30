import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import {
  defaultWorkflow,
  deriveVersionTree,
  designBaselineSchema,
  designVersionIdSchema,
  designVersionNodeSchema,
  designWorkflowFileSchema,
  nextMinorVersion,
  REVISIONS_DIR,
  revisionIdSchema,
  VERSIONS_DIR,
  WORKFLOW_FILE,
  type DesignVersionNode,
  type DesignWorkflowFile,
  type WorkflowTransitionAudit,
} from "../../shared/canvas/design";
import { atomicWriteJson } from "../atomic-io";
import { externalLockFile, withPathLock } from "../path-lock";
import { pluginDataRoot } from "../store";
import { enqueueUnifiedDbWrite, openUnifiedDb, unifiedDbPath, withUnifiedTx } from "../unified-db";
import {
  BASELINES_DIR,
  clearJsonCache,
  copyDesignTree,
  fingerprintCache,
  isInside,
  isSafeRelative,
  workingFiles,
} from "./paths";
import { fingerprintDesignDir } from "./snapshots";

/** Top-level metadata files/dirs excluded from immutable version snapshots and dirty-working-tree comparisons. */
export const VERSION_CONTENT_IGNORE: ReadonlySet<string> = new Set([
  "workflow.json",
  "comments.json",
  "reports.json",
  "reports",
]);

/** Top-level entries preserved intact in the live working directory whenever switching or forking versions. */
const PRESERVED_ON_CHECKOUT: ReadonlySet<string> = new Set([
  BASELINES_DIR,
  REVISIONS_DIR,
  VERSIONS_DIR,
  "workflow.json",
  "comments.json",
  "reports.json",
  "reports",
]);

const BASELINE_VERSION_RE = /^v\d+\.\d+$/;

function newAuditId(): string {
  return `t-${randomBytes(4).toString("hex")}`;
}

function appendAudit(
  history: readonly WorkflowTransitionAudit[] | undefined,
  entry: WorkflowTransitionAudit,
): WorkflowTransitionAudit[] {
  return [...(history ?? []), entry].slice(-40);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const RESERVED_BRANCH_SLUGS = new Set([VERSIONS_DIR, BASELINES_DIR, REVISIONS_DIR, "assets", "reports"]);

function sanitizeBranchSlug(branch: string): string {
  const cleaned = branch
    .trim()
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 36);
  if (!cleaned) return "branch";
  if (RESERVED_BRANCH_SLUGS.has(cleaned)) return `branch-${cleaned}`.slice(0, 36);
  return /^[a-z0-9]/.test(cleaned) ? cleaned : `b-${cleaned.slice(0, 34)}`;
}

/** Generates the next unique, schema-valid version ID on `branch` (`v1`, `v2`, ... on `main`; `<branch>`, `<branch>-2`, ... on forks). */
export function nextVersionId(existingIds: ReadonlySet<string>, branch: string): string {
  const trimmedBranch = branch.trim() || "main";
  if (trimmedBranch.toLowerCase() === "main") {
    let maxN = 0;
    for (const id of existingIds) {
      const m = /^v(\d+)$/.exec(id);
      if (m) {
        const n = Number.parseInt(m[1]!, 10);
        if (Number.isFinite(n) && n > maxN) maxN = n;
      }
    }
    let candidate = `v${maxN + 1}`;
    for (let n = maxN + 2; existingIds.has(candidate); n += 1) {
      candidate = `v${n}`;
    }
    return candidate;
  }

  const stem = sanitizeBranchSlug(trimmedBranch);
  if (!existingIds.has(stem) && designVersionIdSchema.safeParse(stem).success) {
    return stem;
  }
  const numberedRe = new RegExp(`^${escapeRegExp(stem)}-(\\d+)$`);
  let maxN = 1;
  for (const id of existingIds) {
    const m = numberedRe.exec(id);
    if (m) {
      const n = Number.parseInt(m[1]!, 10);
      if (Number.isFinite(n) && n > maxN) maxN = n;
    }
  }
  let n = maxN + 1;
  let candidate = `${stem.slice(0, 42)}-${n}`;
  while (existingIds.has(candidate) || !designVersionIdSchema.safeParse(candidate).success) {
    n += 1;
    candidate = `${stem.slice(0, 42)}-${n}`;
  }
  return candidate;
}

function nextAvailableBaselineVersion(workflow: DesignWorkflowFile): string {
  const used = new Set(workflow.baselines.map(b => b.version));
  let candidate = workflow.activeBaseline
    ? nextMinorVersion(workflow.activeBaseline)
    : (workflow.workingVersion && BASELINE_VERSION_RE.test(workflow.workingVersion) && !/^v0(?:\.|$)/.test(workflow.workingVersion)
      ? workflow.workingVersion
      : "v1.0");
  while (used.has(candidate)) {
    candidate = nextMinorVersion(candidate);
  }
  return candidate;
}

async function readWorkflowSafe(designDir: string, fallbackIso: string): Promise<DesignWorkflowFile> {
  const file = path.join(designDir, WORKFLOW_FILE);
  try {
    const raw = await readFile(file, "utf8");
    const parsed = designWorkflowFileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // Fall back to default workflow when absent or unreadable.
  }
  return defaultWorkflow(fallbackIso);
}

async function writeWorkflowSafe(designDir: string, workflow: DesignWorkflowFile): Promise<DesignWorkflowFile> {
  const checked = designWorkflowFileSchema.parse(workflow);
  const file = path.join(designDir, WORKFLOW_FILE);
  await atomicWriteJson(file, checked);
  clearJsonCache(file);
  return checked;
}

async function mirrorApprovedStateToDb(
  key: string | null | undefined,
  slug: string | undefined,
  updatedAt: string,
  env: Record<string, string | undefined> = process.env,
  upsert = false,
): Promise<void> {
  if (!key || !slug) return;
  const dataRoot = pluginDataRoot(env);
  const dbPath = unifiedDbPath(dataRoot, env);
  if (!upsert && !existsSync(dbPath)) return;
  await enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(dataRoot, env);
    withUnifiedTx(db, () => {
      const id = `${key}/${slug}`;
      if (upsert) {
        db.prepare(
          `INSERT INTO design_records (id, design_key, slug, workflow_state, updated_at)
           VALUES (?, ?, ?, 'approved', ?)
           ON CONFLICT(id) DO UPDATE SET
             workflow_state = 'approved',
             updated_at = excluded.updated_at`,
        ).run(id, key, slug, updatedAt);
      } else {
        db.prepare(
          "UPDATE design_records SET workflow_state = 'approved', updated_at = ? WHERE id = ?",
        ).run(updatedAt, id);
      }
    });
  });
}

async function resolveSafeSubdir(parentDir: string, segment: string): Promise<string | null> {
  const resolvedParent = path.resolve(parentDir);
  const candidate = path.resolve(resolvedParent, segment);
  if (!isInside(resolvedParent, candidate) || candidate === resolvedParent) return null;
  const linfo = await lstat(candidate).catch(() => null);
  if (!linfo || linfo.isSymbolicLink() || !linfo.isDirectory()) return null;
  const [realParent, realTarget] = await Promise.all([
    realpath(resolvedParent).catch(() => null),
    realpath(candidate).catch(() => null),
  ]);
  if (!realParent || !realTarget || !isInside(realParent, realTarget) || realTarget === realParent) return null;
  return realTarget;
}

async function resolveExplicitSnapshotPath(designDir: string, ref: string): Promise<string | null> {
  if (ref.startsWith(`${VERSIONS_DIR}/`)) {
    const id = ref.slice(VERSIONS_DIR.length + 1);
    if (!id || id.includes("/") || !designVersionIdSchema.safeParse(id).success) return null;
    return resolveSafeSubdir(path.join(designDir, VERSIONS_DIR), id);
  }
  if (ref.startsWith(`${BASELINES_DIR}/`)) {
    const ver = ref.slice(BASELINES_DIR.length + 1);
    if (!ver || ver.includes("/") || !BASELINE_VERSION_RE.test(ver)) return null;
    return resolveSafeSubdir(path.join(designDir, BASELINES_DIR), ver);
  }
  if (ref.startsWith(`${REVISIONS_DIR}/`)) {
    const rev = ref.slice(REVISIONS_DIR.length + 1);
    if (!rev || rev.includes("/") || !revisionIdSchema.safeParse(rev).success) return null;
    return resolveSafeSubdir(path.join(designDir, REVISIONS_DIR), rev);
  }
  return null;
}

/**
 * Resolves an immutable snapshot directory for `versionRef`:
 * - `"versions/<id>"`
 * - `"baselines/<vX.Y>"`
 * - `"revisions/<r-...>"`
 * - bare `versionId` looked up via `workflow.versions` (or derived legacy baselines) -> `snapshotRef`
 * - fallback direct checks under `versions/`, `baselines/`, or `revisions/`.
 * Rejects path traversal and symlinks cleanly by returning `null`.
 */
export async function resolveVersionSnapshotDir(designDir: string, versionRef: string): Promise<string | null> {
  const ref = versionRef.trim();
  if (!ref || ref.includes("\\") || ref.includes("..") || ref.includes("\0")) return null;
  const resolvedDesignDir = path.resolve(designDir);
  const dirInfo = await stat(resolvedDesignDir).catch(() => null);
  if (!dirInfo?.isDirectory()) return null;

  if (ref === "working") return resolvedDesignDir;

  if (ref.includes("/")) {
    return resolveExplicitSnapshotPath(resolvedDesignDir, ref);
  }

  // Look up bare versionId in workflow.versions (including derived legacy baselines).
  const workflow = await readWorkflowSafe(resolvedDesignDir, new Date().toISOString());
  const tree = deriveVersionTree(workflow);
  const lower = ref.toLowerCase();
  const node = tree.versions.find(v => v.id === ref || v.id.toLowerCase() === lower);
  if (node) {
    const resolved = await resolveExplicitSnapshotPath(resolvedDesignDir, node.snapshotRef);
    if (resolved) return resolved;
  }

  // Fallback direct directory resolution for unindexed snapshots.
  if (designVersionIdSchema.safeParse(ref).success) {
    const verDir = await resolveSafeSubdir(path.join(resolvedDesignDir, VERSIONS_DIR), ref);
    if (verDir) return verDir;
  }
  if (BASELINE_VERSION_RE.test(ref)) {
    const baseDir = await resolveSafeSubdir(path.join(resolvedDesignDir, BASELINES_DIR), ref);
    if (baseDir) return baseDir;
  }
  if (revisionIdSchema.safeParse(ref).success) {
    const revDir = await resolveSafeSubdir(path.join(resolvedDesignDir, REVISIONS_DIR), ref);
    if (revDir) return revDir;
  }
  return null;
}

/** Computes content fingerprint of live design working files, excluding governance metadata and snapshot dirs. */
export async function fingerprintDesignWorkingTree(designDir: string): Promise<string> {
  const fp = await fingerprintDesignDir(designDir, { excludeTopLevel: VERSION_CONTENT_IGNORE });
  return fp.commit.length >= 7 ? fp.commit : "0000000";
}

async function copyToImmutableSnapshotDir(
  sourceDir: string,
  parentSnapshotRoot: string,
  targetName: string,
): Promise<{ targetDir: string; fingerprint: string; files: string[] }> {
  await mkdir(parentSnapshotRoot, { recursive: true });
  const targetDir = path.join(parentSnapshotRoot, targetName);
  const staging = path.join(parentSnapshotRoot, `.tmp-${targetName}-${randomUUID().slice(0, 6)}`);
  try {
    const copied = await copyDesignTree(sourceDir, staging, {
      exclude: [...VERSION_CONTENT_IGNORE],
    });
    await rm(targetDir, { recursive: true, force: true });
    await rename(staging, targetDir);
    const fingerprint = await fingerprintDesignWorkingTree(targetDir);
    return { targetDir, fingerprint, files: copied.files };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function pruneEmptyDirs(rootDir: string, currentDir: string, isRoot = true): Promise<boolean> {
  const entries = await readdir(currentDir, { withFileTypes: true }).catch(() => []);
  let hasEntries = false;
  for (const entry of entries) {
    if (isRoot && (entry.name.startsWith(".") || PRESERVED_ON_CHECKOUT.has(entry.name))) {
      hasEntries = true;
      continue;
    }
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      const removed = await pruneEmptyDirs(rootDir, full, false);
      if (!removed) hasEntries = true;
    } else {
      hasEntries = true;
    }
  }
  if (!isRoot && !hasEntries) {
    await rmdir(currentDir).catch(() => undefined);
    return true;
  }
  return false;
}

/**
 * Restores an immutable version snapshot into the live design working directory while preserving
 * `workflow.json`, `comments.json`, `reports.json`, `reports/`, `baselines/`, `revisions/`, `versions/`,
 * and dotfiles intact.
 */
async function checkoutSnapshotToWorkingDir(snapshotDir: string, designDir: string): Promise<string[]> {
  const resolvedSnap = path.resolve(snapshotDir);
  const resolvedDir = path.resolve(designDir);
  const snapFiles = (await workingFiles(resolvedSnap)).filter(
    rel => !PRESERVED_ON_CHECKOUT.has(rel.split("/")[0]!),
  );
  for (const rel of snapFiles) {
    if (!isSafeRelative(rel)) {
      throw new Error(`Unsafe snapshot file path: ${rel}`);
    }
  }
  const liveFiles = (await workingFiles(resolvedDir)).filter(
    rel => !PRESERVED_ON_CHECKOUT.has(rel.split("/")[0]!),
  );
  const snapFileSet = new Set(snapFiles);

  // 1. Copy every file from snapshot into live working directory via atomic sibling temp rename.
  for (const rel of snapFiles) {
    const src = path.join(resolvedSnap, ...rel.split("/"));
    const dst = path.join(resolvedDir, ...rel.split("/"));
    await mkdir(path.dirname(dst), { recursive: true });
    const tmp = `${dst}.checkout-${randomUUID().slice(0, 6)}`;
    try {
      await copyFile(src, tmp);
      await rename(tmp, dst);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  // 2. Remove stale working files not present in the target snapshot.
  for (const rel of liveFiles) {
    if (snapFileSet.has(rel)) continue;
    const dst = path.join(resolvedDir, ...rel.split("/"));
    await rm(dst, { force: true }).catch(() => undefined);
  }

  // 3. Remove any emptied non-preserved subdirectories.
  await pruneEmptyDirs(resolvedDir, resolvedDir, true);

  clearJsonCache(path.join(resolvedDir, "design.json"));
  fingerprintCache.delete(resolvedDir);
  return snapFiles;
}

export interface SaveVersionNodeOptions {
  label?: string;
  note?: string;
  approved?: boolean;
  branch?: string;
  createdBy?: "user" | "agent";
  nowIso?: string;
  parentId?: string | null;
  id?: string;
  env?: Record<string, string | undefined>;
  designKey?: string | null;
  slug?: string;
  upsertDbState?: boolean;
}

export interface SaveVersionNodeResult {
  versionNode: DesignVersionNode;
  workflow: DesignWorkflowFile;
}

async function saveVersionNodeUnlocked(
  designDir: string,
  opts: SaveVersionNodeOptions = {},
): Promise<SaveVersionNodeResult> {
  const resolved = path.resolve(designDir);
  const info = await stat(resolved).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`Design directory not found: ${designDir}`);

  const nowIso = opts.nowIso ?? new Date().toISOString();
  const current = await readWorkflowSafe(resolved, nowIso);
  const derived = deriveVersionTree(current);
  const baseVersions: DesignVersionNode[] = current.versions?.length ? [...current.versions] : [...derived.versions];
  const existingIds = new Set(baseVersions.map(v => v.id));

  const parentId = opts.parentId !== undefined
    ? opts.parentId
    : (current.currentVersionId ?? baseVersions.at(-1)?.id ?? null);
  const parentNode = parentId ? baseVersions.find(v => v.id === parentId) : undefined;
  const branch = opts.branch?.trim() || parentNode?.branch || "main";
  const id = opts.id && designVersionIdSchema.safeParse(opts.id).success && !existingIds.has(opts.id)
    ? opts.id
    : nextVersionId(existingIds, branch);
  const label = opts.label?.trim().slice(0, 80) || id;

  const versionsRoot = path.join(resolved, VERSIONS_DIR);
  const copied = await copyToImmutableSnapshotDir(resolved, versionsRoot, id);

  const versionNode = designVersionNodeSchema.parse({
    id,
    label,
    parentId,
    branch,
    snapshotRef: `${VERSIONS_DIR}/${id}`,
    fingerprint: copied.fingerprint,
    approved: opts.approved === true,
    ...(opts.note?.trim() ? { note: opts.note.trim().slice(0, 1000) } : {}),
    createdAt: nowIso,
    createdBy: opts.createdBy ?? "user",
  });

  const nextVersions = [...baseVersions, versionNode];
  let nextWorkflow: DesignWorkflowFile = {
    ...current,
    versions: nextVersions,
    currentVersionId: versionNode.id,
    primaryVersionId: opts.approved === true
      ? versionNode.id
      : (current.primaryVersionId ?? derived.primaryVersionId ?? versionNode.id),
    updatedAt: nowIso,
  };

  if (opts.approved === true) {
    const baselineVer = nextAvailableBaselineVersion(current);
    await copyToImmutableSnapshotDir(resolved, path.join(resolved, BASELINES_DIR), baselineVer);
    const baseline = designBaselineSchema.parse({
      version: baselineVer,
      commit: copied.fingerprint,
      approvedAt: nowIso,
      ...(opts.note?.trim() ? { note: opts.note.trim().slice(0, 1000) } : {}),
      changes: current.pendingChanges,
      syncedAgentIds: [],
    });
    nextWorkflow = {
      ...nextWorkflow,
      state: "approved",
      activeBaseline: baselineVer,
      workingVersion: baselineVer,
      pendingChanges: [],
      baselines: [...current.baselines, baseline],
      lastActor: "user",
      userLockedState: false,
      stateHistory: appendAudit(current.stateHistory, {
        id: newAuditId(),
        from: current.state,
        to: "approved",
        actor: "user",
        reason: opts.note?.trim() || `Approved version ${versionNode.label} (${baselineVer})`,
        at: nowIso,
      }),
    };
  }

  const saved = await writeWorkflowSafe(resolved, nextWorkflow);
  fingerprintCache.set(resolved, { commit: copied.fingerprint, updatedAt: nowIso });
  if (opts.approved === true) {
    await mirrorApprovedStateToDb(opts.designKey, opts.slug, saved.updatedAt, opts.env, opts.upsertDbState === true).catch(() => undefined);
  }
  return { versionNode, workflow: saved };
}

/**
 * Captures the current design working tree into an immutable snapshot under `<designDir>/versions/<id>/`
 * (never pruned by the 20-entry `revisions/` budget) and updates `workflow.json`.
 */
export function saveVersionNode(
  designDir: string,
  opts: SaveVersionNodeOptions = {},
): Promise<SaveVersionNodeResult> {
  const resolved = path.resolve(designDir);
  return withPathLock(externalLockFile(resolved, "workflow", opts.env), () => saveVersionNodeUnlocked(resolved, opts));
}

export interface ForkVersionNodeOptions {
  fromVersionId?: string;
  branch: string;
  label?: string;
  note?: string;
  createdBy?: "user" | "agent";
  nowIso?: string;
  env?: Record<string, string | undefined>;
}

export interface ForkVersionNodeResult {
  versionNode: DesignVersionNode;
  autoSavedVersion: DesignVersionNode | null;
  workflow: DesignWorkflowFile;
}

/**
 * Forks a new branch version node from `fromVersionId` (defaulting to `currentVersionId`; auto-creating `v1`
 * if no versions exist yet), protects any unsaved working edits first, checks out the forked version to the
 * working directory, and updates `workflow.json`.
 */
export function forkVersionNode(
  designDir: string,
  opts: ForkVersionNodeOptions,
): Promise<ForkVersionNodeResult> {
  const resolved = path.resolve(designDir);
  const rawBranch = opts.branch.trim();
  if (!rawBranch) throw new Error("Branch name must be non-empty");
  const branch = RESERVED_BRANCH_SLUGS.has(rawBranch.toLowerCase()) ? `branch-${rawBranch.toLowerCase()}` : rawBranch;

  return withPathLock(externalLockFile(resolved, "workflow", opts.env), async () => {
    const info = await stat(resolved).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`Design directory not found: ${designDir}`);
    const nowIso = opts.nowIso ?? new Date().toISOString();
    let current = await readWorkflowSafe(resolved, nowIso);
    let derived = deriveVersionTree(current);
    let baseVersions: DesignVersionNode[] = current.versions?.length ? [...current.versions] : [...derived.versions];
    let autoSavedVersion: DesignVersionNode | null = null;

    // 1. If the design has no version history yet, establish v1 root first.
    if (baseVersions.length === 0) {
      const rootSaved = await saveVersionNodeUnlocked(resolved, {
        id: "v1",
        label: "v1",
        branch: "main",
        parentId: null,
        note: "Initial root version",
        createdBy: opts.createdBy ?? "user",
        nowIso,
        env: opts.env,
      });
      current = rootSaved.workflow;
      derived = deriveVersionTree(current);
      baseVersions = [...(current.versions ?? [])];
    } else {
      // 2. Protect unsaved edits relative to currentVersionId (or fallback to latest/known nodes) before switching/forking.
      const activeId = current.currentVersionId ?? derived.currentVersionId;
      const currentNode = (activeId ? baseVersions.find(v => v.id === activeId) : undefined) ?? baseVersions.at(-1);
      const liveFp = await fingerprintDesignWorkingTree(resolved);
      const isDirty = currentNode
        ? liveFp !== currentNode.fingerprint
        : !baseVersions.some(v => v.fingerprint === liveFp);
      if (isDirty) {
        const protectedSave = await saveVersionNodeUnlocked(resolved, {
          branch: currentNode?.branch ?? "main",
          note: `Auto-saved before fork (${branch})`,
          createdBy: opts.createdBy ?? "user",
          nowIso,
          env: opts.env,
        });
        autoSavedVersion = protectedSave.versionNode;
        current = protectedSave.workflow;
        derived = deriveVersionTree(current);
        baseVersions = [...(current.versions ?? [])];
      }
    }

    // 3. Locate parent version node and its snapshot directory.
    const fromVersionId = opts.fromVersionId?.trim() || current.currentVersionId || baseVersions.at(-1)!.id;
    const fromNode = baseVersions.find(v => v.id === fromVersionId || v.id.toLowerCase() === fromVersionId.toLowerCase());
    if (!fromNode) {
      throw new Error(`Version not found: ${fromVersionId}`);
    }
    let fromDir = await resolveVersionSnapshotDir(resolved, fromNode.snapshotRef);
    if (!fromDir && fromNode.id === current.currentVersionId) {
      fromDir = resolved;
    }
    if (!fromDir) {
      throw new Error(`Snapshot directory missing for version: ${fromNode.id}`);
    }

    // 4. Create immutable snapshot for the forked node under versions/<newId>/ and check it out.
    const existingIds = new Set(baseVersions.map(v => v.id));
    const newId = nextVersionId(existingIds, branch);
    const label = opts.label?.trim().slice(0, 80) || newId;
    const copied = await copyToImmutableSnapshotDir(fromDir, path.join(resolved, VERSIONS_DIR), newId);
    await checkoutSnapshotToWorkingDir(copied.targetDir, resolved);

    const versionNode = designVersionNodeSchema.parse({
      id: newId,
      label,
      parentId: fromNode.id,
      branch,
      snapshotRef: `${VERSIONS_DIR}/${newId}`,
      fingerprint: copied.fingerprint,
      approved: false,
      ...(opts.note?.trim() ? { note: opts.note.trim().slice(0, 1000) } : {}),
      createdAt: nowIso,
      createdBy: opts.createdBy ?? "user",
    });

    const nextWorkflow = await writeWorkflowSafe(resolved, {
      ...current,
      state: current.state === "approved" ? "drafting" : current.state,
      versions: [...baseVersions, versionNode],
      currentVersionId: versionNode.id,
      primaryVersionId: current.primaryVersionId ?? derived.primaryVersionId ?? baseVersions[0]?.id ?? versionNode.id,
      updatedAt: nowIso,
    });
    fingerprintCache.set(resolved, { commit: copied.fingerprint, updatedAt: nowIso });
    return { versionNode, autoSavedVersion, workflow: nextWorkflow };
  });
}

export interface SwitchVersionNodeOptions {
  createdBy?: "user" | "agent";
  nowIso?: string;
  env?: Record<string, string | undefined>;
}

export interface SwitchVersionNodeResult {
  activeVersion: DesignVersionNode;
  autoSavedVersion: DesignVersionNode | null;
  workflow: DesignWorkflowFile;
}

/**
 * Checks out any version node in the version tree into the live working directory.
 * Automatically saves a protection version node first if the working tree differs from `currentVersionId`.
 */
export function switchVersionNode(
  designDir: string,
  versionId: string,
  opts: SwitchVersionNodeOptions = {},
): Promise<SwitchVersionNodeResult> {
  const resolved = path.resolve(designDir);
  const targetId = versionId.trim();
  if (!targetId) throw new Error("versionId is required");

  return withPathLock(externalLockFile(resolved, "workflow", opts.env), async () => {
    const info = await stat(resolved).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`Design directory not found: ${designDir}`);
    const nowIso = opts.nowIso ?? new Date().toISOString();
    let current = await readWorkflowSafe(resolved, nowIso);
    let derived = deriveVersionTree(current);
    let baseVersions: DesignVersionNode[] = current.versions?.length ? [...current.versions] : [...derived.versions];

    const targetNode = baseVersions.find(v => v.id === targetId || v.id.toLowerCase() === targetId.toLowerCase());
    if (!targetNode) throw new Error(`Version not found: ${targetId}`);
    const targetDir = await resolveVersionSnapshotDir(resolved, targetNode.snapshotRef);
    if (!targetDir) throw new Error(`Snapshot directory missing for version: ${targetNode.id}`);

    const activeId = current.currentVersionId ?? derived.currentVersionId;
    const currentNode = (activeId ? baseVersions.find(v => v.id === activeId) : undefined) ?? baseVersions.at(-1);
    const liveFp = await fingerprintDesignWorkingTree(resolved);

    // Already on target version with clean working tree -> idempotent return.
    if (currentNode && currentNode.id === targetNode.id && liveFp === currentNode.fingerprint) {
      if (!current.versions?.length && baseVersions.length > 0) {
        current = await writeWorkflowSafe(resolved, {
          ...current,
          versions: baseVersions,
          currentVersionId: targetNode.id,
          primaryVersionId: current.primaryVersionId ?? derived.primaryVersionId ?? targetNode.id,
          updatedAt: nowIso,
        });
      }
      return { activeVersion: targetNode, autoSavedVersion: null, workflow: current };
    }

    // Protect unsaved working edits before replacing working directory files (including stale currentVersionId).
    let autoSavedVersion: DesignVersionNode | null = null;
    const isDirty = currentNode
      ? liveFp !== currentNode.fingerprint
      : !baseVersions.some(v => v.fingerprint === liveFp);
    if (isDirty) {
      const saved = await saveVersionNodeUnlocked(resolved, {
        branch: currentNode?.branch ?? "main",
        note: `Auto-saved before switching to ${targetNode.label}`,
        createdBy: opts.createdBy ?? "user",
        nowIso,
        env: opts.env,
      });
      autoSavedVersion = saved.versionNode;
      current = saved.workflow;
      derived = deriveVersionTree(current);
      baseVersions = [...(current.versions ?? [])];
    }

    await checkoutSnapshotToWorkingDir(targetDir, resolved);
    const nextWorkflow = await writeWorkflowSafe(resolved, {
      ...current,
      state: current.state === "approved" && !targetNode.approved ? "drafting" : current.state,
      versions: baseVersions,
      currentVersionId: targetNode.id,
      primaryVersionId: current.primaryVersionId ?? derived.primaryVersionId ?? targetNode.id,
      updatedAt: nowIso,
    });
    fingerprintCache.set(resolved, { commit: targetNode.fingerprint, updatedAt: nowIso });
    return { activeVersion: targetNode, autoSavedVersion, workflow: nextWorkflow };
  });
}

/** Designates an existing version node as the design's canonical primary version. */
export function setPrimaryVersionNode(
  designDir: string,
  versionId: string,
  opts: { nowIso?: string; env?: Record<string, string | undefined> } = {},
): Promise<{ primaryVersionId: string; workflow: DesignWorkflowFile }> {
  const resolved = path.resolve(designDir);
  const targetId = versionId.trim();
  if (!targetId) throw new Error("versionId is required");

  return withPathLock(externalLockFile(resolved, "workflow", opts.env), async () => {
    const info = await stat(resolved).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`Design directory not found: ${designDir}`);
    const nowIso = opts.nowIso ?? new Date().toISOString();
    const current = await readWorkflowSafe(resolved, nowIso);
    const derived = deriveVersionTree(current);
    const baseVersions: DesignVersionNode[] = current.versions?.length ? [...current.versions] : [...derived.versions];
    const targetNode = baseVersions.find(v => v.id === targetId || v.id.toLowerCase() === targetId.toLowerCase());
    if (!targetNode) throw new Error(`Version not found: ${targetId}`);

    const nextWorkflow = await writeWorkflowSafe(resolved, {
      ...current,
      versions: baseVersions,
      currentVersionId: current.currentVersionId ?? derived.currentVersionId ?? targetNode.id,
      primaryVersionId: targetNode.id,
      updatedAt: nowIso,
    });
    return { primaryVersionId: targetNode.id, workflow: nextWorkflow };
  });
}

/**
 * Unlocked helper invoked inside `approveDesign` (which already holds the per-design workflow lock)
 * to materialize an immutable `approved: true` version tree node in lockstep with the baseline.
 */
export async function buildApprovedVersionForBaselineUnlocked(
  designDir: string,
  currentWorkflow: DesignWorkflowFile,
  opts: { baselineVersion: string; commit: string; note?: string; nowIso: string },
): Promise<{
  versionNode: DesignVersionNode;
  versions: DesignVersionNode[];
  currentVersionId: string;
  primaryVersionId: string;
}> {
  const resolved = path.resolve(designDir);
  const derived = deriveVersionTree(currentWorkflow);
  const baseVersions: DesignVersionNode[] = currentWorkflow.versions?.length
    ? [...currentWorkflow.versions]
    : [...derived.versions];
  const existingIds = new Set(baseVersions.map(v => v.id));
  const parentId = currentWorkflow.currentVersionId ?? baseVersions.at(-1)?.id ?? null;
  const parentNode = parentId ? baseVersions.find(v => v.id === parentId) : undefined;
  const branch = parentNode?.branch ?? "main";
  const id = nextVersionId(existingIds, branch);
  const copied = await copyToImmutableSnapshotDir(resolved, path.join(resolved, VERSIONS_DIR), id);
  const fingerprint = copied.fingerprint.length >= 7 ? copied.fingerprint : opts.commit;

  const versionNode = designVersionNodeSchema.parse({
    id,
    label: opts.baselineVersion,
    parentId,
    branch,
    snapshotRef: `${VERSIONS_DIR}/${id}`,
    fingerprint,
    approved: true,
    ...(opts.note?.trim() ? { note: opts.note.trim().slice(0, 1000) } : {}),
    createdAt: opts.nowIso,
    createdBy: "user",
  });

  return {
    versionNode,
    versions: [...baseVersions, versionNode],
    currentVersionId: versionNode.id,
    primaryVersionId: versionNode.id,
  };
}
