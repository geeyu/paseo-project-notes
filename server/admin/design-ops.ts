import { randomBytes } from "node:crypto";
import { mkdir, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  adminDesignCheckInputSchema,
  adminDesignCreateInputSchema,
  adminDesignMutateInputSchema,
  adminDesignShareInputSchema,
  adminDesignTransitionInputSchema,
  type AdminDesignCheckInput,
  type AdminDesignCreateInput,
  type AdminDesignMutateInput,
  type AdminDesignShareInput,
  type AdminDesignTransitionInput,
} from "../../shared/admin-contract";
import {
  artboardKind,
  CANVAS_FILE,
  compareReportBodySchema,
  designDecisionSchema,
  effectiveDesignArchetype,
  manifestSchema,
  MANIFEST_FILE,
  REPORTS_DIR,
  type Artboard,
  type DesignArchetype,
  type DesignDecision,
  type DesignKind,
  type Manifest,
} from "../../shared/canvas/design";
import { inferDesignIntent } from "../../shared/canvas/intent";
import { escapeHtml } from "../../shared/html-utils";
import { designRef } from "../../shared/links";
import { t } from "../../shared/text";
import { checkPages, summarizeFindingsByCategory, type FindingCategory } from "../canvas/check";
import { collectDesignCheckSources, missingFilesToFindings } from "../canvas/check-sources";
import { UI_TOKEN_PRESET_CSS, type UiTokenTheme } from "../canvas/color-gate";
import { compressToWebp } from "../canvas/compress";
import * as canvasStore from "../canvas/store";
import { renameLibraryDesign, updateDesignMeta } from "../design-library";
import { isSensitivePath, isSensitiveRealPath } from "../sensitive-path";
import { generateDesignKey } from "../links";
import { listExportRecords, publishReport, reportRoot, stopExport } from "../report";
import {
  AdminError,
  assertWritableActor,
  designsRoot,
  isShortUuidPrefix,
  resolveDesign,
  resolveTaskId,
  triggerTaskStatsSync,
  type AdminContext,
  type AdminRuntime,
} from "./read-queries";

async function notifyDesignChanged(
  runtime: AdminRuntime,
  designId: string,
  ctx: AdminContext,
  extraWorkspaceIds: readonly (string | null | undefined)[] = [],
): Promise<void> {
  const linkIndex = await runtime.links.snapshotIndex().catch(() => null);
  const affected = new Set<string>();
  if (ctx.workspaceId && ctx.workspaceId !== "*") affected.add(ctx.workspaceId);
  for (const wsId of extraWorkspaceIds) {
    if (wsId && wsId !== "*") affected.add(wsId);
  }
  for (const wsId of linkIndex?.spacesByDesign.get(designId) ?? []) {
    if (wsId && wsId !== "*") affected.add(wsId);
  }
  for (const taskLink of linkIndex?.tasksByDesign.get(designId) ?? []) {
    for (const wsId of linkIndex?.spacesByTask.get(taskLink.taskId) ?? []) {
      if (wsId && wsId !== "*") affected.add(wsId);
    }
  }
  runtime.stateBus?.emit(affected.size > 0 ? [...affected, "*"] : "*", "design");
  triggerTaskStatsSync(runtime, ctx, affected);
}

function defaultKindForArchetype(archetype: DesignArchetype | undefined): DesignKind {
  if (archetype === "diagram" || archetype === "spec") return "one-pager";
  return "prototype";
}

function placeholderHtml(title: string, artboardTitle: string, archetype: DesignArchetype, theme?: UiTokenTheme): string {
  const safeTitle = escapeHtml(title);
  const safeArtboard = escapeHtml(artboardTitle);
  const hint = archetype === "diagram"
    ? "Replace with a self-contained interactive SVG diagram + detail panel."
    : archetype === "spec"
      ? "Replace with structured technical specification artboard (flowchart / architecture / ER / API)."
      : "Replace with interactive HTML prototype artboard.";
  if (theme) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle} · ${safeArtboard}</title>
