import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Anchor, Comment, CommentStatus, DesignWorkflowFile } from "../../shared/canvas/design";
import { commentsPrompt } from "../../shared/canvas/prompts";
import {
  addComment,
  deleteComment,
  markCommentsSent,
  runDesignGate,
  updateComment,
  type DesignView,
  type PublishedReport,
  type RunDesignGateOutput,
} from "../../shared/canvas/rpc";
import {
  groupArtboardsByStage,
  groupRevisionRounds,
  isStarterPlaceholderDesign,
  needsDevSyncOf,
} from "../../shared/canvas/view";
import {
  activeBaselineRecordOf,
  deriveBlockingDecisionSummary,
  deriveConfirmPresentation,
  derivePrimaryWorkflowAction,
  deriveWorkflowMenuFlags,
  deriveWorkflowStatus,
  needsWorkflowAttention,
  type WorkflowConfirmKind,
} from "../../shared/canvas/workflow-presenter";
import { usePluginQueryClient } from "../queries/keys";
import { describeError, type CallRpc } from "./types";
import {
  invalidateDesignLibraryForHost,
  invalidateDesignReportsForHost,
  resolveCanvasHostId,
  type DesignSessionResult,
} from "./use-design-session";
import {
  approveAndHandoffDesign,
  copyLinkToClipboard,
  discardRevisionRpc,
  publishDesignRpc,
  reopenDesignDecision,
  resolveDecisionWithSyncRpc,
  sendAgentQueued,
  sendStarterDraftRequest,
  startDesignImplementation,
  startRevisionRpc,
  syncDesignToDev,
  undoDesignReconcile,
  type PaseoAgentSender,
  type WorkflowTranslate,
} from "./use-design-workflow";

export interface DesignControllerToast {
  show(message: string, options?: { variant?: "success" | "warning" | "error" | "info" }): void;
  error?(message: string): void;
}

export interface UseDesignControllerOptions {
  hostId?: string | null;
  workspaceId: string;
  slug: string | null;
  callRpc: CallRpc;
  paseo: PaseoAgentSender;
  t: WorkflowTranslate;
  session: DesignSessionResult;
  /** View used for rendering derived metadata (usually `session.displayedView` on mobile or `session.view` on desktop). */
  sourceView: DesignView | null;
  isReadOnly: boolean;
  agentId: string | null;
  /** Agent used specifically for starter drafting (defaults to `agentId`). */
  draftAgentId?: string | null;
  /** Whether this design is linked to at least one task (guards standalone approved CTA). */
  hasLinkedTask?: boolean;
  /** Opens the manual add-artboard flow when a standalone starter design has no agent attached. */
  onAddArtboard?(): void;
  sendDisabledReason: string | null;
  toast?: DesignControllerToast | null;
  notify?(variant: "success" | "warning" | "error", message: string): void;
  /** Optional custom comment sender (Desktop passes `sendToAgent`; Mobile falls back to `sendAgentQueued`). */
  sendToAgent?(text: string): Promise<void>;
  onStartImplementation?(input: { slug: string; title: string; prompt: string }): Promise<"agent" | "chat">;
  openAgent?(agentId: string): void;
  onClose?(): void;
  /** Invoked after any in-place comment mutation so mounted 2D canvases can sync pins immediately. */
  onCommentsSynced?(comments: DesignView["comments"]): void;
  /** Invoked after mutations that require refreshing sibling caches / lists (defaults to `session.invalidate`). */
  onAfterMutation?(opts?: { includeReports?: boolean }): Promise<void>;
}

/**
 * Unified React controller shared by Desktop (`DesktopWorkspace`) and Mobile (`MobileCanvasPanel`).
 * Centralizes comment CRUD, decision resolution, workflow lifecycle actions, confirm state,
 * quality gate execution, and all Headless Domain Controller (`workflow-presenter`) derivations.
 */
