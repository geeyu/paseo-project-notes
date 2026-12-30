import type { usePaseo } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState, type MutableRefObject } from "react";
import type { Anchor, Comment, CommentStatus } from "../../shared/canvas/design";
import { newDesignPrompt } from "../../shared/canvas/prompts";
import type { ArtboardView, DesignView } from "../../shared/canvas/rpc";
import type { RuntimeCommand } from "../../shared/canvas/runtime-protocol";
import { openExternalLink } from "../open-url";
import { describeError, type CallRpc } from "./types";
import { useDesignController } from "./use-design-controller";
import type { DesignSessionResult } from "./use-design-session";
import { sendAgentQueued } from "./use-design-workflow";

export interface UseMobileCanvasActionsOptions {
  hostId?: string;
  callRpc: CallRpc;
  paseo: ReturnType<typeof usePaseo>;
  toast: { show(message: string, options?: { variant?: "success" | "warning" | "error" | "info" }): void; error(message: string): void };
  notify(variant: "success" | "warning" | "error", message: string): void;
  workspaceId: string;
  activeSlug: string | null;
  activeSlugRef: MutableRefObject<string | null>;
  session: DesignSessionResult;
  current: DesignView | null;
  isReadOnly: boolean;
  activeBoard: ArtboardView | null;
  pendingComments: readonly Comment[];
  agentId: string | null;
  sendDisabledReason: string | null;
  postCommand(artboard: ArtboardView, command: RuntimeCommand): void;
  openAgent?(agentId: string): void;
  onClose?(): void;
  onStartImplementation?(input: { slug: string; title: string; prompt: string }): Promise<"agent" | "chat">;
  t(key: string, values?: Record<string, string | number>): string;
}

/**
 * Mobile canvas action adapter built on the unified `useDesignController`.
 * Delegates all domain/workflow/comment RPC mutations to `useDesignController` and owns only
 * mobile-specific transient sheets/dialogs (draft pin, open comment sheet, comments sheet, gate modal, starter brief).
 */
export function useMobileCanvasActions({
  hostId,
  callRpc,
  paseo,
  toast,
  notify,
  workspaceId,
  activeSlug,
  activeSlugRef,
  session,
  current,
  isReadOnly,
  activeBoard,
  pendingComments,
  agentId,
  sendDisabledReason,
  postCommand,
  openAgent,
  onClose,
  onStartImplementation,
  t,
}: UseMobileCanvasActionsOptions) {
  const controller = useDesignController({
    hostId,
    workspaceId,
    slug: activeSlug,
    callRpc,
    paseo,
    t,
    session,
    sourceView: current,
    isReadOnly,
    agentId,
    sendDisabledReason,
    toast,
    notify,
    onStartImplementation,
    openAgent,
    onClose,
  });

  const [publishedBanner, setPublishedBanner] = useState<{
    slug: string;
    url: string;
    compareUrl: string | null;
    pdfUrl: string | null;
  } | null>(null);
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
  const [gateOpen, setGateOpen] = useState(false);

  // Reset transient dialogs, publish banner, draft and gate sheet when switching designs.
  useEffect(() => {
    setPublishedBanner(null);
    setDraft(null);
    setOpenComment(null);
    setCommentError(null);
    setCommentsOpen(false);
    setCommentsError(null);
    setGateOpen(false);
  }, [activeSlug]);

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
    if (!activeSlug || controller.gateBusy || !current?.manifest) return;
    const slug = activeSlug;
    const result = await controller.runGate(attachReport);
    if (!result || activeSlugRef.current !== slug) return;
    if (!attachReport || !result.reportId) {
      toast.show(result.summary || t("gateCleanSummary"), { variant: result.passed ? "success" : "warning" });
      if (!result.passed || result.issues.length > 0) setGateOpen(true);
    }
  }

  async function publishTarget(preferDemo: boolean) {
    if (!activeSlug || controller.publishing || !current?.manifest) return;
    const wanted = activeSlug;
    const report = await controller.publish({ preferDemo });
    if (!report || activeSlugRef.current !== wanted) return;
    const target = preferDemo ? (report.demoUrl ?? report.url) : report.url;
    setPublishedBanner({
      slug: wanted,
      url: target,
      compareUrl: report.compareUrl ?? null,
      pdfUrl: report.pdfUrl ?? null,
    });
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
      await controller.addCommentInPlace(body, pending.anchor);
      if (activeSlugRef.current !== slug) return;
      setDraft(null);
      if (activeBoard) postCommand(activeBoard, { type: "clear-selection" });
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
      const updated = await controller.updateCommentInPlace(id, patch);
      if (activeSlugRef.current !== slug) return false;
      setOpenComment(updated);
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
      await controller.deleteCommentInPlace(id);
      if (activeSlugRef.current !== slug) return;
      setOpenComment(null);
    } catch (failure) {
      if (activeSlugRef.current === slug) setCommentError(t("actionFailed", { error: describeError(failure) }));
    } finally {
      setCommentBusy(false);
    }
  }

  async function sendPendingComments() {
    const batch = pendingComments;
    if (isReadOnly || !batch.length || !activeSlug || !current || sendingComments) return;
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
      const res = await controller.sendPendingComments(batch);
      if (!res || activeSlugRef.current !== slug) return;
      setCommentsOpen(false);
      const message = t("sent", { count: res.sentCount });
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

  const resolveDecisionRpc = useCallback(
    async (decisionId: string, chosenOptionId: string | null): Promise<void> => {
      await controller.resolveDecision(decisionId, chosenOptionId);
    },
    [controller.resolveDecision],
  );

  const reopenDecision = useCallback(
    async (decisionId: string): Promise<void> => {
      await controller.reopenDecision(decisionId);
    },
    [controller.reopenDecision],
  );

  const undoReconcile = useCallback(
    async (): Promise<void> => {
      await controller.undoReconcile();
    },
    [controller.undoReconcile],
  );

  return {
    controller,
    confirm: controller.confirm,
    setConfirm: controller.setConfirm,
    confirmBusy: controller.confirmBusy,
    confirmError: controller.confirmError,
    setConfirmError: controller.setConfirmError,
    actionBusy: controller.actionBusy,
    publishing: controller.publishing,
    published: publishedBanner,
    setPublished: setPublishedBanner,
    publishError: controller.publishError,
    brief,
    setBrief,
    sending,
    sendError,
    sent,
    draft,
    setDraft,
    savingDraft,
    draftError,
    setDraftError,
    openComment,
    setOpenComment,
    commentBusy,
    commentError,
    setCommentError,
    commentsOpen,
    setCommentsOpen,
    sendingComments,
    commentsError,
    setCommentsError,
    gateBusy: controller.gateBusy,
    gateResult: controller.gateResult,
    gateOpen,
    setGateOpen,
    copyLink,
    openUrl,
    runMobileGate,
    publishTarget,
    submitDraft,
    send,
    updateOpenComment,
    deleteOpenComment,
    sendPendingComments,
    resolveDecisionRpc,
    reopenDecision,
    undoReconcile,
    runApprove: controller.approve,
    runStartRevision: controller.startRevision,
    runDiscardRevision: controller.discardRevision,
    runSyncToDev: controller.syncToDev,
    runAskAgentDraft: controller.askAgentDraft,
    runStartImplementation: controller.startImplementation,
    runOpenDevPage: controller.openDevPage,
  };
}
