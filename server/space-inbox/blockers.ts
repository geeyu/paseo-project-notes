import { sanitizeDesignLabel, sanitizeDisplayTitle } from "../../shared/display-labels";
import type { BoardItem } from "../../shared/schema";
import { AGENT_META_KEYS, type NeedsYouItem, type SpaceInboxEntry } from "../../shared/space-checklist";
import { t } from "../../shared/text";
import type { DesignMeta } from "../design-library";
import {
  NEEDS_YOU_SEVERITY,
  STALE_ORPHAN_DESIGN_MS,
  latestIso,
  nonEmptyString,
  parseNeedsYouMeta,
  type AggregatedDesign,
  type RawAgent,
  type RawWorkspace,
} from "./types";

export function isTopLevelAgent(agent: RawAgent): boolean {
  if (agent.background) return false;
  if (agent.parentAgentId) return false;
  if (agent.labels?.["paseo.parent-agent-id"]) return false;
  return true;
}

export function isInteractiveAgent(agent: RawAgent): boolean {
  if (agent.archivedAt) return false;
  return isTopLevelAgent(agent);
}

export function detectPermissionBlock(agent: RawAgent): { blocked: boolean; count: number; at?: string } {
  const hasPendingList = Array.isArray(agent.pendingPermissions);
  const hasPendingCount =
    typeof agent.pendingPermissionCount === "number" && Number.isFinite(agent.pendingPermissionCount);
  const hasExplicitPending = hasPendingList || hasPendingCount;
  const pendingLen = hasPendingList ? agent.pendingPermissions!.length : 0;
  const pendingCount = hasPendingCount ? agent.pendingPermissionCount! : 0;
  const meta = parseNeedsYouMeta(agent.metadata, AGENT_META_KEYS.NEEDS_YOU);
  const metaPermission = meta?.reason === "permission" && (meta.count === undefined || meta.count > 0);
  const attention = agent.attentionReason ?? agent.attention;
  const liveWaitingPermission =
    pendingLen > 0
    || pendingCount > 0
    || attention === "permission"
    || agent.status === "waiting_permission"
    || agent.status === "waiting";
  const explicitZeroLive = hasExplicitPending && !liveWaitingPermission;
  const isWaitingPermission = liveWaitingPermission || (!explicitZeroLive && metaPermission);
  if (!isWaitingPermission) return { blocked: false, count: 0 };
  const count = Math.max(1, pendingLen, pendingCount, meta?.count ?? 0);
  return { blocked: true, count, at: meta?.at ?? agent.attentionTimestamp ?? undefined };
}

export function detectErrorBlock(agent: RawAgent): { blocked: boolean; at?: string } {
  const meta = parseNeedsYouMeta(agent.metadata, AGENT_META_KEYS.NEEDS_YOU);
  const metaError = meta?.reason === "error" && (meta.count === undefined || meta.count > 0);
  const attention = agent.attentionReason ?? agent.attention;
  const isErrored =
    agent.status === "error"
    || agent.status === "failed"
    || attention === "error"
    || metaError;
  if (!isErrored) return { blocked: false };
  return { blocked: true, at: meta?.at ?? agent.attentionTimestamp ?? undefined };
}

export function agentAttentionLabel(agent: RawAgent | null, workspace: RawWorkspace | null): string | null {
  if (agent) {
    if (detectPermissionBlock(agent).blocked) return "permission";
    if (detectErrorBlock(agent).blocked) return "error";
    const explicit = nonEmptyString(agent.attentionReason) ?? nonEmptyString(agent.attention);
    if (explicit) return explicit;
  }
  return nonEmptyString(workspace?.attentionReason) ?? nonEmptyString(workspace?.attention) ?? null;
}

export function agentPriorityScore(agent: RawAgent): number {
  if (detectPermissionBlock(agent).blocked) return 3;
  if (detectErrorBlock(agent).blocked) return 2;
  if (agent.status === "running" || agent.status === "waiting" || agent.status === "initializing") return 1;
  return 0;
}

export function agentRecency(agent: RawAgent): string {
  return agent.lastUserMessageAt ?? agent.updatedAt ?? agent.createdAt ?? "";
}

/**
 * Aggregates strictly blocking `needsYou` signals (permission approvals, agent errors, open design
 * decisions, design reviews, and pending dev syncs) while excluding idle/unread agents and stale orphans.
 */
