import { randomBytes } from "node:crypto";
import { open, readFile, realpath, mkdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  type Artboard,
  artboardChangeKindSchema,
  artboardKind,
  artboardSchema,
  attachedReportFormatSchema,
  attachedReportKindSchema,
  compareReportBodySchema,
  type DesignDecision,
  designDecisionSchema,
  designKindSchema,
  designOverviewSchema,
  effectiveDesignArchetype,
  isOpen,
  type Manifest,
  manifestSchema,
  MANIFEST_FILE,
  README_FILE,
  REPORTS_DIR,
  slugSchema,
  stageSchema,
} from "../../shared/canvas/design";
import { formatComment, formatTweaks } from "../../shared/canvas/prompts";
import { escapeHtml } from "../../shared/html-utils";
import { designRef, parseDesignRef } from "../../shared/links";
import { checkPages } from "./check";
import { TWEAKS_CSS, tweaksListSchema } from "../../shared/canvas/tweaks";
import { listDesigns, REPORT_LIBRARY_KEY } from "../design-library";
import { LinkStore } from "../links";
import { PLUGIN_ID } from "../store";
import { compressToWebp } from "./compress";
import { designDir, designKeyFor, designRoot, resolveInside } from "./paths";
import { agentLabels, designKeyFromLabels } from "./repo";
import * as store from "./store";

type PluginConfigReader = {
  config?: {
    get?: () => Promise<{ config?: { plugins?: Record<string, { path?: string } | undefined> } }>;
  };
};

/** Resolves the plugin installation directories recorded in daemon config so runtime native modules resolve locally. */
export async function resolvePluginDirs(paseo: PluginConfigReader | null | undefined): Promise<string[]> {
  const config = await paseo?.config?.get?.().then((result) => result?.config, () => null);
  const plugins = config?.plugins;
  if (!plugins) return [];
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    dirs.push(resolved);
  };
  add(plugins[PLUGIN_ID]?.path);
  for (const [id, entry] of Object.entries(plugins)) {
    if (id === PLUGIN_ID) continue;
    const dir = entry?.path?.trim();
    if (!dir) continue;
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    const manifest = await readFile(path.join(resolved, "paseo-plugin.json"), "utf8")
      .then((raw) => JSON.parse(raw) as { id?: unknown })
      .catch(() => null);
    if (manifest?.id === PLUGIN_ID) add(resolved);
  }
  return dirs;
}

function placeholderPage(title: string, artboardTitle: string): string {
  const safeTitle = escapeHtml(title);
  const safeArtboardTitle = escapeHtml(artboardTitle);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle} · ${safeArtboardTitle}</title>
