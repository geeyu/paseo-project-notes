/**
 * Pure directory-to-directory design snapshot differ for baselines, revisions, and working trees.
 * Compares content files (SHA-256 + exact jsdiff line/hunk deltas), manifest structure (microdiff
 * over artboards/stages/connections), and optionally quality-gate error/warning deltas.
 *
 * All diagnostics and summaries are strictly English ASCII (zero CJK literals).
 */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { diffLines } from "diff";
import { isBinaryFileSync } from "isbinaryfile";
import microdiff from "microdiff";
import {
  effectiveDesignArchetype,
  MANIFEST_FILE,
  manifestSchema,
  REVISIONS_DIR,
  revisionIdSchema,
  type Manifest,
} from "../../shared/canvas/design";
import { checkPages } from "./check";
import { collectDesignCheckSources, missingFilesToFindings } from "./check-sources";
import { resolveInside } from "./paths";

const BASELINES_DIR = "baselines";
const IGNORED_TOP_LEVEL = new Set([
  BASELINES_DIR,
  REVISIONS_DIR,
  "comments.json",
  "workflow.json",
  "reports.json",
  "reports",
]);

/** Fast-path binary extensions whose leading bytes may look like ASCII headers (e.g. PDF, fonts, containers). */
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".avif",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".wasm",
  ".mp4",
  ".mp3",
  ".wav",
  ".webm",
  ".mov",
]);

export interface SnapshotFileEntry {
  file: string;
  sha256: string;
  bytes: number;
  lines: number | null;
  isBinary: boolean;
}

export interface ModifiedFileDiff {
  file: string;
  fromSha256: string;
  toSha256: string;
  fromBytes: number;
  toBytes: number;
  bytesDelta: number;
  fromLines: number | null;
  toLines: number | null;
  linesDelta: number | null;
  addedLines: number | null;
  removedLines: number | null;
  hunks: number | null;
}

export interface ManifestItemChange {
  id: string;
  fields: string[];
}

export interface ManifestSectionDiff {
  added: string[];
  removed: string[];
  modified: ManifestItemChange[];
}

export interface ManifestDiff {
  titleChanged: boolean;
  fromTitle: string | null;
  toTitle: string | null;
  artboards: ManifestSectionDiff;
  stages: ManifestSectionDiff;
  connections: ManifestSectionDiff;
}

export interface GateDelta {
  fromErrors: number;
  toErrors: number;
  errorsDelta: number;
  fromWarnings: number;
  toWarnings: number;
  warningsDelta: number;
  newRules: string[];
  resolvedRules: string[];
}

export interface DesignBaselineDiff {
  available: true;
  from: { ref: string; dir: string };
  to: { ref: string; dir: string };
  unchanged: boolean;
  summary: string;
  addedFiles: SnapshotFileEntry[];
  removedFiles: SnapshotFileEntry[];
  modifiedFiles: ModifiedFileDiff[];
  unchangedFileCount: number;
  manifest: ManifestDiff;
  gateDelta?: GateDelta;
}

export interface UnavailableBaselineDiff {
  available: false;
  fromRef: string | null;
  toRef: string;
  reason: string;
  availableBaselines: string[];
  availableRevisions: string[];
}

export type DesignDiffResult = DesignBaselineDiff | UnavailableBaselineDiff;

export interface DiffDesignSnapshotsInput {
  fromDir: string;
  toDir: string;
  fromRef?: string;
  toRef?: string;
  includeGateDelta?: boolean;
}

