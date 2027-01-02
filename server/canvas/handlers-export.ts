import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import pLimit from "p-limit";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { artboardKind, type Comment } from "../../shared/canvas/design";
import { handoffPrompt } from "../../shared/canvas/prompts";
import { exportDesign, handoffDesign, importDesign, publishDesign } from "../../shared/canvas/rpc";
import { loadColdCheck, loadColdExport } from "../cold-loader";
import { updateDesignMetaInTx } from "../design-library";
import { pluginDataRoot } from "../store";
import { enqueueUnifiedDbWrite, openUnifiedDb, unifiedDbPath, withUnifiedTx } from "../unified-db";
import { DEFAULT_WORKFLOW_CONFIG, formatSkillGuidance, resolveHandoffSkills } from "../workflows";
import { isInside, libraryKeyFor, type CanvasHandlerRuntime } from "./handlers-shared";
import { designDir, designRoot } from "./paths";
import * as store from "./store";
import { workspaceRoot } from "./workspace";

export function registerCanvasExportHandlers(server: PluginServerContext, runtime: CanvasHandlerRuntime): void {
  const { options, emitDesignChanged } = runtime;

  server.handle(exportDesign, async ({ workspaceId, slug }, { paseo }) => {
    const { exportDesign: runExportDesign } = await loadColdExport({
      paseo,
      ...(options.env ? { env: options.env } : {}),
    });
    const { fileName, zip } = await runExportDesign(await workspaceRoot(paseo, workspaceId), slug, undefined, options.env);
    return { fileName, base64: zip.toString("base64") };
  });

  server.handle(importDesign, async ({ workspaceId, base64 }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    // The imported design belongs to this workspace's own folder in the repository.
    // A synthetic workspace id is already resolved to its folder; no workspace metadata is involved.
    if (!workspaceId.startsWith("pn:")) await store.initCanvas(root, { paseo, workspaceId, ...(options.env ? { env: options.env } : {}) });
    const { importDesign: runImportDesign } = await loadColdExport({
      paseo,
      ...(options.env ? { env: options.env } : {}),
    });
    const result = await runImportDesign(root, Buffer.from(base64, "base64"), undefined, options.env);
    const key = libraryKeyFor(root, workspaceId);
    if (key) {
      const dataRoot = pluginDataRoot(options.env);
      const dbPath = unifiedDbPath(dataRoot, options.env);
      await enqueueUnifiedDbWrite(dbPath, async () => {
        const db = openUnifiedDb(dataRoot, options.env);
        withUnifiedTx(db, () => {
          updateDesignMetaInTx(db, key, result.slug, { archived: false });
        });
      }).catch(() => undefined);
    }
    await emitDesignChanged(root, workspaceId, result.slug, paseo);
    return result;
  });

  server.handle(publishDesign, async ({ workspaceId, slug, title }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const key = libraryKeyFor(root, workspaceId) ?? undefined;
    const { publishToHub } = await loadColdExport({
      paseo,
      ...(options.env ? { env: options.env } : {}),
    });
    return publishToHub(root, slug, title, () => paseo.config.get(), {
      ...(key ? { key } : {}),
      ...(options.env ? { env: options.env } : {}),
    });
  });

  server.handle(handoffDesign, async ({ workspaceId, slug, reportUrl }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const read = await store.readManifest(root, slug, undefined, options.env);
    const workflow = await store.readWorkflow(root, slug, undefined, options.env).catch(() => null);
    const comments: Comment[] = await store
      .readComments(root, slug, undefined, options.env)
      .then((file) => file.comments)
      .catch(() => []);
    const directory = designDir(root, slug, undefined, options.env);
    const realDesignDir = await realpath(directory).catch(() => null);
    const htmlArtboards = (read.manifest?.artboards ?? []).filter((artboard) => artboardKind(artboard) === "html");
    const linksOfHtml = htmlArtboards.length > 0
      ? (await loadColdCheck({ paseo, ...(options.env ? { env: options.env } : {}) })).linksOfHtml
      : null;
    const linkLimit = pLimit(10);
    const links = await Promise.all(
      htmlArtboards.map((artboard) => linkLimit(async () => {
        if (!realDesignDir || path.isAbsolute(artboard.file) || !linksOfHtml) {
          return { file: artboard.file, targets: [] };
        }
        const candidate = path.resolve(realDesignDir, artboard.file);
        if (!isInside(realDesignDir, candidate)) {
          return { file: artboard.file, targets: [] };
        }
        const realFile = await realpath(candidate).catch(() => null);
        if (!realFile || !isInside(realDesignDir, realFile)) {
          return { file: artboard.file, targets: [] };
        }
        const html = await readFile(realFile, "utf8").catch(() => "");
        return { file: artboard.file, targets: linksOfHtml(html) };
      })),
    );
    const workflowConfig = options.readWorkflowConfig
      ? await options.readWorkflowConfig().catch(() => DEFAULT_WORKFLOW_CONFIG)
      : DEFAULT_WORKFLOW_CONFIG;
    const skillGuidance = formatSkillGuidance(resolveHandoffSkills(workflowConfig), workflowConfig.skills.mode);
    return {
      prompt: handoffPrompt({
        slug, directory: designRoot(root, undefined, options.env), manifest: read.manifest, manifestError: read.error,
        links, comments, reportUrl, workflow, ...(skillGuidance ? { skillGuidance } : {}),
      }),
    };
  });
}