<link rel="stylesheet" href="tokens.css">
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background-color: var(--color-bg-canvas); color: var(--color-text-primary); font: var(--font-size-base)/var(--font-line-height-normal) system-ui, sans-serif; padding: var(--space-5); }
  main { max-width: 560px; text-align: center; background-color: var(--color-bg-surface); border: var(--border-width-default) solid var(--color-border-subtle); border-radius: var(--radius-lg); padding: var(--space-6); }
  p { color: var(--color-text-secondary); }
  @media (max-width: 820px) { body { padding: var(--space-4); } }
</style>
</head>
<body>
  <main data-dc-id="placeholder">
    <h1>${safeArtboard}</h1>
    <p>${hint}</p>
  </main>
</body>
</html>
`;
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle} · ${safeArtboard}</title>
<style>
  :root { --bg: #f6f5f1; --ink: #18181b; --muted: #57534e; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--ink); font: 15px/1.6 system-ui, sans-serif; padding: 20px; }
  main { max-width: 560px; text-align: center; }
  p { color: var(--muted); }
  @media (max-width: 820px) { body { padding: 14px; } }
</style>
</head>
<body>
  <main data-dc-id="placeholder">
    <h1>${safeArtboard}</h1>
    <p>${hint}</p>
  </main>
</body>
</html>
`;
}

function referenceArtboardId(title: string): string {
  const base = title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 56);
  return base || "reference";
}

