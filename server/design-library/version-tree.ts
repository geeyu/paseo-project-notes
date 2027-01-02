import { randomBytes, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { LRUCache } from "lru-cache";
import pLimit from "p-limit";
import {
  defaultWorkflow,
  deriveVersionTree,
  designBaselineSchema,
  designVersionIdSchema,
  designVersionNodeSchema,
  designWorkflowFileSchema,
  MANIFEST_FILE,
  manifestSchema,
  nextMinorVersion,
  REVISIONS_DIR,
  revisionIdSchema,
  VERSIONS_DIR,
  WORKFLOW_FILE,
  type DesignLifecycleState,
  type DesignVersionNode,
  type DesignWorkflowFile,
  type WorkflowTransitionAudit,
} from "../../shared/canvas/design";
import { atomicWriteJson } from "../atomic-io";
import { externalLockFile, withPathLock } from "../path-lock";
import {
  BASELINES_DIR,
  clearJsonCache,
  copyDesignTree,
  fingerprintCache,
  isInside,
  isSafeRelative,
  resolveSafeSubdir,
  workingFiles,
} from "./paths";
export { resolveSafeSubdir };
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
export const MAX_VERSION_NODES = 200;

function workflowRuleError(code: string, message: string): Error & { code: string } {
  const err = new Error(`${code}: ${message}`) as Error & { code: string };
  err.code = code;
  return err;
}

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

const RESERVED_BRANCH_SLUGS = new Set([VERSIONS_DIR, BASELINES_DIR, REVISIONS_DIR, "assets", "reports", "working"]);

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
    // Fall back to default workflow when absent or unreadable (read-only queries only).
  }
  return defaultWorkflow(fallbackIso);
}

/**
 * Strictly reads `workflow.json` for write paths: only `ENOENT` falls back to `defaultWorkflow(fallbackIso)`.
 * Malformed JSON or schema corruption throws `WORKFLOW_CORRUPT:` so write paths never silently wipe history.
 */
export async function readWorkflowStrict(designDir: string, fallbackIso: string): Promise<DesignWorkflowFile> {
  const file = path.join(designDir, WORKFLOW_FILE);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return defaultWorkflow(fallbackIso);
    }
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw workflowRuleError(
      "WORKFLOW_CORRUPT",
      `${path.basename(designDir)}/${WORKFLOW_FILE} is not valid JSON: ${detail}`,
    );
  }
  const parsed = designWorkflowFileSchema.safeParse(json);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => (issue.path.length ? `${issue.path.map(String).join(".")}: ${issue.message}` : issue.message))
      .join("; ");
    throw workflowRuleError(
      "WORKFLOW_CORRUPT",
      `${path.basename(designDir)}/${WORKFLOW_FILE} failed schema validation: ${detail}`,
    );
  }
  return parsed.data;
}

async function writeWorkflowSafe(designDir: string, workflow: DesignWorkflowFile): Promise<DesignWorkflowFile> {
  const checked = designWorkflowFileSchema.parse(workflow);
  const file = path.join(designDir, WORKFLOW_FILE);
  await atomicWriteJson(file, checked);
  clearJsonCache(file);
  return checked;
}