function looksBinary(filePath: string, data: Buffer): boolean {
  if (BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return true;
  return data.length > 0 && isBinaryFileSync(data, data.length);
}

function countLines(data: Buffer): number {
  if (data.length === 0) return 0;
  const text = data.toString("utf8");
  return text.split(/\r?\n/).length;
}

function computeLineDiffStats(fromText: string, toText: string): {
  addedLines: number;
  removedLines: number;
  hunks: number;
} {
  const parts = diffLines(fromText, toText);
  let addedLines = 0;
  let removedLines = 0;
  let hunks = 0;
  let inChangeHunk = false;

  for (const part of parts) {
    const count = part.count ?? 0;
    if (part.added) {
      addedLines += count;
      if (!inChangeHunk) {
        hunks += 1;
        inChangeHunk = true;
      }
    } else if (part.removed) {
      removedLines += count;
      if (!inChangeHunk) {
        hunks += 1;
        inChangeHunk = true;
      }
    } else {
      inChangeHunk = false;
    }
  }

  return { addedLines, removedLines, hunks };
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  return microdiff({ v: a }, { v: b }).length === 0;
}

async function scanSnapshotFiles(rootDir: string): Promise<Map<string, SnapshotFileEntry>> {
  const result = new Map<string, SnapshotFileEntry>();

  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (prefix === "" && IGNORED_TOP_LEVEL.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      const data = await readFile(abs);
      const sha256 = createHash("sha256").update(data).digest("hex");
      const isBinary = looksBinary(rel, data);
      result.set(rel, {
        file: rel,
        sha256,
        bytes: data.length,
        lines: isBinary ? null : countLines(data),
        isBinary,
      });
    }
  };

  await walk(path.resolve(rootDir), "");
  return result;
}

