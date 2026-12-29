import {
  appendAgentTimeline,
  findLatestWorkspaceAgent,
  inspectAgent,
  listAgents,
  probeAgentActive,
  readAgentMetadata,
  setAgentMetadata,
  type InspectAgentOptions,
  type ListAgentsOptions,
} from "./gateway/agent-hydration";
import type { HostAgentSnapshot, HostWorkspaceSnapshot } from "./gateway/identity";
import {
  hydrateWorkspace,
  hydrateWorkspacesBatch,
  setWorkspaceMetadata,
  type HydrateWorkspaceOptions,
} from "./gateway/workspace-hydration";

/**
 * Unified anti-corruption layer (ACL) for all Paseo host interactions.
 *
 * Intentionally keeps ZERO `@getpaseo/*` runtime imports so CLI bundles (`bin/notes.mjs`) stay prod-dep-only.
 * Consolidates three previously duplicated concerns into a single authoritative source of truth:
 * 1. Multi-tier Workspace hydration (SDK `ref().refresh()` / `ref().current()` / `get()` / `list()` + loopback daemon fallback + project enrichment).
 * 2. Agent listing, direct ref inspection, active-state / mid-turn classification, and workspace ownership lookup.
 * 3. Bot / IM / Orchestrator / Subagent identity classification and strict Fail-Closed dispatch authorization.
 */

export {
  captureAgentIdentityFromLabels,
  classifyAgentIdentity,
  ERROR_AGENT_STATUSES,
  hasMeaningfulAgentFields,
  isAgentMidTurn,
  isAuthorizedOrchestratorIdentity,
  isBotControlIdentity,
  isBotInternalWorkspaceMetadata,
  isBotManagedWorkerIdentity,
  isImSubagentIdentity,
  isRestrictedImIdentity,
  isSubagentLike,
  isWorkspaceArchived,
  LABEL_DISPATCH_DEPTH,
  LABEL_EXPECTS_CODE_CHANGE,
  LABEL_IM_CONNECTION,
  LABEL_IM_POLICY_PROFILE,
  LABEL_IM_SUBAGENT,
  LABEL_MANAGED_BY,
  LABEL_NOTIFY_OWNER,
  LABEL_ORCHESTRATOR_BOT_ID,
  LABEL_PARENT_AGENT_ID,
  LABEL_PASEO_ROLE,
  LABEL_TASK_REF,
  LABEL_TASK_TITLE,
  LABEL_WAKE_OWNER,
  META_BOT_WORKSPACE_KIND,
  MID_TURN_AGENT_STATUSES,
  normalizeHostAgent,
  parseAgentPendingPermissions,
  RESTRICTED_IM_POLICY_PROFILES,
  unwrapAgentRecord,
  type AgentPendingPermissionsInfo,
  type CachedAgentIdentity,
  type HostAgentSnapshot,
  type HostWorkspaceSnapshot,
  type PaseoHostAgentHandle,
  type PaseoHostLike,
  type PaseoHostWorkspaceHandle,
  type ResolvedAgentIdentity,
} from "./gateway/identity";

export type { HydrateWorkspaceOptions } from "./gateway/workspace-hydration";
export type { InspectAgentOptions, ListAgentsOptions } from "./gateway/agent-hydration";

export class PaseoHostGateway {
  hydrateWorkspace(
    paseo: unknown,
    workspaceId: string,
    options: HydrateWorkspaceOptions = {},
  ): Promise<HostWorkspaceSnapshot> {
    return hydrateWorkspace(paseo, workspaceId, options);
  }

  hydrateWorkspacesBatch(
    paseo: unknown,
    workspaceIds: Iterable<string>,
    options: { listTimeoutMs?: number; refTimeoutMs?: number; maxHydrate?: number; concurrency?: number } = {},
  ): Promise<Map<string, HostWorkspaceSnapshot>> {
    return hydrateWorkspacesBatch(paseo, workspaceIds, options);
  }

  setWorkspaceMetadata(
    paseo: unknown,
    workspaceId: string,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    return setWorkspaceMetadata(paseo, workspaceId, patch);
  }

  setAgentMetadata(
    paseo: unknown,
    agentId: string,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    return setAgentMetadata(paseo, agentId, patch);
  }

  listAgents(
    paseo: unknown,
    options: ListAgentsOptions = {},
  ): Promise<{ agents: HostAgentSnapshot[]; ok: boolean }> {
    return listAgents(paseo, options);
  }

  inspectAgent(
    paseo: unknown,
    agentId: string | null | undefined,
    options: InspectAgentOptions = {},
  ): Promise<HostAgentSnapshot | null> {
    return inspectAgent(paseo, agentId, options, (host, listOpts) => this.listAgents(host, listOpts));
  }

  probeAgentActive(
    paseo: unknown,
    agentId: string,
    options: { timeoutMs?: number } = {},
  ): Promise<boolean | null> {
    return probeAgentActive(paseo, agentId, options);
  }

  findLatestWorkspaceAgent(
    paseo: unknown,
    workspaceId: string,
    options: { timeoutMs?: number; includeArchived?: boolean } = {},
  ): Promise<HostAgentSnapshot | null> {
    return findLatestWorkspaceAgent(paseo, workspaceId, options, (host, listOpts) => this.listAgents(host, listOpts));
  }

  readAgentMetadata(
    paseo: unknown,
    agentId: string,
    cachedMetadata?: Record<string, unknown> | null,
    options: { timeoutMs?: number } = {},
  ): Promise<Record<string, unknown> | null> {
    return readAgentMetadata(paseo, agentId, cachedMetadata, options, (host, listOpts) => this.listAgents(host, listOpts));
  }

  appendAgentTimeline(
    paseo: unknown,
    agentId: string | null | undefined,
    item: { id: string; kind: string; version?: number; data: unknown },
  ): Promise<boolean> {
    return appendAgentTimeline(paseo, agentId, item);
  }
}

export const paseoHostGateway = new PaseoHostGateway();
