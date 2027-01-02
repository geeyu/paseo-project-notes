import { randomUUID } from "node:crypto";
import { buildDesignLaunchPrompt, inferDesignIntent } from "../../shared/canvas/intent";
import { NO_REPO_ID, designStatusRpc } from "../../shared/launch";
import {
  designLibraryCleanRpc,
  designLibraryCreateBlankRpc,
  designLibraryListRpc,
  designLibraryStartDesignRpc,
  designLibraryUpdateMetaRpc,
  designTemplateDeleteRpc,
  designTemplateListRpc,
  designTemplateSaveRpc,
  reportExportRpc,
  reportListRpc,
  reportShareConfigRpc,
  reportStopRpc,
} from "../../shared/report-rpc";
import { t } from "../../shared/text";
import { registerHandlers as registerCanvasHandlers } from "../canvas/handlers";
import { keyFromDirectory } from "../canvas/paths";
import { workspaceRoot } from "../canvas/workspace";
import { parseDesignRef } from "../../shared/links";
import { loadColdExport } from "../cold-loader";
import { createBlankDesignInLibrary } from "../design-library";
import { buildDesignLibraryView } from "../design-library-view";
import { notesCliPath } from "../orchestrate";
import { listExportRecords } from "../report/export-store";
import { reportRoot } from "../report/types";
import type { Paseo, PluginContainer } from "./container";

/**
 * Thin Design driving adapter registering Design Canvas, Design Library, Report Export,
 * and Share Hub RPCs on top of `DesignCatalogProjection` and `DesignWorkflowService`.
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
    designWorkflowService,
    deferred,
    latestAgentOf,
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

  handle(designLibraryUpdateMetaRpc, (input, { paseo }) =>
    designWorkflowService.updateMeta({ ...input, paseo }),
  );

  handle(designLibraryCreateBlankRpc, async (input, { paseo }) => {
    const result = await createBlankDesignInLibrary(input, {
      links,
      stateBus,
      paseo,
    });
    if (paseo && result.taskIds.length > 0) {
      const idx = await links.snapshotIndex().catch(() => null);
      const spaces = new Set<string>();
      for (const tid of result.taskIds) {
        for (const wsId of idx?.spacesByTask.get(tid) ?? []) spaces.add(wsId);
      }
      for (const wsId of spaces) {
        container.syncSpaceTaskStats(paseo, wsId);
      }
    }
    return result;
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
      const ownershipHints: string[] = [];
      const effectivePool = poolId?.trim() || (note.poolId?.trim() ?? "");
      if (effectivePool) {
        ownershipHints.push(`- Project (poolId / projectId): \`${effectivePool}\` (pass \`projectId: "${effectivePool}"\` to \`design_create\`)`);
      }
      ownershipHints.push(`- Linked task (noteId / taskId): \`${note.id}\` (pass \`taskIds: ["${note.id}"]\` to \`design_create\`)`);
      const accepted = await orchestrateNote({
        launchId,
        sourceProjectId: note.projectId,
        itemId: note.id,
        projectId: note.projectId,
        ...(repoMode === "none" ? { repoId: NO_REPO_ID } : {}),
        ...(profileId ? { profileId } : {}),
        workflow: preferredWorkflow,
        brief: `${buildDesignLaunchPrompt(brief, intent, theme)}\n\n## Ownership (must pass to design_create)\n${ownershipHints.join("\n")}`,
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

  handle(designTemplateListRpc, async (_input, { paseo }) => {
    const { listDesignTemplates } = await loadColdExport({ paseo });
    return listDesignTemplates();
  });

  handle(designTemplateSaveRpc, async (input, { paseo }) => {
    const parsed = parseDesignRef(input.designId.trim());
    if (!parsed) {
      throw new Error(`Invalid designId "${input.designId}" (expected "<key>/<slug>")`);
    }
    const { saveDesignAsTemplate } = await loadColdExport({ paseo });
    const template = await saveDesignAsTemplate({
      designKey: parsed.key,
      designSlug: parsed.slug,
      templateId: input.templateId,
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
      category: input.category,
      ...(input.tags ? { tags: input.tags } : {}),
    });
    return { template };
  });

  handle(designTemplateDeleteRpc, async ({ templateId }, { paseo }) => {
    const { deleteDesignTemplate } = await loadColdExport({ paseo });
    return {
      ok: true as const,
      deleted: await deleteDesignTemplate({ templateId }),
    };
  });

  handle(designLibraryCleanRpc, ({ key, slug }, { paseo }) =>
    designWorkflowService.cleanDesign({ key, slug, paseo }),
  );

  handle(reportExportRpc, async (input, { paseo }) => {
    const { runReportExport } = await loadColdExport({ paseo });
    return runReportExport(input, { paseo, cliPath: notesCliPath });
  });
  handle(reportListRpc, async (_input, { paseo }) => {
    const root = reportRoot();
    const [cliPath, cold] = await Promise.all([
      notesCliPath(paseo).catch(() => null),
      loadColdExport({ paseo }),
    ]);
    await cold.reviveServingHub({ root, ...(cliPath ? { cliPath } : {}) }).catch(() => undefined);
    const [records, shareConfig, state] = await Promise.all([
      listExportRecords({ root }),
      cold.readShareConfig(root),
      cold.readReportServerState(root),
    ]);
    const hubBindHost = state ? state.bindHost ?? (state.host === "127.0.0.1" ? "127.0.0.1" : "0.0.0.0") : null;
    return {
      exports: records.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      shareConfig,
      hostCandidates: cold.listShareHostCandidates(),
      hubBindHost,
    };
  });
  handle(reportShareConfigRpc, async (input, { paseo }) => {
    const root = reportRoot();
    const cold = await loadColdExport({ paseo });
    const written = await cold.writeShareConfig(root, input);
    const cliPath = (await notesCliPath(paseo).catch(() => null)) ?? undefined;
    await cold.rebindHubForConfig(root, written, cliPath ? { cliPath } : {}).catch(() => undefined);
    return written;
  });
  handle(reportStopRpc, async ({ id }, { paseo }) => {
    const { stopExport } = await loadColdExport({ paseo });
    return stopExport(id, { root: reportRoot() });
  });
}