async function readManifestSafe(dir: string): Promise<Manifest | null> {
  const raw = await readFile(path.join(dir, MANIFEST_FILE), "utf8").catch(() => null);
  if (!raw) return null;
  try {
    const parsed = manifestSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function diffById<T extends { id: string }>(
  fromList: readonly T[] | undefined,
  toList: readonly T[] | undefined,
  compareFields: readonly (keyof T & string)[],
): ManifestSectionDiff {
  const fromMap = new Map((fromList ?? []).map((item) => [item.id, item]));
  const toMap = new Map((toList ?? []).map((item) => [item.id, item]));
  const added: string[] = [];
  const removed: string[] = [];
  const modified: ManifestItemChange[] = [];

  for (const id of toMap.keys()) {
    if (!fromMap.has(id)) added.push(id);
  }
  for (const id of fromMap.keys()) {
    if (!toMap.has(id)) removed.push(id);
  }
  for (const [id, fromItem] of fromMap) {
    const toItem = toMap.get(id);
    if (!toItem) continue;
    const changed: string[] = [];
    for (const field of compareFields) {
      if (!deepEqual(fromItem[field], toItem[field])) {
        changed.push(field);
      }
    }
    if (changed.length > 0) modified.push({ id, fields: changed });
  }

  added.sort();
  removed.sort();
  modified.sort((a, b) => a.id.localeCompare(b.id));
  return { added, removed, modified };
}

function diffManifests(fromManifest: Manifest | null, toManifest: Manifest | null): ManifestDiff {
  const fromTitle = fromManifest?.title ?? null;
  const toTitle = toManifest?.title ?? null;
  return {
    titleChanged: fromTitle !== toTitle,
    fromTitle,
    toTitle,
    artboards: diffById(fromManifest?.artboards, toManifest?.artboards, [
      "title",
      "file",
      "kind",
      "width",
      "height",
      "group",
      "stageId",
      "layout",
      "viewport",
      "x",
      "y",
      "pairWith",
      "note",
    ]),
    stages: diffById(fromManifest?.stages, toManifest?.stages, ["title", "kind", "summary", "order"]),
    connections: diffById(fromManifest?.connections, toManifest?.connections, [
      "from",
      "to",
      "label",
      "style",
      "color",
      "fromPort",
      "toPort",
    ]),
  };
}

async function computeGateCounts(dir: string, manifest: Manifest | null): Promise<{
  errors: number;
  warnings: number;
  ruleCounts: Map<string, number>;
}> {
  if (!manifest) return { errors: 0, warnings: 0, ruleCounts: new Map() };
  const collected = await collectDesignCheckSources(dir, manifest);
  const findings = [
    ...missingFilesToFindings(collected.missingFiles),
    ...checkPages(collected.sources, {
      archetype: effectiveDesignArchetype(manifest),
      artboardCount: collected.artboardCount,
      artboardTargets: collected.activeHtmlFiles,
    }),
  ];
  let errors = 0;
  let warnings = 0;
  const ruleCounts = new Map<string, number>();
  for (const finding of findings) {
    if (finding.level === "error") errors += 1;
    else warnings += 1;
    ruleCounts.set(finding.rule, (ruleCounts.get(finding.rule) ?? 0) + 1);
  }
  return { errors, warnings, ruleCounts };
}

function buildSummary(
  fromRef: string,
  toRef: string,
  addedCount: number,
  removedCount: number,
  modifiedCount: number,
  manifest: ManifestDiff,
): string {
  if (addedCount === 0 && removedCount === 0 && modifiedCount === 0) {
    return `No file differences between ${fromRef} and ${toRef}.`;
  }
  const parts = [`+${addedCount} added`, `-${removedCount} removed`, `~${modifiedCount} modified`];
  const boardChanges = manifest.artboards.added.length + manifest.artboards.removed.length + manifest.artboards.modified.length;
  if (boardChanges > 0) {
    parts.push(
      `artboards(+${manifest.artboards.added.length}/-${manifest.artboards.removed.length}/~${manifest.artboards.modified.length})`,
    );
  }
  return `Diff ${fromRef} -> ${toRef}: ${parts.join(", ")}.`;
}

/** Pure comparison between two design snapshot folders (e.g. baseline `v1.0` vs working tree). */
export async function diffDesignSnapshots(input: DiffDesignSnapshotsInput): Promise<DesignBaselineDiff> {
  const fromDir = path.resolve(input.fromDir);
  const toDir = path.resolve(input.toDir);
  const fromRef = input.fromRef ?? path.basename(fromDir);
  const toRef = input.toRef ?? path.basename(toDir);

  const [fromFiles, toFiles, fromManifest, toManifest] = await Promise.all([
    scanSnapshotFiles(fromDir),
    scanSnapshotFiles(toDir),
    readManifestSafe(fromDir),
    readManifestSafe(toDir),
  ]);

  const addedFiles: SnapshotFileEntry[] = [];
  const removedFiles: SnapshotFileEntry[] = [];
  const modifiedFiles: ModifiedFileDiff[] = [];
  let unchangedFileCount = 0;

  for (const [file, toEntry] of toFiles) {
    if (!fromFiles.has(file)) addedFiles.push(toEntry);
  }
  for (const [file, fromEntry] of fromFiles) {
    const toEntry = toFiles.get(file);
    if (!toEntry) {
      removedFiles.push(fromEntry);
      continue;
    }
    if (fromEntry.sha256 === toEntry.sha256) {
      unchangedFileCount += 1;
      continue;
    }
    let addedLines: number | null = null;
    let removedLines: number | null = null;
    let hunks: number | null = null;
    if (!fromEntry.isBinary && !toEntry.isBinary) {
      const [fromText, toText] = await Promise.all([
        readFile(path.join(fromDir, file), "utf8"),
        readFile(path.join(toDir, file), "utf8"),
      ]);
      const stats = computeLineDiffStats(fromText, toText);
      addedLines = stats.addedLines;
      removedLines = stats.removedLines;
      hunks = stats.hunks;
    }
    modifiedFiles.push({
      file,
      fromSha256: fromEntry.sha256,
      toSha256: toEntry.sha256,
      fromBytes: fromEntry.bytes,
      toBytes: toEntry.bytes,
      bytesDelta: toEntry.bytes - fromEntry.bytes,
      fromLines: fromEntry.lines,
      toLines: toEntry.lines,
      linesDelta: fromEntry.lines !== null && toEntry.lines !== null ? toEntry.lines - fromEntry.lines : null,
      addedLines,
      removedLines,
      hunks,
    });
  }

  addedFiles.sort((a, b) => a.file.localeCompare(b.file));
  removedFiles.sort((a, b) => a.file.localeCompare(b.file));
  modifiedFiles.sort((a, b) => a.file.localeCompare(b.file));

  const manifest = diffManifests(fromManifest, toManifest);
  const unchanged = addedFiles.length === 0 && removedFiles.length === 0 && modifiedFiles.length === 0;

  let gateDelta: GateDelta | undefined;
  if (input.includeGateDelta) {
    const [fromGate, toGate] = await Promise.all([
      computeGateCounts(fromDir, fromManifest),
      computeGateCounts(toDir, toManifest),
    ]);
    const allRules = new Set([...fromGate.ruleCounts.keys(), ...toGate.ruleCounts.keys()]);
    const newRules: string[] = [];
    const resolvedRules: string[] = [];
    for (const rule of allRules) {
      const fromCount = fromGate.ruleCounts.get(rule) ?? 0;
      const toCount = toGate.ruleCounts.get(rule) ?? 0;
      if (toCount > fromCount) newRules.push(rule);
      if (fromCount > 0 && toCount === 0) resolvedRules.push(rule);
    }
    newRules.sort();
    resolvedRules.sort();
    gateDelta = {
      fromErrors: fromGate.errors,
      toErrors: toGate.errors,
      errorsDelta: toGate.errors - fromGate.errors,
      fromWarnings: fromGate.warnings,
      toWarnings: toGate.warnings,
      warningsDelta: toGate.warnings - fromGate.warnings,
      newRules,
      resolvedRules,
    };
  }

  return {
    available: true,
    from: { ref: fromRef, dir: fromDir },
    to: { ref: toRef, dir: toDir },
    unchanged,
    summary: buildSummary(fromRef, toRef, addedFiles.length, removedFiles.length, modifiedFiles.length, manifest),
    addedFiles,
    removedFiles,
    modifiedFiles,
    unchangedFileCount,
    manifest,
    ...(gateDelta ? { gateDelta } : {}),
  };
}

async function resolveSnapshotRefDir(designDir: string, ref: string): Promise<string | null> {
  if (ref === "working") {
    const info = await stat(designDir).catch(() => null);
    return info?.isDirectory() ? path.resolve(designDir) : null;
  }
  if (/^v\d+\.\d+$/.test(ref)) {
    const baselinesRoot = path.join(designDir, BASELINES_DIR);
    const candidate = path.join(baselinesRoot, ref);
    const linfo = await lstat(candidate).catch(() => null);
    if (!linfo || linfo.isSymbolicLink() || !linfo.isDirectory()) return null;
    return resolveInside(baselinesRoot, baselinesRoot, ref).catch(() => null);
  }
  if (revisionIdSchema.safeParse(ref).success) {
    const revisionsRoot = path.join(designDir, REVISIONS_DIR);
    const candidate = path.join(revisionsRoot, ref);
    const linfo = await lstat(candidate).catch(() => null);
    if (!linfo || linfo.isSymbolicLink() || !linfo.isDirectory()) return null;
    return resolveInside(revisionsRoot, revisionsRoot, ref).catch(() => null);
  }
  return null;
}

export interface ComputeDesignDiffOptions {
  activeBaseline: string | null;
  availableBaselines: readonly string[];
  availableRevisions: readonly string[];
  diffFrom?: string;
  diffTo?: string;
  includeGateDelta?: boolean;
}

/**
 * Resolves `diffFrom` (default `activeBaseline`) and `diffTo` (default `working`) inside a design folder
 * and computes the diff, returning a structured unavailable explanation instead of throwing when no baseline exists.
 */
export async function computeDesignDiffForDir(
  designDir: string,
  options: ComputeDesignDiffOptions,
): Promise<DesignDiffResult> {
  const toRef = options.diffTo?.trim() || "working";
  const fromRef = options.diffFrom?.trim() || options.activeBaseline || null;

  if (!fromRef) {
    return {
      available: false,
      fromRef: null,
      toRef,
      reason: "No active baseline exists yet for this design. Approve a baseline first or specify diffFrom with an available revision snapshot id.",
      availableBaselines: [...options.availableBaselines],
      availableRevisions: [...options.availableRevisions],
    };
  }

  const [fromDir, toDir] = await Promise.all([
    resolveSnapshotRefDir(designDir, fromRef),
    resolveSnapshotRefDir(designDir, toRef),
  ]);

  if (!fromDir) {
    return {
      available: false,
      fromRef,
      toRef,
      reason: `Source snapshot "${fromRef}" was not found for this design.`,
      availableBaselines: [...options.availableBaselines],
      availableRevisions: [...options.availableRevisions],
    };
  }
  if (!toDir) {
    return {
      available: false,
      fromRef,
      toRef,
      reason: `Target snapshot "${toRef}" was not found for this design.`,
      availableBaselines: [...options.availableBaselines],
      availableRevisions: [...options.availableRevisions],
    };
  }

  return diffDesignSnapshots({
    fromDir,
    toDir,
    fromRef,
    toRef,
    includeGateDelta: options.includeGateDelta,
  });
}
