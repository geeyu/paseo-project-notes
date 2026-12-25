import { copyText } from "@getpaseo/plugin/client/ui";
import type { AttachedReportMeta, DesignWorkflowFile } from "../../shared/canvas/design";
import { starterDraftPrompt } from "../../shared/canvas/view";
import { reopenDecisionRpc, undoReconcileDesignRpc } from "../../shared/reconcile";
import type { CallRpc } from "./types";
import {
  approveDesignRpc,
  discardRevisionRpc,
  handoffDesignRpc,
  publishDesignRpc,
  resolveDecisionRpc,
  startRevisionRpc,
  syncRevisionToDevRpc,
} from "./workflow-actions";

export type WorkflowTranslate = (key: string, values?: Record<string, string | number>) => string;

export interface PaseoAgentSender {
  agents: {
    ref(id: string): {
      send(text: string, options?: { activeTurnBehavior?: "queue" | "interrupt" | "steer" }): Promise<void>;
    };
  };
}

const QUEUE_UNSUPPORTED_RE =
  /activeTurnBehavior|sourceAgentId|nonAgentMessageQueue|queue a message|Update the Paseo host|unrecognized|unknown\s+(?:key|option|field|param)|invalid\s+(?:option|argument|param)|unsupported|too many arguments|expected\s+1\s+argument/i;

/**
 * Sends a prompt to an agent queued behind any running turn, falling back safely to the
 * single-argument `send(text)` signature on older Paseo host runtimes.
 */
export async function sendAgentQueued(
  paseo: PaseoAgentSender,
  agentId: string,
  text: string,
): Promise<void> {
  const ref = paseo.agents.ref(agentId);
  try {
    await ref.send(text, { activeTurnBehavior: "queue" });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    if (!QUEUE_UNSUPPORTED_RE.test(message)) throw error;
    await ref.send(text);
  }
}

/** Shared status pill text for both desktop and mobile canvas workbenches. */
export function formatWorkflowStatusLabel(
  workflow: DesignWorkflowFile | null | undefined,
  isReadOnly: boolean,
  t: WorkflowTranslate,
): string | null {
  const activeBaseline = workflow?.activeBaseline ?? null;
  if (isReadOnly) return activeBaseline ? `${t("statusArchived")} · ${activeBaseline}` : t("statusArchived");
  if (!workflow) return null;
  if (workflow.state === "drafting") return t("statusDraft");
  if (workflow.state === "in_review") return t("statusInReview");
  if (workflow.state === "revising") return t("statusRevising", { version: workflow.workingVersion });
  if (workflow.state === "delivered") return t("statusDelivered", { version: activeBaseline ?? workflow.workingVersion });
  if (workflow.state === "implementing") return t("statusImplementing", { version: activeBaseline ?? workflow.workingVersion });
  return t("statusApproved", { version: activeBaseline ?? workflow.workingVersion });
}

/** Splits a leading two-digit chapter index (e.g. `01 业务流程图`) so sidebar numbers align cleanly in a tabular column. */
export function splitChapterNumber(title: string): { num: string | null; label: string } {
  const trimmed = title.trim();
  const match = /^(\d{2})[\s.、·:-]+(.+)$/.exec(trimmed);
  return match ? { num: match[1]!, label: match[2]!.trim() } : { num: null, label: trimmed };
}

export function formatShortTime(ts: number | null | undefined): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatAnchorChip(
  anchor: { dcId?: string; tag: string; text: string; rect: { width: number; height: number } },
  t: WorkflowTranslate,
): string {
  const clip = (s: string, max: number) => {
    const flat = s.replace(/\s+/g, " ").trim();
    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  };
  if (anchor.tag === "region") {
    const snippet = clip(anchor.text, 24);
    return snippet
      ? `${t("commentRegion")} · ${snippet}`
      : `${t("commentRegion")} ${Math.round(anchor.rect.width)}×${Math.round(anchor.rect.height)}`;
  }
  if (anchor.dcId) {
    const snippet = clip(anchor.text, 20);
    return snippet ? `${anchor.dcId} · ${snippet}` : anchor.dcId;
  }
  const snippet = clip(anchor.text, 26);
  return snippet ? `<${anchor.tag}> ${snippet}` : `<${anchor.tag}>`;
}

