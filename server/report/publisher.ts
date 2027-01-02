import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { injectDesignShareFrameScript, renderDemoRedirectHtml, renderDesignShareHtml } from "../../shared/design-share-html";
import { effectiveItemPoolId, resolveSpaceDisplayTitle } from "../../shared/display-labels";
import { currentLanguage } from "../../shared/i18n";
import { designRef } from "../../shared/links";
import {
  exportRecordSchema,
  exportSnapshotSchema,
  formatShareUrl,
  isSafeRelativeFile,
  renderDesignPlayerHtml,
  renderReportIndexHtml,
  reportExportRequestSchema,
  sanitizeLocalPaths,
  type ReportDesign,
  type ReportExportRequestInput,
  type ReportLaunch,
  type ReportNote,
  type ReportSpacePage,
} from "../../shared/report";
import { INBOX_PROJECT_ID } from "../../shared/schema";
import { t } from "../../shared/text";
import { assertSafeSegment, copyDesignTree, DesignLibrary, REPORT_LIBRARY_KEY } from "../design-library";
import { LinkStore } from "../links";
import {
  listShareHostCandidates,
  readShareConfig,
  selectReportHost,
} from "../report-server/config";
import { ensureHubServer } from "../report-server/hub-process";
import { paseoHome } from "../store";
import {
  activateExportRecord,
  defaultLoadBoard,
  defaultLoadLaunches,
  defaultLoadSpacePages,
  isSameDesignShare,
  listExportRecords,
  loadPoolNames,
  loadTaskTitlesByIds,
  removeObsoleteExportDirs,
  upsertExportRecord,
} from "./export-store";
import {
  readDesignComments,
  readDesignManifest,
  readDesignShareExtras,
  trimComments,
  trimNote,
} from "./manifest";
import {
  cleanEntityName,
  EXPORT_DESIGN_MAX_FILE_BYTES,
  EXPORT_DESIGN_MAX_TOTAL_BYTES,
  exportsDirectory,
  reportRoot,
  resolveTaxonomyPoolName,
  SHARE_ID_RE,
  type BuildExportDeps,
  type BuildExportResult,
  type DesignManifestData,
  type PublishedDesignReport,
  type PublishReportOptions,
} from "./types";

const EXPORT_DESIGN_EXCLUDES = ["comments.json", "workflow.json", "reports.json", "reports", "tweaks.json", "design.json"] as const;

/** Global total byte cap across all designs copied into a single export bundle (256 MiB). */
export const EXPORT_BUNDLE_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

