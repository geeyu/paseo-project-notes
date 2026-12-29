import type { usePaseo } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { Anchor, Comment, CommentStatus } from "../../shared/canvas/design";
import { commentsPrompt, newDesignPrompt } from "../../shared/canvas/prompts";
import {
  addComment,
  deleteComment,
  markCommentsSent,
  runDesignGate,
  updateComment,
  type ArtboardView,
  type DesignView,
  type RunDesignGateOutput,
} from "../../shared/canvas/rpc";
import type { RuntimeCommand } from "../../shared/canvas/runtime-protocol";
import { openExternalLink } from "../open-url";
import type { ConfirmKind } from "./mobile-dialogs";
import { describeError, type CallRpc } from "./types";
import {
  approveAndHandoffDesign,
  discardRevisionRpc,
  publishDesignRpc,
  reopenDesignDecision,
  resolveDecisionRpc as resolveDecisionRequest,
  sendAgentQueued,
  sendStarterDraftRequest,
  startDesignImplementation,
  startRevisionRpc,
  syncDesignToDev,
  undoDesignReconcile,
} from "./use-design-workflow";

export interface UseMobileCanvasActionsOptions {
  callRpc: CallRpc;
  paseo: ReturnType<typeof usePaseo>;
  toast: { show(message: string, options?: { variant?: "success" | "warning" | "error" | "info" }): void; error(message: string): void };
  notify(variant: "success" | "warning" | "error", message: string): void;
  workspaceId: string;
  activeSlug: string | null;
  activeSlugRef: MutableRefObject<string | null>;
  current: DesignView | null;
  activeBoard: ArtboardView | null;
  pendingComments: readonly Comment[];
  agentId: string | null;
  sendDisabledReason: string | null;
  setView: Dispatch<SetStateAction<{ slug: string; view: DesignView } | null>>;
  refresh(): Promise<void>;
  loadDesign(slug: string, options?: { force?: boolean }): Promise<void>;
  postCommand(artboard: ArtboardView, command: RuntimeCommand): void;
  openAgent?(agentId: string): void;
  onClose?(): void;
  onStartImplementation?(input: { slug: string; title: string; prompt: string }): Promise<"agent" | "chat">;
  t(key: string, values?: Record<string, string | number>): string;
}

/**
 * Coordinates all mobile canvas RPC mutations (quality gate, share publishing, comment CRUD,
 * pending-comment agent handoff, workflow approval/revisions/sync, and empty-state starter send).
 */
