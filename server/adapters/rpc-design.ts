import { randomUUID } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { buildDesignLaunchPrompt, inferDesignIntent } from "../../shared/canvas/intent";
import { NO_REPO_ID, designStatusRpc } from "../../shared/launch";
import { designRef } from "../../shared/links";
import {
  designLibraryCleanRpc,
  designLibraryListRpc,
  designLibraryStartDesignRpc,
  designLibraryUpdateMetaRpc,
  reportExportRpc,
  reportListRpc,
  reportShareConfigRpc,
  reportStopRpc,
} from "../../shared/report-rpc";
import { t } from "../../shared/text";
import { registerHandlers as registerCanvasHandlers } from "../canvas/handlers";
import { keyFromDirectory } from "../canvas/paths";
import { workspaceRoot } from "../canvas/workspace";
import { cleanDesign, renameLibraryDesign, setLibraryDesignState, updateDesignMeta } from "../design-library";
import { buildDesignLibraryView } from "../design-library-view";
import { notesCliPath } from "../orchestrate";
import { listExportRecords, reportRoot, reviveServingHub, stopExport } from "../report";
import { runReportExport } from "../report-export-service";
import { listShareHostCandidates, readReportServerState, readShareConfig, rebindHubForConfig, writeShareConfig } from "../report-server";
import type { Paseo, PluginContainer } from "./container";

/**
 * Registers Design Canvas, Design Library, Report Export, and Share Hub RPCs.
 */