async function resolveExplicitSnapshotPath(designDir: string, ref: string): Promise<string | null> {
  if (ref.startsWith(`${VERSIONS_DIR}/`)) {
    const id = ref.slice(VERSIONS_DIR.length + 1);
    if (!id || id.includes("/") || !designVersionIdSchema.safeParse(id).success) return null;
    return resolveSafeSubdir(designDir, VERSIONS_DIR, id);
  }
  if (ref.startsWith(`${BASELINES_DIR}/`)) {
    const ver = ref.slice(BASELINES_DIR.length + 1);
    if (!ver || ver.includes("/") || !BASELINE_VERSION_RE.test(ver)) return null;
    return resolveSafeSubdir(designDir, BASELINES_DIR, ver);
  }
  if (ref.startsWith(`${REVISIONS_DIR}/`)) {
    const rev = ref.slice(REVISIONS_DIR.length + 1);
    if (!rev || rev.includes("/") || !revisionIdSchema.safeParse(rev).success) return null;
    return resolveSafeSubdir(designDir, REVISIONS_DIR, rev);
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

  // Look up bare versionId or baseline version in workflow.versions (including derived legacy baselines).
  const workflow = await readWorkflowSafe(resolvedDesignDir, new Date().toISOString());
  const tree = deriveVersionTree(workflow);
  const lower = ref.toLowerCase();
  const byId = tree.versions.find(v => v.id === ref || v.id.toLowerCase() === lower);
  if (byId) {
    const resolved = await resolveExplicitSnapshotPath(resolvedDesignDir, byId.snapshotRef);
    if (resolved) return resolved;
  }
  const byLabel =
    [...tree.versions].reverse().find(v => v.approved && (v.label === ref || v.label.toLowerCase() === lower))
    ?? [...tree.versions].reverse().find(v => v.label === ref || v.label.toLowerCase() === lower);
  if (byLabel) {
    const resolved = await resolveExplicitSnapshotPath(resolvedDesignDir, byLabel.snapshotRef);
    if (resolved) return resolved;
  }
  if (BASELINE_VERSION_RE.test(ref)) {
    const baseline = workflow.baselines.find(b => b.version === ref);
    if (baseline) {
      const byBaseline = [...tree.versions]
        .reverse()
        .find(v => v.approved && (v.label === baseline.version || v.fingerprint === baseline.commit));
      if (byBaseline) {
        const resolved = await resolveExplicitSnapshotPath(resolvedDesignDir, byBaseline.snapshotRef);
        if (resolved) return resolved;
      }
    }
  }

  // Fallback direct directory resolution for unindexed snapshots.
  if (designVersionIdSchema.safeParse(ref).success) {
    const verDir = await resolveSafeSubdir(resolvedDesignDir, VERSIONS_DIR, ref);
    if (verDir) return verDir;
  }
  if (BASELINE_VERSION_RE.test(ref)) {
    const baseDir = await resolveSafeSubdir(resolvedDesignDir, BASELINES_DIR, ref);
    if (baseDir) return baseDir;
  }
  if (revisionIdSchema.safeParse(ref).success) {
    const revDir = await resolveSafeSubdir(resolvedDesignDir, REVISIONS_DIR, ref);
    if (revDir) return revDir;
  }
  return null;
}

const workingTreeFpCache = new LRUCache<string, { signature: string; fingerprint: string }>({ max: 256 });

/** Computes content fingerprint of live design working files, excluding governance metadata and snapshot dirs. */
export async function fingerprintDesignWorkingTree(designDir: string): Promise<string> {
  const fp = await fingerprintDesignDir(designDir, { excludeTopLevel: VERSION_CONTENT_IGNORE });
  return fp.commit.length >= 7 ? fp.commit : "0000000";
}

async function workingTreeStatSignature(resolvedDir: string): Promise<string | null> {
  const files = (await workingFiles(resolvedDir)).filter((relative) => {
    const top = relative.split("/")[0]!;
    return top !== VERSIONS_DIR && !VERSION_CONTENT_IGNORE.has(top);
  });
  files.sort();
  const limit = pLimit(16);
  const entries = await Promise.all(
    files.map((relative) =>
      limit(async () => {
        const full = path.join(resolvedDir, ...relative.split("/"));
        const info = await stat(full, { bigint: true }).catch(() => null);
        if (!info?.isFile()) return null;
        return `${relative}\0${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
      }),
    ),
  );
  if (entries.some((entry) => entry === null)) return null;
  return entries.join("\n");
}

/**
 * Computes (and caches by `(dir, workingStatSignature)`) the working-tree content fingerprint
 * excluding `VERSION_CONTENT_IGNORE`. Avoids reading file contents from disk when file stats are unchanged.
 */
export async function fingerprintDesignWorkingTreeCached(designDir: string): Promise<string> {
  const resolved = path.resolve(designDir);
  const signature = await workingTreeStatSignature(resolved);
  if (signature !== null) {
    const cached = workingTreeFpCache.get(resolved);
    if (cached && cached.signature === signature) {
      return cached.fingerprint;
    }
  }
  const fingerprint = await fingerprintDesignWorkingTree(resolved);
  if (signature !== null) {
    workingTreeFpCache.set(resolved, { signature, fingerprint });
  }
  return fingerprint;
}

/**
 * Resolves the comparable working-tree content fingerprint for `node` using the same `VERSION_CONTENT_IGNORE`
 * exclusion set as `fingerprintDesignWorkingTreeCached`. Legacy baseline nodes (`snapshotRef.startsWith("baselines/")`
 * or workflows without `versions[]`) stored a legacy `b.commit` that hashed `workflow.json`, so we compare against
 * the cached working-tree fingerprint of their baseline snapshot directory instead.
 */
export async function resolveVersionNodeContentFingerprint(
  designDir: string,
  node: Pick<DesignVersionNode, "snapshotRef" | "fingerprint">,
  workflow?: Pick<DesignWorkflowFile, "versions"> | null,
): Promise<string> {
  const isLegacyBaselineNode =
    node.snapshotRef.startsWith(`${BASELINES_DIR}/`) || !workflow?.versions?.length;
  if (isLegacyBaselineNode) {
    const baselineDir = await resolveVersionSnapshotDir(designDir, node.snapshotRef);
    if (baselineDir) {
      return fingerprintDesignWorkingTreeCached(baselineDir);
    }
  }
  return node.fingerprint;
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

async function assertNoSymlinkSegments(
  rootDir: string,
  realRootDir: string,
  rel: string,
  expectFileLeaf = true,
): Promise<void> {
  const parts = rel.split("/");
  let cursor = rootDir;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]!);
    const info = await lstat(cursor).catch(() => null);
    if (!info) break;
    if (info.isSymbolicLink()) {
      throw new Error(`Unsafe symlink target in working directory: ${rel}`);
    }
    const isLeaf = i === parts.length - 1;
    if (!isLeaf && !info.isDirectory()) {
      throw new Error(`Checkout path segment is not a directory: ${rel}`);
    }
    if (isLeaf && expectFileLeaf && info.isDirectory()) {
      throw new Error(`Checkout target is a directory: ${rel}`);
    }
    const realCur = await realpath(cursor).catch(() => null);
    if (!realCur || !isInside(realRootDir, realCur)) {
      throw new Error(`Checkout target escapes design directory: ${rel}`);
    }
  }
}

async function copyAtomicallyIntoDir(src: string, dst: string): Promise<void> {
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

/**
 * Restores an immutable version snapshot into the live design working directory while preserving
 * `workflow.json`, `comments.json`, `reports.json`, `reports/`, `baselines/`, `revisions/`, `versions/`,
 * and dotfiles intact. Keeps `.checkout-backup-*` alive through `onCheckedOut` (e.g. `writeWorkflowSafe`),
 * rolling back the working directory automatically if either checkout or `onCheckedOut` fails, and only
 * deletes `.checkout-backup-*` once the transaction completes or rolls back.
 */
async function withSnapshotCheckout<T>(
  snapshotDir: string,
  designDir: string,
  onCheckedOut: (snapFiles: string[]) => Promise<T>,
): Promise<T> {
  const resolvedSnap = path.resolve(snapshotDir);
  const resolvedDir = path.resolve(designDir);
  const [realSnap, realDir] = await Promise.all([
    realpath(resolvedSnap).catch(() => null),
    realpath(resolvedDir).catch(() => null),
  ]);
  if (!realSnap || !realDir) {
    throw new Error("Snapshot or design working directory is inaccessible");
  }

  const snapFiles = (await workingFiles(resolvedSnap)).filter(
    rel => !PRESERVED_ON_CHECKOUT.has(rel.split("/")[0]!),
  );
  for (const rel of snapFiles) {
    if (!isSafeRelative(rel)) {
      throw new Error(`Unsafe snapshot file path: ${rel}`);
    }
    const src = path.join(resolvedSnap, ...rel.split("/"));
    const srcLinfo = await lstat(src).catch(() => null);
    if (!srcLinfo || srcLinfo.isSymbolicLink() || !srcLinfo.isFile()) {
      throw new Error(`Unsafe snapshot source entry: ${rel}`);
    }
    const realSrc = await realpath(src).catch(() => null);
    if (!realSrc || !isInside(realSnap, realSrc)) {
      throw new Error(`Snapshot source escapes snapshot directory: ${rel}`);
    }
    await assertNoSymlinkSegments(resolvedDir, realDir, rel, true);
  }

  const liveFiles = (await workingFiles(resolvedDir)).filter(
    rel => !PRESERVED_ON_CHECKOUT.has(rel.split("/")[0]!),
  );
  for (const rel of liveFiles) {
    if (!isSafeRelative(rel)) {
      throw new Error(`Unsafe working file path: ${rel}`);
    }
    await assertNoSymlinkSegments(resolvedDir, realDir, rel, true);
  }

  const snapFileSet = new Set(snapFiles);
  const liveFileSet = new Set(liveFiles);

  // Create a dot-prefixed backup of all current working files so any mid-way or post-checkout
  // workflow persistence failure rolls back the working tree cleanly.
  const backupDir = path.join(resolvedDir, `.checkout-backup-${randomUUID().slice(0, 8)}`);
  await mkdir(backupDir, { recursive: true });
  try {
    for (const rel of liveFiles) {
      const liveSrc = path.join(resolvedDir, ...rel.split("/"));
      const backupDst = path.join(backupDir, ...rel.split("/"));
      await mkdir(path.dirname(backupDst), { recursive: true });
      await copyFile(liveSrc, backupDst);
    }

    const writtenNewFiles: string[] = [];
    let mutatedWorkingDir = false;
    try {
      // 1. Copy every file from snapshot into live working directory via atomic sibling temp rename.
      for (const rel of snapFiles) {
        const src = path.join(resolvedSnap, ...rel.split("/"));
        const dst = path.join(resolvedDir, ...rel.split("/"));
        await assertNoSymlinkSegments(resolvedDir, realDir, rel, true);
        mutatedWorkingDir = true;
        await copyAtomicallyIntoDir(src, dst);
        if (!liveFileSet.has(rel)) writtenNewFiles.push(rel);
      }

      // 2. Remove stale working files not present in the target snapshot.
      for (const rel of liveFiles) {
        if (snapFileSet.has(rel)) continue;
        const dst = path.join(resolvedDir, ...rel.split("/"));
        mutatedWorkingDir = true;
        await rm(dst, { force: true });
      }

      // 3. Remove any emptied non-preserved subdirectories.
      await pruneEmptyDirs(resolvedDir, resolvedDir, true);

      clearJsonCache(path.join(resolvedDir, "design.json"));
      fingerprintCache.delete(resolvedDir);
      workingTreeFpCache.delete(resolvedDir);

      // 4. Commit workflow metadata while `.checkout-backup-*` still exists for rollback safety.
      return await onCheckedOut(snapFiles);
    } catch (error) {
      if (mutatedWorkingDir) {
        for (const rel of writtenNewFiles) {
          await rm(path.join(resolvedDir, ...rel.split("/")), { force: true }).catch(() => undefined);
        }
        for (const rel of liveFiles) {
          const backupSrc = path.join(backupDir, ...rel.split("/"));
          const dst = path.join(resolvedDir, ...rel.split("/"));
          await copyAtomicallyIntoDir(backupSrc, dst).catch(() => undefined);
        }
        await pruneEmptyDirs(resolvedDir, resolvedDir, true).catch(() => undefined);
        clearJsonCache(path.join(resolvedDir, "design.json"));
        fingerprintCache.delete(resolvedDir);
        workingTreeFpCache.delete(resolvedDir);
      }
      throw error;
    }
  } finally {
    await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function assertApprovePreconditions(designDir: string, workflow: DesignWorkflowFile): Promise<void> {
  const manifestPath = path.join(designDir, MANIFEST_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch {
    throw workflowRuleError("NO_ARTBOARDS", "Cannot approve design without a valid design.json containing at least one artboard");
  }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success || parsed.data.artboards.length === 0) {
    throw workflowRuleError("NO_ARTBOARDS", "Cannot approve design with zero valid artboards");
  }
  const openBlocking = workflow.decisions.filter(d => d.status === "open" && d.blocking);
  if (openBlocking.length > 0) {
    const items = openBlocking.map(d => `${d.id} (${d.title})`).join(", ");
    throw workflowRuleError("BLOCKING_DECISIONS_OPEN", `Blocking decisions remain open: ${items}`);
  }
}

export interface SaveVersionNodeOptions {
  label?: string;
  note?: string;
  approved?: boolean;
  /** When true together with `approved: true`, returns idempotently inside the workflow lock if already approved & clean. */
  skipIfAlreadyApprovedAndClean?: boolean;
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

async function existingVersionDirNames(designDir: string): Promise<string[]> {
  const entries = await readdir(path.join(designDir, VERSIONS_DIR), { withFileTypes: true }).catch(() => []);
  return entries.filter(e => !e.name.startsWith(".")).map(e => e.name);
}

async function saveVersionNodeUnlocked(
  designDir: string,
  opts: SaveVersionNodeOptions = {},
): Promise<SaveVersionNodeResult> {
  if (opts.approved === true && opts.createdBy === "agent") {
    throw workflowRuleError("FORBIDDEN_AGENT_ACTION", "Agents cannot approve a design version");
  }
  if (opts.id !== undefined && RESERVED_BRANCH_SLUGS.has(opts.id.trim().toLowerCase())) {
    throw workflowRuleError("VALIDATION_ERROR", `Reserved version id is not allowed: ${opts.id}`);
  }

  const resolved = path.resolve(designDir);
  const info = await stat(resolved).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`Design directory not found: ${designDir}`);

  const nowIso = opts.nowIso ?? new Date().toISOString();
  const current = await readWorkflowStrict(resolved, nowIso);
  const derived = deriveVersionTree(current);
  const baseVersions: DesignVersionNode[] = current.versions?.length ? [...current.versions] : [...derived.versions];
  const existingIds = new Set([...baseVersions.map(v => v.id), ...(await existingVersionDirNames(resolved))]);

  if (opts.approved === true) {
    await assertApprovePreconditions(resolved, current);
    if (opts.skipIfAlreadyApprovedAndClean === true) {
      const activeVersion = current.currentVersionId
        ? baseVersions.find(v => v.id === current.currentVersionId)
        : undefined;
      const activeBaselineObj = current.activeBaseline
        ? current.baselines.find(b => b.version === current.activeBaseline)
        : undefined;
      const liveFp = await fingerprintDesignWorkingTreeCached(resolved);
      let expectedLockedFp: string | undefined;
      if (activeVersion?.approved) {
        expectedLockedFp = await resolveVersionNodeContentFingerprint(resolved, activeVersion, current);
      } else if (activeBaselineObj) {
        const baselineDir = await resolveVersionSnapshotDir(resolved, `${BASELINES_DIR}/${activeBaselineObj.version}`);
        expectedLockedFp = baselineDir
          ? await fingerprintDesignWorkingTreeCached(baselineDir)
          : activeBaselineObj.commit;
      }
      if (
        current.state === "approved"
        && Boolean(current.activeBaseline)
        && Boolean(expectedLockedFp && expectedLockedFp === liveFp)
      ) {
        const existingNode = activeVersion ?? baseVersions.at(-1)!;
        return { versionNode: existingNode, workflow: current };
      }
    }
  }

  if (baseVersions.length >= MAX_VERSION_NODES) {
    throw workflowRuleError(
      "VERSION_LIMIT_EXCEEDED",
      `Version tree has reached the maximum limit of ${MAX_VERSION_NODES} versions`,
    );
  }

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

  try {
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
    return { versionNode, workflow: saved };
  } catch (error) {
    await rm(copied.targetDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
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
  designKey?: string | null;
  slug?: string;
  upsertDbState?: boolean;
  /** @internal Test seam for overriding final workflow persistence to verify rollback semantics. */
  writeWorkflow?: (designDir: string, workflow: DesignWorkflowFile) => Promise<DesignWorkflowFile>;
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
    let current = await readWorkflowStrict(resolved, nowIso);
    const isAgentLockedState = current.state === "approved" || current.state === "implementing" || current.state === "delivered";
    if (opts.createdBy === "agent" && (isAgentLockedState || current.userLockedState === true)) {
      throw workflowRuleError(
        "FORBIDDEN_AGENT_ACTION",
        "Agents cannot fork an approved, implementing, delivered, or user-locked design version",
      );
    }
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
      const liveFp = await fingerprintDesignWorkingTreeCached(resolved);
      const currentNodeFp = currentNode
        ? await resolveVersionNodeContentFingerprint(resolved, currentNode, current)
        : null;
      const isDirty = currentNode
        ? liveFp !== currentNodeFp
        : !(await Promise.all(baseVersions.map(v => resolveVersionNodeContentFingerprint(resolved, v, current)))).includes(liveFp);
      const requiredNodes = isDirty ? 2 : 1;
      if (baseVersions.length + requiredNodes > MAX_VERSION_NODES) {
        throw workflowRuleError(
          "VERSION_LIMIT_EXCEEDED",
          `Version tree has reached the maximum limit of ${MAX_VERSION_NODES} versions`,
        );
      }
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

    if (baseVersions.length >= MAX_VERSION_NODES) {
      throw workflowRuleError(
        "VERSION_LIMIT_EXCEEDED",
        `Version tree has reached the maximum limit of ${MAX_VERSION_NODES} versions`,
      );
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
    const existingIds = new Set([...baseVersions.map(v => v.id), ...(await existingVersionDirNames(resolved))]);
    const newId = nextVersionId(existingIds, branch);
    const label = opts.label?.trim().slice(0, 80) || newId;
    const copied = await copyToImmutableSnapshotDir(fromDir, path.join(resolved, VERSIONS_DIR), newId);

    const persistWorkflow = opts.writeWorkflow ?? writeWorkflowSafe;
    try {
      return await withSnapshotCheckout(copied.targetDir, resolved, async () => {
        const actor = opts.createdBy ?? "user";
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
          createdBy: actor,
        });

        const nextState: DesignLifecycleState =
          current.state === "approved" || current.state === "implementing" || current.state === "delivered"
            ? "drafting"
            : current.state;
        const stateChanged = nextState !== current.state;
        const nextWorkflow = await persistWorkflow(resolved, {
          ...current,
          state: nextState,
          versions: [...baseVersions, versionNode],
          currentVersionId: versionNode.id,
          primaryVersionId: current.primaryVersionId ?? derived.primaryVersionId ?? baseVersions[0]?.id ?? versionNode.id,
          ...(stateChanged
            ? {
                lastActor: actor,
                stateHistory: appendAudit(current.stateHistory, {
                  id: newAuditId(),
                  from: current.state,
                  to: nextState,
                  actor,
                  reason: opts.note?.trim() || `Forked version ${versionNode.label} (${branch})`,
                  at: nowIso,
                }),
              }
            : {}),
          updatedAt: nowIso,
        });
        fingerprintCache.set(resolved, { commit: copied.fingerprint, updatedAt: nowIso });
        return { versionNode, autoSavedVersion, workflow: nextWorkflow };
      });
    } catch (error) {
      await rm(copied.targetDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  });
}

export interface SwitchVersionNodeOptions {
  createdBy?: "user" | "agent";
  nowIso?: string;
  env?: Record<string, string | undefined>;
  designKey?: string | null;
  slug?: string;
  upsertDbState?: boolean;
  /** @internal Test seam for overriding final workflow persistence to verify rollback semantics. */
  writeWorkflow?: (designDir: string, workflow: DesignWorkflowFile) => Promise<DesignWorkflowFile>;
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
    let current = await readWorkflowStrict(resolved, nowIso);
    const isAgentLockedState = current.state === "approved" || current.state === "implementing" || current.state === "delivered";
    if (opts.createdBy === "agent" && (isAgentLockedState || current.userLockedState === true)) {
      throw workflowRuleError(
        "FORBIDDEN_AGENT_ACTION",
        "Agents cannot switch versions on an approved, implementing, delivered, or user-locked design",
      );
    }
    let derived = deriveVersionTree(current);
    let baseVersions: DesignVersionNode[] = current.versions?.length ? [...current.versions] : [...derived.versions];

    const targetNode = baseVersions.find(v => v.id === targetId || v.id.toLowerCase() === targetId.toLowerCase());
    if (!targetNode) throw new Error(`Version not found: ${targetId}`);
    const targetDir = await resolveVersionSnapshotDir(resolved, targetNode.snapshotRef);
    if (!targetDir) throw new Error(`Snapshot directory missing for version: ${targetNode.id}`);

    const activeId = current.currentVersionId ?? derived.currentVersionId;
    const currentNode = (activeId ? baseVersions.find(v => v.id === activeId) : undefined) ?? baseVersions.at(-1);
    const liveFp = await fingerprintDesignWorkingTreeCached(resolved);
    const currentNodeFp = currentNode
      ? await resolveVersionNodeContentFingerprint(resolved, currentNode, current)
      : null;

    // Already on target version with clean working tree -> idempotent return.
    if (currentNode && currentNode.id === targetNode.id && liveFp === currentNodeFp) {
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
      ? liveFp !== currentNodeFp
      : !(await Promise.all(baseVersions.map(v => resolveVersionNodeContentFingerprint(resolved, v, current)))).includes(liveFp);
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

    const persistWorkflow = opts.writeWorkflow ?? writeWorkflowSafe;
    const actor = opts.createdBy ?? "user";
    const nextState: DesignLifecycleState =
      (current.state === "approved" || current.state === "implementing" || current.state === "delivered") && !targetNode.approved
        ? "drafting"
        : current.state;
    const stateChanged = nextState !== current.state;
    const nextWorkflow = await withSnapshotCheckout(targetDir, resolved, async () => {
      const saved = await persistWorkflow(resolved, {
        ...current,
        state: nextState,
        versions: baseVersions,
        currentVersionId: targetNode.id,
        primaryVersionId: current.primaryVersionId ?? derived.primaryVersionId ?? targetNode.id,
        ...(stateChanged
          ? {
              lastActor: actor,
              stateHistory: appendAudit(current.stateHistory, {
                id: newAuditId(),
                from: current.state,
                to: nextState,
                actor,
                reason: `Switched to version ${targetNode.label}`,
                at: nowIso,
              }),
            }
          : {}),
        updatedAt: nowIso,
      });
      fingerprintCache.set(resolved, { commit: targetNode.fingerprint, updatedAt: nowIso });
      return saved;
    });
    return { activeVersion: targetNode, autoSavedVersion, workflow: nextWorkflow };
  });
}

/** Designates an existing version node as the design's canonical primary version. */
export function setPrimaryVersionNode(
  designDir: string,
  versionId: string,
  opts: { createdBy?: "user" | "agent"; nowIso?: string; env?: Record<string, string | undefined> } = {},
): Promise<{ primaryVersionId: string; workflow: DesignWorkflowFile }> {
  if (opts.createdBy === "agent") {
    return Promise.reject(
      workflowRuleError("FORBIDDEN_AGENT_ACTION", "Agents cannot set the canonical primary version; only the user can"),
    );
  }
  const resolved = path.resolve(designDir);
  const targetId = versionId.trim();
  if (!targetId) throw new Error("versionId is required");

  return withPathLock(externalLockFile(resolved, "workflow", opts.env), async () => {
    const info = await stat(resolved).catch(() => null);
    if (!info?.isDirectory()) throw new Error(`Design directory not found: ${designDir}`);
    const nowIso = opts.nowIso ?? new Date().toISOString();
    const current = await readWorkflowStrict(resolved, nowIso);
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
 * Checks out a resolved version or legacy baseline snapshot into `designDir` without re-acquiring
 * the per-design workflow lock, keeping `.checkout-backup-*` alive through `onCheckedOut` so any
 * failure during `onCheckedOut` (such as persisting `workflow.json` in `discardRevision`)
 * automatically rolls back the live working directory.
 */
export async function withVersionSnapshotCheckoutUnlocked<T>(
  designDir: string,
  versionRef: string,
  onCheckedOut: (checkedOut: { files: string[]; snapshotDir: string }) => Promise<T>,
): Promise<T> {
  const resolved = path.resolve(designDir);
  const snapshotDir = await resolveVersionSnapshotDir(resolved, versionRef);
  if (!snapshotDir) {
    throw new Error(`Snapshot directory missing for version: ${versionRef}`);
  }
  return withSnapshotCheckout(snapshotDir, resolved, (files) => onCheckedOut({ files, snapshotDir }));
}

/**
 * Restores a resolved version or legacy baseline snapshot into `designDir` without re-acquiring the
 * per-design workflow lock (for callers already holding the workflow lock, e.g. `discardRevision`).
 */
export async function restoreVersionSnapshotUnlocked(
  designDir: string,
  versionRef: string,
): Promise<{ files: string[]; snapshotDir: string }> {
  return withVersionSnapshotCheckoutUnlocked(designDir, versionRef, async (checkedOut) => checkedOut);
}

/**
 * Unlocked helper invoked inside `approveDesign` (which already holds the per-design workflow lock)
 * to materialize an immutable `approved: true` version tree node in `versions/<id>/` without copying
 * a second snapshot into `baselines/`.
 */
export async function buildApprovedVersionForBaselineUnlocked(
  designDir: string,
  currentWorkflow: DesignWorkflowFile,
  opts: { baselineVersion: string; commit?: string; note?: string; nowIso: string },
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
  if (baseVersions.length >= MAX_VERSION_NODES) {
    throw workflowRuleError(
      "VERSION_LIMIT_EXCEEDED",
      `Version tree has reached the maximum limit of ${MAX_VERSION_NODES} versions`,
    );
  }
  const existingIds = new Set([...baseVersions.map(v => v.id), ...(await existingVersionDirNames(resolved))]);
  const parentId = currentWorkflow.currentVersionId ?? baseVersions.at(-1)?.id ?? null;
  const parentNode = parentId ? baseVersions.find(v => v.id === parentId) : undefined;
  const branch = parentNode?.branch ?? "main";
  const id = nextVersionId(existingIds, branch);
  const copied = await copyToImmutableSnapshotDir(resolved, path.join(resolved, VERSIONS_DIR), id);
  const fingerprint = copied.fingerprint.length >= 7 ? copied.fingerprint : (opts.commit ?? "0000000");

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