/** Builds one self-contained export folder (snapshot.json + index.html + player.html + copied design files) and records it. */
export async function buildExport(
  input: ReportExportRequestInput,
  deps: BuildExportDeps & { maxBundleBytes?: number } = {},
): Promise<BuildExportResult> {
  const request = reportExportRequestSchema.parse(input);
  const env = deps.env ?? process.env;
  const root = path.resolve(deps.root ?? reportRoot(env));
  const now = deps.now ?? (() => new Date());
  const createdAt = now().toISOString();
  const id = `exp-${createdAt.replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(4).toString("hex")}`;
  const shareId = deps.shareId && SHARE_ID_RE.test(deps.shareId) ? deps.shareId : randomBytes(16).toString("hex");
  const library = deps.library ?? new DesignLibrary(path.join(root, "designs"), { now });
  const exportDir = path.join(exportsDirectory(root), id);

  let notes: ReportNote[] = [];
  let designs: ReportDesign[] = [];
  let designSnapshot: BuildExportResult["designSnapshot"];
  let resolvedDesignKey: string | undefined;
  let resolvedDesignSlug: string | undefined;
  let resolvedPoolName: string | undefined;
  const designsToCopy: Array<{ sourceDir: string; target: string }> = [];
  const designArchetypes = new Map<string, string>();
  let title = request.title?.trim() || t("serverReport.defaultExportTitle");
  let spacePages: ReportSpacePage[] | undefined;
  let launches: ReportLaunch[] | undefined;
  let designTaskTitles = new Map<string, string>();

  if (request.scope === "design") {
    if (!request.designDir) throw new Error(t("serverReport.designDirRequired"));
    const sourceDir = path.resolve(request.designDir);
    const info = await stat(sourceDir).catch(() => null);
    if (!info?.isDirectory()) throw new Error(t("serverReport.designDirMissing", { dir: request.designDir }));
    const manifest = await readDesignManifest(sourceDir);
    const slug = assertSafeSegment(request.slug ?? path.basename(sourceDir), t("serverDesign.segmentDesignSlug"));
    const key = assertSafeSegment(request.key ?? slug, t("serverDesign.segmentLibraryKey"));
    resolvedDesignKey = key;
    resolvedDesignSlug = slug;
    title = request.title?.trim() || manifest.title || slug;
    const result = await library.snapshotDesign({ key, slug, sourceDir, title });
    designSnapshot = { key, slug, commit: result.commit, previous: result.previous, snapshotCreated: true };
    const comments = request.include.comments ? await readDesignComments(sourceDir) : undefined;
    const extras = await readDesignShareExtras(sourceDir);
    const referencedTaskIds = new Set<string>();
    if (extras.workflow.delivery?.taskId) referencedTaskIds.add(extras.workflow.delivery.taskId);
    for (const decision of extras.workflow.decisions) {
      if (decision.evidence?.taskId) referencedTaskIds.add(decision.evidence.taskId);
    }
    if (referencedTaskIds.size > 0) {
      designTaskTitles = await loadTaskTitlesByIds(root, referencedTaskIds, deps, request);
    }
    const exportPath = `designs/${slug}`;
    if (manifest.archetype) designArchetypes.set(exportPath, manifest.archetype);
    designs = [{
      key,
      slug,
      title: manifest.title || title,
      ...(manifest.description ? { description: manifest.description } : {}),
      ...(manifest.kind ? { kind: manifest.kind } : {}),
      ...(manifest.overview ? { overview: manifest.overview } : {}),
      ...(manifest.stages?.length ? { stages: manifest.stages } : {}),
      workflow: extras.workflow,
      ...(extras.reports.length ? { reports: extras.reports } : {}),
      artboards: manifest.artboards.map(artboard => ({ ...artboard, relPath: `${exportPath}/${artboard.file}` })),
      ...(manifest.connections?.length ? { connections: manifest.connections } : {}),
      ...(manifest.storyOrder?.length ? { storyOrder: manifest.storyOrder } : {}),
      snapshotPath: `designs/${result.dir}`,
      exportPath,
      lastCommit: result.commit,
      ...(comments?.length ? { comments } : {}),
    }];
    designsToCopy.push({ sourceDir, target: slug });
  } else {
    const poolId = request.poolId?.trim();
    const wanted = request.boardPath?.trim();
    let scopedNoteIds: Set<string> | null = null;
    const poolNames = request.include.notes || (request.scope === "pool" && Boolean(poolId))
      ? await loadPoolNames(root)
      : new Map<string, string>();
    const needBoard = request.include.notes || request.include.designs || request.include.spacePages || request.include.launches;
    const data = needBoard
      ? (deps.loadBoard ? await deps.loadBoard(request) : await defaultLoadBoard(root))
      : null;
    const names = new Map<string, string>([[INBOX_PROJECT_ID, t("board.inbox")]]);
    const itemTitles = new Map<string, string>();
    if (data) {
      for (const project of data.projects ?? []) {
        const clean = cleanEntityName(project.name);
        if (clean) names.set(project.id, clean);
      }
      for (const board of data.boards) {
        for (const item of board.items) {
          if (item.id && item.title) itemTitles.set(item.id, item.title);
        }
      }
      const rows = data.boards.flatMap(board => board.items.map(item => ({ item, boardProjectId: board.projectId })));
      const byBoard = wanted
        ? rows.filter(({ item, boardProjectId }) => {
          const projectId = item.projectId || boardProjectId;
          return projectId === wanted || names.get(projectId) === wanted;
        })
        : rows;
      const selectedIds = request.scope === "tasks" ? new Set(request.itemIds ?? []) : null;
      const byPool = poolId
        ? byBoard.filter(({ item }) =>
            poolId === INBOX_PROJECT_ID
              ? effectiveItemPoolId(item) === null
              : effectiveItemPoolId(item) === poolId,
          )
        : byBoard;
      const scoped = request.scope === "board" ? byBoard.filter(({ item }) => !item.deletedAt)
        : request.scope === "tasks" ? (selectedIds ? byBoard.filter(({ item }) => selectedIds.has(item.id)) : [])
          : request.scope === "pool" ? byPool : byBoard;
      scopedNoteIds = new Set(scoped.map(({ item }) => item.id));
      if (request.include.notes) {
        if (data.title?.trim()) title = request.title?.trim() || data.title.trim();
        notes = scoped.map(({ item }) => {
          const projectName = item.projectId === INBOX_PROJECT_ID
            ? (names.get(INBOX_PROJECT_ID) ?? t("board.inbox"))
            : cleanEntityName(names.get(item.projectId));
          const poolName = resolveTaxonomyPoolName(item.poolId, poolNames);
          return trimNote(
            item,
            projectName,
            poolName,
            request.include.comments ? trimComments(data.comments?.[item.id]) : undefined,
          );
        });
      }
    }
    if (request.scope === "pool" && poolId) {
      resolvedPoolName = poolId === INBOX_PROJECT_ID
        ? (names.get(INBOX_PROJECT_ID) ?? t("board.inbox"))
        : (resolveTaxonomyPoolName(poolId, poolNames, names) ?? undefined);
      if (!request.title?.trim() && !data?.title?.trim() && resolvedPoolName) {
        title = resolvedPoolName;
      }
    }
    if (request.include.designs) {
      const snapshots = await library.listDesigns();
      const linkStore = deps.links ?? new LinkStore({ file: path.join(root, "links.json") });
      const linkIndex = await linkStore.snapshotIndex().catch(() => null);
      const candidates: Array<{
        key: string; slug: string; title: string; dir: string; lastCommit: string | null;
        noteIds: Set<string>;
        projectIds: Set<string>;
      }> = [];
      for (const entry of snapshots) {
        if (entry.key === REPORT_LIBRARY_KEY) continue;
        const ref = designRef(entry.key, entry.slug);
        const noteIds = new Set<string>();
        if (entry.key.startsWith("note-")) noteIds.add(entry.key.slice("note-".length));
        for (const linked of linkIndex?.tasksByDesign.get(ref) ?? []) {
          noteIds.add(linked.taskId);
        }
        const projectIds = new Set<string>();
        const directProject = linkIndex?.projectByDesign.get(ref);
        if (directProject) projectIds.add(directProject);
        for (const wsId of linkIndex?.spacesByDesign.get(ref) ?? []) {
          const spaceProject = linkIndex?.projectBySpace.get(wsId);
          if (spaceProject) projectIds.add(spaceProject);
        }
        candidates.push({
          key: entry.key,
          slug: entry.slug,
          title: entry.title,
          dir: path.join(library.root, entry.key, entry.slug),
          lastCommit: entry.lastCommit,
          noteIds,
          projectIds,
        });
      }
      const includeAllDesigns = request.scope === "pool" && !poolId;
      const wantedPoolIds = new Set<string>();
      if (request.scope === "board" && wanted) {
        wantedPoolIds.add(wanted);
        for (const [pid, pname] of poolNames) {
          if (pname === wanted) wantedPoolIds.add(pid);
        }
        if (data) {
          for (const board of data.boards) {
            for (const item of board.items) {
              const pid = item.projectId || board.projectId;
              if (!item.deletedAt && (pid === wanted || names.get(pid) === wanted) && item.poolId) {
                wantedPoolIds.add(item.poolId);
              }
            }
          }
        }
      }
      const deletedNoteIds = new Set<string>();
      if (data) {
        for (const board of data.boards) {
          for (const item of board.items) {
            if (item.deletedAt) deletedNoteIds.add(item.id);
          }
        }
      }
      const inScope = (candidate: { noteIds: Set<string>; projectIds: Set<string> }): boolean => {
        if (includeAllDesigns) return true;
        if (request.scope === "pool" && poolId && candidate.projectIds.has(poolId)) return true;
        if (request.scope === "board") {
          if (wanted) {
            for (const pid of candidate.projectIds) if (wantedPoolIds.has(pid)) return true;
          } else {
            const liveLinked = [...candidate.noteIds].filter(id => !deletedNoteIds.has(id));
            if (candidate.projectIds.size > 0 || candidate.noteIds.size === 0 || liveLinked.length > 0) return true;
          }
        }
        if (!scopedNoteIds) return true;
        for (const noteId of candidate.noteIds) if (scopedNoteIds.has(noteId)) return true;
        return false;
      };
      const selected = candidates.filter(inScope).sort((a, b) => `${a.key}/${a.slug}`.localeCompare(`${b.key}/${b.slug}`));
      for (const candidate of selected) {
        let key: string, slug: string;
        try {
          key = assertSafeSegment(candidate.key, t("serverDesign.segmentLibraryKey"));
          slug = assertSafeSegment(candidate.slug, t("serverDesign.segmentDesignSlug"));
        } catch { continue; }
        const info = await stat(candidate.dir).catch(() => null);
        if (!info?.isDirectory()) continue;
        let manifest: DesignManifestData;
        try { manifest = await readDesignManifest(candidate.dir); }
        catch { manifest = { title: candidate.title, artboards: [] }; }
        const comments = request.include.comments ? await readDesignComments(candidate.dir) : undefined;
        const exportPath = `designs/${key}/${slug}`;
        if (manifest.archetype) designArchetypes.set(exportPath, manifest.archetype);
        designs.push({
          key,
          slug,
          title: manifest.title || candidate.title,
          ...(manifest.description ? { description: manifest.description } : {}),
          ...(manifest.kind ? { kind: manifest.kind } : {}),
          ...(manifest.overview ? { overview: manifest.overview } : {}),
          ...(manifest.stages?.length ? { stages: manifest.stages } : {}),
          artboards: manifest.artboards.map(artboard => ({ ...artboard, relPath: `${exportPath}/${artboard.file}` })),
          ...(manifest.connections?.length ? { connections: manifest.connections } : {}),
          ...(manifest.storyOrder?.length ? { storyOrder: manifest.storyOrder } : {}),
          snapshotPath: `designs/${key}/${slug}`,
          exportPath,
          lastCommit: candidate.lastCommit,
          ...(comments?.length ? { comments } : {}),
        });
        designsToCopy.push({ sourceDir: candidate.dir, target: `${key}/${slug}` });
      }
    }
    if (request.include.spacePages) {
      const rawPages = deps.loadSpacePages
        ? await deps.loadSpacePages(root)
        : await defaultLoadSpacePages(root, itemTitles);
      spacePages = rawPages.map(page => ({
        ...page,
        spaceTitle: resolveSpaceDisplayTitle({
          wsTitle: page.spaceTitle,
          wsName: page.spaceId,
          archived: page.status === "archived",
          untitledFallback: t("boot.spaceUntitled"),
          archivedFallback: t("boot.spaceArchivedUntitled"),
        }),
      }));
    }
    if (request.include.launches) {
      launches = deps.loadLaunches
        ? await deps.loadLaunches(root)
        : await defaultLoadLaunches(root, itemTitles);
    }
  }

  const maxBundleBytes = Math.max(
    0,
    typeof deps.maxBundleBytes === "number" && Number.isFinite(deps.maxBundleBytes)
      ? Math.trunc(deps.maxBundleBytes)
      : EXPORT_BUNDLE_MAX_TOTAL_BYTES,
  );

  await mkdir(exportDir, { recursive: true });
  try {
    let totalCopiedBytes = 0;
    for (const design of designsToCopy) {
      const remainingBytes = Math.max(0, maxBundleBytes - totalCopiedBytes);
      const copied = await copyDesignTree(design.sourceDir, path.join(exportDir, "designs", design.target), {
        maxFileBytes: EXPORT_DESIGN_MAX_FILE_BYTES,
        maxTotalBytes: Math.min(EXPORT_DESIGN_MAX_TOTAL_BYTES, remainingBytes),
        exclude: EXPORT_DESIGN_EXCLUDES,
      });
      totalCopiedBytes += copied.bytes;
      if (copied.skipped.length > 0) {
        for (const rel of copied.skipped) {
          const srcFile = path.join(design.sourceDir, ...rel.split("/"));
          const info = await lstat(srcFile).catch(() => null);
          if (!info || info.isSymbolicLink() || !info.isFile()) continue;
          if (info.size <= EXPORT_DESIGN_MAX_FILE_BYTES && totalCopiedBytes + info.size > maxBundleBytes) {
            const err = new Error(
              `EXPORT_SIZE_LIMIT_EXCEEDED: Export bundle exceeded global size limit of ${maxBundleBytes} bytes`,
            ) as Error & { code: string };
            err.code = "EXPORT_SIZE_LIMIT_EXCEEDED";
            throw err;
          }
        }
      }
    }
    // Instrument only the exported HTML copies so the sandboxed share viewer can resize each iframe cleanly.
    for (const design of designs) {
      const archetype = design.exportPath ? designArchetypes.get(design.exportPath) : undefined;
      for (const artboard of design.artboards) {
        if (artboard.kind === "image" || !/\.html?$/i.test(artboard.file) || !isSafeRelativeFile(artboard.file)) continue;
        const rel = artboard.relPath ?? (design.exportPath ? `${design.exportPath}/${artboard.file}` : "");
        if (!rel || rel.startsWith("/") || rel.includes("..")) continue;
        const target = path.join(exportDir, rel);
        const html = await readFile(target, "utf8").catch(() => null);
        if (html === null) continue;
        const next = injectDesignShareFrameScript(html, archetype ? { archetype } : undefined);
        if (next !== html) await writeFile(target, next, "utf8");
      }
    }
    const sanitizeRoots = [homedir(), paseoHome(env), root];
    const snapshot = exportSnapshotSchema.parse(sanitizeLocalPaths({
      version: 1,
      id,
      title,
      scope: request.scope,
      generatedAt: createdAt,
      snapshotAt: createdAt,
      include: request.include,
      notes,
      designs,
      ...(spacePages ? { spacePages } : {}),
      ...(launches ? { launches } : {}),
    }, sanitizeRoots));
    if (designTaskTitles.size > 0 && snapshot.designs[0]?.workflow) {
      const sanitizedTaskTitles = new Map<string, string>();
      for (const [taskId, taskTitle] of designTaskTitles) {
        sanitizedTaskTitles.set(taskId, sanitizeLocalPaths(taskTitle, sanitizeRoots));
      }
      designTaskTitles = sanitizedTaskTitles;
      const workflow = snapshot.designs[0].workflow;
      if (workflow.delivery?.taskId) {
        const resolvedTitle = sanitizedTaskTitles.get(workflow.delivery.taskId);
        if (resolvedTitle) {
          (workflow.delivery as typeof workflow.delivery & { taskTitle?: string }).taskTitle = resolvedTitle;
        }
      }
      for (const decision of workflow.decisions) {
        if (decision.evidence?.taskId) {
          const resolvedTitle = sanitizedTaskTitles.get(decision.evidence.taskId);
          if (resolvedTitle) {
            (decision.evidence as typeof decision.evidence & { taskTitle?: string }).taskTitle = resolvedTitle;
          }
        }
      }
    }
    const shareLang: "en" | "zh-CN" = currentLanguage().toLowerCase().startsWith("en") ? "en" : "zh-CN";
    const indexHtml = snapshot.scope === "design" && snapshot.designs.length === 1 && snapshot.designs[0]!.exportPath && isSafeRelativeFile(snapshot.designs[0]!.exportPath)
      ? renderDesignShareHtml(snapshot, snapshot.designs[0]!, {
          lang: shareLang,
          ...(designTaskTitles.size > 0 ? { taskTitles: designTaskTitles } : {}),
        })
      : renderReportIndexHtml(snapshot);
    await writeFile(path.join(exportDir, "snapshot.json"), `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    await writeFile(path.join(exportDir, "index.html"), indexHtml, "utf8");
    await writeFile(path.join(exportDir, "player.html"), renderDesignPlayerHtml(snapshot), "utf8");
    if (request.scope === "design") {
      await writeFile(path.join(exportDir, "demo.html"), renderDemoRedirectHtml(title, { lang: shareLang }), "utf8");
    }
    const record = exportRecordSchema.parse({
      id,
      dir: exportDir,
      title: snapshot.title,
      scope: request.scope,
      createdAt,
      snapshotAt: createdAt,
      shareId,
      host: deps.host ?? "",
      port: deps.port ?? 0,
      status: "exported",
      ...(request.scope === "design" && resolvedDesignKey ? { designKey: resolvedDesignKey } : {}),
      ...(request.scope === "design" && resolvedDesignSlug ? { designSlug: resolvedDesignSlug } : {}),
      ...(request.scope === "pool" && request.poolId ? { poolId: request.poolId } : {}),
      ...(request.scope === "pool" && resolvedPoolName ? { poolName: resolvedPoolName } : {}),
      ...(request.scope === "tasks" && request.itemIds?.length ? { itemIds: request.itemIds } : {}),
      include: request.include,
    });
    await upsertExportRecord(record, { root });
    return { record, dir: exportDir, snapshot, ...(designSnapshot ? { designSnapshot } : {}) };
  } catch (error) {
    await rm(exportDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * The shared canvas/board publish path: snapshots the design, builds the bundle and ensures the read-only LAN hub
 * serves it, then returns the shape shared/rpc.ts publishedReportSchema accepts.
 */
export async function publishReport(options: PublishReportOptions): Promise<PublishedDesignReport> {
  const env = options.env ?? process.env;
  const root = path.resolve(options.root);
  const savedConfig = await readShareConfig(root);
  const effectiveLocal = options.local ?? (options.host === undefined && savedConfig.mode === "local");
  const host = selectReportHost({ host: options.host, local: effectiveLocal });
  const port = options.port;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new Error(t("serverReport.invalidPort", { port: String(options.port) }));
  }

  let reuseShareId: string | undefined;
  let supersedeDesign: { designKey: string; designSlug: string } | undefined;
  if (options.request.scope === "design" && options.request.designDir) {
    const targetSlug = assertSafeSegment(options.request.slug ?? path.basename(path.resolve(options.request.designDir)), t("serverDesign.segmentDesignSlug"));
    const targetKey = assertSafeSegment(options.request.key ?? targetSlug, t("serverDesign.segmentLibraryKey"));
    supersedeDesign = { designKey: targetKey, designSlug: targetSlug };
    const existing = (await listExportRecords({ root }).catch(() => []))
      .filter(item => item.status === "serving" && isSameDesignShare(item, targetKey, targetSlug))
      .sort((a, b) => (Date.parse(b.snapshotAt || b.createdAt || "") || 0) - (Date.parse(a.snapshotAt || a.createdAt || "") || 0));
    if (existing[0]?.shareId && SHARE_ID_RE.test(existing[0].shareId)) {
      reuseShareId = existing[0].shareId;
    }
  }

  const result = await buildExport(options.request, {
    root,
    env,
    now: options.now,
    library: options.library,
    loadBoard: options.loadBoard,
    loadSpacePages: options.loadSpacePages,
    loadLaunches: options.loadLaunches,
    host,
    ...(port !== undefined ? { port } : {}),
    ...(reuseShareId ? { shareId: reuseShareId } : {}),
  });
  const allowAllInterfaces = options.allowAllInterfaces ?? (savedConfig.allowAllInterfaces === true || savedConfig.mode === "custom");
  const hub = await (options.ensureHub ?? ensureHubServer)({
    root,
    host,
    ...(port !== undefined ? { port } : {}),
    ...(allowAllInterfaces ? { allowAllInterfaces: true } : {}),
    ...(options.cliPath ? { cliPath: options.cliPath } : {}),
  });
  const rawUrl = `http://${hub.host}:${hub.port}/s/${result.record.shareId}/`;
  const { record: updated, replacedDirs } = await activateExportRecord(
    root,
    result.record.id,
    { host: hub.host, port: hub.port, url: rawUrl, status: "serving" },
    supersedeDesign,
  );
  if (!updated) throw new Error(t("serverReport.recordWriteFailed"));
  if (replacedDirs.length) await removeObsoleteExportDirs(root, replacedDirs, updated.dir);
  const url = options.host === undefined && options.local === undefined
    ? formatShareUrl(rawUrl, savedConfig, listShareHostCandidates())
    : rawUrl;
  const design = result.snapshot.designs[0];
  const demoUrl = options.request.scope === "design" ? `${url.replace(/\/?$/, "/")}demo.html` : undefined;
  return {
    id: result.record.id,
    url,
    ...(demoUrl ? { demoUrl } : {}),
    title: updated.title,
    artboards: (design?.artboards ?? []).map(artboard => ({ id: artboard.id, title: artboard.title, file: artboard.file, png: null })),
    ...(result.designSnapshot ? {
      snapshot: result.designSnapshot.commit,
      snapshotCreated: result.designSnapshot.snapshotCreated,
      previous: result.designSnapshot.previous,
    } : {}),
  };
}
