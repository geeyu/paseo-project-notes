import { randomBytes, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CANVAS_FILE,
  defaultWorkflow,
  MANIFEST_FILE,
  manifestSchema,
  README_FILE,
  slugSchema,
  WORKFLOW_FILE,
  type DesignArchetype,
  type DesignKind,
} from "../../shared/canvas/design";
import { currentLanguage } from "../../shared/i18n";
import { designRef } from "../../shared/links";
import {
  designLibraryCreateBlankInputSchema,
  type DesignLibraryCreateBlankInput,
  type DesignLibraryCreateBlankOutput,
} from "../../shared/report-schema";
import { INBOX_PROJECT_ID } from "../../shared/schema";
import { t } from "../../shared/text";
import { atomicWriteJson } from "../atomic-io";
import { designGuide, starterArtboardHtml } from "../canvas/guide";
import { withDesignDirLock } from "../canvas/workflow-store";
import { loadColdExport } from "../cold-loader";
import { generateDesignKey, LinkStore } from "../links";
import type { WorkspaceStateBus } from "../state-bus";
import { pluginDataRoot } from "../store";
import {
  enqueueUnifiedDbWrite,
  openUnifiedDb,
  registerAfterCommit,
  unifiedDbPath,
  withUnifiedTx,
} from "../unified-db";
import { updateDesignMetaInTx } from "./meta";
import {
  assertSafeSegment,
  clearJsonCache,
  designLibraryRoot,
  exists,
  fingerprintCache,
  isInside,
  SEGMENT,
  TRASH_DIR,
  withLibraryLock,
  type DesignLibraryFunctionsOptions,
} from "./paths";
import { saveVersionNode } from "./version-tree";

export interface CleanDesignResult {
  removed: string[];
  commit: string | null;
}

export interface TrashedDesignEntry {
  key: string;
  name: string;
  slug: string;
  dir: string;
}

export async function removeTrashMatching(root: string, key: string, slug: string | undefined, removed: string[]): Promise<void> {
  const trash = path.join(root, key, TRASH_DIR);
  const entries = await readdir(trash, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (slug !== undefined && !(entry.name === slug || entry.name.startsWith(`${slug}-`))) continue;
    await rm(path.join(trash, entry.name), { recursive: true, force: true }).catch(() => undefined);
    removed.push(`${key}/${TRASH_DIR}/${entry.name}`);
  }
  await rm(trash, { recursive: false, force: true }).catch(() => undefined);
}

/** Unlocked explicit deletion: removes one design or a whole key group from `root`. Callers hold library lock. */
export async function cleanDesignInRoot(root: string, key: string, slug?: string): Promise<CleanDesignResult> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  const parts = [key];
  if (slug !== undefined) { assertSafeSegment(slug, t("serverDesign.segmentDesignSlug")); parts.push(slug); }
  const relative = parts.join("/");
  const absolute = path.resolve(root, ...parts);
  if (!isInside(root, absolute) || absolute === root) throw new Error(t("serverDesign.pathOutOfBounds", { path: relative }));
  const removed: string[] = [];
  const removeOne = async (pathRelative: string, pathAbsolute: string) => {
    if (await exists(pathAbsolute)) { await rm(pathAbsolute, { recursive: true, force: true }); removed.push(pathRelative); }
  };
  if (slug !== undefined) {
    const targetAbsolute = path.resolve(root, key, slug);
    fingerprintCache.delete(targetAbsolute);
    await removeOne(relative, targetAbsolute);
    await removeTrashMatching(root, key, slug, removed);
  } else {
    const keyPath = path.resolve(root, key);
    const slugs = await readdir(keyPath, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const entry of slugs) {
      if (entry.name === TRASH_DIR) continue;
      await removeOne(`${relative}/${entry.name}`, path.join(keyPath, entry.name));
      fingerprintCache.delete(path.join(keyPath, entry.name));
    }
    await removeTrashMatching(root, key, undefined, removed);
    await rm(keyPath, { recursive: true, force: true }).catch(() => undefined);
    if (removed.length) removed.push(relative);
  }
  return { removed, commit: null };
}