export function registerDesignRpcs(container: PluginContainer): void {
  const {
    handle,
    wrappedServer,
    store,
    taxonomy,
    workflows,
    links,
    stateBus,
    launches,
    designs,
    deferred,
    latestAgentOf,
    syncSpaceTaskStats,
    listActiveAgentIds,
    orchestrateNote,
    waitForLaunch,
  } = container;

  registerCanvasHandlers(wrappedServer, undefined, {
    launchRecords: async () => (await launches.records()).records,
    listActiveAgentIds: (paseo, candidateIds) => listActiveAgentIds(paseo as Paseo, candidateIds),
    stateBus,
    links,
    boards: store,
    launches,
    designs,
    deferredSend: deferred,
    readWorkflowConfig: () => workflows.read().then(read => read.config),
  });

  handle(designStatusRpc, async ({ itemIds }, { paseo }) =>
    designs.status(itemIds, { activeAgentIds: candidateIds => listActiveAgentIds(paseo, candidateIds) }),
  );

  handle(designLibraryListRpc, async ({ filter, workspaceId, includeComments, itemId, onlyWorkspace }, { paseo }) => {
    const workspaceDesignKey = workspaceId
      ? await workspaceRoot(paseo, workspaceId).then(dir => (dir.startsWith("pn:") ? null : keyFromDirectory(dir)), () => null)
      : undefined;
    return buildDesignLibraryView({
      readBoards: () => store.readAll(),
      readLaunchRecords: () => launches.records(),
      listActiveAgentIds: candidateIds => listActiveAgentIds(paseo, candidateIds),
      agentIdForWorkspace: latestAgentOf,
      readPools: async () => (await taxonomy.read()).pools.map(pool => ({ id: pool.id, name: pool.name })),
      links,
    }, filter, workspaceDesignKey, { includeComments, itemId, onlyWorkspace, workspaceId });
  });

  handle(designLibraryUpdateMetaRpc, async ({ key, slug, poolId, noteId, taskIds, title, lifecycleState, archived }, { paseo }) => {
    const renamed = title !== undefined ? await renameLibraryDesign(key, slug, title) : null;
    const state = lifecycleState !== undefined ? await setLibraryDesignState(key, slug, lifecycleState) : null;
    const ref = designRef(key, slug);
    if (poolId !== undefined) await links.setDesignProject(ref, poolId);
    if (taskIds !== undefined) await links.setDesignTasks(ref, taskIds, "primary");
    else if (noteId !== undefined) await links.setDesignTasks(ref, noteId ? [noteId] : [], "primary");
    const effectiveNoteId = taskIds !== undefined ? (taskIds[0] ?? null) : noteId;
    const meta = await updateDesignMeta(key, slug, {
      ...(poolId !== undefined ? { poolId } : {}),
      ...(effectiveNoteId !== undefined ? { noteId: effectiveNoteId } : {}),
      ...(archived !== undefined ? { archived } : {}),
    });
    const linkIdx = await links.snapshotIndex().catch(() => null);
    const affectedSpaces = linkIdx?.spacesByDesign.get(ref) ?? [];
    stateBus.emit([...affectedSpaces, "*"], "design");
    for (const wsId of affectedSpaces) syncSpaceTaskStats(paseo, wsId);
    return {
      key,
      slug,
      ...(renamed ? { title: renamed.title } : {}),
      ...(state ? { lifecycleState: state.state } : {}),
      ...(taskIds !== undefined ? { taskIds } : {}),
      ...meta,
    };
  });

  handle(designLibraryStartDesignRpc, async ({ brief, poolId, noteId, profileId, archetype, focus, theme, repoMode }, { paseo }) => {
    const launchId = `design-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const intent = inferDesignIntent(brief, { ...(archetype ? { archetype } : {}), ...(focus ? { focus } : {}) });
    if (noteId) {
      const found = typeof store.getItem === "function"
        ? await store.getItem(noteId)
        : (await store.readAll())
            .flatMap(board => board.items.map(item => ({ projectId: board.projectId, item })))
            .find(entry => entry.item.id === noteId) ?? null;
      const note = found && !found.item.deletedAt ? found.item : undefined;
      if (!note) throw new Error(t("serverLaunch.noteMissing"));
      const workflowConfig = await workflows.read().then(r => r.config).catch(() => null);
      const preferredWorkflow = intent.recommendedWorkflow === "tech-design" && workflowConfig?.workflows.items["tech-design"]
        ? "tech-design"
        : "design-first";
      const accepted = await orchestrateNote({
        launchId,
        sourceProjectId: note.projectId,
        itemId: note.id,
        projectId: note.projectId,
        ...(repoMode === "none" ? { repoId: NO_REPO_ID } : {}),
        ...(profileId ? { profileId } : {}),
        workflow: preferredWorkflow,
        brief: buildDesignLaunchPrompt(brief, intent, theme),
      }, paseo);
      const settled = await waitForLaunch(launchId, paseo);
      if (settled.stage === "rejected" || settled.stage === "uncertain") {
        throw new Error(settled.error ?? `设计启动失败：${settled.stage}`); // i18n-ignore
      }
      return {
        agentId: settled.agentId ?? accepted.agentId ?? null,
        workspaceId: settled.workspaceId ?? accepted.workspaceId ?? null,
        noteId: note.id,
      };
    }
    return launches.startStandaloneDesign({
      launchId,
      brief,
      ...(poolId ? { poolId } : {}),
      ...(profileId ? { profileId } : {}),
      archetype: intent.archetype,
      focus: intent.focus,
      ...(theme ? { theme } : {}),
      ...(repoMode ? { repoMode } : {}),
    }, paseo);
  });

  handle(designLibraryCleanRpc, async ({ key, slug }) => {
    const result = await cleanDesign(key, slug);
    if (slug) await links.removeDesignLinks(designRef(key, slug)).catch(() => undefined);
    else {
      for (const removedPath of result.removed) {
        if (removedPath.includes("/") && !removedPath.includes("/.trash/")) {
          await links.removeDesignLinks(removedPath).catch(() => undefined);
        }
      }
    }
    if (result.removed.length) {
      const root = reportRoot();
      const line = JSON.stringify({ at: new Date().toISOString(), key, ...(slug ? { slug } : {}), removed: result.removed, commit: result.commit });
      await mkdir(root, { recursive: true })
        .then(() => appendFile(path.join(root, "design-library-clean.log"), `${line}\n`, "utf8"))
        .catch(() => undefined);
    }
    return result;
  });

  handle(reportExportRpc, (input, { paseo }) => runReportExport(input, { paseo, cliPath: notesCliPath }));
  handle(reportListRpc, async (_input, { paseo }) => {
    const root = reportRoot();
    const cliPath = (await notesCliPath(paseo).catch(() => null)) ?? undefined;
    await reviveServingHub({ root, ...(cliPath ? { cliPath } : {}) }).catch(() => undefined);
    const [records, shareConfig, state] = await Promise.all([listExportRecords({ root }), readShareConfig(root), readReportServerState(root)]);
    const hubBindHost = state ? state.bindHost ?? (state.host === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0") : null;
    return { exports: records.sort((a, b) => b.createdAt.localeCompare(a.createdAt)), shareConfig, hostCandidates: listShareHostCandidates(), hubBindHost };
  });
  handle(reportShareConfigRpc, async (input, { paseo }) => {
    const root = reportRoot();
    const written = await writeShareConfig(root, input);
    const cliPath = (await notesCliPath(paseo).catch(() => null)) ?? undefined;
    await rebindHubForConfig(root, written, cliPath ? { cliPath } : {}).catch(() => undefined);
    return written;
  });
  handle(reportStopRpc, async ({ id }) => stopExport(id, { root: reportRoot() }));
}
