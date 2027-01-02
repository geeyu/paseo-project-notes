import path from "node:path";
import pLimit from "p-limit";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { deriveVersionTree, revisionIdSchema } from "../../shared/canvas/design";
import {
  addComment,
  addManualArtboard,
  approveDesign,
  deleteComment,
  deleteDesign,
  deleteManualArtboard,
  discardRevision,
  editText,
  forkDesignVersion,
  getArtboardSource,
  getDesign,
  getDesignVersion,
  getReport,
  listDesigns,
  markCommentsSent,
  moveArtboard,
  moveElement,
  renameDesign,
  resolveDecision,
  saveArtboardContent,
  saveDesignVersion,
  saveTweaks,
  setPrimaryDesignVersion,
  startRevision,
  submitReview,
  switchDesignVersion,
  syncRevisionToDev,
  updateComment,
  updateManualArtboard,
  watchDesign,
} from "../../shared/canvas/rpc";
import { sanitizeDisplayTitle } from "../../shared/display-labels";
import { designRef } from "../../shared/links";
import { reopenDecisionRpc, undoReconcileDesignRpc } from "../../shared/reconcile";
import { t } from "../../shared/text";
import {
  assertSafeSegment,
  designLibraryRoot,
  forkVersionNode,
  listRevisionSnapshots,
  resolveRevisionSnapshotDir,
  resolveVersionSnapshotDir,
  restoreDesignSnapshot,
  saveVersionNode,
  setPrimaryVersionNode,
  switchVersionNode,
  trashLibraryDesign,
} from "../design-library";
import { deleteDesignMeta } from "../design-library/meta";
import { syncResolvedDecisionToLinkedTasks } from "../services/task-design-synergy";
import {
  fingerprintDesignWorkingTreeCached,
  resolveSafeSubdir,
  resolveVersionNodeContentFingerprint,
  withVersionSnapshotCheckoutUnlocked,
} from "../design-library/version-tree";
import { externalLockFile, withPathLock } from "../path-lock";
import {
  buildSyncMessage,
  changeFeed,
  libraryKeyFor,
  resolveDevAgentsForTasks,
  resolveLinkedTaskIds,
  syncedVersionOf,
  type CanvasHandlerRuntime,
} from "./handlers-shared";
import {
  getArtboardSource as getArtboardSourcePage,
  saveArtboardContent as saveArtboardContentPage,
} from "./page-ops";
import { designDir, designRoot } from "./paths";
import * as store from "./store";
import { watchVersions } from "./watcher";
import { workspaceRoot } from "./workspace";