export function collectNeedsYouItems(args: {
  interactiveAgents: readonly RawAgent[];
  spaceById: ReadonlyMap<string, SpaceInboxEntry>;
  designsByRef: ReadonlyMap<string, AggregatedDesign>;
  designMetas: Record<string, DesignMeta>;
  taskById: ReadonlyMap<string, BoardItem>;
  generatedAt: string;
}): NeedsYouItem[] {
  const allNeedsYou: NeedsYouItem[] = [];
  for (const agent of args.interactiveAgents) {
    const wsId = nonEmptyString(agent.workspaceId);
    const space = wsId ? args.spaceById.get(wsId) : undefined;
    if (space?.archived === true) continue;
    const agentTitle = (
      sanitizeDisplayTitle(agent.title, { allowPlaceholder: false })
      ?? sanitizeDisplayTitle(space?.title, { allowPlaceholder: false })
      ?? sanitizeDisplayTitle(agent.title, { allowPlaceholder: true })
      ?? (t("boot.unnamedAgent") || "Session agent")
    ).slice(0, 240);
    const subtitle = space?.title && space.title !== agentTitle ? space.title.slice(0, 300) : undefined;
    const poolId = space?.poolId ?? null;

    const perm = detectPermissionBlock(agent);
    if (perm.blocked) {
      allNeedsYou.push({
        id: `permission:${agent.id}`,
        kind: "permission",
        title: agentTitle,
        ...(subtitle ? { subtitle } : {}),
        workspaceId: wsId,
        agentId: agent.id,
        poolId,
        count: perm.count,
        at: latestIso([perm.at, agent.attentionTimestamp, agent.updatedAt], args.generatedAt),
      });
    }

    const err = detectErrorBlock(agent);
    if (err.blocked) {
      allNeedsYou.push({
        id: `error:${agent.id}`,
        kind: "error",
        title: agentTitle,
        ...(subtitle ? { subtitle } : {}),
        workspaceId: wsId,
        agentId: agent.id,
        poolId,
        at: latestIso([err.at, agent.attentionTimestamp, agent.updatedAt], args.generatedAt),
      });
    }
  }

  const nowMs = Date.parse(args.generatedAt);
  for (const design of args.designsByRef.values()) {
    // Skip already-delivered designs and designs explicitly dismissed by the user (until updated again).
    if (design.lifecycleState === "delivered") continue;
    const dismissedAt = args.designMetas[design.ref]?.dismissedNeedsYouAt;
    if (dismissedAt && dismissedAt >= design.updatedAt) continue;

    // Skip historical designs whose linked tasks are all done, or whose linked Spaces are all archived.
    const linkedTaskList = [...design.taskIds]
      .map(id => args.taskById.get(id))
      .filter((item): item is BoardItem => Boolean(item));
    const hasActiveTask = linkedTaskList.some(item => item.status !== "done");
    if (design.taskIds.size > 0 && !hasActiveTask) continue;

    const linkedSpacesList = [...design.workspaceIds]
      .map(wsId => args.spaceById.get(wsId))
      .filter((s): s is SpaceInboxEntry => Boolean(s));
    const hasActiveSpace = linkedSpacesList.some(s => !s.archived);
    if (design.workspaceIds.size > 0 && !hasActiveSpace && !hasActiveTask) continue;

    // Orphan designs with neither an active Space nor an active task expire from `Needs You` after 72h.
    const designAgeMs = Number.isFinite(Date.parse(design.updatedAt)) ? nowMs - Date.parse(design.updatedAt) : 0;
    if (!hasActiveSpace && !hasActiveTask && designAgeMs > STALE_ORPHAN_DESIGN_MS) continue;

    // Strictly emit AT MOST ONE blocker chip per design (decision > design_review > dev_sync) to prevent duplicates.
    const designTitle = sanitizeDesignLabel({
      title: design.title,
      slug: design.slug,
      key: design.key,
    }).slice(0, 240);
    if (design.openDecisions > 0) {
      allNeedsYou.push({
        id: `decision:${design.ref}`,
        kind: "decision",
        title: designTitle,
        workspaceId: design.primaryWorkspaceId,
        designKey: design.key,
        designSlug: design.slug,
        itemId: design.primaryTaskId,
        poolId: design.poolId,
        count: design.openDecisions,
        at: design.updatedAt,
      });
    } else if (design.lifecycleState === "in_review") {
      allNeedsYou.push({
        id: `design_review:${design.ref}`,
        kind: "design_review",
        title: designTitle,
        workspaceId: design.primaryWorkspaceId,
        designKey: design.key,
        designSlug: design.slug,
        itemId: design.primaryTaskId,
        poolId: design.poolId,
        at: design.updatedAt,
      });
    } else if (design.needsDevSync) {
      allNeedsYou.push({
        id: `dev_sync:${design.ref}`,
        kind: "dev_sync",
        title: designTitle,
        workspaceId: design.primaryWorkspaceId,
        designKey: design.key,
        designSlug: design.slug,
        itemId: design.primaryTaskId,
        poolId: design.poolId,
        at: design.updatedAt,
      });
    }
  }

  return allNeedsYou;
}

export function sortNeedsYouItems(items: NeedsYouItem[]): NeedsYouItem[] {
  items.sort((a, b) => {
    const sevDiff = NEEDS_YOU_SEVERITY[a.kind] - NEEDS_YOU_SEVERITY[b.kind];
    if (sevDiff !== 0) return sevDiff;
    return b.at.localeCompare(a.at) || a.id.localeCompare(b.id);
  });
  return items;
}