export async function trashLibraryDesignAt(root: string, key: string, slug: string, nowMs: number): Promise<{ trashedTo: string }> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const rootAbsolute = path.resolve(root);
  const keyDir = path.join(rootAbsolute, key);
  const dir = path.join(keyDir, slug);
  if (!isInside(rootAbsolute, dir)) throw new Error(t("serverDesign.pathOutOfBounds", { path: `${key}/${slug}` }));
  let info: Stats;
  try {
    info = await lstat(dir);
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code === "ENOENT" ? new Error(t("serverDesign.designNotFound", { design: `${key}/${slug}` })) : error;
  }
  if (!info.isDirectory() && !info.isSymbolicLink()) throw new Error(t("serverDesign.designNotFound", { design: `${key}/${slug}` }));
  const trash = path.join(keyDir, TRASH_DIR);
  await mkdir(trash, { recursive: true });
  const stamp = new Date(nowMs).toISOString().replace(/\.\d+Z$/, "Z").replace(/[:]/g, "-");
  let target = path.join(trash, `${slug}-${stamp}`);
  for (let n = 2; await exists(target); n += 1) target = path.join(trash, `${slug}-${stamp}-${n}`);
  await rename(dir, target);
  fingerprintCache.delete(dir);
  return { trashedTo: path.relative(keyDir, target) };
}

/** Moves a library design into the shared `.trash/` folder under its key. */
export function trashLibraryDesign(key: string, slug: string, now: number = Date.now(), options: DesignLibraryFunctionsOptions = {}): Promise<{ trashedTo: string }> {
  const root = path.resolve(options.root ?? designLibraryRoot(options.env));
  return withLibraryLock(root, () => trashLibraryDesignAt(root, key, slug, now));
}