export function registerCanvasCrudHandlers(server: PluginServerContext, runtime: CanvasHandlerRuntime): void {
  const {
    now,
    options,
    guided,
    launchRecords,
    deferredSend,
    assertDesignNotArchived,
    collectDesignWorkspaces,
    syncDesignWorkspacesTaskStats,
    emitDesignChanged,
  } = runtime;

  server.handle(listDesigns, async ({ workspaceId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const [initialized, slugs, version] = await Promise.all([
      store.isInitialized(root, undefined, options.env),
      store.listSlugs(root, undefined, options.env),
      store.listVersion(root, undefined, options.env),
    ]);
    const limit = pLimit(10);
    const designs = await Promise.all(slugs.map((slug) => limit(() => store.summarize(root, slug, undefined, options.env))));
    return { initialized, designs, version };
  });

  server.handle(getDesign, async ({ workspaceId, slug, baselineVersion, versionId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    // Agents read the guide; keep it current when the plugin is updated, once per workspace that has one.
    if (!guided.has(root) && (await store.isInitialized(root, undefined, options.env))) {
      guided.set(root, true);
      await store.refreshGuide(root, undefined, options.env).catch(() => {});
    }
    if (versionId && !baselineVersion) {
      const liveDir = designDir(root, slug, undefined, options.env);
      const [liveWorkflow, liveRevisions] = await Promise.all([
        store.readWorkflow(root, slug, undefined, options.env),
        listRevisionSnapshots(liveDir).catch(() => []),
      ]);
      let snapshotDir = await resolveVersionSnapshotDir(liveDir, versionId);
      if (!snapshotDir && revisionIdSchema.safeParse(versionId).success) {
        snapshotDir = await resolveRevisionSnapshotDir(liveDir, versionId);
      }
      if (!snapshotDir && liveWorkflow.baselines.some((candidate) => candidate.version === versionId)) {
        const key = libraryKeyFor(root, workspaceId);
        if (key) {
          const safeVer = assertSafeSegment(versionId, t("serverDesign.segmentBaselineVersion"));
          const libDesignDir = path.join(designLibraryRoot(options.env), key, slug);
          snapshotDir = await resolveSafeSubdir(libDesignDir, "baselines", safeVer);
        }
      }
      if (!snapshotDir) {
        throw new Error(`Version snapshot not found: ${versionId}`);
      }
      const snapshot = await store.viewDesignFromDir(snapshotDir, slug, liveDir, { paseo, env: options.env });
      return {
        ...snapshot,
        directory: liveDir,
        devAgents: [],
        revisions: liveRevisions,
        workflow: liveWorkflow,
        isDirty: false,
      };
    }
    if (baselineVersion) {
      const liveDir = designDir(root, slug, undefined, options.env);
      const [liveWorkflow, liveRevisions] = await Promise.all([
        store.readWorkflow(root, slug, undefined, options.env),
        listRevisionSnapshots(liveDir).catch(() => []),
      ]);
      if (revisionIdSchema.safeParse(baselineVersion).success) {
        const revisionDir =
          (await resolveRevisionSnapshotDir(liveDir, baselineVersion))
          ?? (await resolveVersionSnapshotDir(liveDir, baselineVersion));
        if (!revisionDir) throw new Error(t("serverCanvas.revisionNotFound", { version: baselineVersion }));
        const snapshot = await store.viewDesignFromDir(revisionDir, slug, liveDir, { paseo, env: options.env });
        return {
          ...snapshot,
          directory: liveDir,
          devAgents: [],
          revisions: liveRevisions,
          workflow: liveWorkflow,
          isDirty: false,
        };
      }
      const baseline = liveWorkflow.baselines.find((candidate) => candidate.version === baselineVersion);
      if (baseline) {
        const key = libraryKeyFor(root, workspaceId);
        let baselineDir: string | null = null;
        if (key) {
          const version = assertSafeSegment(baselineVersion, t("serverDesign.segmentBaselineVersion"));
          const libDesignDir = path.join(designLibraryRoot(options.env), key, slug);
          baselineDir = await resolveSafeSubdir(libDesignDir, "baselines", version);
        }
        if (!baselineDir) {
          baselineDir = await resolveVersionSnapshotDir(liveDir, baselineVersion);
        }
        if (!baselineDir && liveWorkflow.versions?.length) {
          const matchingVersion = liveWorkflow.versions.find(
            (node) => node.fingerprint === baseline.commit || node.label === baseline.version,
          );
          if (matchingVersion) {
            baselineDir = await resolveVersionSnapshotDir(liveDir, matchingVersion.snapshotRef);
          }
        }
        if (!baselineDir) {
          if (!key) throw new Error(t("serverCanvas.baselineLibraryMissing", { version: baselineVersion }));
          throw new Error(t("serverCanvas.baselineSnapshotMissing", { version: baselineVersion }));
        }
        const snapshot = await store.viewDesignFromDir(baselineDir, slug, liveDir, { paseo, env: options.env });
        const idx = liveWorkflow.baselines.findIndex((candidate) => candidate.version === baseline.version);
        const historyBaselines = idx >= 0 ? liveWorkflow.baselines.slice(0, idx + 1) : [baseline];
        return {
          ...snapshot,
          directory: liveDir,
          devAgents: [],
          revisions: liveRevisions,
          isDirty: false,
          workflow: {
            ...snapshot.workflow,
            state: "approved" as const,
            activeBaseline: baseline.version,
            workingVersion: baseline.version,
            pendingChanges: [],
            baselines: historyBaselines,
          },
        };
      }
      // Fallback for DesktopCompare / version-tree callers that pass a versionId via baselineVersion.
      const fallbackSnapshotDir = await resolveVersionSnapshotDir(liveDir, baselineVersion);
      if (!fallbackSnapshotDir) {
        throw new Error(t("serverCanvas.baselineNotFound", { version: baselineVersion }));
      }
      const snapshot = await store.viewDesignFromDir(fallbackSnapshotDir, slug, liveDir, { paseo, env: options.env });
      return {
        ...snapshot,
        directory: liveDir,
        devAgents: [],
        revisions: liveRevisions,
        workflow: liveWorkflow,
        isDirty: false,
      };
    }
    const view = await store.viewDesign(root, slug, undefined, options.env, { paseo, env: options.env });
    const liveDir = designDir(root, slug, undefined, options.env);
    const versionTree = deriveVersionTree(view.workflow);
    const currentVersionNode = versionTree.currentVersionId
      ? versionTree.versions.find((node) => node.id === versionTree.currentVersionId)
      : undefined;
    let isDirty = false;
    if (currentVersionNode) {
      const [liveFp, nodeFp] = await Promise.all([
        fingerprintDesignWorkingTreeCached(liveDir).catch(() => null),
        resolveVersionNodeContentFingerprint(liveDir, currentVersionNode, view.workflow).catch(
          () => currentVersionNode.fingerprint,
        ),
      ]);
      if (liveFp !== null && liveFp !== nodeFp) {
        isDirty = true;
      }
    }
    const itemIds = await resolveLinkedTaskIds(libraryKeyFor(root, workspaceId), slug, options.links);
    const devAgents = (await resolveDevAgentsForTasks(itemIds, paseo, launchRecords, options.listActiveAgentIds)).map((agent) => ({
      agentId: agent.agentId,
      title: sanitizeDisplayTitle(agent.title) ?? (t("boot.unnamedAgent") || "Session agent"),
      status: agent.status ?? "unknown",
      syncedVersion: syncedVersionOf(view.workflow, agent.agentId),
    }));
    return { ...view, devAgents, isDirty };
  });

  server.handle(watchDesign, async ({ workspaceId, slug }, { paseo, push, signal }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const dirs = slug ? [designDir(root, slug, undefined, options.env)] : [designRoot(root, undefined, options.env)];
    const version = slug
      ? () => store.designVersion(root, slug, undefined, options.env)
      : () => store.workspacesVersion([root], undefined, options.env);
    const feed = changeFeed(push);
    const stop = watchVersions(
      { dirs, version },
      {
        onVersion: feed.onVersion,
        onError: feed.onError,
      },
    );
    // The subscriber left while the workspace was being looked up.
    if (signal.aborted) {
      stop();
      return;
    }
    // Keep abort listener for hosts predating cleanup-return, and return `stop` so Paseo 0.22+ keeps the stream open.
    signal.addEventListener("abort", () => stop(), { once: true });
    return stop;
  });

  server.handle(getDesignVersion, async ({ workspaceId, slug }, { paseo }) => ({
    version: await store.designVersion(await workspaceRoot(paseo, workspaceId), slug, undefined, options.env),
  }));

  server.handle(getArtboardSource, async ({ workspaceId, slug, artboardId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const dir = designDir(root, slug, undefined, options.env);
    return getArtboardSourcePage(dir, artboardId);
  });

  server.handle(addComment, async ({ workspaceId, slug, body, anchor }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const comment = await store.addComment(root, slug, body, anchor, now(), undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, undefined, "design:comment");
    return { comment };
  });

  server.handle(updateComment, async ({ workspaceId, slug, id, body, status }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const comment = await store.editComment(root, slug, id, { body, status }, now(), undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, undefined, "design:comment");
    return { comment };
  });

  server.handle(deleteComment, async ({ workspaceId, slug, id }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    await store.deleteComment(root, slug, id, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, undefined, "design:comment");
    return {};
  });

  server.handle(markCommentsSent, async ({ workspaceId, slug, ids }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    await store.markSent(root, slug, ids, now(), undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return {};
  });

  server.handle(moveElement, async ({ workspaceId, slug, artboardId, dcId, style, expected }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const { workflowChanged, ...result } = await store.moveElement(root, slug, artboardId, dcId, style, expected, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo, workflowChanged ? "design" : "design:tweak");
    return result;
  });

  server.handle(moveArtboard, async ({ workspaceId, slug, artboardId, position }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    await store.moveArtboard(root, slug, artboardId, position, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo, "design:tweak");
    return {};
  });

  server.handle(renameDesign, async ({ workspaceId, slug, title }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const result = await store.renameDesign(root, slug, title, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug);
    return result;
  });

  server.handle(deleteDesign, async ({ workspaceId, slug }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    const key = libraryKeyFor(root, workspaceId);
    if (!key) throw new Error(t("serverCanvas.missingLibraryKeyDelete"));
    const affectedTargets = await collectDesignWorkspaces(root, workspaceId, slug);
    const result = await trashLibraryDesign(key, slug, now(), options.env ? { env: options.env } : undefined);
    guided.delete(root);
    await deleteDesignMeta(key, slug, options.env).catch(() => undefined);
    const ref = designRef(key, slug);
    if (typeof options.links?.unlinkAllForEntity === "function") {
      await options.links.unlinkAllForEntity("design", ref).catch(() => undefined);
    } else if (typeof options.links?.removeDesignLinks === "function") {
      await options.links.removeDesignLinks(ref).catch(() => undefined);
    } else if (typeof options.links?.unlink === "function") {
      await options.links.unlink({ fromType: "design", fromId: ref }).catch(() => undefined);
      await options.links.unlink({ toType: "design", toId: ref }).catch(() => undefined);
    }
    options.stateBus?.emit([...affectedTargets], "design");
    syncDesignWorkspacesTaskStats(affectedTargets, paseo);
    return result;
  });

  server.handle(editText, async ({ workspaceId, slug, artboardId, target, before, after, expected }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const { workflowChanged, ...result } = await store.editText(root, slug, artboardId, target, before, after, expected, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo, workflowChanged ? "design" : "design:tweak");
    return result;
  });

  server.handle(saveTweaks, async ({ workspaceId, slug, values }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const { workflowChanged, ...result } = await store.saveTweaks(root, slug, values, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo, workflowChanged ? "design" : "design:tweak");
    return result;
  });

  server.handle(submitReview, async ({ workspaceId, slug }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const ts = now();
    const workflow = await store.submitReview(root, slug, new Date(ts).toISOString(), undefined, options.env);
    await store.captureRevisionSnapshot(root, slug, { trigger: "review", now: ts }, undefined, options.env).catch(() => null);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { workflow };
  });

  server.handle(approveDesign, async ({ workspaceId, slug, note, acceptRecommendedDefaults, requestId, syncedAgentId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const read = await store.readManifest(root, slug, undefined, options.env);
    if (!read.manifest) throw new Error(read.error);
    const key = libraryKeyFor(root, workspaceId);
    if (!key) throw new Error(t("serverCanvas.missingLibraryKeyApprove"));
    const result = await store.approveDesign(
      root,
      slug,
      { ...(note ? { note } : {}), ...(acceptRecommendedDefaults !== undefined ? { acceptRecommendedDefaults } : {}), requestId, ...(syncedAgentId ? { syncedAgentId } : {}) },
      new Date(now()).toISOString(),
      undefined,
      undefined,
      options.env,
    );
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return result;
  });

  server.handle(startRevision, async ({ workspaceId, slug, reason }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const workflow = await store.startRevision(root, slug, reason, new Date(now()).toISOString(), undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { workflow };
  });

  server.handle(discardRevision, async ({ workspaceId, slug, requestId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const key = libraryKeyFor(root, workspaceId);
    if (!key) throw new Error(t("serverCanvas.missingLibraryKeyDiscard"));
    const dir = designDir(root, slug, undefined, options.env);
    const workflow = await store.discardRevision(
      root,
      slug,
      { ...(requestId ? { requestId } : {}) },
      new Date(now()).toISOString(),
      async (version, commit) => {
        const snapshotDir = await resolveVersionSnapshotDir(dir, version);
        if (snapshotDir) {
          await withVersionSnapshotCheckoutUnlocked(dir, version, commit);
        } else {
          await restoreDesignSnapshot({ key, slug, version, targetDir: dir }, { env: options.env });
          await commit();
        }
      },
      undefined,
      options.env,
    );
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { workflow };
  });

  server.handle(resolveDecision, async ({ workspaceId, slug, decisionId, chosenOptionId, resolutionNote }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const resolvedAtIso = new Date(now()).toISOString();
    const result = await store.resolveDecision(
      root,
      slug,
      {
        decisionId,
        ...(chosenOptionId !== undefined ? { chosenOptionId } : {}),
        ...(resolutionNote !== undefined ? { resolutionNote } : {}),
      },
      resolvedAtIso,
      undefined,
      options.env,
    );
    await emitDesignChanged(root, workspaceId, slug, paseo);
    const key = libraryKeyFor(root, workspaceId);
    let decisionSync;
    if (key && options.links) {
      const read = await store.readManifest(root, slug, undefined, options.env).catch(() => null);
      const linkFile = "file" in options.links && typeof options.links.file === "string" ? options.links.file : undefined;
      const dataRoot = linkFile ? path.dirname(linkFile) : undefined;
      decisionSync = await syncResolvedDecisionToLinkedTasks(
        {
          links: options.links,
          stateBus: options.stateBus,
          env: options.env,
          ...(dataRoot ? { dataRoot } : {}),
        },
        {
          designKey: key,
          slug,
          designTitle: read?.manifest?.title ?? slug,
          decision: result.decision,
          nowIso: resolvedAtIso,
        },
      ).catch(err => {
        console.warn("[paseo-project-notes] syncResolvedDecisionToLinkedTasks failed:", err instanceof Error ? err.message : String(err));
        return undefined;
      });
    }
    return decisionSync ? { ...result, decisionSync } : result;
  });

  server.handle(reopenDecisionRpc, async ({ workspaceId, slug, decisionId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const result = await store.reopenDecision(root, slug, decisionId, new Date(now()).toISOString(), undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { decisionId: result.decision.id, status: "open" as const };
  });

  server.handle(undoReconcileDesignRpc, async ({ workspaceId, slug, reopenDecisions }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const result = await store.undoLastReconcile(
      root,
      slug,
      { reopenDecisions },
      new Date(now()).toISOString(),
      undefined,
      options.env,
    );
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { restoredState: result.restoredState, reopenedDecisions: result.reopenedDecisions };
  });

  server.handle(syncRevisionToDev, async ({ workspaceId, slug, baselineVersion, targetAgentId, requestId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const key = libraryKeyFor(root, workspaceId);
    const itemIds = await resolveLinkedTaskIds(key, slug, options.links);
    const lockFile = externalLockFile(designDir(root, slug, key ?? undefined, options.env), "revision-sync", options.env);
    const result = await withPathLock(lockFile, async () => {
      const [workflow, read] = await Promise.all([
        store.readWorkflow(root, slug, undefined, options.env),
        store.readManifest(root, slug, undefined, options.env),
      ]);
      if (!workflow.baselines.some((baseline) => baseline.version === baselineVersion)) {
        throw new store.DesignWorkflowError("BASELINE_NOT_FOUND", t("serverCanvas.baselineNotFound", { version: baselineVersion }));
      }
      const message = buildSyncMessage(slug, read.manifest?.title ?? slug, baselineVersion, workflow, read.manifest);
      if ((workflow.processedRequestIds ?? []).includes(requestId)) {
        const baseline = workflow.baselines.find((candidate) => candidate.version === baselineVersion);
        return {
          syncedAgentId: targetAgentId ?? baseline?.syncedAgentIds[0] ?? "",
          sentMessagePreview: message,
          workflow,
          changed: false as const,
        };
      }
      // An explicit target is authoritative: send only to that conversation, never to a historical dev agent.
      let targetId = targetAgentId;
      if (!targetId) {
        const agents = await resolveDevAgentsForTasks(itemIds, paseo, launchRecords, options.listActiveAgentIds);
        targetId = agents[0]?.agentId;
      }
      if (!targetId) {
        throw new store.DesignWorkflowError("NO_DEV_AGENT", t("serverCanvas.noDevAgent"));
      }
      const view = await deferredSend.enqueue({
        agentId: targetId,
        text: message,
        messageId: requestId,
        source: t("serverCanvas.syncSource"),
      }, paseo);
      if (view.state === "discarded" || view.state === "held") {
        throw new store.DesignWorkflowError("SYNC_NOT_SENT", view.note || t("serverCanvas.syncNotSent"));
      }
      const next = await store.markRevisionSynced(
        root,
        slug,
        { baselineVersion, agentId: targetId, requestId },
        new Date(now()).toISOString(),
        undefined,
        options.env,
      );
      return { syncedAgentId: targetId, sentMessagePreview: message, workflow: next, changed: true as const };
    });
    if (result.changed) {
      await emitDesignChanged(root, workspaceId, slug, paseo);
    }
    return {
      syncedAgentId: result.syncedAgentId,
      sentMessagePreview: result.sentMessagePreview,
      workflow: result.workflow,
    };
  });

  server.handle(getReport, async ({ workspaceId, slug, reportId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    return store.readReportContent(root, slug, reportId, undefined, options.env);
  });

  server.handle(saveDesignVersion, async ({ workspaceId, slug, label, note, approved, branch }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const dir = designDir(root, slug, undefined, options.env);
    const result = await saveVersionNode(dir, {
      ...(label !== undefined ? { label } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(approved !== undefined ? { approved } : {}),
      ...(branch !== undefined ? { branch } : {}),
      createdBy: "user",
      nowIso: new Date(now()).toISOString(),
      env: options.env,
      designKey: libraryKeyFor(root, workspaceId),
      slug,
    });
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return result;
  });

  server.handle(forkDesignVersion, async ({ workspaceId, slug, fromVersionId, branch, label, note }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const dir = designDir(root, slug, undefined, options.env);
    const result = await forkVersionNode(dir, {
      ...(fromVersionId !== undefined ? { fromVersionId } : {}),
      branch,
      ...(label !== undefined ? { label } : {}),
      ...(note !== undefined ? { note } : {}),
      createdBy: "user",
      nowIso: new Date(now()).toISOString(),
      env: options.env,
      designKey: libraryKeyFor(root, workspaceId),
      slug,
    });
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { versionNode: result.versionNode, workflow: result.workflow };
  });

  server.handle(switchDesignVersion, async ({ workspaceId, slug, versionId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const dir = designDir(root, slug, undefined, options.env);
    const result = await switchVersionNode(dir, versionId, {
      createdBy: "user",
      nowIso: new Date(now()).toISOString(),
      env: options.env,
      designKey: libraryKeyFor(root, workspaceId),
      slug,
    });
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return result;
  });

  server.handle(setPrimaryDesignVersion, async ({ workspaceId, slug, versionId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const dir = designDir(root, slug, undefined, options.env);
    const result = await setPrimaryVersionNode(dir, versionId, {
      createdBy: "user",
      nowIso: new Date(now()).toISOString(),
      env: options.env,
    });
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return result;
  });

  server.handle(addManualArtboard, async ({ workspaceId, slug, title, description, layout, stageId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const { artboard } = await store.addManualArtboard(
      root,
      slug,
      {
        title,
        ...(description !== undefined ? { description } : {}),
        ...(layout !== undefined ? { layout } : {}),
        ...(stageId !== undefined ? { stageId } : {}),
      },
      undefined,
      options.env,
    );
    const version = await store.designVersion(root, slug, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { artboard, version };
  });

  server.handle(updateManualArtboard, async ({ workspaceId, slug, artboardId, title, width, group }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const { artboard } = await store.updateManualArtboard(
      root,
      slug,
      {
        artboardId,
        ...(title !== undefined ? { title } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(group !== undefined ? { group } : {}),
      },
      undefined,
      options.env,
    );
    const version = await store.designVersion(root, slug, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { artboard, version };
  });

  server.handle(deleteManualArtboard, async ({ workspaceId, slug, artboardId }, { paseo }) => {
    const root = await workspaceRoot(paseo, workspaceId);
    await assertDesignNotArchived(root, workspaceId, slug);
    const { removedId, remainingCount } = await store.deleteManualArtboard(
      root,
      slug,
      artboardId,
      undefined,
      options.env,
    );
    const version = await store.designVersion(root, slug, undefined, options.env);
    await emitDesignChanged(root, workspaceId, slug, paseo);
    return { removedId, remainingCount, version };
  });

  server.handle(
    saveArtboardContent,
    async (
      { workspaceId, slug, artboardId, mode, title, subtitle, blocks, html, expectedSource, allowDestructiveOverwrite },
      { paseo },
    ) => {
      const root = await workspaceRoot(paseo, workspaceId);
      await assertDesignNotArchived(root, workspaceId, slug);
      const result = await saveArtboardContentPage(
        root,
        slug,
        {
          artboardId,
          mode,
          ...(title !== undefined ? { title } : {}),
          ...(subtitle !== undefined ? { subtitle } : {}),
          ...(blocks !== undefined ? { blocks } : {}),
          ...(html !== undefined ? { html } : {}),
          ...(expectedSource !== undefined ? { expectedSource } : {}),
          ...(allowDestructiveOverwrite !== undefined ? { allowDestructiveOverwrite } : {}),
        },
        undefined,
        options.env,
      );
      await emitDesignChanged(root, workspaceId, slug, paseo);
      return result;
    },
  );
}
