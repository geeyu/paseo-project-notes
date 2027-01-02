import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  artboardKind,
  artboardSchema,
  designArchetypeSchema,
  designKindSchema,
  manifestSchema,
  MANIFEST_FILE,
  type Artboard,
  type DesignArchetype,
  type DesignKind,
} from "../../shared/canvas/design";
import { uiTokenThemeSchema, type UiTokenTheme } from "../../shared/canvas/themes";
import { escapeHtml } from "../../shared/html-utils";
import {
  designTemplateCategorySchema,
  designTemplateIdSchema,
  type DesignTemplateCategory,
  type DesignTemplateMeta,
} from "../../shared/report-schema";
import { loadColdExport } from "../cold-loader";
import { assertSafeSegment, designLibraryRoot } from "../design-library/paths";
import { withPathLock } from "../path-lock";
import { pluginDataRoot } from "../store";

const MAX_TEMPLATE_FILE_BYTES = 512 * 1024;
const MAX_TEMPLATE_MANIFEST_BYTES = 128 * 1024;
const MAX_DESIGN_MANIFEST_BYTES = 256 * 1024;
const MAX_TEMPLATE_ARTBOARDS = 12;
const TEMPLATE_MANIFEST_FILE = "template.json";
const SINGLE_LAYER_HTML_FILE_RE = /^[a-z0-9][a-z0-9._-]{0,120}\.html$/i;

/** Lightweight built-in metadata kept in `index.server.ts` while full HTML/CSS payloads stay in `cold-export`. */
export const BUILTIN_TEMPLATE_SUMMARIES: readonly DesignTemplateMeta[] = [
  {
    id: "arch-blueprint",
    name: "系统架构与数据流蓝图", // i18n-ignore
    description: "三层架构 SVG 拓扑图 + 交互节点边界说明，开箱通过 design_check 0 错", // i18n-ignore
    archetype: "diagram",
    category: "architecture",
    theme: "editorial-paper",
    artboardCount: 1,
    tags: ["architecture", "svg", "diagram"],
    source: "builtin",
  },
  {
    id: "api-contract",
    name: "API 与数据契约规格", // i18n-ignore
    description: "接口路径矩阵、读写筛选、幂等与错误码规格表，适合技术方案评审", // i18n-ignore
    archetype: "spec",
    category: "api",
    theme: "minimal-tool",
    artboardCount: 1,
    tags: ["api", "spec", "contract"],
    source: "builtin",
  },
  {
    id: "mobile-prototype",
    name: "390px 移动交互原型", // i18n-ignore
    description: "移动优先单列交互页，含页签切换、≥16px 表单录入与 __dcState 同步", // i18n-ignore
    archetype: "ui",
    category: "mobile",
    theme: "glass-ios",
    artboardCount: 1,
    tags: ["mobile", "ui", "390px"],
    source: "builtin",
  },
  {
    id: "data-dashboard",
    name: "多指标数据与告警看板", // i18n-ignore
    description: "深色高对比 KPI 指标卡 + 状态明细矩阵，适配桌面与手机双端回流", // i18n-ignore
    archetype: "ui",
    category: "dashboard",
    theme: "obsidian-dark",
    artboardCount: 1,
    tags: ["dashboard", "kpi", "dark"],
    source: "builtin",
  },
];

const BUILTIN_IDS = new Set(BUILTIN_TEMPLATE_SUMMARIES.map(t => t.id));