function looksLikeImage(head: Buffer): boolean {
  if (head.length >= 8 && head.readUInt32BE(0) === 0x89504e47) return true;
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
  if (head.length >= 12 && head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP") return true;
  if (head.length >= 12 && head.toString("ascii", 4, 8) === "ftyp") return /^(?:hei[cxms]|heis|mif1|msf1)$/.test(head.toString("ascii", 8, 12));
  return false;
}

// ---- 8. design_create --------------------------------------------------------------

export async function createDesign(runtime: AdminRuntime, raw: AdminDesignCreateInput, ctx: AdminContext = {}) {
  assertWritableActor(ctx, "designs");
  const input = adminDesignCreateInputSchema.parse(raw);

  // Resolve and validate all taskIds (including 8+ hex char prefixes) before creating design files on disk.
  const resolvedTaskIds: string[] = [];
  for (const rawTaskId of input.taskIds ?? []) {
    const resolvedTask = await resolveTaskId(runtime.boards, rawTaskId, { includeDeleted: false });
    if (resolvedTask.item.kind !== "task") {
      throw new AdminError("NOT_FOUND", `Task not found: ${rawTaskId}`);
    }
    resolvedTaskIds.push(resolvedTask.item.id);
  }
  const taskIds = [...new Set(resolvedTaskIds)];

  const inferredIntent = inferDesignIntent(`${input.title} ${input.description ?? ""}`);
  const archetype: DesignArchetype = input.archetype ?? (input.kind === "one-pager" ? (inferredIntent.archetype === "diagram" ? "diagram" : "spec") : inferredIntent.archetype);
  const kind: DesignKind = input.kind ?? defaultKindForArchetype(archetype);
  const manifest: Manifest = manifestSchema.parse({
    version: 1,
    title: input.title,
    kind,
    archetype,
    ...(input.description ? { description: input.description } : {}),
    ...(input.overview ? { overview: input.overview } : {}),
    ...(input.stages ? { stages: input.stages } : {}),
    artboards: input.artboards.map(ab => ({ ...ab, file: ab.file ?? `${ab.id}.html` })),
    ...(input.connections?.length ? { connections: input.connections } : {}),
    ...(input.storyOrder?.length ? { storyOrder: input.storyOrder } : {}),
  });

  // Independent decoupled design key (`dsn-<8hex>`), never welded to task or cwd hash.
  const key = generateDesignKey();
  const keyRoot = path.join(designsRoot(runtime), key);
  const dir = path.join(keyRoot, input.slug);
  await mkdir(keyRoot, { recursive: true });
  await writeFile(path.join(keyRoot, CANVAS_FILE), `${JSON.stringify({ version: 1, designKey: key }, null, 2)}\n`, "utf8");
  try {
    await mkdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new AdminError("ALREADY_EXISTS", `Design already exists at ${key}/${input.slug}`);
    throw error;
  }
  try {
    await writeFile(path.join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    if (input.theme) {
      await writeFile(path.join(dir, "tokens.css"), UI_TOKEN_PRESET_CSS[input.theme], "utf8");
    }
    for (const artboard of manifest.artboards) {
      if (artboardKind(artboard) !== "html") continue;
      await writeFile(path.join(dir, artboard.file), placeholderHtml(manifest.title, artboard.title, archetype, input.theme), "utf8");
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  const ref = designRef(key, input.slug);
  const workspaceId = input.workspaceId ?? ctx.workspaceId ?? null;
  const projectId = input.projectId === "unassigned" ? null : (input.projectId ?? null);

  if (projectId) {
    await runtime.links.setDesignProject(ref, projectId);
  }
  if (taskIds.length) {
    await runtime.links.setDesignTasks(ref, taskIds, "primary");
  }
  if (input.bindCurrentSpace && workspaceId) {
    await runtime.links.bindDesignToSpace(ref, workspaceId, ctx.agentId ?? undefined);
  }
  await updateDesignMeta(key, input.slug, {
    ...(projectId ? { poolId: projectId } : {}),
    ...(taskIds[0] ? { noteId: taskIds[0] } : {}),
  }, runtime.env).catch(() => undefined);
  await notifyDesignChanged(runtime, ref, ctx, [workspaceId]);

  return {
    designId: ref,
    key,
    slug: input.slug,
    archetype,
    ...(input.theme ? { theme: input.theme, tokensFile: path.join(dir, "tokens.css") } : {}),
    directory: dir,
    manifest,
    links: {
      projectId,
      taskIds,
      workspaceIds: input.bindCurrentSpace && workspaceId ? [workspaceId] : [],
    },
  };
}

// ---- 9. design_mutate --------------------------------------------------------------

export async function mutateDesign(runtime: AdminRuntime, raw: AdminDesignMutateInput, ctx: AdminContext = {}) {
  assertWritableActor(ctx, "designs");
  const input = adminDesignMutateInputSchema.parse(raw);
  const resolved = await resolveDesign(runtime, input.designId, ctx);
  const nowMs = runtime.now();
  const nowIso = new Date(nowMs).toISOString();

  if (input.op === "rename") {
    const renamed = await renameLibraryDesign(resolved.key, resolved.slug, input.title, runtime.env);
    await notifyDesignChanged(runtime, resolved.designId, ctx);
    return { designId: resolved.designId, title: renamed.title };
  }

  if (input.op === "converge_decision") {
    try {
      const res = await canvasStore.convergeDecision(
        resolved.dir,
        resolved.slug,
        {
          decisionId: input.decisionId,
          status: input.status,
          ...(input.chosenOptionId !== undefined ? { chosenOptionId: input.chosenOptionId } : {}),
          resolutionNote: input.resolutionNote,
          actor: "agent",
          ...(input.evidence ? { evidence: input.evidence } : {}),
        },
        nowIso,
        resolved.key,
        runtime.env,
      );
      await notifyDesignChanged(runtime, resolved.designId, ctx);
      return { designId: resolved.designId, ...res };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("DECISION_RESOLVED")) throw new AdminError("FORBIDDEN_AGENT_ACTION", msg);
      throw error;
    }
  }

  if (input.op === "add_decision") {
    const id = input.id ?? `d-${randomBytes(4).toString("hex")}`;
    const decision: DesignDecision = designDecisionSchema.parse({
      id,
      title: input.title,
      ...(input.context ? { context: input.context } : {}),
      ...(input.stageId ? { stageId: input.stageId } : {}),
      ...(input.artboardId ? { artboardId: input.artboardId } : {}),
      blocking: input.blocking ?? true,
      options: input.options.map((opt, idx) => ({
        id: opt.id ?? `option-${idx + 1}`,
        label: opt.label,
        ...(opt.description ? { description: opt.description } : {}),
        ...(opt.recommended !== undefined ? { recommended: opt.recommended } : {}),
      })),
      status: "open",
      createdAt: nowIso,
    });
    try {
      const res = await canvasStore.addDecision(resolved.dir, resolved.slug, decision, nowIso, resolved.key, runtime.env);
      await notifyDesignChanged(runtime, resolved.designId, ctx);
      return res;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("DECISION_RESOLVED")) throw new AdminError("FORBIDDEN_AGENT_ACTION", msg);
      throw error;
    }
  }

  if (input.op === "record_change") {
    const res = await canvasStore.recordRevisionChange(
      resolved.dir,
      resolved.slug,
      {
        ...(input.artboardId ? { artboardId: input.artboardId } : {}),
        ...(input.stageId ? { stageId: input.stageId } : {}),
        kind: input.kind,
        summary: input.summary,
      },
      nowIso,
      resolved.key,
      runtime.env,
    );
    await notifyDesignChanged(runtime, resolved.designId, ctx);
    return res;
  }

  if (input.op === "add_report") {
    let content: string;
    if (input.format === "compare") {
      let parsedCompare: unknown = input.compare;
      if (!parsedCompare && input.content) {
        try { parsedCompare = JSON.parse(input.content); }
        catch { throw new AdminError("VALIDATION_ERROR", "format compare requires valid JSON content"); }
      }
      if (!parsedCompare) throw new AdminError("VALIDATION_ERROR", "format compare requires compare object or JSON content");
      const validated = compareReportBodySchema.parse(parsedCompare);
      content = `${JSON.stringify(validated, null, 2)}\n`;
    } else {
      if (!input.content?.trim()) throw new AdminError("VALIDATION_ERROR", `format ${input.format} requires non-empty content`);
      content = input.content;
    }
    const workflow = await canvasStore.readWorkflow(resolved.dir, resolved.slug, resolved.key, runtime.env);
    const report = await canvasStore.addReport(
      resolved.dir,
      resolved.slug,
      {
        id: input.id ?? `r-${randomBytes(4).toString("hex")}`,
        title: input.title,
        kind: input.kind,
        format: input.format,
        ...(input.summary ? { summary: input.summary } : {}),
        ...(input.stageId ? { stageId: input.stageId } : {}),
        baselineVersion: workflow.activeBaseline,
        createdBy: "agent",
        ...(input.fileName ? { fileName: input.fileName } : {}),
        content,
      },
      nowIso,
      resolved.key,
      runtime.env,
    );
    await notifyDesignChanged(runtime, resolved.designId, ctx);
    return { designId: resolved.designId, report, reportsDir: REPORTS_DIR };
  }

  if (input.op === "resolve_comments") {
    const result = await canvasStore.resolveComments(resolved.dir, resolved.slug, input.resolutions, nowMs, resolved.key, runtime.env);
    let revisionId: string | undefined;
    if (result.resolved.length > 0) {
      const summary = input.resolutions.map(r => r.note.trim()).filter(Boolean).slice(0, 3).join("; ").slice(0, 480);
      const snap = await canvasStore.captureRevisionSnapshot(
        resolved.dir,
        resolved.slug,
        { trigger: "resolve", commentNumbers: result.resolved, ...(summary ? { summary } : {}), now: nowMs },
        resolved.key,
        runtime.env,
      ).catch(() => null);
      revisionId = snap?.id;
    }
    await notifyDesignChanged(runtime, resolved.designId, ctx);
    return { designId: resolved.designId, ...result, ...(revisionId ? { revisionId } : {}) };
  }

  if (input.op === "set_tweaks") {
    const { unused } = await canvasStore.setTweaks(resolved.dir, resolved.slug, input.tweaks, resolved.key, runtime.env);
    await notifyDesignChanged(runtime, resolved.designId, ctx);
    return { designId: resolved.designId, count: input.tweaks.length, unused };
  }

  // add_reference
  if (!path.isAbsolute(input.source) || input.source.includes("\0")) {
    throw new AdminError("VALIDATION_ERROR", `source must be an absolute path: ${input.source}`);
  }
  if (isSensitivePath(input.source, runtime.env)) {
    throw new AdminError("VALIDATION_ERROR", t("serverFiles.sensitive", { name: path.basename(input.source) || input.source }));
  }
  const ext = path.extname(input.source).toLowerCase();
  if (![".png", ".jpg", ".jpeg", ".webp", ".heic", ".heif"].includes(ext)) {
    throw new AdminError("VALIDATION_ERROR", `Unsupported image extension: ${ext || "(none)"}`);
  }
  const realSource = await realpath(input.source).catch(() => null);
  if (!realSource) throw new AdminError("NOT_FOUND", `Reference file not found: ${input.source}`);
  if (await isSensitiveRealPath(realSource, runtime.env)) {
    throw new AdminError("VALIDATION_ERROR", t("serverFiles.sensitive", { name: path.basename(input.source) || input.source }));
  }
  const info = await stat(realSource).catch(() => null);
  if (!info?.isFile()) throw new AdminError("NOT_FOUND", `Reference file not found: ${input.source}`);
  if (info.size > 25 * 1024 * 1024) throw new AdminError("VALIDATION_ERROR", `Reference image exceeds 25 MB limit (${info.size} bytes)`);
  const magic = Buffer.alloc(16);
  const fh = await open(realSource, "r").catch(() => null);
  if (!fh) throw new AdminError("NOT_FOUND", `Reference file unreadable: ${input.source}`);
  try {
    const { bytesRead } = await fh.read(magic, 0, 16, 0);
    if (!looksLikeImage(magic.subarray(0, bytesRead))) {
      throw new AdminError("VALIDATION_ERROR", `File is not a supported image: ${input.source}`);
    }
  } finally {
    await fh.close().catch(() => undefined);
  }
  const read = await canvasStore.readManifest(resolved.dir, resolved.slug, resolved.key, runtime.env);
  if (!read.manifest) throw new AdminError("NOT_FOUND", read.error);
  const pair = input.pairWith ? read.manifest.artboards.find(a => a.id === input.pairWith) : undefined;
  if (input.pairWith && !pair) throw new AdminError("NOT_FOUND", `Artboard ${input.pairWith} not found in ${resolved.designId}`);
  const existingIds = new Set(read.manifest.artboards.map(a => a.id));
  let id = referenceArtboardId(input.title);
  for (let n = 2; existingIds.has(id); n++) id = `${referenceArtboardId(input.title)}-${n}`;
  const pluginDirs = await runtime.resolvePluginDirs().catch(() => []);
  const outFile = path.join(resolved.dir, "references", `${id}.webp`);
  const compressed = await compressToWebp(realSource, outFile, { pluginDirs, allowOriginalFallback: true });
  if (compressed.width < 160 || compressed.width > 4096 || compressed.height < 120 || compressed.height > 8192) {
    await rm(outFile, { force: true }).catch(() => undefined);
    throw new AdminError(
      "VALIDATION_ERROR",
      `Reference image is ${compressed.width}x${compressed.height}, outside the artboard range (160-4096 wide, 120-8192 high)`,
    );
  }
  const artboard: Artboard = {
    id,
    title: input.title,
    kind: "image",
    file: `references/${id}.webp`,
    width: compressed.width,
    height: compressed.height,
    group: pair?.group ?? pair?.title ?? input.title,
    ...(input.pairWith ? { pairWith: input.pairWith } : {}),
    ...(input.note ? { note: input.note } : {}),
  };
  await canvasStore.addArtboard(resolved.dir, resolved.slug, artboard, input.pairWith, resolved.key, runtime.env);
  await notifyDesignChanged(runtime, resolved.designId, ctx);
  return { designId: resolved.designId, artboardId: id, width: compressed.width, height: compressed.height, bytes: compressed.bytes };
}

// ---- 10. design_check --------------------------------------------------------------

export async function checkDesign(runtime: AdminRuntime, raw: AdminDesignCheckInput, ctx: AdminContext = {}) {
  const input = adminDesignCheckInputSchema.parse(raw);
  const target = input.designId ?? input.slug;
  if (!target) throw new AdminError("VALIDATION_ERROR", "designId (or slug) is required");
  const resolved = await resolveDesign(runtime, target, ctx);
  const read = await canvasStore.readManifest(resolved.dir, resolved.slug, resolved.key, runtime.env);
  if (!read.manifest) throw new AdminError("NOT_FOUND", read.error);
  let artboardFile: string | undefined;
  if (input.artboardId) {
    const board = read.manifest.artboards.find((a) => a.id === input.artboardId);
    if (!board) throw new AdminError("NOT_FOUND", `Artboard not found: ${input.artboardId}`);
    artboardFile = board.file;
  }
  const collected = await collectDesignCheckSources(resolved.dir, read.manifest);
  const archetype = effectiveDesignArchetype(read.manifest);
  const categoryFilter = input.categories?.length ? new Set<FindingCategory>(input.categories) : null;
  const missingFindings = missingFilesToFindings(collected.missingFiles).filter(
    (f) => (!artboardFile || f.file === artboardFile) && (!categoryFilter || categoryFilter.has(f.category)),
  );
  const findings = [
    ...missingFindings,
    ...checkPages(collected.sources, {
      archetype,
      artboardCount: collected.artboardCount,
      artboardTargets: collected.activeHtmlFiles,
      ...(input.categories?.length ? { categories: input.categories } : {}),
      ...(artboardFile ? { artboardFile } : {}),
    }),
  ];
  const errors = findings.filter(f => f.level === "error").length;
  const warnings = findings.length - errors;
  const byCategory = summarizeFindingsByCategory(findings);
  return {
    designId: resolved.designId,
    pages: collected.pages.length,
    stylesheets: collected.stylesheets.length,
    errors,
    warnings,
    byCategory,
    findings,
  };
}

// ---- 11. design_transition ---------------------------------------------------------

export async function transitionDesign(runtime: AdminRuntime, raw: AdminDesignTransitionInput, ctx: AdminContext = {}) {
  assertWritableActor(ctx, "designs");
  const input = adminDesignTransitionInputSchema.parse(raw);
  const resolved = await resolveDesign(runtime, input.designId, ctx);
  const ts = runtime.now();
  const nowIso = new Date(ts).toISOString();

  let resolvedTaskId = input.taskId;
  if (resolvedTaskId && isShortUuidPrefix(resolvedTaskId)) {
    const hit = await resolveTaskId(runtime.boards, resolvedTaskId, { includeDeleted: false }).catch(err => {
      if (err instanceof AdminError && err.code === "VALIDATION_ERROR") throw err;
      return null;
    });
    if (hit) resolvedTaskId = hit.item.id;
  }

  if (input.action === "submit_review") {
    const workflow = await canvasStore.submitReview(resolved.dir, resolved.slug, nowIso, resolved.key, runtime.env);
    const snap = await canvasStore.captureRevisionSnapshot(resolved.dir, resolved.slug, { trigger: "review", now: ts }, resolved.key, runtime.env).catch(() => null);
    await notifyDesignChanged(runtime, resolved.designId, ctx);
    return { designId: resolved.designId, state: workflow.state, workflow, ...(snap ? { revisionSnapshotId: snap.id } : {}) };
  }
  if (input.action === "start_revision") {
    const workflow = await canvasStore.startRevision(resolved.dir, resolved.slug, input.reason, nowIso, resolved.key, runtime.env);
    await notifyDesignChanged(runtime, resolved.designId, ctx);
    return { designId: resolved.designId, state: workflow.state, workflow };
  }
  if (input.action === "start_implementing") {
    const res = await canvasStore.reconcileDesignWorkflow(
      resolved.dir,
      resolved.slug,
      {
        targetState: "implementing",
        actor: "agent",
        reason: input.reason || input.summary || "Started implementation",
        evidence: {
          ...(input.commit ? { commit: input.commit } : {}),
          ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
        },
        ...(input.force ? { force: true } : {}),
      },
      nowIso,
      resolved.key,
      runtime.env,
    );
    if (!res.changed && res.workflow.userLockedState && !input.force && res.workflow.state !== "implementing") {
      throw new AdminError("FORBIDDEN_AGENT_ACTION", `Design ${resolved.designId} state was locked by the user; pass force=true only on explicit user instruction`);
    }
    await notifyDesignChanged(runtime, resolved.designId, ctx);
    return { designId: resolved.designId, state: res.workflow.state, workflow: res.workflow };
  }
  if (input.action === "mark_delivered") {
    const res = await canvasStore.reconcileDesignWorkflow(
      resolved.dir,
      resolved.slug,
      {
        targetState: "delivered",
        actor: "agent",
        reason: input.summary || input.reason || "Design implemented and verified",
        evidence: {
          ...(input.commit ? { commit: input.commit } : {}),
          ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
        },
        delivery: {
          ...(input.commit ? { commit: input.commit } : {}),
          ...(input.branch ? { branch: input.branch } : {}),
          ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
          summary: input.summary || input.reason || "Design implemented and delivered",
        },
        convergeRemainingOpen: input.convergeOpenDecisions !== false,
        ...(input.force ? { force: true } : {}),
      },
      nowIso,
      resolved.key,
      runtime.env,
    );
    if (!res.changed && res.workflow.userLockedState && !input.force && res.workflow.state !== "delivered") {
      throw new AdminError("FORBIDDEN_AGENT_ACTION", `Design ${resolved.designId} state was locked by the user; pass force=true only on explicit user instruction`);
    }
    await notifyDesignChanged(runtime, resolved.designId, ctx);
    return { designId: resolved.designId, state: res.workflow.state, workflow: res.workflow, settledDecisionIds: res.settledDecisionIds };
  }
  const archived = input.action === "archive";
  const meta = await updateDesignMeta(resolved.key, resolved.slug, { archived }, runtime.env);
  await notifyDesignChanged(runtime, resolved.designId, ctx);
  return { designId: resolved.designId, archived: Boolean(meta.archived) };
}

// ---- 12. design_share --------------------------------------------------------------

export async function shareDesign(runtime: AdminRuntime, raw: AdminDesignShareInput, ctx: AdminContext = {}) {
  const input = adminDesignShareInputSchema.parse(raw);
  if (input.action !== "list") assertWritableActor(ctx, "design shares");
  const root = reportRoot(runtime.env);
  if (input.action === "list") {
    const exports = await listExportRecords({ root });
    return { exports: exports.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
  }
  if (input.action === "stop") {
    return stopExport(input.exportId, { root });
  }
  const resolved = await resolveDesign(runtime, input.designId, ctx);
  const cliPath = runtime.cliPath ?? (runtime.resolveCliPath ? await runtime.resolveCliPath().catch(() => null) : null);
  return publishReport({
    root,
    env: runtime.env,
    ...(cliPath ? { cliPath } : {}),
    request: {
      scope: "design",
      designDir: resolved.dir,
      key: resolved.key,
      slug: resolved.slug,
      ...(input.title ? { title: input.title } : {}),
    },
    ...(input.local ? { local: true } : {}),
    ...(input.host ? { host: input.host } : {}),
    ...(input.port ? { port: input.port } : {}),
  });
}
