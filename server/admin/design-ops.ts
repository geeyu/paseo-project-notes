import { randomBytes } from "node:crypto";
import { mkdir, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  adminDesignCheckInputSchema,
  adminDesignCreateInputSchema,
  adminDesignMutateInputSchema,
  adminDesignShareInputSchema,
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
  README_FILE,
  REPORTS_DIR,
  type Artboard,
  type DesignArchetype,
  type DesignDecision,
  type DesignKind,
  type Manifest,
} from "../../shared/canvas/design";
import { inferDesignIntent } from "../../shared/canvas/intent";
import { effectiveItemPoolId } from "../../shared/display-labels";
import { designRef } from "../../shared/links";
import { INBOX_PROJECT_ID } from "../../shared/schema";
import { t } from "../../shared/text";
import type { Finding, FindingCategory } from "../canvas/check";
import type { UiTokenTheme } from "../canvas/generated-presets";
import {
  designAuthoringGuide,
  designGuide,
  formatDesignCheckNextStep,
  starterArtboardHtml,
  type DesignCheckFixSummaryItem,
} from "../canvas/guide";
import * as canvasStore from "../canvas/store";
import { loadColdCheck, loadColdExport } from "../cold-loader";
import {
  forkVersionNode,
  readDesignMeta,
  renameLibraryDesign,
  saveVersionNode,
  switchVersionNode,
  updateDesignMeta,
  updateDesignMetaInTx,
} from "../design-library";
import { isSensitivePath, isSensitiveRealPath } from "../sensitive-path";
import { generateDesignKey } from "../links";
import { listExportRecords } from "../report/export-store";
import { reportRoot } from "../report/types";
import { DesignWorkflowService } from "../services/design-workflow-service";
import { pluginDataRoot } from "../store";
import { enqueueUnifiedDbWrite, openUnifiedDb, unifiedDbPath, withUnifiedTx } from "../unified-db";
import {
  AdminError,
  assertWritableActor,
  designsRoot,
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
  return starterArtboardHtml({
    title,
    artboardTitle,
    archetype,
    ...(theme ? { theme } : {}),
  });
}