export function useMobileCanvasActions({
  callRpc,
  paseo,
  toast,
  notify,
  workspaceId,
  activeSlug,
  activeSlugRef,
  current,
  activeBoard,
  pendingComments,
  agentId,
  sendDisabledReason,
  setView,
  refresh,
  loadDesign,
  postCommand,
  openAgent,
  onClose,
  onStartImplementation,
  t,
}: UseMobileCanvasActionsOptions) {
  const [confirm, setConfirm] = useState<ConfirmKind | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [published, setPublished] = useState<{ slug: string; url: string; compareUrl: string | null; pdfUrl: string | null } | null>(null);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [brief, setBrief] = useState("");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [draft, setDraft] = useState<{ text: string; anchor: Anchor; canExpand?: boolean; canShrink?: boolean } | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [openComment, setOpenComment] = useState<Comment | null>(null);
  const [commentBusy, setCommentBusy] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [sendingComments, setSendingComments] = useState(false);
  const [commentsError, setCommentsError] = useState<string | null>(null);
  const [gateBusy, setGateBusy] = useState(false);
  const [gateResult, setGateResult] = useState<RunDesignGateOutput | null>(null);
  const [gateOpen, setGateOpen] = useState(false);

  const workflow = current?.workflow;
  const devAgents = current?.devAgents ?? [];

  // Reset transient dialogs, publish banner, draft and gate report when switching designs.
  useEffect(() => {
    setPublished(null);
    setPublishError(null);
    setDraft(null);
    setOpenComment(null);
    setCommentError(null);
    setCommentsOpen(false);
    setCommentsError(null);
    setConfirm(null);
    setConfirmError(null);
    setGateResult(null);
    setGateOpen(false);
  }, [activeSlug]);

  function applyWorkflow(slug: string, next: DesignView["workflow"]): void {
    setView((previous) =>
      previous && previous.slug === slug ? { ...previous, view: { ...previous.view, workflow: next } } : previous,
    );
  }

  async function copyLink(url: string) {
    try {
      await copyText(url);
      toast.show(t("linkCopied"), { variant: "success" });
    } catch {
      toast.error(t("linkCopyFailed"));
    }
  }

  async function openUrl(url: string) {
    try {
      await openExternalLink(url);
    } catch {
      await copyLink(url);
    }
  }

  async function runMobileGate(attachReport = false) {
    if (!activeSlug || gateBusy || !current?.manifest) return;
    const slug = activeSlug;
    setGateBusy(true);
    try {
      const result = (await callRpc(runDesignGate, {
        workspaceId,
        slug,
        includeExternalUiGate: true,
        attachReport,
      })) as RunDesignGateOutput;
      if (activeSlugRef.current !== slug) return;
      setGateResult(result);
      if (attachReport && result.reportId) {
        await loadDesign(slug, { force: true });
        const attachedMsg = t("gateReportAttached");
        toast.show(attachedMsg, { variant: "success" });
        notify("success", attachedMsg);
      } else {
        toast.show(result.summary || t("gateCleanSummary"), { variant: result.passed ? "success" : "warning" });
        if (!result.passed || result.issues.length > 0) setGateOpen(true);
      }
    } catch (failure) {
      if (activeSlugRef.current === slug) toast.error(describeError(failure));
    } finally {
      setGateBusy(false);
    }
  }

  async function publishTarget(preferDemo: boolean) {
    if (!activeSlug || publishing || !current?.manifest) return;
    const wanted = activeSlug;
    const wantedTitle = current.manifest.title;
    setPublishing(true);
    setPublishError(null);
    try {
      const report = await publishDesignRpc(callRpc, { workspaceId, slug: wanted, title: wantedTitle });
      const target = preferDemo ? (report.demoUrl ?? report.url) : report.url;
      setPublished({ slug: wanted, url: target, compareUrl: report.compareUrl ?? null, pdfUrl: report.pdfUrl ?? null });
      await copyLink(target);
    } catch (failure) {
      const message = describeError(failure);
      const text = /not found|unavailable/i.test(message) ? t("hubUnavailable") : t("publishFailed", { error: message });
      setPublishError(text);
      toast.error(text);
    } finally {
      setPublishing(false);
    }
  }

  async function submitDraft() {
    const pending = draft;
    if (!pending || !activeSlug || savingDraft) return;
    const slug = activeSlug;
    const body = pending.text.trim();
    if (!body) return;
    setSavingDraft(true);
    setDraftError(null);
    try {
      const { comment } = await callRpc(addComment, { workspaceId, slug, body, anchor: pending.anchor });
      if (activeSlugRef.current !== slug) return;
      setDraft(null);
      if (activeBoard) postCommand(activeBoard, { type: "clear-selection" });
      setView((previous) =>
        previous && previous.slug === slug
          ? { ...previous, view: { ...previous.view, comments: [...previous.view.comments, comment] } }
          : previous,
      );
    } catch (failure) {
      if (activeSlugRef.current === slug) setDraftError(describeError(failure));
    } finally {
      setSavingDraft(false);
    }
  }

  async function send() {
    const text = brief.trim();
    if (!text || !agentId || sending) return;
    setSending(true);
    setSendError(null);
    try {
      await sendAgentQueued(paseo, agentId, newDesignPrompt(text, current?.directory ?? ""));
      setBrief("");
      setSent(true);
    } catch (failure) {
      setSendError(describeError(failure));
    } finally {
      setSending(false);
    }
  }

  async function updateOpenComment(id: string, patch: { body?: string; status?: CommentStatus }): Promise<boolean> {
    if (!activeSlug || commentBusy) return false;
    const slug = activeSlug;
    setCommentBusy(true);
    setCommentError(null);
    try {
      const { comment } = await callRpc(updateComment, { workspaceId, slug, id, ...patch });
      if (activeSlugRef.current !== slug) return false;
      setView((previous) =>
        previous && previous.slug === slug
          ? {
              ...previous,
              view: {
                ...previous.view,
                comments: previous.view.comments.map((item) => (item.id === comment.id ? comment : item)),
              },
            }
          : previous,
      );
      setOpenComment(comment);
      return true;
    } catch (failure) {
      if (activeSlugRef.current === slug) setCommentError(t("actionFailed", { error: describeError(failure) }));
      return false;
    } finally {
      setCommentBusy(false);
    }
  }

  async function deleteOpenComment(id: string) {
    if (!activeSlug || commentBusy) return;
    const slug = activeSlug;
    setCommentBusy(true);
    setCommentError(null);
    try {
      await callRpc(deleteComment, { workspaceId, slug, id });
      if (activeSlugRef.current !== slug) return;
      setView((previous) =>
        previous && previous.slug === slug
          ? { ...previous, view: { ...previous.view, comments: previous.view.comments.filter((item) => item.id !== id) } }
          : previous,
      );
      setOpenComment(null);
    } catch (failure) {
      if (activeSlugRef.current === slug) setCommentError(t("actionFailed", { error: describeError(failure) }));
    } finally {
      setCommentBusy(false);
    }
  }

  async function sendPendingComments() {
    const batch = pendingComments;
    if (!batch.length || !activeSlug || !current || sendingComments) return;
    const slug = activeSlug;
    if (!agentId || sendDisabledReason) {
      const message = sendDisabledReason ?? t("mobileNoAgent");
      setCommentsError(message);
      notify("warning", message);
      return;
    }
    setSendingComments(true);
    setCommentsError(null);
    try {
      await sendAgentQueued(paseo, agentId, commentsPrompt(slug, current.manifest, batch, current.directory));
      const sentIds = batch.map((comment) => comment.id);
      await callRpc(markCommentsSent, { workspaceId, slug, ids: sentIds });
      if (activeSlugRef.current !== slug) return;
      const sentSet = new Set(sentIds);
      setView((previous) =>
        previous && previous.slug === slug
          ? {
              ...previous,
              view: {
                ...previous.view,
                comments: previous.view.comments.map((comment) =>
                  sentSet.has(comment.id) ? { ...comment, status: "sent" as const } : comment,
                ),
              },
            }
          : previous,
      );
      setCommentsOpen(false);
      const message = t("sent", { count: batch.length });
      toast.show(message, { variant: "success" });
      notify("success", message);
    } catch (failure) {
      if (activeSlugRef.current === slug) {
        const message = describeError(failure);
        setCommentsError(message);
        notify("error", message);
      }
    } finally {
      setSendingComments(false);
    }
  }

  async function resolveDecisionRpc(decisionId: string, chosenOptionId: string | null): Promise<void> {
    if (!activeSlug || !workflow) return;
    const workflowNext = await resolveDecisionRequest(callRpc, { workspaceId, slug: activeSlug, decisionId, chosenOptionId });
    applyWorkflow(activeSlug, workflowNext);
  }

  async function reopenDecision(decisionId: string): Promise<void> {
    if (!activeSlug || actionBusy) return;
    setActionBusy(`reopen:${decisionId}`);
    try {
      await reopenDesignDecision(callRpc, workspaceId, activeSlug, decisionId);
      await refresh();
    } catch (failure) {
      const message = t("actionFailed", { error: describeError(failure) });
      toast.error(message);
      notify("error", message);
    } finally {
      setActionBusy(null);
    }
  }

  async function undoReconcile(): Promise<void> {
    if (!activeSlug || actionBusy) return;
    setActionBusy("undo-reconcile");
    try {
      const res = await undoDesignReconcile(callRpc, workspaceId, activeSlug);
      await refresh();
      toast.show(t("overviewUndoSuccess", { state: res.restoredState }), { variant: "success" });
    } catch (failure) {
      const message = t("actionFailed", { error: describeError(failure) });
      toast.error(message);
      notify("error", message);
    } finally {
      setActionBusy(null);
    }
  }

  async function runApprove(acceptRecommended: boolean): Promise<void> {
    if (!activeSlug || !workflow || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const outcome = await approveAndHandoffDesign({
        callRpc,
        paseo,
        workspaceId,
        slug: activeSlug,
        title: current?.manifest?.title ?? activeSlug,
        acceptRecommended,
        agentId,
        onApproved(result) {
          applyWorkflow(activeSlug, result.workflow);
          setConfirm(null);
          const message = t("approvedToast", { version: result.baseline.version });
          toast.show(message, { variant: "success" });
          notify("success", message);
        },
        onStartImplementation,
      });
      if (outcome.handoffVia) {
        const sentMsg = t("implementationChatStartedToast");
        toast.show(sentMsg, { variant: "success" });
        notify("success", sentMsg);
        if (outcome.handoffVia === "chat") {
          if (onClose) onClose();
          else if (openAgent && agentId) openAgent(agentId);
        }
      }
    } catch (failure) {
      const message = describeError(failure);
      setConfirmError(message);
      toast.error(t("actionFailed", { error: message }));
      notify("error", t("actionFailed", { error: message }));
    } finally {
      setConfirmBusy(false);
    }
  }

  async function runStartRevision(): Promise<void> {
    if (!activeSlug || actionBusy) return;
    setActionBusy("revision");
    try {
      const next = await startRevisionRpc(callRpc, { workspaceId, slug: activeSlug });
      applyWorkflow(activeSlug, next);
      const message = t("revisionStartedToast", { version: next.workingVersion });
      toast.show(message, { variant: "success" });
      notify("success", message);
    } catch (failure) {
      const message = t("actionFailed", { error: describeError(failure) });
      toast.error(message);
      notify("error", message);
    } finally {
      setActionBusy(null);
    }
  }

  async function runDiscardRevision(): Promise<void> {
    if (!activeSlug || !workflow || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const next = await discardRevisionRpc(callRpc, { workspaceId, slug: activeSlug });
      applyWorkflow(activeSlug, next);
      setConfirm(null);
      const message = t("discardedToast");
      toast.show(message, { variant: "success" });
      notify("success", message);
    } catch (failure) {
      const message = describeError(failure);
      setConfirmError(message);
      const full = t("actionFailed", { error: message });
      toast.error(full);
      notify("error", full);
    } finally {
      setConfirmBusy(false);
    }
  }

  async function runSyncToDev(): Promise<void> {
    if (!activeSlug || !workflow || confirmBusy) return;
    const baselineVersion = workflow.activeBaseline;
    if (!baselineVersion) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const result = await syncDesignToDev({ callRpc, workspaceId, slug: activeSlug, baselineVersion, agentId });
      setView((previous) =>
        previous && previous.slug === activeSlug
          ? {
              ...previous,
              view: {
                ...previous.view,
                workflow: result.workflow,
                devAgents: previous.view.devAgents.map((agent) =>
                  agent.agentId === result.syncedAgentId ? { ...agent, syncedVersion: baselineVersion } : agent,
                ),
              },
            }
          : previous,
      );
      setConfirm(null);
      const message = t("syncedToast");
      toast.show(message, { variant: "success" });
      notify("success", message);
      if (onClose) onClose();
    } catch (failure) {
      const message = describeError(failure);
      setConfirmError(message);
      const full = t("actionFailed", { error: message });
      toast.error(full);
      notify("error", full);
    } finally {
      setConfirmBusy(false);
    }
  }

  async function runAskAgentDraft(): Promise<void> {
    if (!activeSlug || !current?.manifest || actionBusy) return;
    if (!agentId || sendDisabledReason) {
      toast.show(t("starterNoAgent"), { variant: "warning" });
      notify("warning", t("starterNoAgent"));
      return;
    }
    setActionBusy("draft");
    try {
      await sendStarterDraftRequest({ paseo, agentId, title: current.manifest.title, slug: activeSlug });
      toast.show(t("starterDraftSent"), { variant: "success" });
      notify("success", t("starterDraftSent"));
    } catch (failure) {
      const message = t("starterDraftFailed", { error: describeError(failure) });
      toast.show(message, { variant: "error" });
      notify("error", message);
    } finally {
      setActionBusy(null);
    }
  }

  async function runStartImplementation(): Promise<void> {
    if (!activeSlug || !current?.manifest || actionBusy) return;
    if (!onStartImplementation) {
      toast.error(t("startImplementationUnavailable"));
      notify("error", t("startImplementationUnavailable"));
      return;
    }
    setActionBusy("start");
    try {
      const via = await startDesignImplementation({
        callRpc,
        workspaceId,
        slug: activeSlug,
        title: current.manifest.title,
        onStartImplementation,
      });
      if (via === "chat") {
        toast.show(t("implementationChatStartedToast"), { variant: "success" });
        notify("success", t("implementationChatStartedToast"));
        if (onClose) onClose();
        else if (openAgent && agentId) openAgent(agentId);
      } else {
        toast.show(t("implementationStartedToast"), { variant: "success" });
        notify("success", t("implementationStartedToast"));
      }
    } catch (failure) {
      const message = t("startImplementationFailed", { error: describeError(failure) });
      toast.error(message);
      notify("error", message);
    } finally {
      setActionBusy(null);
    }
  }

  function runOpenDevPage(): void {
    const first = devAgents[0];
    if (first && openAgent) openAgent(first.agentId);
    else toast.error(t("openDevPageFailed"));
  }

  return {
    confirm, setConfirm, confirmBusy, confirmError, setConfirmError,
    actionBusy,
    publishing, published, setPublished, publishError,
    brief, setBrief, sending, sendError, sent,
    draft, setDraft, savingDraft, draftError, setDraftError,
    openComment, setOpenComment, commentBusy, commentError, setCommentError,
    commentsOpen, setCommentsOpen, sendingComments, commentsError, setCommentsError,
    gateBusy, gateResult, gateOpen, setGateOpen,
    copyLink, openUrl, runMobileGate, publishTarget,
    submitDraft, send, updateOpenComment, deleteOpenComment, sendPendingComments,
    resolveDecisionRpc, reopenDecision, undoReconcile,
    runApprove, runStartRevision, runDiscardRevision, runSyncToDev,
    runAskAgentDraft, runStartImplementation, runOpenDevPage,
  };
}