/** Designs currently waiting in the library trash; an empty list when there is none. */
export async function listDesignTrash(key?: string, options: DesignLibraryFunctionsOptions = {}): Promise<TrashedDesignEntry[]> {
  const root = path.resolve(options.root ?? designLibraryRoot(options.env));
  const keys = key !== undefined ? [assertSafeSegment(key, t("serverDesign.segmentLibraryKey"))] : (await readdir(root, { withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
    .map(entry => entry.name);
  const entries: TrashedDesignEntry[] = [];
  for (const keyName of keys) {
    const trash = path.join(root, keyName, TRASH_DIR);
    const items = await readdir(trash, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
      const slug = item.name.replace(/-\d{4}-\d{2}-\d{2}T.*$/, "") || item.name;
      entries.push({ key: keyName, name: item.name, slug, dir: `${keyName}/${TRASH_DIR}/${item.name}` });
    }
  }
  return entries;
}

/** Explicitly empties trashed copies (optionally one design slug) without touching live designs. */
export async function cleanDesignTrash(key: string, slug?: string, options: DesignLibraryFunctionsOptions = {}): Promise<{ removed: string[] }> {
  const root = path.resolve(options.root ?? designLibraryRoot(options.env));
  const safeKey = assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  const safeSlug = slug !== undefined ? assertSafeSegment(slug, t("serverDesign.segmentDesignSlug")) : undefined;
  return withLibraryLock(root, async () => {
    const removed: string[] = [];
    await removeTrashMatching(root, safeKey, safeSlug, removed);
    return { removed };
  });
}

/** Renames one design's title in its design.json; validated and written atomically under a file lock. */
export async function renameLibraryDesign(key: string, slug: string, title: string, env: Record<string, string | undefined> = process.env): Promise<{ title: string }> {
  assertSafeSegment(key, t("serverDesign.segmentLibraryKey"));
  assertSafeSegment(slug, t("serverDesign.segmentDesignSlug"));
  const clean = title.trim().slice(0, 200);
  if (!clean) throw new Error(t("serverDesign.titleRequired"));
  const dir = path.join(designLibraryRoot(env), key, slug);
  const manifestFile = path.join(dir, "design.json");
  return withDesignDirLock(dir, async (owned) => {
    const raw = await readFile(manifestFile, "utf8").catch(() => null);
    if (raw === null) throw new Error(t("serverDesign.designNotFound", { design: `${key}/${slug}` }));
    let parsedRaw: unknown;
    try { parsedRaw = JSON.parse(raw); } catch { throw new Error(t("serverDesign.manifestUnparseable", { design: `${key}/${slug}` })); }
    if (!parsedRaw || typeof parsedRaw !== "object") throw new Error(t("serverDesign.manifestUnparseable", { design: `${key}/${slug}` }));
    const checked = manifestSchema.safeParse({ ...(parsedRaw as Record<string, unknown>), title: clean });
    if (!checked.success) throw new Error(t("serverDesign.manifestValidationFailed", { design: `${key}/${slug}` }));
    await atomicWriteJson(manifestFile, checked.data, { beforeRename: owned });
    clearJsonCache(manifestFile);
    return { title: checked.data.title };
  }, env);
}

/** Creates a new empty design directly inside the flat library under its folder key. */
export async function createLibraryDesign(folderKey: string, title: string, env: Record<string, string | undefined> = process.env): Promise<{ key: string; slug: string; title: string }> {
  assertSafeSegment(folderKey, t("serverDesign.segmentFolderKey"));
  return withLibraryLock(designLibraryRoot(env), () => createLibraryDesignUnlocked(folderKey, title, env));
}

async function createLibraryDesignUnlocked(folderKey: string, title: string, env: Record<string, string | undefined>): Promise<{ key: string; slug: string; title: string }> {
  const clean = title.trim().slice(0, 200);
  if (!clean) throw new Error(t("serverDesign.titleRequired"));
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 12);
  const slug = `design-${stamp}-${randomUUID().slice(0, 4)}`;
  if (!SEGMENT.test(slug)) throw new Error(t("serverDesign.slugGenerationFailed", { slug }));
  const key = folderKey;
  const absolute = path.join(designLibraryRoot(env), key, slug);
  if ((await stat(absolute).catch(() => null))?.isDirectory()) throw new Error(t("serverDesign.designExists", { design: `${key}/${slug}` }));
  const source = path.join(path.dirname(designLibraryRoot(env)), `.new-${slug}-${randomUUID().slice(0, 6)}`);
  await mkdir(source, { recursive: true });
  const htmlLang = currentLanguage().toLowerCase().startsWith("en") ? "en" : "zh-CN";
  const stageTitle = t("serverDesign.starterStageTitle");
  const artboardTitle = t("serverDesign.starterArtboardTitle");
  const starterHeading = t("serverDesign.starterHeading");
  const starterHint = t("serverDesign.starterHint");
  const html = `<!doctype html>\n<html lang="${htmlLang}" data-dc-starter="true">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<title>${clean.replace(/[<>&]/g, "")}</title>\n</head>\n<body style="margin:0;font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;background:#f6f7f9;color:#1f2328">\n  <div data-dc-starter="true" data-dc-id="starter-card" style="width:100%;max-width:340px;margin:16px;padding:24px;border-radius:16px;background:#fff;border:1px solid #e5e7eb;box-shadow:0 8px 24px rgba(15,23,42,0.06);text-align:center">\n    <div style="width:44px;height:44px;margin:0 auto 14px;border-radius:12px;background:#eef2ff;color:#4f46e5;display:grid;place-items:center;font-size:20px">✦</div>\n    <h1 data-dc-id="starter-title" style="font-size:18px;margin:0 0 8px">${clean.replace(/[<>&]/g, "")}</h1>\n    <p data-dc-id="starter-heading" style="margin:0 0 10px;color:#111827;font-size:14px;font-weight:600">${starterHeading}</p>\n    <p data-dc-id="starter-hint" style="margin:0;color:#6b7280;font-size:13px;line-height:1.7">${starterHint}</p>\n  </div>\n</body>\n</html>\n`;
  const manifest = {
    version: 1, title: clean, kind: "prototype",
    stages: [{ id: "initial", title: stageTitle, kind: "custom", order: 1 }],
    artboards: [{ id: "starter", title: artboardTitle, file: "index.html", width: 390, height: 844, group: stageTitle, stageId: "initial", layout: "fixed", viewport: "mobile" }],
  };
  try {
    await writeFile(path.join(source, "index.html"), html, "utf8");
    await writeFile(path.join(source, "design.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await mkdir(path.dirname(absolute), { recursive: true });
    if (await exists(absolute)) throw new Error(t("serverDesign.designExists", { design: `${key}/${slug}` }));
    await rename(source, absolute);
  } catch (error) {
    await rm(source, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  const dataRoot = pluginDataRoot(env);
  const dbPath = unifiedDbPath(dataRoot, env);
  await enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(dataRoot, env);
    withUnifiedTx(db, () => {
      updateDesignMetaInTx(db, key, slug, { archived: false, workflowState: "drafting" });
    });
  }).catch(() => undefined);
  return { key, slug, title: clean };
}

function safeSlugFromTitle(title: string): string {
  const ascii = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const stem = ascii || "design";
  const candidate = `${stem}-${randomBytes(2).toString("hex")}`;
  return slugSchema.safeParse(candidate).success ? candidate : `design-${randomBytes(3).toString("hex")}`;
}

function blankArtboardHtml(options: {
  title: string;
  artboardTitle: string;
  archetype: DesignArchetype;
  description?: string;
}): string {
  return starterArtboardHtml({
    title: options.title,
    artboardTitle: options.artboardTitle,
    archetype: options.archetype,
    ...(options.description?.trim() ? { description: options.description.trim() } : {}),
  });
}

export interface CreateBlankDesignOptions {
  env?: Record<string, string | undefined>;
  root?: string;
  links?: LinkStore;
  stateBus?: WorkspaceStateBus;
  nowIso?: string;
  paseo?: unknown;
}

/**
 * Zero-AI manual creation of a decoupled design (`dsn-<8hex>/<slug>`) with an initial editable HTML
 * artboard, an immutable `v1` version tree root snapshot under `versions/v1/`, and single-transaction
 * SQLite persistence for `entity_links` (`design_project`, `design_task`) and `design_records`.
 */
export async function createBlankDesignInLibrary(
  rawInput: DesignLibraryCreateBlankInput,
  options: CreateBlankDesignOptions = {},
): Promise<DesignLibraryCreateBlankOutput> {
  const env = options.env ?? process.env;
  const parsed = designLibraryCreateBlankInputSchema.parse(rawInput);
  const root = path.resolve(options.root ?? designLibraryRoot(env));
  const nowIso = options.nowIso ?? new Date().toISOString();

  const key = generateDesignKey();
  const slug = safeSlugFromTitle(parsed.title);
  const keyDir = path.join(root, key);
  const dir = path.join(keyDir, slug);

  const normalizedPoolId = parsed.poolId && parsed.poolId.trim() && parsed.poolId.trim() !== INBOX_PROJECT_ID
    ? parsed.poolId.trim()
    : null;
  let projectName = "";
  if (normalizedPoolId) {
    try {
      const lookupRoot = options.links ? path.dirname(options.links.file) : pluginDataRoot(env);
      const lookupDb = openUnifiedDb(lookupRoot, env);
      const row = lookupDb.prepare("SELECT name FROM projects WHERE id = ? LIMIT 1").get(normalizedPoolId) as { name?: string } | undefined;
      if (row?.name) projectName = row.name;
    } catch {
      // Optional best-effort project name lookup for template interpolation.
    }
  }

  const templateScaffold = parsed.templateId
    ? await (await loadColdExport({ ...(options.paseo ? { paseo: options.paseo } : {}), env })).loadTemplateScaffold(
        parsed.templateId,
        {
          title: parsed.title,
          ...(parsed.description ? { description: parsed.description } : {}),
          ...(projectName ? { projectName } : {}),
        },
        {
          env,
          ...(options.paseo ? { paseo: options.paseo } : {}),
        },
      )
    : null;

  const archetype: DesignArchetype = templateScaffold?.archetype ?? parsed.archetype ?? "ui";
  const kind: DesignKind = templateScaffold?.kind ?? (archetype === "ui" ? "prototype" : "one-pager");
  const artboardTitle = parsed.initialArtboardTitle?.trim() || parsed.title;
  const artboardLayout = archetype === "diagram" ? "diagram" : "flow";
  const artboardWidth = archetype === "diagram" ? 1200 : 1440;

  const manifest = manifestSchema.parse({
    version: 1,
    title: parsed.title,
    kind,
    archetype,
    ...(parsed.description?.trim() ? { description: parsed.description.trim() } : {}),
    artboards: templateScaffold
      ? templateScaffold.artboards
      : [
          {
            id: "board-1",
            title: artboardTitle,
            file: "board-1.html",
            width: artboardWidth,
            layout: artboardLayout,
            x: 0,
            y: 0,
          },
        ],
  });

  const html = templateScaffold
    ? null
    : blankArtboardHtml({
        title: parsed.title,
        artboardTitle,
        archetype,
        ...(parsed.description ? { description: parsed.description } : {}),
      });

  await withLibraryLock(root, async () => {
    await mkdir(keyDir, { recursive: true });
    await writeFile(
      path.join(keyDir, CANVAS_FILE),
      `${JSON.stringify({ version: 1, designKey: key }, null, 2)}\n`,
      "utf8",
    );
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(path.join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
      if (templateScaffold) {
        if (templateScaffold.tokensCss) {
          await writeFile(path.join(dir, "tokens.css"), templateScaffold.tokensCss, "utf8");
        }
        for (const [relFile, content] of Object.entries(templateScaffold.files)) {
          const outFile = path.resolve(dir, relFile);
          if (!isInside(dir, outFile)) continue;
          await mkdir(path.dirname(outFile), { recursive: true });
          await writeFile(outFile, content, "utf8");
        }
      } else {
        await writeFile(path.join(dir, "board-1.html"), html!, "utf8");
      }
      await writeFile(path.join(dir, README_FILE), designGuide(archetype), "utf8");
      await atomicWriteJson(path.join(dir, WORKFLOW_FILE), defaultWorkflow(nowIso));
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  });

  const savedVersion = await saveVersionNode(dir, {
    id: "v1",
    label: "v1",
    branch: "main",
    parentId: null,
    note: "Initial version",
    createdBy: "user",
    nowIso,
    env,
  });

  const cleanTaskIds = [...new Set((parsed.taskIds ?? []).map(id => id.trim()).filter(Boolean))];
  const ref = designRef(key, slug);
  const linkStore = options.links ?? new LinkStore({ env });
  const dataRoot = options.links ? path.dirname(options.links.file) : pluginDataRoot(env);
  const dbPath = unifiedDbPath(dataRoot, env);

  await enqueueUnifiedDbWrite(dbPath, async () => {
    const db = openUnifiedDb(dataRoot, env);
    withUnifiedTx(db, () => {
      if (normalizedPoolId) {
        linkStore.linkInTx(
          { relation: "design_project", fromType: "design", fromId: ref, toType: "project", toId: normalizedPoolId },
          db,
        );
      }
      if (cleanTaskIds.length > 0) {
        linkStore.setDesignTasksInTx(ref, cleanTaskIds, "primary", db);
      }
      updateDesignMetaInTx(db, key, slug, {
        poolId: normalizedPoolId,
        noteId: cleanTaskIds[0] ?? null,
        archived: false,
        workflowState: "drafting",
      });
      if (options.stateBus) {
        registerAfterCommit(db, () => {
          options.stateBus!.emit("*", "design");
        });
      }
    });
  });

  return {
    key,
    slug,
    title: parsed.title,
    directory: dir,
    poolId: normalizedPoolId,
    taskIds: cleanTaskIds,
    versionId: savedVersion.versionNode.id,
    ...(parsed.templateId ? { templateId: parsed.templateId } : {}),
    ...(manifest.artboards[0]?.id ? { initialArtboardId: manifest.artboards[0].id } : {}),
    artboards: manifest.artboards.map(ab => ({
      id: ab.id,
      title: ab.title,
      file: ab.file,
      ...(typeof ab.width === "number" ? { width: ab.width } : {}),
      ...(typeof ab.height === "number" ? { height: ab.height } : {}),
    })),
  };
}