export function formatReportKindLabel(kind: AttachedReportMeta["kind"], t: WorkflowTranslate): string {
  if (kind === "research") return t("reportKind_research");
  if (kind === "review") return t("reportKind_review");
  if (kind === "verify") return t("reportKind_verify");
  return t("reportKind_note");
}

export async function copyLinkToClipboard(url: string): Promise<boolean> {
  try {
    if (typeof copyText === "function") {
      await copyText(url);
      return true;
    }
  } catch {
    /* fall through to browser clipboard */
  }
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      return true;
    }
  } catch {
    /* clipboard unavailable */
  }
  return false;
}

export interface ApproveAndHandoffInput {
  callRpc: CallRpc;
  paseo: PaseoAgentSender;
  workspaceId: string;
  slug: string;
  title: string;
  acceptRecommended: boolean;
  agentId: string | null;
  onApproved(result: Awaited<ReturnType<typeof approveDesignRpc>>): void;
  onStartImplementation?(input: { slug: string; title: string; prompt: string }): Promise<"agent" | "chat">;
}

export async function approveAndHandoffDesign(
  input: ApproveAndHandoffInput,
): Promise<{ version: string; handoffVia: "agent" | "chat" | null }> {
  const chatAgentId = input.agentId;
  const result = await approveDesignRpc(input.callRpc, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    acceptRecommendedDefaults: input.acceptRecommended,
    ...(chatAgentId ? { syncedAgentId: chatAgentId } : {}),
  });
  input.onApproved(result);
  if (!chatAgentId) {
    return { version: result.baseline.version, handoffVia: null };
  }
  const prompt = await handoffDesignRpc(input.callRpc, { workspaceId: input.workspaceId, slug: input.slug });
  const handoffVia = input.onStartImplementation
    ? await input.onStartImplementation({ slug: input.slug, title: input.title, prompt })
    : (await sendAgentQueued(input.paseo, chatAgentId, prompt), "chat" as const);
  return { version: result.baseline.version, handoffVia };
}

export async function syncDesignToDev(input: {
  callRpc: CallRpc;
  workspaceId: string;
  slug: string;
  baselineVersion: string;
  agentId: string | null;
}) {
  return syncRevisionToDevRpc(input.callRpc, {
    workspaceId: input.workspaceId,
    slug: input.slug,
    baselineVersion: input.baselineVersion,
    ...(input.agentId ? { targetAgentId: input.agentId } : {}),
  });
}

export async function startDesignImplementation(input: {
  callRpc: CallRpc;
  workspaceId: string;
  slug: string;
  title: string;
  onStartImplementation: (payload: { slug: string; title: string; prompt: string }) => Promise<"agent" | "chat">;
}): Promise<"agent" | "chat"> {
  const prompt = await handoffDesignRpc(input.callRpc, { workspaceId: input.workspaceId, slug: input.slug });
  return input.onStartImplementation({ slug: input.slug, title: input.title, prompt });
}

export async function sendStarterDraftRequest(input: {
  paseo: PaseoAgentSender;
  agentId: string;
  title: string;
  slug: string;
}): Promise<void> {
  await sendAgentQueued(input.paseo, input.agentId, starterDraftPrompt(input.title, input.slug));
}

export async function reopenDesignDecision(
  callRpc: CallRpc,
  workspaceId: string,
  slug: string,
  decisionId: string,
): Promise<void> {
  await callRpc(reopenDecisionRpc, { workspaceId, slug, decisionId });
}

export async function undoDesignReconcile(
  callRpc: CallRpc,
  workspaceId: string,
  slug: string,
): Promise<{ restoredState: string }> {
  return (await callRpc(undoReconcileDesignRpc, {
    workspaceId,
    slug,
    reopenDecisions: true,
  })) as { restoredState: string };
}

export {
  discardRevisionRpc,
  publishDesignRpc,
  resolveDecisionRpc,
  startRevisionRpc,
};