const localTemplateManifestSchema = z.object({
  version: z.literal(1).default(1),
  id: designTemplateIdSchema,
  name: z.string().trim().min(1).max(80),
  description: z.string().max(300).default(""),
  archetype: designArchetypeSchema,
  kind: designKindSchema.default("prototype"),
  category: designTemplateCategorySchema.default("custom"),
  theme: uiTokenThemeSchema.optional(),
  tags: z.array(z.string().max(32)).max(12).default([]),
  artboards: z.array(artboardSchema).min(1).max(MAX_TEMPLATE_ARTBOARDS),
  hasTokensCss: z.boolean().default(false),
  updatedAt: z.string(),
}).superRefine((manifest, ctx) => {
  const seenIds = new Set<string>();
  const seenFiles = new Set<string>();
  for (let i = 0; i < manifest.artboards.length; i += 1) {
    const ab = manifest.artboards[i]!;
    if (seenIds.has(ab.id)) {
      ctx.addIssue({ code: "custom", path: ["artboards", i, "id"], message: `Duplicate artboard id "${ab.id}"` });
    }
    seenIds.add(ab.id);
    if (seenFiles.has(ab.file)) {
      ctx.addIssue({ code: "custom", path: ["artboards", i, "file"], message: `Duplicate artboard file "${ab.file}"` });
    }
    seenFiles.add(ab.file);
    if (artboardKind(ab) !== "html" || !SINGLE_LAYER_HTML_FILE_RE.test(ab.file)) {
      ctx.addIssue({
        code: "custom",
        path: ["artboards", i, "file"],
        message: `Template artboard file "${ab.file}" must be a single-layer .html filename`,
      });
    }
  }
});

export interface TemplateScaffoldResult {
  meta: DesignTemplateMeta;
  kind: DesignKind;
  archetype: DesignArchetype;
  theme?: UiTokenTheme;
  tokensCss: string | null;
  artboards: Artboard[];
  files: Record<string, string>;
}

export function templatesRootDir(options: { dataRoot?: string; env?: Record<string, string | undefined> } = {}): string {
  const base = options.dataRoot ?? pluginDataRoot(options.env ?? process.env);
  return path.join(path.resolve(base), "templates");
}

function isInsideDir(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Strictly reads a UTF-8 text file contained within `realDir`:
 * 1. Rejects null bytes, absolute paths, and path traversal before touching disk;
 * 2. Resolves symlinks via `realpathSync` and re-verifies containment inside `realDir`;
 * 3. Checks `statSync().isFile()` and `statSync().size <= maxBytes` BEFORE reading any bytes into memory.
 */
async function readContainedTextFile(realDir: string, relPath: string, maxBytes: number): Promise<string> {
  if (!relPath || relPath.includes("\0") || path.isAbsolute(relPath)) {
    throw new Error(`Invalid relative file path: "${relPath}"`);
  }
  const candidate = path.resolve(realDir, relPath);
  if (!isInsideDir(realDir, candidate)) {
    throw new Error(`File path escapes directory: "${relPath}"`);
  }
  let realFile: string;
  try {
    realFile = realpathSync(candidate);
  } catch {
    throw new Error(`Required file not found: "${relPath}"`);
  }
  if (!isInsideDir(realDir, realFile)) {
    throw new Error(`Symlink escapes directory: "${relPath}"`);
  }
  const st = statSync(realFile);
  if (!st.isFile()) {
    throw new Error(`Expected regular file: "${relPath}"`);
  }
  if (st.size > maxBytes) {
    throw new Error(`File "${relPath}" exceeds ${maxBytes} byte limit`);
  }
  const text = await readFile(realFile, "utf8");
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`File "${relPath}" exceeds ${maxBytes} byte limit`);
  }
  return text;
}

/**
 * Substitutes `{{title}}`, `{{description}}`, and `{{project}}` using HTML-escaped values outside
 * `<script>` / `<style>` blocks so user-provided titles cannot inject executable JS/CSS syntax.
 */
function substituteTemplateHtml(html: string, vars: { title: string; description: string; projectName: string }): string {
  const safeTitle = escapeHtml(vars.title);
  const safeDesc = escapeHtml(vars.description);
  const safeProject = escapeHtml(vars.projectName);
  const replaceSegment = (seg: string) =>
    seg
      .replaceAll("{{title}}", safeTitle)
      .replaceAll("{{description}}", safeDesc)
      .replaceAll("{{project}}", safeProject);
  const parts = html.split(/(<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>)/gi);
  return parts.map((part, idx) => (idx % 2 === 1 ? part : replaceSegment(part))).join("");
}