function buildFixSummary(findings: readonly Finding[]): DesignCheckFixSummaryItem[] {
  const byRule = new Map<string, DesignCheckFixSummaryItem>();
  for (const finding of findings) {
    const existing = byRule.get(finding.rule);
    const hint = finding.hint ?? finding.message;
    if (!existing) {
      byRule.set(finding.rule, {
        rule: finding.rule,
        level: finding.level,
        category: finding.category,
        count: 1,
        hint,
      });
    } else {
      existing.count += 1;
      if (finding.level === "error" && existing.level !== "error") {
        existing.level = "error";
        existing.hint = hint;
      }
    }
  }
  return [...byRule.values()].sort((a, b) => {
    if (a.level !== b.level) return a.level === "error" ? -1 : 1;
    if (b.count !== a.count) return b.count - a.count;
    return a.rule.localeCompare(b.rule);
  });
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

/** Unified `design_mutate` input schema sourced directly from `shared/admin-contract.ts`. */
export const designMutateInputSchema = adminDesignMutateInputSchema;
export type ExtendedAdminDesignMutateInput = AdminDesignMutateInput;

// ---- 8. design_create --------------------------------------------------------------

export async function createDesign(runtime: AdminRuntime, raw: AdminDesignCreateInput, ctx: AdminContext = {}) {
  assertWritableActor(ctx, "designs");
  const input = adminDesignCreateInputSchema.parse(raw);

  const workspaceId = input.workspaceId ?? ctx.workspaceId ?? null;
  const linkIndex = workspaceId ? await runtime.links.snapshotIndex().catch(() => null) : null;

  // Resolve and validate all taskIds (including 8+ hex char prefixes) before creating design files on disk.
  // When `taskIds` is omitted (`undefined`) in a Space with bound active tasks, auto-link active tasks
  // (non-done, non-deleted; prioritizing `doing` tasks). Explicit `taskIds: []` remains standalone.
  let taskIds: string[];
  if (input.taskIds !== undefined) {
    const resolvedTaskIds: string[] = [];
    for (const rawTaskId of input.taskIds) {
      const resolvedTask = await resolveTaskId(runtime.boards, rawTaskId, { includeDeleted: false });
      if (resolvedTask.item.kind !== "task") {
        throw new AdminError("NOT_FOUND", `Task not found: ${rawTaskId}`);
      }
      resolvedTaskIds.push(resolvedTask.item.id);
    }
    taskIds = [...new Set(resolvedTaskIds)];
  } else if (workspaceId) {
    const spaceTaskIds = linkIndex?.tasksBySpace.get(workspaceId) ?? [];
    const activeTasks: Array<{ id: string; status: string; updatedAt: string }> = [];
    if (spaceTaskIds.length > 0) {
      if (typeof runtime.boards.getItemsByIds === "function") {
        const hitMap = await runtime.boards.getItemsByIds(spaceTaskIds, { includeDeleted: false }).catch(() => new Map());
        for (const tid of spaceTaskIds) {
          const hit = hitMap.get(tid);
          if (hit && hit.item.deletedAt === null && hit.item.kind === "task" && hit.item.status !== "done") {
            activeTasks.push({ id: hit.item.id, status: hit.item.status, updatedAt: hit.item.updatedAt });
          }
        }
      } else {
        for (const tid of spaceTaskIds) {
          const hit = await runtime.boards.getItem(tid).catch(() => null);
          if (hit && hit.item.deletedAt === null && hit.item.kind === "task" && hit.item.status !== "done") {
            activeTasks.push({ id: hit.item.id, status: hit.item.status, updatedAt: hit.item.updatedAt });
          }
        }
      }
    }
    activeTasks.sort((a, b) => {
      const aDoing = a.status === "doing" ? 1 : 0;
      const bDoing = b.status === "doing" ? 1 : 0;
      if (aDoing !== bDoing) return bDoing - aDoing;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    const doingTasks = activeTasks.filter(item => item.status === "doing");
    taskIds = (doingTasks.length > 0 ? doingTasks : activeTasks).map(item => item.id);
  } else {
    taskIds = [];
  }

  let projectId: string | null;
  if (input.projectId === "unassigned" || input.projectId === null) {
    projectId = null;
  } else if (input.projectId !== undefined) {
    const trimmed = input.projectId.trim();
    projectId = trimmed && trimmed !== INBOX_PROJECT_ID ? trimmed : null;
  } else {
    const spaceProject = workspaceId ? (linkIndex?.projectBySpace.get(workspaceId) ?? null) : null;
    projectId = spaceProject && spaceProject !== INBOX_PROJECT_ID ? spaceProject : null;
    if (!projectId && taskIds.length > 0) {
      const primaryTaskHit = await runtime.boards.getItem(taskIds[0]!).catch(() => null);
      const taskPool = primaryTaskHit ? effectiveItemPoolId(primaryTaskHit.item) : null;
      if (taskPool) projectId = taskPool;
    }
  }

  let projectName = "";
  if (projectId) {
    const tax = await runtime.taxonomy.read().catch(() => null);
    projectName = tax?.pools.find(p => p.id === projectId)?.name ?? "";
  }

  const templateScaffold = input.templateId
    ? await (await loadColdExport({ ...(ctx.paseo ? { paseo: ctx.paseo } : {}), ...(runtime.env ? { env: runtime.env } : {}) })).loadTemplateScaffold(
        input.templateId,
        {
          title: input.title,
          ...(input.description ? { description: input.description } : {}),
          ...(projectName ? { projectName } : {}),
        },
        {
          env: runtime.env,
          ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
        },
      )
    : null;

  const inferredIntent = inferDesignIntent(`${input.title} ${input.description ?? ""}`);
  const archetype: DesignArchetype = input.archetype ?? templateScaffold?.archetype ?? (input.kind === "one-pager" ? (inferredIntent.archetype === "diagram" ? "diagram" : "spec") : inferredIntent.archetype);
  const kind: DesignKind = input.kind ?? templateScaffold?.kind ?? defaultKindForArchetype(archetype);
  const effectiveTheme = input.theme ?? templateScaffold?.theme;
  const manifestArtboards = input.artboards?.length
    ? input.artboards.map(ab => ({ ...ab, file: ab.file ?? `${ab.id}.html` }))
    : (templateScaffold?.artboards ?? []);
  const manifest: Manifest = manifestSchema.parse({
    version: 1,
    title: input.title,
    kind,
    archetype,
    ...(input.description ? { description: input.description } : {}),
    ...(input.overview ? { overview: input.overview } : {}),
    ...(input.stages ? { stages: input.stages } : {}),
    artboards: manifestArtboards,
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
    await writeFile(path.join(dir, README_FILE), designGuide(archetype), "utf8");
    if (templateScaffold?.tokensCss && !input.theme) {
      await writeFile(path.join(dir, "tokens.css"), templateScaffold.tokensCss, "utf8");
    } else if (effectiveTheme) {
      const { UI_TOKEN_PRESET_CSS } = await loadColdExport({
        ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
        ...(runtime.env ? { env: runtime.env } : {}),
      });
      await writeFile(path.join(dir, "tokens.css"), UI_TOKEN_PRESET_CSS[effectiveTheme], "utf8");
    }
    for (const artboard of manifest.artboards) {
      if (artboardKind(artboard) !== "html") continue;
      const templated = templateScaffold?.files[artboard.file];
      const outPath = path.resolve(dir, artboard.file);
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, templated ?? placeholderHtml(manifest.title, artboard.title, archetype, effectiveTheme), "utf8");
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  const ref = designRef(key, input.slug);

  const supportsInTxLinks =
    typeof runtime.links.linkInTx === "function"
    && typeof runtime.links.setDesignTasksInTx === "function";

  try {
    if (supportsInTxLinks) {
      const dataRoot = runtime.links.file ? path.dirname(runtime.links.file) : pluginDataRoot(runtime.env);
      const dbPath = unifiedDbPath(dataRoot, runtime.env);
      await enqueueUnifiedDbWrite(dbPath, async () => {
        const db = openUnifiedDb(dataRoot, runtime.env);
        withUnifiedTx(db, () => {
          if (projectId) {
            runtime.links.linkInTx(
              { relation: "design_project", fromType: "design", fromId: ref, toType: "project", toId: projectId },
              db,
            );
          }
          if (taskIds.length > 0) {
            runtime.links.setDesignTasksInTx(ref, taskIds, "primary", db);
          }
          if (input.bindCurrentSpace && workspaceId) {
            runtime.links.linkInTx(
              {
                relation: "design_space",
                fromType: "design",
                fromId: ref,
                toType: "space",
                toId: workspaceId,
                ...(ctx.agentId ? { agentId: ctx.agentId } : {}),
              },
              db,
            );
          }
          updateDesignMetaInTx(db, key, input.slug, {
            ...(projectId ? { poolId: projectId } : {}),
            ...(taskIds[0] ? { noteId: taskIds[0] } : {}),
            workflowState: "drafting",
          });
        });
      });
    } else {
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
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  await notifyDesignChanged(runtime, ref, ctx, [workspaceId]);

  return {
    designId: ref,
    key,
    slug: input.slug,
    archetype,
    ...(input.templateId ? { templateId: input.templateId } : {}),
    ...(effectiveTheme ? { theme: effectiveTheme, tokensFile: path.join(dir, "tokens.css") } : {}),
    directory: dir,
    manifest,
    authoringGuide: designAuthoringGuide({
      archetype,
      ...(input.theme ? { theme: input.theme } : {}),
      designId: ref,
      directory: dir,
      artboards: manifest.artboards.map((a) => ({ id: a.id, title: a.title, file: a.file })),
    }),
    links: {
      projectId,
      taskIds,
      workspaceIds: input.bindCurrentSpace && workspaceId ? [workspaceId] : [],
    },
  };
}

// ---- 9. design_mutate --------------------------------------------------------------

export async function mutateDesign(
  runtime: AdminRuntime,
  raw: AdminDesignMutateInput | ExtendedAdminDesignMutateInput,
  ctx: AdminContext = {},
) {
  assertWritableActor(ctx, "designs");
  const input = designMutateInputSchema.parse(raw);
  const resolved = await resolveDesign(runtime, input.designId, ctx);
  const designMetaMap = await readDesignMeta(runtime.env).catch(() => ({} as Record<string, { archived?: boolean }>));
  if (designMetaMap[resolved.designId]?.archived === true) {
    throw new AdminError(
      "FORBIDDEN_AGENT_ACTION",
      `DESIGN_ARCHIVED: Design ${resolved.designId} is archived and read-only; unarchive it before editing`,
    );
  }
  const nowMs = runtime.now();
  const nowIso = new Date(nowMs).toISOString();

  if (input.op === "save_version") {
    const res = await saveVersionNode(resolved.dir, {
      ...(input.label ? { label: input.label } : {}),
      ...(input.note ? { note: input.note } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
      approved: false, // Agents cannot self-approve designs (`agent_cannot_approve_design`).
      createdBy: "agent",
      nowIso,
      env: runtime.env,
      designKey: resolved.key,
      slug: resolved.slug,
      upsertDbState: true,
    });
    await notifyDesignChanged(runtime, resolved.designId, ctx);
    return { designId: resolved.designId, versionNode: res.versionNode, workflow: res.workflow };
  }

  if (input.op === "fork_version") {
    try {
      const res = await forkVersionNode(resolved.dir, {
        ...(input.fromVersionId ? { fromVersionId: input.fromVersionId } : {}),
        branch: input.branch,
        ...(input.label ? { label: input.label } : {}),
        ...(input.note ? { note: input.note } : {}),
        createdBy: "agent",
        nowIso,
        env: runtime.env,
        designKey: resolved.key,
        slug: resolved.slug,
        upsertDbState: true,
      });
      await notifyDesignChanged(runtime, resolved.designId, ctx);
      return { designId: resolved.designId, ...res };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("FORBIDDEN_AGENT_ACTION")) throw new AdminError("FORBIDDEN_AGENT_ACTION", msg);
      throw error;
    }
  }

  if (input.op === "switch_version") {
    try {
      const res = await switchVersionNode(resolved.dir, input.versionId, {
        createdBy: "agent",
        nowIso,
        env: runtime.env,
        designKey: resolved.key,
        slug: resolved.slug,
        upsertDbState: true,
      });
      await notifyDesignChanged(runtime, resolved.designId, ctx);
      return { designId: resolved.designId, ...res };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("FORBIDDEN_AGENT_ACTION")) throw new AdminError("FORBIDDEN_AGENT_ACTION", msg);
      throw error;
    }
  }

  if (input.op === "set_primary_version") {
    throw new AdminError(
      "FORBIDDEN_AGENT_ACTION",
      "Agents cannot set the canonical primary version; only the user can",
    );
  }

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
  const { compressToWebp } = await loadColdExport({
    ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
    ...(runtime.env ? { env: runtime.env } : {}),
  });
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
  const {
    checkPages,
    summarizeFindingsByCategory,
    collectDesignCheckSources,
    missingFilesToFindings,
  } = await loadColdCheck({
    ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
    ...(runtime.env ? { env: runtime.env } : {}),
  });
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
  const fixSummary = buildFixSummary(findings);
  const nextStep = formatDesignCheckNextStep(errors, warnings, fixSummary);
  return {
    designId: resolved.designId,
    pages: collected.pages.length,
    stylesheets: collected.stylesheets.length,
    errors,
    warnings,
    byCategory,
    fixSummary,
    nextStep,
    findings,
  };
}

// ---- 11. design_transition ---------------------------------------------------------

export async function transitionDesign(runtime: AdminRuntime, raw: AdminDesignTransitionInput, ctx: AdminContext = {}) {
  const workflowService = new DesignWorkflowService({
    links: runtime.links,
    stateBus: runtime.stateBus,
    outbox: runtime.outbox,
    env: runtime.env,
    onHostObserved: runtime.onHostObserved,
  });
  return workflowService.transitionAdminDesign(runtime, raw, ctx);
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
    const { stopExport } = await loadColdExport({
      ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
      ...(runtime.env ? { env: runtime.env } : {}),
    });
    return stopExport(input.exportId, { root });
  }
  const resolved = await resolveDesign(runtime, input.designId, ctx);
  const cliPath = runtime.cliPath ?? (runtime.resolveCliPath ? await runtime.resolveCliPath().catch(() => null) : null);
  const { publishReport } = await loadColdExport({
    ...(ctx.paseo ? { paseo: ctx.paseo } : {}),
    ...(runtime.env ? { env: runtime.env } : {}),
  });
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