<style>
  :root { --bg: #f6f5f1; --ink: #1f1e1c; --muted: #6b6963; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--ink); font: 16px/1.5 system-ui, sans-serif; }
  p { color: var(--muted); }
</style>
</head>
<body>
  <main data-dc-id="placeholder">
    <h1>${safeArtboardTitle}</h1>
    <p>Placeholder: write this artboard's design here.</p>
  </main>
</body>
</html>
`;
}

function text(value: string, structuredContent?: unknown) {
  return structuredContent === undefined ? { text: value } : { text: value, structuredContent };
}

function failure(message: string) {
  return { text: message, isError: true };
}

const REFERENCE_SOURCE = /\.(png|jpe?g|webp|heic|heif)$/i;
const MAX_REFERENCE_SOURCE_BYTES = 25 * 1024 * 1024;
const slugOrRefSchema = z.string().min(1).max(260).refine(
  (value) => slugSchema.safeParse(value).success || parseDesignRef(value) !== null,
  "Must be a valid design slug or <key>/<slug>",
);

/** Local stylesheet hrefs a page links via <link rel="stylesheet">. */
function linkedStylesheets(html: string): string[] {
  const hrefs: string[] = [];
  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const attrs = match[1] ?? "";
    const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const relValue = rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? "";
    if (!relValue.toLowerCase().split(/\s+/).includes("stylesheet")) continue;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
    const value = href?.[1] ?? href?.[2] ?? href?.[3];
    if (value) hrefs.push(value.replace(/&amp;/g, "&"));
  }
  return hrefs;
}

/** A reference image's artboard id: ASCII from the title, with a stable fallback for other scripts. */
function referenceId(title: string): string {
  const base = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56);
  return base || "reference";
}

/** The signatures of the image formats a reference may come in, so a renamed file is refused. */
function looksLikeImage(head: Buffer): boolean {
  if (head.length >= 8 && head.readUInt32BE(0) === 0x89504e47) return true;
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
  if (head.length >= 12 && head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP") return true;
  if (head.length >= 12 && head.toString("ascii", 4, 8) === "ftyp") {
    const brand = head.toString("ascii", 8, 12);
    return /^(?:hei[cxms]|heis|mif1|msf1)$/.test(brand);
  }
  return false;
}

const createInput = z.object({
  slug: slugSchema.describe("Folder name under design/, e.g. pricing-page"),
  title: z.string().min(1).max(200).describe("Shown on the canvas"),
  kind: designKindSchema.describe("prototype, wireframe, one-pager, slides or other"),
  description: z.string().max(4000).optional().describe("What the design is for"),
  overview: designOverviewSchema.optional().describe("Structured summary for the overview page (goal, audience, scope)"),
  stages: z.array(stageSchema).min(1).max(20).optional().describe('Chapters in reading order; omitted derives one per artboard group. kind must be one of "concept" | "structure" | "flow" | "screens" | "delivery" | "custom", never "ui"'),
  artboards: z
    .array(
      artboardSchema.extend({
        file: artboardSchema.shape.file.optional().describe("Defaults to <id>.html"),
      }),
    )
    .min(1)
    .max(48)
    .describe("Screens to draw; variants of one screen share a group; stageId, layout and viewport are optional"),
});

export function createDesignTools(now: () => number = Date.now): AgentToolDefinition[] {
  async function currentKey(paseo: Parameters<typeof agentLabels>[0], agent: { id: string; workspaceId: string | null; cwd: string }) {
    const labels = await agentLabels(paseo, agent.workspaceId, agent.id);
    return designKeyFromLabels(labels) ?? designKeyFor(agent.cwd) ?? undefined;
  }

  /**
   * Resolves a design reference (`<key>/<slug>` or `<slug>`) across both the workspace's own key
   * and independent `dsn-*` folders created by the new `design_create` tool.
   */
  async function resolveContext(
    paseo: Parameters<typeof agentLabels>[0],
    agent: { id: string; workspaceId: string | null; cwd: string },
    slugOrRef: string,
  ): Promise<{ designKey: string | undefined; slug: string }> {
    const parsed = parseDesignRef(slugOrRef.trim());
    if (parsed) {
      if (parsed.key === REPORT_LIBRARY_KEY) throw new Error(`Design not found: ${slugOrRef}`);
      return { designKey: parsed.key, slug: parsed.slug };
    }
    const defaultKey = await currentKey(paseo, agent);
    const localManifest = path.join(designDir(agent.cwd, slugOrRef, defaultKey), MANIFEST_FILE);
    if (await stat(localManifest).then((s) => s.isFile(), () => false)) {
      return { designKey: defaultKey, slug: slugOrRef };
    }
    const entries = await listDesigns().catch(() => []);
    const dsnMatches = entries.filter((entry) => entry.key.startsWith("dsn-") && entry.slug === slugOrRef);
    if (dsnMatches.length === 1) {
      return { designKey: dsnMatches[0]!.key, slug: dsnMatches[0]!.slug };
    }
    if (dsnMatches.length > 1) {
      const index = await new LinkStore().snapshotIndex().catch(() => null);
      const spaceDesigns = agent.workspaceId ? new Set(index?.designsBySpace.get(agent.workspaceId) ?? []) : null;
      const noteId = defaultKey?.startsWith("note-") ? defaultKey.slice("note-".length) : null;
      const taskDesigns = noteId ? new Set((index?.designsByTask.get(noteId) ?? []).map((item) => item.designId)) : null;
      const scoped = dsnMatches.filter((entry) => {
        const ref = designRef(entry.key, entry.slug);
        return Boolean(spaceDesigns?.has(ref) || taskDesigns?.has(ref));
      });
      if (scoped.length === 1) return { designKey: scoped[0]!.key, slug: scoped[0]!.slug };
      throw new Error(
        `Ambiguous design slug "${slugOrRef}". Specify <key>/<slug>: ${dsnMatches.map((entry) => designRef(entry.key, entry.slug)).join(", ")}`,
      );
    }
    return { designKey: defaultKey, slug: slugOrRef };
  }

  const designCreate = defineAgentTool({
    name: "design_create",
    title: "Create a design",
    // i18n-ignore
    description: `Create a design on the Paseo Design canvas: makes <design folder>/<slug>/ with design.json and a placeholder HTML page per artboard, which you then overwrite with the real design. This tool resolves the current task's plugin design directory (note-<itemId>) automatically; call design_list or design_create to get the actual path. NEVER search the whole disk (find ~, ls, glob) for design.json and NEVER create a design/ folder or canvas.json inside a business repository.

Choose the design depth adaptively — never force a heavy staged document onto a small request:
- Light / quick (single-screen check, Hello World, small tweak, quick sketch): produce 1–2 clean, interactive artboards in one slug and stop. Do not invent V0 concept / V1 contract / V2 flow / 10-state matrix / V4 checklists.
- Full feature / complex system: split by stage into separate small artboards — never pack several stages or seven or eight pages onto one giant artboard — and set stageId plus layout (flow/diagram/fixed) on each artboard. stages[].kind must be one of "concept" | "structure" | "flow" | "screens" | "delivery" | "custom" (never "ui"). Each artboard focuses on one clear view and reads well on a phone; record open decisions with design_add_decision and attach visual reports with design_add_report.

After each round run design_check and fix every error to 0, then call design_submit_review so the user's phone bottom bar immediately shows 待评审. Read the design folder's ${README_FILE} for the conventions — in particular: the phone viewer has a 电脑 view (default, page at its designed width, pan/zoom) and a 手机 view where an artboard without a height reflows to the phone's width (~390px), so such a page must be responsive (single-column narrow layout, no horizontal overflow); a fixed-height artboard keeps its designed size and is scaled down. After the design is implemented in the app, screenshot the result at the same viewport and add it beside its artboard with design_add_reference, so the canvas shows the implementation next to the design.`,
    input: createInput,
    async execute(input, { agent, paseo }) {
      const root = agent.cwd;
      const manifest: Manifest = {
        version: 1,
        title: input.title,
        kind: input.kind,
        ...(input.description ? { description: input.description } : {}),
        ...(input.overview ? { overview: input.overview } : {}),
        ...(input.stages ? { stages: input.stages } : {}),
        artboards: input.artboards.map((artboard) => ({ ...artboard, file: artboard.file ?? `${artboard.id}.html` })),
      };
      const checked = manifestSchema.safeParse(manifest);
      if (!checked.success) return failure(`Invalid design: ${checked.error.issues.map((issue) => issue.message).join("; ")}`);
      const labels = await agentLabels(paseo, agent.workspaceId, agent.id);
      const design = await store.initCanvas(root, { paseo, workspaceId: agent.workspaceId, labels });
      const designKey = design.designKey;
      const designFolder = design.directory;
      const dir = designDir(root, input.slug, designKey);
      // Creating the folder without `recursive` is the claim: one creator wins, the others get EEXIST,
      // so two agents naming a design alike cannot overwrite each other's pages.
      try {
        await mkdir(dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        return failure(`${dir}/ already exists. Pick another slug, or edit that design.`);
      }
      try {
        await store.writeManifest(root, input.slug, checked.data, designKey);
        for (const artboard of checked.data.artboards) {
          if (artboardKind(artboard) !== "html") continue;
          await writeFile(path.join(dir, artboard.file), placeholderPage(checked.data.title, artboard.title), "utf8");
        }
      } catch (error) {
        // Give the name back: a half-written folder would block that slug for good.
        await rm(dir, { recursive: true, force: true });
        throw error;
      }
      // Only lets the home screen open the design next to this agent's chat; the design works without it.
      await store.rememberDesignAgent(root, input.slug, agent.id, designKey).catch(() => {});
      const files = checked.data.artboards.map((artboard) => `- ${dir}/${artboard.file} (${artboard.title}, ${artboard.width}px wide)`);
      return text(
        [
          `Created ${dir}/. It shows on the Design canvas now. Replace each placeholder page with the design:`,
          ...files,
          "",
          `Conventions are in ${designFolder}/${README_FILE}: self-contained pages with local assets only, data-dc-id on every element the user may comment on and on every clickable element, tunable values as CSS custom properties. On the phone the viewer defaults to the 电脑 view (page at its designed width, pan/zoom) and offers a 手机 view where an artboard without a height reflows to the viewer's width (~390px): write responsive CSS and check there is no horizontal overflow; set a height only for phone frames (390x844) or slides. To add artboards later, edit ${MANIFEST_FILE}. When the design is implemented, screenshot the result at the same viewport and add it beside the matching artboard with design_add_reference.`,
        ].join("\n"),
        { slug: input.slug, directory: dir, manifest: checked.data },
      );
    },
  });

  const designAddReference = defineAgentTool({
    name: "design_add_reference",
    title: "Add a reference image",
    description:
      "Add a screenshot or reference picture to a design as an image artboard: compresses it to a WebP under references/, at most 2048 px wide and normally under 500 KB, then puts it on the canvas. Use pairWith to sit it beside the artboard it belongs to. After implementing a design, screenshot the result at the same viewport and add it with pairWith set to that artboard's id.",
    input: z.object({
      slug: slugOrRefSchema.optional().describe("The design (<slug> or <key>/<slug>); may be left out when the workspace has exactly one"),
      title: z.string().min(1).max(120).describe("Shown on the canvas, e.g. Built desktop"),
      source: z.string().min(1).describe("Absolute path to a PNG, JPEG, WebP or HEIC image"),
      pairWith: slugSchema.optional().describe("The artboard this reference sits beside"),
      note: z.string().max(4000).optional().describe("One line about the image, such as the viewport it was taken at"),
    }),
    async execute({ slug: wanted, title, source, pairWith, note }, { agent, paseo }) {
      const root = agent.cwd;
      if (!path.isAbsolute(source)) return failure(`source must be an absolute path, not ${source}`);
      const info = await stat(source).catch(() => null);
      if (!info?.isFile()) return failure(`${source} is not a file`);
      if (info.size > MAX_REFERENCE_SOURCE_BYTES) return failure(`${source} exceeds the 25 MB reference image limit (${info.size} bytes)`);
      if (!REFERENCE_SOURCE.test(source)) return failure(`${source} is not a PNG, JPEG, WebP or HEIC image`);
      const magic = Buffer.alloc(16);
      const fh = await open(source, "r").catch(() => null);
      if (!fh) return failure(`${source} is unreadable`);
      try {
        const { bytesRead } = await fh.read(magic, 0, 16, 0);
        if (!looksLikeImage(magic.subarray(0, bytesRead))) return failure(`${source} does not look like an image`);
      } finally {
        await fh.close().catch(() => undefined);
      }

      let designKey: string | undefined;
      let slug: string;
      if (wanted !== undefined) {
        try {
          const resolved = await resolveContext(paseo, agent, wanted);
          designKey = resolved.designKey;
          slug = resolved.slug;
        } catch (error) {
          return failure(error instanceof Error ? error.message : String(error));
        }
      } else {
        const labels = await agentLabels(paseo, agent.workspaceId, agent.id);
        const design = await store.initCanvas(root, { paseo, workspaceId: agent.workspaceId, labels });
        designKey = design.designKey;
        const slugs = await store.listSlugs(root, designKey);
        if (slugs.length !== 1) {
          return failure(slugs.length === 0 ? `No designs in ${designRoot(root, designKey)}/ yet` : `Name the design with slug: ${slugs.join(", ")}`);
        }
        slug = slugs[0]!;
      }
      const read = await store.readManifest(root, slug, designKey);
      if (!read.manifest) return failure(read.error);
      const pair = pairWith ? read.manifest.artboards.find((artboard) => artboard.id === pairWith) : undefined;
      if (pairWith && !pair) return failure(`No artboard ${pairWith} in "${slug}"`);

      const ids = new Set(read.manifest.artboards.map((artboard) => artboard.id));
      let id = referenceId(title);
      for (let n = 2; ids.has(id); n++) id = `${referenceId(title)}-${n}`;
      const group = pair?.group ?? pair?.title ?? title;

      const pluginDirs = await resolvePluginDirs(paseo);
      const outFile = path.join(designDir(root, slug, designKey), "references", `${id}.webp`);
      let compressed;
      try {
        compressed = await compressToWebp(source, outFile, { pluginDirs, allowOriginalFallback: true });
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
      if (compressed.width < 160 || compressed.width > 4096 || compressed.height < 120 || compressed.height > 8192) {
        await rm(outFile, { force: true }).catch(() => undefined);
        return failure(`The compressed image is ${compressed.width}x${compressed.height}, outside the artboard range (160-4096 wide, 120-8192 high)`);
      }
      const artboard: Artboard = {
        id,
        title,
        kind: "image",
        file: `references/${id}.webp`,
        width: compressed.width,
        height: compressed.height,
        group,
        ...(pairWith ? { pairWith } : {}),
        ...(note ? { note } : {}),
      };
      try {
        await store.addArtboard(root, slug, artboard, pairWith, designKey);
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
      const kb = Math.round(compressed.bytes / 1024);
      return text(
        [
          `Added "${title}" to "${slug}" as artboard ${id}: ${compressed.width}x${compressed.height}, ${kb} KB WebP${compressed.quality ? ` at quality ${compressed.quality}` : ""}.`,
          pair ? `It sits beside "${pair.title}" in group "${group}".` : `It is in its own group "${group}".`,
          `File: ${designDir(root, slug, designKey)}/references/${id}.webp`,
        ].join("\n"),
        { artboardId: id, bytes: compressed.bytes, quality: compressed.quality, width: compressed.width, height: compressed.height },
      );
    },
  });

  const designList = defineAgentTool({
    name: "design_list",
    title: "List designs",
    description: "List the designs in the workspace's design folder with their artboard and open comment counts.",
    input: z.object({}),
    async execute(_input, { agent, paseo }) {
      const designKey = await currentKey(paseo, agent);
      const slugs = await store.listSlugs(agent.cwd, designKey);
      if (slugs.length === 0) {
        return text(`No designs in ${designRoot(agent.cwd, designKey)}/ yet. Use design_create to start one.`, { designs: [] });
      }
      const designs = await Promise.all(slugs.map((slug) => store.summarize(agent.cwd, slug, designKey)));
      const lines = designs.map((design) =>
        design.error
          ? `- ${design.slug}: ${design.error}`
          : `- ${design.slug}: "${design.title}" (${design.kind}), ${design.artboards} artboards, ${design.openComments} open comments`,
      );
      return text(lines.join("\n"), { designs });
    },
  });

  const designRead = defineAgentTool({
    name: "design_read",
    title: "Read a design",
    description: "Read a design's manifest, its open comments (each with the element it points at) and the tweak values the user set.",
    input: z.object({
      slug: slugOrRefSchema,
      includeResolved: z.boolean().optional().describe("Also list resolved comments"),
    }),
    async execute({ slug: rawSlug, includeResolved }, { agent, paseo }) {
      let designKey: string | undefined;
      let slug: string;
      try {
        ({ designKey, slug } = await resolveContext(paseo, agent, rawSlug));
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
      const read = await store.readManifest(agent.cwd, slug, designKey);
      if (!read.manifest) return failure(read.error);
      const all = (await store.readComments(agent.cwd, slug, designKey)).comments;
      const comments = includeResolved ? all : all.filter(isOpen);
      const header = `${designDir(agent.cwd, slug, designKey)}/${MANIFEST_FILE}:\n${JSON.stringify(read.manifest, null, 2)}`;
      const body = comments.length
        ? `${includeResolved ? "Comments" : "Open comments"}:\n\n${comments.map((comment) => formatComment(comment, read.manifest)).join("\n\n")}`
        : "No open comments.";
      const values = await store.readTweakValues(agent.cwd, slug, designKey).catch(() => ({}));
      const tweaks = read.manifest.tweaks?.length ? `\n\nTweak values set on the canvas:\n${formatTweaks(read.manifest, values)}` : "";
      return text(`${header}\n\n${body}${tweaks}`, { manifest: read.manifest, comments, tweakValues: values });
    },
  });

  const designResolve = defineAgentTool({
    name: "design_resolve_comments",
    title: "Resolve design comments",
    description:
      "Mark comments on a design as resolved once you have made the change, each with one line on what you changed for that comment. The canvas shows each note on its own comment.",
    input: z.object({
      slug: slugOrRefSchema,
      resolutions: z
        .array(
          z.object({
            comment: z.union([z.number().int().min(1), z.string().min(1)]).describe("Comment number (e.g. 3) or id"),
            note: z.string().min(1).max(2000).describe("One line on what you changed for this comment"),
          }),
        )
        .min(1),
    }),
    async execute({ slug: rawSlug, resolutions }, { agent, paseo }) {
      let designKey: string | undefined;
      let slug: string;
      try {
        ({ designKey, slug } = await resolveContext(paseo, agent, rawSlug));
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
      const ts = now();
      const result = await store.resolveComments(agent.cwd, slug, resolutions, ts, designKey);

      let revisionId: string | undefined;
      if (result.resolved.length > 0) {
        const summary = resolutions
          .map((item) => item.note.trim())
          .filter(Boolean)
          .slice(0, 3)
          .join("；")
          .slice(0, 480);
        const snapshot = await store
          .captureRevisionSnapshot(
            agent.cwd,
            slug,
            {
              trigger: "resolve",
              commentNumbers: result.resolved,
              ...(summary ? { summary } : {}),
              now: ts,
            },
            designKey,
          )
          .catch(() => null);
        revisionId = snapshot?.id;
      }

      const parts: string[] = [];
      if (result.resolved.length) parts.push(`Resolved ${result.resolved.map((n) => `#${n}`).join(", ")}.`);
      if (result.unknown.length) parts.push(`No such comments: ${result.unknown.join(", ")}.`);
      return {
        text: parts.join(" "),
        structuredContent: revisionId ? { ...result, revisionId } : result,
        isError: result.resolved.length === 0,
      };
    },
  });

  const designSetTweaks = defineAgentTool({
    name: "design_set_tweaks",
    title: "Set a design's tweaks",
    description: `Declare the controls the canvas shows beside a design: each tweak drives one CSS custom property the pages read (color, range, toggle between two CSS values, or select among several). Replaces the design's whole tweak list; an empty list removes them. Values the user already set are kept when they still fit. Pages should link ${TWEAKS_CSS} last in <head>.`,
    input: z.object({ slug: slugOrRefSchema, tweaks: tweaksListSchema }),
    async execute({ slug: rawSlug, tweaks }, { agent, paseo }) {
      let designKey: string | undefined;
      let slug: string;
      try {
        ({ designKey, slug } = await resolveContext(paseo, agent, rawSlug));
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
      const read = await store.readManifest(agent.cwd, slug, designKey);
      if (!read.manifest) return failure(read.error);
      const { unused } = await store.setTweaks(agent.cwd, slug, tweaks, designKey);

      const lines = [tweaks.length ? `Set ${tweaks.length} tweaks on "${slug}". They show in the canvas's Tweaks panel.` : `Removed the tweaks of "${slug}".`];
      if (unused.length) lines.push(`No page reads ${unused.join(", ")} yet: use var(${unused[0]}) in the CSS, or the control will do nothing.`);
      return text(lines.join("\n"), { unused });
    },
  });

  const designCheck = defineAgentTool({
    name: "design_check",
    title: "Check a design's pages",
    description:
      "Run the canvas's deterministic quality floor over a design's HTML pages, including the local stylesheets they link: remote/network resources, localStorage (blocked in the sandbox), icon buttons without an accessible name, missing alt text or data-dc-id, clickable controls without data-dc-id, non-semantic <div onclick>, zoom-disabled viewport, Tailwind arbitrary magic values, transition: all, missing reduced-motion fallback, outline: none without :focus-visible, text below 12px, APCA/WCAG/OKLCH token contrast, UI hardcoded colors outside :root, and phone readability (an artboard without a fixed height reflows to ~390px on a phone and needs a viewport meta and a narrow-screen media query). Read-only. Run it before saying a design is done, and fix every error.",
    input: z.object({ slug: slugOrRefSchema }),
    async execute({ slug: rawSlug }, { agent, paseo }) {
      let designKey: string | undefined;
      let slug: string;
      try {
        ({ designKey, slug } = await resolveContext(paseo, agent, rawSlug));
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
      const dir = designDir(agent.cwd, slug, designKey);
      const realDir = await realpath(dir).catch(() => dir);
      const read = await store.readManifest(agent.cwd, slug, designKey);
      if (!read.manifest) return failure(read.error);
      const pages: { file: string; html: string; reflow: boolean }[] = [];
      const styles: { file: string; css: string }[] = [];
      const seenStyles = new Set<string>();
      for (const artboard of read.manifest.artboards) {
        if (artboardKind(artboard) !== "html") continue;
        const pagePath = await resolveInside(dir, dir, artboard.file).catch(() => null);
        if (!pagePath) continue;
        let html: string;
        try {
          html = await readFile(pagePath, "utf8");
        } catch {
          // A missing page is reported by design_read; the check only reads what exists.
          continue;
        }
        pages.push({ file: artboard.file, html, reflow: artboard.height == null });
        for (const href of linkedStylesheets(html)) {
          if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) continue;
          const clean = (href.split(/[?#]/)[0] ?? "").trim();
          if (clean === "") continue;
          const abs = await resolveInside(dir, path.dirname(pagePath), clean).catch(() => null);
          if (!abs || seenStyles.has(abs)) continue;
          seenStyles.add(abs);
          const rel = path.relative(realDir, abs);
          try {
            styles.push({ file: rel.split(path.sep).join("/"), css: await readFile(abs, "utf8") });
          } catch {
            // A missing stylesheet is reported by design_read; the check only reads what exists.
          }
        }
      }
      const findings = checkPages([...pages, ...styles], { archetype: effectiveDesignArchetype(read.manifest) });
      const errors = findings.filter((finding) => finding.level === "error").length;
      const warns = findings.length - errors;
      const scope = styles.length === 0 ? `${pages.length} page(s)` : `${pages.length} page(s) and ${styles.length} stylesheet(s)`;
      if (findings.length === 0) {
        return text(`Checked ${scope} of "${slug}": no findings.`, { findings, pages: pages.length, stylesheets: styles.length });
      }
      const lines = findings.map((finding) => `${finding.file}:${finding.line} [${finding.level}] ${finding.rule}: ${finding.message}`);
      const summary = `Checked ${scope} of "${slug}": ${errors} error(s), ${warns} warning(s).\n\n${lines.join("\n")}`;
      return { text: summary, structuredContent: { findings, pages: pages.length, stylesheets: styles.length }, isError: errors > 0 };
    },
  });

  const designAddDecision = defineAgentTool({
    name: "design_add_decision",
    title: "Add a design decision",
    description:
      "Register or update an open decision on a design (title, context, 1-4 options with at most one recommended, and whether it blocks confirmation). You may update an open decision, but never overwrite one the person already resolved.",
    input: z.object({
      slug: slugOrRefSchema,
      id: z.string().regex(/^d-[a-z0-9]{4,32}$/).optional().describe("Existing decision id to update; omitted creates a new one"),
      title: z.string().min(1).max(200),
      context: z.string().max(2000).optional().describe("Why this needs a decision"),
      stageId: slugSchema.optional(),
      artboardId: slugSchema.optional(),
      blocking: z.boolean().optional().describe("Defaults to true: an open blocking decision prevents approval"),
      options: z
        .array(
          z.object({
            id: slugSchema.optional().describe("Defaults to option-1, option-2…"),
            label: z.string().min(1).max(120),
            description: z.string().max(600).optional(),
            recommended: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(4),
    }),
    async execute(input, { agent, paseo }) {
      const nowIso = new Date(now()).toISOString();
      const id = input.id ?? `d-${randomBytes(4).toString("hex")}`;
      const decision: DesignDecision = designDecisionSchema.parse({
        id,
        title: input.title,
        ...(input.context ? { context: input.context } : {}),
        ...(input.stageId ? { stageId: input.stageId } : {}),
        ...(input.artboardId ? { artboardId: input.artboardId } : {}),
        blocking: input.blocking ?? true,
        options: input.options.map((option, index) => ({
          id: option.id ?? `option-${index + 1}`,
          label: option.label,
          ...(option.description ? { description: option.description } : {}),
          ...(option.recommended !== undefined ? { recommended: option.recommended } : {}),
        })),
        status: "open",
        createdAt: nowIso,
      });
      try {
        const { designKey, slug } = await resolveContext(paseo, agent, input.slug);
        const result = await store.addDecision(agent.cwd, slug, decision, nowIso, designKey);

        return text(`Registered open decision ${result.decision.id}: ${result.decision.title}.`, {
          decision: result.decision,
          workflow: result.workflow,
        });
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const designRecordChange = defineAgentTool({
    name: "design_record_change",
    title: "Record a revision change",
    description:
      "During a revision, record (or replace) one pending change to an artboard or stage: kind added/modified/deprecated and a short summary. A confirmed design that is still approved enters revising automatically.",
    input: z.object({
      slug: slugOrRefSchema,
      artboardId: slugSchema.optional(),
      stageId: slugSchema.optional(),
      kind: artboardChangeKindSchema,
      summary: z.string().min(1).max(400),
    }),
    async execute(input, { agent, paseo }) {
      const nowIso = new Date(now()).toISOString();
      try {
        const { designKey, slug } = await resolveContext(paseo, agent, input.slug);
        const result = await store.recordRevisionChange(
          agent.cwd,
          slug,
          {
            ...(input.artboardId ? { artboardId: input.artboardId } : {}),
            ...(input.stageId ? { stageId: input.stageId } : {}),
            kind: input.kind,
            summary: input.summary,
          },
          nowIso,
          designKey,
        );

        return text(`Recorded ${input.kind} change on "${slug}": ${input.summary}`, {
          change: result.change,
          workflow: result.workflow,
        });
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const designSubmitReview = defineAgentTool({
    name: "design_submit_review",
    title: "Submit a design for review",
    description:
      "Mark a finished round of drafting as ready for the person to review (drafting -> in_review). Call it after design_check reports 0 errors at the end of every round so the user's phone bottom bar shows the pending-review state immediately. You cannot approve a design or lock a baseline; only the person can.",
    input: z.object({ slug: slugOrRefSchema }),
    async execute({ slug: rawSlug }, { agent, paseo }) {
      try {
        const { designKey, slug } = await resolveContext(paseo, agent, rawSlug);
        const ts = now();
        const workflow = await store.submitReview(agent.cwd, slug, new Date(ts).toISOString(), designKey);
        await store.captureRevisionSnapshot(agent.cwd, slug, { trigger: "review", now: ts }, designKey).catch(() => null);
        return text(`"${slug}" is now ${workflow.state}.`, { workflow });
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const designAddReport = defineAgentTool({
    name: "design_add_report",
    title: "Attach a read-only report",
    description: `Write a read-only report under ${REPORTS_DIR}/ and register it on a design: research, review, verify or note; format markdown, html or compare (structured verification JSON with pairs and checklist). The report is linked to the current active baseline automatically. Prefer this visual report for business relationships, architecture proposals and verification results so the user can review it block by block on a phone.`,
    input: z.object({
      slug: slugOrRefSchema,
      id: z.string().regex(/^r-[a-z0-9-]{4,48}$/).optional().describe("Omitted generates one"),
      title: z.string().min(1).max(200),
      kind: attachedReportKindSchema,
      format: attachedReportFormatSchema,
      summary: z.string().max(500).optional(),
      stageId: slugSchema.optional(),
      fileName: z.string().max(120).optional().describe("Base file name inside reports/, e.g. research-auth.md; extension must match format"),
      content: z.string().optional().describe("Report text for markdown/html, or JSON text for compare"),
      compare: compareReportBodySchema.optional().describe("Structured body for format compare (alternative to content)"),
    }),
    async execute(input, { agent, paseo }) {
      const nowIso = new Date(now()).toISOString();
      let content: string | undefined;
      if (input.format === "compare") {
        let compare = input.compare;
        if (!compare && input.content) {
          try {
            compare = compareReportBodySchema.parse(JSON.parse(input.content));
          } catch (error) {
            return failure(`Invalid compare report: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (!compare) return failure("format compare requires `compare` or JSON in `content`");
        content = `${JSON.stringify(compare, null, 2)}\n`;
      } else {
        if (!input.content?.trim()) return failure(`format ${input.format} requires non-empty content`);
        content = input.content;
      }
      try {
        const { designKey, slug } = await resolveContext(paseo, agent, input.slug);
        const workflow = await store.readWorkflow(agent.cwd, slug, designKey);
        const report = await store.addReport(
          agent.cwd,
          slug,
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
          designKey,
        );

        return text(`Attached report "${report.title}" (${report.kind} · ${report.format}) at ${report.file}.`, { report });
      } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
      }
    },
  });

  return [
    designCreate,
    designAddReference,
    designList,
    designRead,
    designResolve,
    designSetTweaks,
    designCheck,
    designAddDecision,
    designRecordChange,
    designSubmitReview,
    designAddReport,
  ];
}