export async function listDesignTemplates(options: {
  dataRoot?: string;
  env?: Record<string, string | undefined>;
} = {}): Promise<{ templates: DesignTemplateMeta[]; warnings: string[] }> {
  const templates: DesignTemplateMeta[] = [...BUILTIN_TEMPLATE_SUMMARIES];
  const warnings: string[] = [];
  const root = templatesRootDir(options);
  if (!existsSync(root)) return { templates, warnings };

  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return { templates, warnings };
  }

  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const idCheck = designTemplateIdSchema.safeParse(entry.name);
    if (!idCheck.success || BUILTIN_IDS.has(entry.name)) continue;
    const dir = path.join(root, entry.name);
    try {
      const realDir = realpathSync(dir);
      if (!isInsideDir(realRoot, realDir)) {
        warnings.push(`Skipped template "${entry.name}": escapes templates directory`);
        continue;
      }
      const raw = await readContainedTextFile(realDir, TEMPLATE_MANIFEST_FILE, MAX_TEMPLATE_MANIFEST_BYTES);
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        warnings.push(`Skipped invalid local template "${entry.name}": malformed template.json`);
        continue;
      }
      const parsed = localTemplateManifestSchema.parse(json);
      templates.push({
        id: entry.name,
        name: parsed.name,
        description: parsed.description,
        archetype: parsed.archetype,
        category: parsed.category,
        ...(parsed.theme ? { theme: parsed.theme } : {}),
        artboardCount: parsed.artboards.length,
        tags: parsed.tags,
        source: "local",
        updatedAt: parsed.updatedAt,
      });
    } catch (error) {
      const reason = error instanceof z.ZodError
        ? "invalid template manifest schema"
        : error instanceof Error && /escapes|limit|regular file|not found/i.test(error.message)
          ? error.message
          : "invalid local template";
      warnings.push(`Skipped invalid local template "${entry.name}": ${reason}`);
    }
  }

  return { templates, warnings };
}