export function useDesignController({
  hostId,
  workspaceId,
  slug,
  callRpc,
  paseo,
  t,
  session,
  sourceView,
  isReadOnly,
  agentId,
  draftAgentId,
  hasLinkedTask,
  onAddArtboard,
  sendDisabledReason,
  toast,
  notify,
  sendToAgent,
  onStartImplementation,
  openAgent,
  onClose,
  onCommentsSynced,
  onAfterMutation,
}: UseDesignControllerOptions) {
  const resolvedHostId = resolveCanvasHostId(hostId);
  const queryClient = usePluginQueryClient();
  const activeSlug = slug?.trim() || null;
  const activeSlugRef = useRef(activeSlug);
  activeSlugRef.current = activeSlug;

  const [confirm, setConfirm] = useState<WorkflowConfirmKind | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [published, setPublished] = useState<{
    slug: string;
    url: string;
    demoUrl: string | null;
    compareUrl: string | null;
    pdfUrl: string | null;
  } | null>(null);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [gateBusy, setGateBusy] = useState(false);
  const [gateResult, setGateResult] = useState<RunDesignGateOutput | null>(null);

  useEffect(() => {
    setConfirm(null);
    setConfirmError(null);
    setActionError(null);
    setNotice(null);
    setPublished(null);
    setPublishError(null);
    setGateResult(null);
  }, [workspaceId, activeSlug]);

  const workflow = sourceView?.workflow ?? null;
  const manifest = sourceView?.manifest ?? null;
  const devAgents = sourceView?.devAgents ?? [];
  const starter = isStarterPlaceholderDesign(sourceView);
  const activeBaseline = workflow?.activeBaseline ?? null;
  const activeBaselineRecord = activeBaselineRecordOf(workflow);
  const workingVersion = workflow?.workingVersion ?? "v1.0";

  const { groups, other } = useMemo(
    () => (workflow && sourceView ? groupArtboardsByStage(sourceView.stages, sourceView.artboards) : { groups: [], other: [] }),
    [sourceView, workflow],
  );
  const decisionSummary = useMemo(() => deriveBlockingDecisionSummary(workflow), [workflow]);
  const needsSync = useMemo(() => (workflow ? needsDevSyncOf(workflow, devAgents) : false), [workflow, devAgents]);
  const needsAttention = useMemo(() => needsWorkflowAttention(workflow, devAgents), [workflow, devAgents]);
  const workflowStatus = useMemo(() => deriveWorkflowStatus(workflow, isReadOnly, t), [workflow, isReadOnly, t]);
  const workflowMenuFlags = useMemo(
    () => deriveWorkflowMenuFlags({ workflow, isReadOnly, starter }),
    [workflow, isReadOnly, starter],
  );

  const openByArtboard = useMemo(() => {
    const counts = new Map<string, number>();
    for (const comment of sourceView?.comments ?? []) {
      if (comment.status === "resolved") continue;
      counts.set(comment.anchor.artboardId, (counts.get(comment.anchor.artboardId) ?? 0) + 1);
    }
    return counts;
  }, [sourceView?.comments]);

  const openComments = useMemo(
    () => (sourceView?.comments ?? []).filter((comment) => comment.status !== "resolved"),
    [sourceView?.comments],
  );
  const pendingComments = useMemo(
    () =>
      (sourceView?.comments ?? [])
        .filter((comment) => comment.status === "pending")
        .sort((a, b) => (a.number ?? 0) - (b.number ?? 0)),
    [sourceView?.comments],
  );
  const resolvedComments = useMemo(
    () =>
      (sourceView?.comments ?? [])
        .filter((comment) => comment.status === "resolved")
        .sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt) || (b.number ?? 0) - (a.number ?? 0)),
    [sourceView?.comments],
  );
  const revisionRounds = useMemo(
    () => groupRevisionRounds(sourceView?.comments ?? [], sourceView?.revisions ?? []),
    [sourceView?.comments, sourceView?.revisions],
  );
  const snapshotRounds = useMemo(() => revisionRounds.filter((round) => round.snapshot !== null), [revisionRounds]);
  const availableBaselines = useMemo(
    () => [...(workflow?.baselines ?? [])].reverse().map((baseline) => baseline.version),
    [workflow?.baselines],
  );

  const confirmPresentation = useMemo(
    () =>
      confirm
        ? deriveConfirmPresentation(
            {
              confirm,
              workflow,
              activeBaseline,
              workingVersion,
              blockingCount: decisionSummary.blockingCount,
            },
            t,
          )
        : null,
    [activeBaseline, confirm, decisionSummary.blockingCount, t, workflow, workingVersion],
  );

  const refreshAfterMutation = useCallback(
    async (opts?: { includeReports?: boolean }) => {
      if (onAfterMutation) {
        await onAfterMutation(opts);
        return;
      }
      await session.invalidate({ includeLibrary: true, includeReports: opts?.includeReports === true });
    },
    [onAfterMutation, session.invalidate],
  );

  const emitToast = useCallback(
    (variant: "success" | "warning" | "error", message: string) => {
      if (variant === "error" && toast?.error) toast.error(message);
      else toast?.show(message, { variant });
      notify?.(variant, message);
    },
    [notify, toast],
  );

  const syncCommentCache = useCallback(
    (transform: (list: DesignView["comments"]) => DesignView["comments"]) => {
      const next = session.updateComments(transform);
      if (next) onCommentsSynced?.(next);
      void invalidateDesignLibraryForHost(queryClient, resolvedHostId);
      return next;
    },
    [onCommentsSynced, queryClient, resolvedHostId, session.updateComments],
  );

  const addCommentInPlace = useCallback(
    async (body: string, anchor: Anchor): Promise<Comment> => {
      const targetSlug = activeSlugRef.current;
      if (!targetSlug) throw new Error("No active design");
      const result = (await callRpc(addComment, { workspaceId, slug: targetSlug, body, anchor })) as { comment: Comment };
      if (activeSlugRef.current === targetSlug) {
        syncCommentCache((list) => [...list, result.comment]);
      }
      return result.comment;
    },
    [callRpc, syncCommentCache, workspaceId],
  );

  const updateCommentInPlace = useCallback(
    async (id: string, patch: { body?: string; status?: CommentStatus }): Promise<Comment> => {
      const targetSlug = activeSlugRef.current;
      if (!targetSlug) throw new Error("No active design");
      const result = (await callRpc(updateComment, { workspaceId, slug: targetSlug, id, ...patch })) as { comment: Comment };
      if (activeSlugRef.current === targetSlug) {
        syncCommentCache((list) => list.map((item) => (item.id === result.comment.id ? result.comment : item)));
      }
      return result.comment;
    },
    [callRpc, syncCommentCache, workspaceId],
  );

  const deleteCommentInPlace = useCallback(
    async (id: string): Promise<void> => {
      const targetSlug = activeSlugRef.current;
      if (!targetSlug) return;
      await callRpc(deleteComment, { workspaceId, slug: targetSlug, id });
      if (activeSlugRef.current === targetSlug) {
        syncCommentCache((list) => list.filter((item) => item.id !== id));
      }
    },
    [callRpc, syncCommentCache, workspaceId],
  );

  const mutateComment = useCallback(
    async (id: string, action: "resolve" | "reopen" | "delete"): Promise<void> => {
      if (!activeSlug || actionBusy) return;
      setActionBusy(`comment:${id}`);
      setActionError(null);
      try {
        if (action === "delete") {
          await deleteCommentInPlace(id);
        } else {
          await updateCommentInPlace(id, { status: action === "resolve" ? "resolved" : "pending" });
        }
      } catch (failure) {
        setActionError(t("actionFailed", { error: describeError(failure) }));
      } finally {
        setActionBusy(null);
      }
    },
    [actionBusy, activeSlug, deleteCommentInPlace, t, updateCommentInPlace],
  );

  const sendPendingComments = useCallback(
    async (batch: readonly Comment[] = pendingComments): Promise<{ sentCount: number } | null> => {
      const targetSlug = activeSlugRef.current;
      if (!targetSlug || !sourceView?.manifest || batch.length === 0) return null;
      const prompt = commentsPrompt(targetSlug, sourceView.manifest, [...batch], sourceView.directory);
      if (sendToAgent) {
        await sendToAgent(prompt);
      } else {
        if (!agentId || sendDisabledReason) {
          throw new Error(sendDisabledReason ?? t("mobileNoAgent"));
        }
        await sendAgentQueued(paseo, agentId, prompt);
      }
      const sentIds = batch.map((comment) => comment.id);
      await callRpc(markCommentsSent, { workspaceId, slug: targetSlug, ids: sentIds });
      if (activeSlugRef.current === targetSlug) {
        const sentSet = new Set(sentIds);
        syncCommentCache((list) =>
          list.map((comment) => (sentSet.has(comment.id) ? { ...comment, status: "sent" as const } : comment)),
        );
      }
      return { sentCount: sentIds.length };
    },
    [agentId, callRpc, paseo, pendingComments, sendDisabledReason, sendToAgent, sourceView, syncCommentCache, t, workspaceId],
  );

  const resolveDecision = useCallback(
    async (decisionId: string, chosenOptionId: string | null): Promise<DesignWorkflowFile | null> => {
      const targetSlug = activeSlugRef.current;
      if (!targetSlug) return null;
      setActionBusy(`decision:${decisionId}`);
      setActionError(null);
      try {
        const resolved = await resolveDecisionWithSyncRpc(callRpc, {
          workspaceId,
          slug: targetSlug,
          decisionId,
          chosenOptionId,
        });
        session.updateWorkflow(resolved.workflow, targetSlug);
        if (resolved.decisionSync && (resolved.decisionSync.syncedCount > 0 || resolved.decisionSync.skippedLockedCount > 0)) {
          const msg = resolved.decisionSync.skippedLockedCount > 0
            ? t("decisionSyncedWithLockedNotice", {
                synced: resolved.decisionSync.syncedCount,
                locked: resolved.decisionSync.skippedLockedCount,
              })
            : t("decisionSyncedNotice", { count: resolved.decisionSync.syncedCount });
          setNotice(msg);
        }
        await refreshAfterMutation();
        return resolved.workflow;
      } catch (failure) {
        const message = describeError(failure);
        setActionError(t("actionFailed", { error: message }));
        throw failure;
      } finally {
        setActionBusy(null);
      }
    },
    [callRpc, refreshAfterMutation, session.updateWorkflow, t, workspaceId],
  );

  const reopenDecision = useCallback(
    async (decisionId: string): Promise<void> => {
      const targetSlug = activeSlugRef.current;
      if (!targetSlug || actionBusy) return;
      setActionBusy(`reopen:${decisionId}`);
      setActionError(null);
      try {
        await reopenDesignDecision(callRpc, workspaceId, targetSlug, decisionId);
        await refreshAfterMutation();
      } catch (failure) {
        const message = t("actionFailed", { error: describeError(failure) });
        setActionError(message);
        emitToast("error", message);
      } finally {
        setActionBusy(null);
      }
    },
    [actionBusy, callRpc, emitToast, refreshAfterMutation, t, workspaceId],
  );

  const undoReconcile = useCallback(async (): Promise<void> => {
    const targetSlug = activeSlugRef.current;
    if (!targetSlug || actionBusy) return;
    setActionBusy("undo-reconcile");
    setActionError(null);
    try {
      const res = await undoDesignReconcile(callRpc, workspaceId, targetSlug);
      await refreshAfterMutation();
      emitToast("success", t("overviewUndoSuccess", { state: res.restoredState }));
    } catch (failure) {
      const message = t("actionFailed", { error: describeError(failure) });
      setActionError(message);
      emitToast("error", message);
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, callRpc, emitToast, refreshAfterMutation, t, workspaceId]);

  const approve = useCallback(
    async (acceptRecommended: boolean): Promise<boolean> => {
      const targetSlug = activeSlugRef.current;
      if (!targetSlug || confirmBusy || actionBusy) return false;
      setConfirmBusy(true);
      setActionBusy("approve");
      setConfirmError(null);
      setActionError(null);
      setNotice(null);
      try {
        const outcome = await approveAndHandoffDesign({
          callRpc,
          paseo,
          workspaceId,
          slug: targetSlug,
          title: manifest?.title ?? targetSlug,
          acceptRecommended,
          agentId,
          onStartImplementation,
          onApproved(result) {
            session.updateWorkflow(result.workflow, targetSlug);
            setConfirm(null);
            const message = t("approvedToast", { version: result.baseline.version });
            setNotice(message);
            emitToast("success", message);
          },
        });
        if (outcome.handoffVia) {
          const sentMsg = t("implementationChatStartedToast");
          setNotice(sentMsg);
          emitToast("success", sentMsg);
          if (outcome.handoffVia === "chat") {
            if (onClose) onClose();
            else if (openAgent && agentId) openAgent(agentId);
          }
        }
        await refreshAfterMutation();
        return true;
      } catch (failure) {
        const raw = describeError(failure);
        const full = t("actionFailed", { error: raw });
        setConfirmError(raw);
        setActionError(full);
        emitToast("error", full);
        return false;
      } finally {
        setConfirmBusy(false);
        setActionBusy(null);
      }
    },
    [
      actionBusy,
      agentId,
      callRpc,
      confirmBusy,
      emitToast,
      manifest?.title,
      onClose,
      onStartImplementation,
      openAgent,
      paseo,
      refreshAfterMutation,
      session.updateWorkflow,
      t,
      workspaceId,
    ],
  );

  const syncToDev = useCallback(async (): Promise<boolean> => {
    const targetSlug = activeSlugRef.current;
    if (!targetSlug || !activeBaseline || confirmBusy || actionBusy) return false;
    setConfirmBusy(true);
    setActionBusy("sync");
    setConfirmError(null);
    setActionError(null);
    setNotice(null);
    try {
      const result = await syncDesignToDev({
        callRpc,
        workspaceId,
        slug: targetSlug,
        baselineVersion: activeBaseline,
        agentId,
      });
      session.setLiveData(
        (prev) =>
          prev && prev.slug === targetSlug
            ? {
                ...prev,
                workflow: result.workflow,
                devAgents: prev.devAgents.map((agent) =>
                  agent.agentId === result.syncedAgentId ? { ...agent, syncedVersion: activeBaseline } : agent,
                ),
              }
            : prev,
        targetSlug,
      );
      setConfirm(null);
      const message = t("syncedToast");
      setNotice(message);
      emitToast("success", message);
      if (onClose) onClose();
      await refreshAfterMutation();
      return true;
    } catch (failure) {
      const raw = describeError(failure);
      const full = t("actionFailed", { error: raw });
      setConfirmError(raw);
      setActionError(full);
      emitToast("error", full);
      return false;
    } finally {
      setConfirmBusy(false);
      setActionBusy(null);
    }
  }, [
    actionBusy,
    activeBaseline,
    agentId,
    callRpc,
    confirmBusy,
    emitToast,
    onClose,
    refreshAfterMutation,
    session.setLiveData,
    t,
    workspaceId,
  ]);

  const startRevision = useCallback(async (): Promise<boolean> => {
    const targetSlug = activeSlugRef.current;
    if (!targetSlug || actionBusy) return false;
    setActionBusy("start-revision");
    setActionError(null);
    setNotice(null);
    try {
      const next = await startRevisionRpc(callRpc, { workspaceId, slug: targetSlug });
      session.updateWorkflow(next, targetSlug);
      const message = t("revisionStartedToast", { version: next.workingVersion });
      setNotice(message);
      emitToast("success", message);
      await refreshAfterMutation();
      return true;
    } catch (failure) {
      const message = t("actionFailed", { error: describeError(failure) });
      setActionError(message);
      emitToast("error", message);
      return false;
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, callRpc, emitToast, refreshAfterMutation, session.updateWorkflow, t, workspaceId]);

  const discardRevision = useCallback(async (): Promise<boolean> => {
    const targetSlug = activeSlugRef.current;
    if (!targetSlug || confirmBusy || actionBusy) return false;
    setConfirmBusy(true);
    setActionBusy("discard");
    setConfirmError(null);
    setActionError(null);
    setNotice(null);
    try {
      const next = await discardRevisionRpc(callRpc, { workspaceId, slug: targetSlug });
      session.updateWorkflow(next, targetSlug);
      setConfirm(null);
      const message = t("discardedToast");
      setNotice(message);
      emitToast("success", message);
      await refreshAfterMutation();
      return true;
    } catch (failure) {
      const raw = describeError(failure);
      const full = t("actionFailed", { error: raw });
      setConfirmError(raw);
      setActionError(full);
      emitToast("error", full);
      return false;
    } finally {
      setConfirmBusy(false);
      setActionBusy(null);
    }
  }, [actionBusy, callRpc, confirmBusy, emitToast, refreshAfterMutation, session.updateWorkflow, t, workspaceId]);

  const askAgentDraft = useCallback(async (): Promise<boolean> => {
    const targetSlug = activeSlugRef.current;
    const targetAgent = (draftAgentId ?? agentId) || null;
    if (!targetSlug || !manifest || actionBusy) return false;
    if (!targetAgent || (!draftAgentId && sendDisabledReason)) {
      setNotice(null);
      setActionError(t("starterNoAgent"));
      emitToast("warning", t("starterNoAgent"));
      return false;
    }
    setActionBusy("draft");
    setActionError(null);
    setNotice(null);
    try {
      await sendStarterDraftRequest({ paseo, agentId: targetAgent, title: manifest.title, slug: targetSlug });
      const msg = t("starterDraftSent");
      setNotice(msg);
      emitToast("success", msg);
      return true;
    } catch (failure) {
      const message = t("starterDraftFailed", { error: describeError(failure) });
      setActionError(message);
      emitToast("error", message);
      return false;
    } finally {
      setActionBusy(null);
    }
  }, [actionBusy, agentId, draftAgentId, emitToast, manifest, paseo, sendDisabledReason, t]);

  const startImplementation = useCallback(async (): Promise<boolean> => {
    const targetSlug = activeSlugRef.current;
    if (!targetSlug || !manifest || actionBusy) return false;
    if (!onStartImplementation) {
      const message = t("startImplementationUnavailable");
      setActionError(message);
      emitToast("error", message);
      return false;
    }
    setActionBusy("start");
    setActionError(null);
    setNotice(null);
    try {
      const via = await startDesignImplementation({
        callRpc,
        workspaceId,
        slug: targetSlug,
        title: manifest.title,
        onStartImplementation,
      });
      const msg = t(via === "chat" ? "implementationChatStartedToast" : "implementationStartedToast");
      setNotice(msg);
      emitToast("success", msg);
      if (via === "chat") {
        if (onClose) onClose();
        else if (openAgent && agentId) openAgent(agentId);
      }
      await refreshAfterMutation();
      return true;
    } catch (failure) {
      const message = t("startImplementationFailed", { error: describeError(failure) });
      setActionError(message);
      emitToast("error", message);
      return false;
    } finally {
      setActionBusy(null);
    }
  }, [
    actionBusy,
    agentId,
    callRpc,
    emitToast,
    manifest,
    onClose,
    onStartImplementation,
    openAgent,
    refreshAfterMutation,
    t,
    workspaceId,
  ]);

  const openDevPage = useCallback((): void => {
    const first = devAgents[0];
    if (first && openAgent) openAgent(first.agentId);
    else {
      const msg = t("openDevPageFailed");
      setActionError(msg);
      emitToast("error", msg);
    }
  }, [devAgents, emitToast, openAgent, t]);

  const publish = useCallback(
    async (options?: { preferDemo?: boolean }): Promise<PublishedReport | null> => {
      const targetSlug = activeSlugRef.current;
      if (!targetSlug || !manifest || publishing || actionBusy) return null;
      const preferDemo = options?.preferDemo === true;
      setPublishing(true);
      setActionBusy(preferDemo ? "publish-demo" : "publish");
      setPublishError(null);
      setActionError(null);
      try {
        const result = await publishDesignRpc(callRpc, { workspaceId, slug: targetSlug, title: manifest.title });
        void invalidateDesignReportsForHost(queryClient, resolvedHostId);
        const link = preferDemo ? (result.demoUrl ?? result.url) : result.url;
        const copied = await copyLinkToClipboard(link);
        setPublished({
          slug: targetSlug,
          url: result.url,
          demoUrl: result.demoUrl ?? null,
          compareUrl: result.compareUrl ?? null,
          pdfUrl: result.pdfUrl ?? null,
        });
        if (preferDemo) {
          setNotice(copied ? t("demoLinkCopied", { url: link }) : t("published", { url: link }));
          toast?.show(copied ? t("demoLinkCopiedToast") : t("published", { url: link }), { variant: "success" });
        } else {
          setNotice(copied ? t("publishedCopied", { url: link }) : t("published", { url: link }));
          toast?.show(copied ? t("publishedCopiedToast") : t("published", { url: link }), { variant: "success" });
        }
        return result;
      } catch (failure) {
        const raw = describeError(failure);
        const text = /not found|unavailable/i.test(raw) ? t("hubUnavailable") : t("publishFailed", { error: raw });
        setPublishError(text);
        setActionError(t("actionFailed", { error: raw }));
        emitToast("error", text);
        return null;
      } finally {
        setPublishing(false);
        setActionBusy(null);
      }
    },
    [actionBusy, callRpc, emitToast, manifest, publishing, queryClient, resolvedHostId, t, toast, workspaceId],
  );

  const runGate = useCallback(
    async (attachReport = false): Promise<RunDesignGateOutput | null> => {
      const targetSlug = activeSlugRef.current;
      if (!targetSlug || !manifest || gateBusy) return null;
      setGateBusy(true);
      setActionBusy(attachReport ? "gate-attach" : "gate");
      setActionError(null);
      try {
        const result = (await callRpc(runDesignGate, {
          workspaceId,
          slug: targetSlug,
          includeExternalUiGate: true,
          attachReport,
        })) as RunDesignGateOutput;
        if (activeSlugRef.current !== targetSlug) return null;
        setGateResult(result);
        if (attachReport && result.reportId) {
          await refreshAfterMutation();
          emitToast("success", t("gateReportAttached"));
        }
        return result;
      } catch (failure) {
        const raw = describeError(failure);
        setActionError(t("actionFailed", { error: raw }));
        emitToast("error", raw);
        return null;
      } finally {
        setGateBusy(false);
        setActionBusy(null);
      }
    },
    [callRpc, emitToast, gateBusy, manifest, refreshAfterMutation, t, workspaceId],
  );

  const openConfirm = useCallback((kind: WorkflowConfirmKind) => {
    setConfirmError(null);
    setActionError(null);
    setConfirm(kind);
  }, []);

  const cancelConfirm = useCallback(() => {
    if (confirmBusy) return;
    setConfirm(null);
    setConfirmError(null);
    setActionError(null);
  }, [confirmBusy]);

  const executeConfirm = useCallback(
    async (kind: WorkflowConfirmKind | null = confirm): Promise<boolean> => {
      if (kind === "approve") return approve(decisionSummary.hasBlocking);
      if (kind === "sync") return syncToDev();
      if (kind === "discard") return discardRevision();
      return false;
    },
    [approve, confirm, decisionSummary.hasBlocking, discardRevision, syncToDev],
  );

  const effectiveHasAgent = Boolean(draftAgentId || agentId);
  const effectiveHasLinkedTask =
    hasLinkedTask !== undefined
      ? hasLinkedTask
      : workspaceId.startsWith("pn:key:note-") || workspaceId.startsWith("pn:snap:note-");

  const primaryActionDescriptor = useMemo(
    () =>
      derivePrimaryWorkflowAction({
        isReadOnly,
        hasManifest: Boolean(manifest),
        workflow,
        starter,
        devAgents,
        needsSync,
        busy: actionBusy !== null || publishing,
        hasAgent: effectiveHasAgent,
        hasLinkedTask: effectiveHasLinkedTask,
      }),
    [actionBusy, devAgents, effectiveHasAgent, effectiveHasLinkedTask, isReadOnly, manifest, needsSync, publishing, starter, workflow],
  );

  const primaryAction = useMemo(() => {
    const label = t(primaryActionDescriptor.labelKey);
    const onPress = () => {
      switch (primaryActionDescriptor.key) {
        case "share":
          void publish();
          break;
        case "add-artboard":
          if (onAddArtboard) onAddArtboard();
          else void publish();
          break;
        case "ask-agent-draft":
          void askAgentDraft();
          break;
        case "confirm-design":
        case "confirm-revision":
          openConfirm("approve");
          break;
        case "start-implementation":
          void startImplementation();
          break;
        case "sync-dev":
          openConfirm("sync");
          break;
        case "open-dev":
          openDevPage();
          break;
      }
    };
    return {
      key: primaryActionDescriptor.key,
      label,
      disabled: primaryActionDescriptor.disabled,
      onPress,
    };
  }, [askAgentDraft, onAddArtboard, openConfirm, openDevPage, primaryActionDescriptor, publish, startImplementation, t]);

  const dismissNotice = useCallback(() => {
    setNotice(null);
    setPublished(null);
    setPublishError(null);
    setActionError(null);
  }, []);

  return {
    resolvedHostId,
    workflow,
    manifest,
    devAgents,
    starter,
    activeBaseline,
    activeBaselineRecord,
    workingVersion,
    availableBaselines,
    groups,
    other,
    decisionSummary,
    needsSync,
    needsAttention,
    workflowStatus,
    statusLabel: workflowStatus?.label ?? null,
    statusTone: workflowStatus?.desktopTone ?? "accent",
    workflowMenuFlags,
    primaryActionDescriptor,
    primaryAction,
    openByArtboard,
    openComments,
    pendingComments,
    resolvedComments,
    revisionRounds,
    snapshotRounds,
    confirm,
    setConfirm,
    confirmBusy,
    confirmError,
    setConfirmError,
    confirmPresentation,
    openConfirm,
    cancelConfirm,
    executeConfirm,
    actionBusy,
    setActionBusy,
    actionError,
    setActionError,
    notice,
    setNotice,
    published,
    setPublished,
    publishError,
    setPublishError,
    publishing,
    dismissNotice,
    gateBusy,
    gateResult,
    setGateResult,
    syncCommentCache,
    addCommentInPlace,
    updateCommentInPlace,
    deleteCommentInPlace,
    mutateComment,
    sendPendingComments,
    resolveDecision,
    reopenDecision,
    undoReconcile,
    approve,
    syncToDev,
    startRevision,
    discardRevision,
    askAgentDraft,
    startImplementation,
    openDevPage,
    publish,
    runGate,
    refreshAfterMutation,
  };
}

export type DesignController = ReturnType<typeof useDesignController>;
