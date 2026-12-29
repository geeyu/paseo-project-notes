import { sanitizeDisplayTitle } from "../shared/display-labels";
import { t } from "../shared/text";
import { isImplementationLaunch, type LaunchRecordLike } from "./design-library";

export const ITEM_LABEL = "project-notes.item-id";
export const DESIGN_AGENT_LABEL = "design-canvas/enabled";

export interface TaskAgentEntry {
  agent: {
    id: string;
    title?: string | null;
    status?: string;
    archivedAt?: string | null;
    workspaceId?: string | null;
    labels?: Record<string, unknown> | null;
  };
}

export interface DevAgentLaunchRecord extends LaunchRecordLike {
  itemId?: string | null;
  agentId?: string | null;
  launchId?: string;
  workspaceId?: string | null;
}

export interface TaskDevAgent {
  agentId: string;
  title?: string;
  status?: string;
  workspaceId?: string | null;
  workflowStage?: string | null;
}

export interface ResolveTaskDevAgentsInput {
  itemId: string;
  launchRecords: readonly DevAgentLaunchRecord[];
  /** Paseo's labelled task agents, when the directory is available. */
  taskAgents?: readonly TaskAgentEntry[];
  /** Live non-archived agent ids; null/undefined trusts the sources as-is. */
  activeAgentIds?: ReadonlySet<string> | null;
}

/** Agents of manually bound conversations are linked chats, never development pages. */
export function boundAgentIdsFrom(records: readonly DevAgentLaunchRecord[], itemId: string): Set<string> {
  const ids = new Set<string>();
  for (const record of records) {
    if (record.itemId === itemId && record.bound === true && typeof record.agentId === "string" && record.agentId) ids.add(record.agentId);
  }
  return ids;
}

/** One active development agent: started, unarchived implementation launch, not manually bound, not a design agent. */
export function isActiveDevLaunch(record: DevAgentLaunchRecord, activeAgentIds: ReadonlySet<string> | null | undefined = null): boolean {
  if (!isImplementationLaunch(record) || !record.agentId) return false;
  return !activeAgentIds || activeAgentIds.has(record.agentId);
}

/**
 * The single rule for a task's active development conversations, shared by the design canvas,
 * design status polling and the design library view.
 */
export function resolveTaskDevAgents(input: ResolveTaskDevAgentsInput): TaskDevAgent[] {
  const { itemId, launchRecords, taskAgents, activeAgentIds } = input;
  const bound = boundAgentIdsFrom(launchRecords, itemId);
  const result = new Map<string, TaskDevAgent>();
  for (const entry of taskAgents ?? []) {
    const agent = entry.agent;
    if (!agent || agent.labels?.[ITEM_LABEL] !== itemId) continue;
    if (agent.archivedAt) continue;
    if (agent.labels?.[DESIGN_AGENT_LABEL] === "true") continue;
    if (bound.has(agent.id)) continue;
    if (activeAgentIds && !activeAgentIds.has(agent.id)) continue;
    result.set(agent.id, {
      agentId: agent.id,
      title: sanitizeDisplayTitle(agent.title) ?? (t("boot.unnamedAgent") || "Session agent"),
      status: agent.status ?? "unknown",
      ...(agent.workspaceId !== undefined ? { workspaceId: agent.workspaceId } : {}),
    });
  }
  for (const record of launchRecords) {
    if (record.itemId !== itemId) continue;
    if (!isActiveDevLaunch(record, activeAgentIds)) continue;
    const agentId = record.agentId!;
    if (bound.has(agentId) || result.has(agentId)) continue;
    result.set(agentId, {
      agentId,
      title: t("boot.unnamedAgent") || "Session agent",
      status: "unknown",
      ...(record.workspaceId !== undefined ? { workspaceId: record.workspaceId } : {}),
      ...(record.workflowStage !== undefined ? { workflowStage: record.workflowStage } : {}),
    });
  }
  return [...result.values()];
}

/** Active development agent ids for one task from launch records alone (status polling and library). */
export function resolveTaskDevAgentIds(
  records: readonly DevAgentLaunchRecord[],
  itemId: string,
  activeAgentIds?: ReadonlySet<string> | null,
): string[] {
  return [...new Set(resolveTaskDevAgents({ itemId, launchRecords: records, activeAgentIds }).map(agent => agent.agentId))];
}

/** Pre-indexes launch records by `itemId` in a single O(R) pass to eliminate O(R²) / O(D×T×R) rescans. */
export function indexLaunchRecordsByItem(
  records: readonly DevAgentLaunchRecord[],
): Map<string, DevAgentLaunchRecord[]> {
  const byItem = new Map<string, DevAgentLaunchRecord[]>();
  for (const record of records) {
    if (!record.itemId) continue;
    let bucket = byItem.get(record.itemId);
    if (!bucket) {
      bucket = [];
      byItem.set(record.itemId, bucket);
    }
    bucket.push(record);
  }
  return byItem;
}

/** O(k) indexed counterpart to `resolveTaskDevAgentIds` backed by `indexLaunchRecordsByItem`. */
export function resolveTaskDevAgentIdsIndexed(
  byItem: ReadonlyMap<string, readonly DevAgentLaunchRecord[]>,
  itemId: string,
  activeAgentIds?: ReadonlySet<string> | null,
): string[] {
  const records = byItem.get(itemId);
  if (!records || records.length === 0) return [];
  const bound = new Set<string>();
  for (const record of records) {
    if (record.bound === true && typeof record.agentId === "string" && record.agentId) {
      bound.add(record.agentId);
    }
  }
  const ids = new Set<string>();
  for (const record of records) {
    if (!isActiveDevLaunch(record, activeAgentIds)) continue;
    const agentId = record.agentId!;
    if (!bound.has(agentId)) ids.add(agentId);
  }
  return [...ids];
}