export async function loadTemplateScaffold(
  templateId: string,
  vars: { title: string; description?: string; projectName?: string },
  options: { dataRoot?: string; env?: Record<string, string | undefined>; paseo?: unknown } = {},
): Promise<TemplateScaffoldResult> {
  const id = designTemplateIdSchema.parse(templateId);
  const renderVars = {
    title: vars.title.trim() || "Untitled Design",
    description: vars.description?.trim() ?? "",
    projectName: vars.projectName?.trim() ?? "",
  };

  if (BUILTIN_IDS.has(id)) {
    const { renderBuiltinTemplateFiles } = await loadColdExport({
      ...(options.paseo ? { paseo: options.paseo } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
    const rendered = renderBuiltinTemplateFiles(id, renderVars);
    if (!rendered) throw new Error(`Built-in template "${id}" unavailable`);
    return rendered;
  }

  const root = templatesRootDir(options);
  const candidateDir = path.resolve(root, id);
  if (!isInsideDir(path.resolve(root), candidateDir) || !existsSync(candidateDir)) {
    throw new Error(`Template "${id}" not found`);
  }
  const realRoot = realpathSync(root);
  const realDir = realpathSync(candidateDir);
  if (!isInsideDir(realRoot, realDir)) {
    throw new Error(`Template "${id}" escapes templates directory`);
  }

  const rawManifest = await readContainedTextFile(realDir, TEMPLATE_MANIFEST_FILE, MAX_TEMPLATE_MANIFEST_BYTES);
  let json: unknown;
  try {
    json = JSON.parse(rawManifest);
  } catch {
    throw new Error(`Template "${id}" has malformed template.json`);
  }
  const parsed = localTemplateManifestSchema.parse(json);

  const files: Record<string, string> = {};
  for (const ab of parsed.artboards) {
    if (artboardKind(ab) !== "html") continue;
    const content = await readContainedTextFile(realDir, ab.file, MAX_TEMPLATE_FILE_BYTES);
    files[ab.file] = substituteTemplateHtml(content, renderVars);
  }

  let tokensCss: string | null = null;
  const tokensPath = path.join(realDir, "tokens.css");
  if (parsed.hasTokensCss && existsSync(tokensPath)) {
    tokensCss = await readContainedTextFile(realDir, "tokens.css", MAX_TEMPLATE_FILE_BYTES);
  }

  return {
    meta: {
      id,
      name: parsed.name,
      description: parsed.description,
      archetype: parsed.archetype,
      category: parsed.category,
      ...(parsed.theme ? { theme: parsed.theme } : {}),
      artboardCount: parsed.artboards.length,
      tags: parsed.tags,
      source: "local",
      updatedAt: parsed.updatedAt,
    },
    kind: parsed.kind,
    archetype: parsed.archetype,
    ...(parsed.theme ? { theme: parsed.theme } : {}),
    tokensCss,
    artboards: parsed.artboards,
    files,
  };
}

export async function saveDesignAsTemplate(input: {
  designKey: string;
  designSlug: string;
  templateId: string;
  name: string;
  description?: string;
  category?: DesignTemplateCategory;
  tags?: string[];
  dataRoot?: string;
  designsRoot?: string;
  env?: Record<string, string | undefined>;
  nowIso?: string;
}): Promise<DesignTemplateMeta> {
  const templateId = designTemplateIdSchema.parse(input.templateId);
  if (BUILTIN_IDS.has(templateId)) {
    throw new Error(`Cannot overwrite built-in template "${templateId}"`);
  }
  assertSafeSegment(input.designKey, "designKey");
  assertSafeSegment(input.designSlug, "designSlug");

  const env = input.env ?? process.env;
  const dRoot = path.resolve(input.designsRoot ?? designLibraryRoot(env));
  const designDir = path.resolve(dRoot, input.designKey, input.designSlug);
  if (!isInsideDir(dRoot, designDir) || !existsSync(path.join(designDir, MANIFEST_FILE))) {
    throw new Error(`Design "${input.designKey}/${input.designSlug}" not found`);
  }
  const realDesignRoot = realpathSync(dRoot);
  const realDesignDir = realpathSync(designDir);
  if (!isInsideDir(realDesignRoot, realDesignDir)) {
    throw new Error("Design path escapes library root");
  }

  const rawDesignManifest = await readContainedTextFile(realDesignDir, MANIFEST_FILE, MAX_DESIGN_MANIFEST_BYTES);
  const manifest = manifestSchema.parse(JSON.parse(rawDesignManifest));
  const htmlArtboards = manifest.artboards
    .filter(ab => artboardKind(ab) === "html" && SINGLE_LAYER_HTML_FILE_RE.test(ab.file))
    .slice(0, MAX_TEMPLATE_ARTBOARDS);
  if (htmlArtboards.length === 0) {
    throw new Error("Design has no HTML artboards to save as a template");
  }

  const root = templatesRootDir({ ...(input.dataRoot ? { dataRoot: input.dataRoot } : {}), env });
  await mkdir(root, { recursive: true });
  const realRoot = realpathSync(root);

  const filesToWrite = new Map<string, string>();
  for (const ab of htmlArtboards) {
    const html = await readContainedTextFile(realDesignDir, ab.file, MAX_TEMPLATE_FILE_BYTES);
    filesToWrite.set(ab.file, html);
  }
  if (filesToWrite.size === 0) {
    throw new Error("No valid HTML artboards could be read from design");
  }

  let hasTokensCss = false;
  const tokensSrc = path.join(realDesignDir, "tokens.css");
  if (existsSync(tokensSrc)) {
    const css = await readContainedTextFile(realDesignDir, "tokens.css", MAX_TEMPLATE_FILE_BYTES);
    filesToWrite.set("tokens.css", css);
    hasTokensCss = true;
  }

  const updatedAt = input.nowIso ?? new Date().toISOString();
  const archetype: DesignArchetype = manifest.archetype ?? (manifest.kind === "one-pager" ? "spec" : "ui");
  const templateManifest = localTemplateManifestSchema.parse({
    version: 1,
    id: templateId,
    name: input.name.trim(),
    description: (input.description?.trim() ?? manifest.description ?? "").slice(0, 300),
    archetype,
    kind: manifest.kind,
    category: input.category ?? "custom",
    tags: input.tags ?? [],
    artboards: htmlArtboards.filter(ab => filesToWrite.has(ab.file)),
    hasTokensCss,
    updatedAt,
  });

  // Serialize writes per template ID and commit via staging dir + atomic rename so concurrent
  // saves or mid-write failures never leave a corrupted or missing template directory.
  const lockFile = path.join(realRoot, ".templates-lock");
  await withPathLock(lockFile, async () => {
    const targetDir = path.resolve(realRoot, templateId);
    if (!isInsideDir(realRoot, targetDir)) {
      throw new Error(`Invalid template id "${templateId}"`);
    }
    try {
      const targetStat = lstatSync(targetDir);
      if (targetStat.isSymbolicLink()) {
        throw new Error(`Refusing to overwrite symlinked template directory "${templateId}"`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }

    const nonce = randomUUID().slice(0, 8);
    const stagingDir = path.join(realRoot, `.tmp-${templateId}-${nonce}`);
    const backupDir = path.join(realRoot, `.bak-${templateId}-${nonce}`);
    await mkdir(stagingDir, { recursive: true });
    try {
      for (const [relFile, content] of filesToWrite.entries()) {
        const outPath = path.resolve(stagingDir, relFile);
        if (!isInsideDir(stagingDir, outPath)) {
          throw new Error(`Refusing to write outside staging directory: "${relFile}"`);
        }
        await writeFile(outPath, content, "utf8");
      }
      await writeFile(
        path.join(stagingDir, TEMPLATE_MANIFEST_FILE),
        `${JSON.stringify(templateManifest, null, 2)}\n`,
        "utf8",
      );

      let hadExisting = false;
      if (existsSync(targetDir)) {
        await rename(targetDir, backupDir);
        hadExisting = true;
      }
      try {
        await rename(stagingDir, targetDir);
      } catch (swapErr) {
        if (hadExisting && existsSync(backupDir)) {
          await rename(backupDir, targetDir).catch(() => undefined);
        }
        throw swapErr;
      }
      if (hadExisting) {
        await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
      }
    } catch (err) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  });

  return {
    id: templateId,
    name: templateManifest.name,
    description: templateManifest.description,
    archetype: templateManifest.archetype,
    category: templateManifest.category,
    artboardCount: templateManifest.artboards.length,
    tags: templateManifest.tags,
    source: "local",
    updatedAt,
  };
}

export async function deleteDesignTemplate(input: {
  templateId: string;
  dataRoot?: string;
  env?: Record<string, string | undefined>;
}): Promise<boolean> {
  const id = designTemplateIdSchema.parse(input.templateId);
  if (BUILTIN_IDS.has(id)) {
    throw new Error(`Built-in template "${id}" cannot be deleted`);
  }
  const root = templatesRootDir({ ...(input.dataRoot ? { dataRoot: input.dataRoot } : {}), ...(input.env ? { env: input.env } : {}) });
  if (!existsSync(root)) return false;
  const realRoot = realpathSync(root);
  const lockFile = path.join(realRoot, ".templates-lock");
  return withPathLock(lockFile, async () => {
    const target = path.resolve(realRoot, id);
    if (!isInsideDir(realRoot, target)) return false;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to delete symlinked template directory "${id}"`);
    }
    await rm(target, { recursive: true, force: true });
    return true;
  });
}
