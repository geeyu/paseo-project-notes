import { INBOX_PROJECT_ID, type BoardItem } from "../../shared/schema";
import {
  WORKSPACE_META_KEYS,
  spaceSummaryDigestSchema,
  type NeedsYouItem,
  type SpaceSummaryDigest,
} from "../../shared/space-checklist";
import type { SpaceEntry } from "../../shared/spaces";
import type { DaemonWorkspaceSnapshot } from "../daemon-rpc";
import type { DesignLibraryEntry, DesignMeta } from "../design-library";
import type { DesignStatusService } from "../design-status";
import type { LaunchService } from "../launch";
import type { LinkIndex, LinkStore } from "../links";
import type { SpaceStore } from "../space-store";
import type { BoardStore } from "../store";
import type { TaxonomyStore } from "../taxonomy";
import type { WorkspaceTitleCache } from "../workspace-titles";

export interface SpaceInboxServiceDeps {
  boards: BoardStore;
  taxonomy: TaxonomyStore;
  links: LinkStore;
  launches: LaunchService;
  designs?: DesignStatusService;
  spaces?: SpaceStore;
  workspaceTitles?: WorkspaceTitleCache;
  /** Optional override for loopback daemon batch workspace hydration (defaults to `fetchDaemonWorkspacesByIds`). */
  fetchDaemonWorkspace?: (ids: readonly string[]) => Promise<Map<string, DaemonWorkspaceSnapshot>>;
  /** Optional provider of active workspace IDs observed via hooks/RPCs (includes projectless Spaces omitted by plugin workspaces.list). */
  extraWorkspaceIds?: () => Iterable<string>;
  /** Optional provider of last-seen active agent ID for a workspace (e.g. projectless Spaces without launch records). */
  extraAgentIdForWorkspace?: (workspaceId: string) => string | null | undefined;
  env?: Record<string, string | undefined>;
}

export interface RawWorkspace {
  id: string;
  name?: string | null;
  title?: string | null;
  projectId?: string | null;
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  status?: string | null;
  attention?: string | null;
  attentionReason?: string | null;
  activityAt?: string | null;
  statusEnteredAt?: string | null;
  updatedAt?: string | null;
  archivedAt?: string | null;
  archivingAt?: string | null;
  internal?: boolean;
  metadata?: Record<string, unknown> | null;
}

export interface RawAgent {
  id: string;
  workspaceId?: string | null;
  title?: string | null;
  status?: string | null;
  attention?: string | null;
  attentionReason?: string | null;
  attentionTimestamp?: string | null;
  pendingPermissions?: unknown[];
  pendingPermissionCount?: number;
  lastError?: unknown;
  archivedAt?: string | null;
  background?: boolean;
  parentAgentId?: string | null;
  labels?: Record<string, string> | null;
  metadata?: Record<string, unknown> | null;
  lastUserMessageAt?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
}

export interface AggregatedDesign {
  ref: string;
  key: string;
  slug: string;
  title: string;
  lifecycleState: string;
  openDecisions: number;
  needsDevSync: boolean;
  activeBaseline: string | null;
  workingVersion: string | null;
  poolId: string | null;
  workspaceIds: Set<string>;
  taskIds: Set<string>;
  primaryWorkspaceId: string | null;
  primaryTaskId: string | null;
  updatedAt: string;
}

export interface AggregateDesignsArgs {
  entries: readonly DesignLibraryEntry[];
  root: string;
  designMetas: Record<string, DesignMeta>;
  linkIdx: LinkIndex | null;
  taskById: ReadonlyMap<string, BoardItem>;
  launchRecords: ReadonlyArray<{
    workspaceId?: string | null;
    itemId?: string | null;
    agentId?: string | null;
    workflowStage?: string | null;
    archivedAt?: string | null;
    stage?: string | null;
    bound?: boolean | null;
  }>;
  launchWsByTask: ReadonlyMap<string, ReadonlySet<string>>;
  cwdKeyToWsIds: ReadonlyMap<string, readonly string[]>;
  poolIdByWs: ReadonlyMap<string, string | null>;
  activeAgentIds: ReadonlySet<string> | null;
  generatedAt: string;
  restrictToWorkspaceId?: string;
}

export interface ProjectSpacesArgs {
  candidateWsIds: ReadonlySet<string>;
  workspaceById: ReadonlyMap<string, RawWorkspace>;
  storedByWs: ReadonlyMap<string, SpaceEntry>;
  cachedTitleByWs: ReadonlyMap<string, string>;
  primaryAgentByWs: ReadonlyMap<string, RawAgent>;
  archivedAgentByWs: ReadonlyMap<string, RawAgent>;
  interactiveAgents: readonly RawAgent[];
  taskIdsByWs: ReadonlyMap<string, ReadonlySet<string>>;
  taskById: ReadonlyMap<string, BoardItem>;
  poolIdByWs: ReadonlyMap<string, string | null>;
  poolById: ReadonlyMap<string, { id: string; name: string }>;
  linkIdx: LinkIndex | null;
  designsByRef: ReadonlyMap<string, AggregatedDesign>;
  designMetas: Record<string, DesignMeta>;
  launchRecordsByWs: ReadonlyMap<string, ReadonlyArray<{ archivedAt?: string | null }>>;
  generatedAt: string;
  titleCache: WorkspaceTitleCache;
}

export const NEEDS_YOU_SEVERITY: Record<NeedsYouItem["kind"], number> = {
  permission: 0,
  error: 1,
  decision: 2,
  design_review: 3,
  dev_sync: 4,
};

export const STALE_ORPHAN_DESIGN_MS = 72 * 60 * 60 * 1000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function normalizePoolId(value: unknown): string | null {
  const raw = nonEmptyString(value);
  return raw && raw !== INBOX_PROJECT_ID ? raw : null;
}

export function parseNeedsYouMeta(
  metadata: Record<string, unknown> | null | undefined,
  key: string,
): { reason?: string; count?: number; at?: string } | null {
  if (!metadata || !isRecord(metadata[key])) return null;
  const raw = metadata[key] as Record<string, unknown>;
  const reason = nonEmptyString(raw.reason) ?? undefined;
  const count = typeof raw.count === "number" && Number.isFinite(raw.count) ? raw.count : undefined;
  const at = nonEmptyString(raw.at) ?? undefined;
  return { reason, count, at };
}

export function parseSummaryDigestMeta(metadata: Record<string, unknown> | null | undefined): SpaceSummaryDigest | null {
  if (!metadata) return null;
  const raw = metadata[WORKSPACE_META_KEYS.SUMMARY_DIGEST];
  if (!raw) return null;
  const parsed = spaceSummaryDigestSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function latestIso(candidates: Array<string | null | undefined>, fallback: string): string {
  let best = "";
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate > best) best = candidate;
  }
  return best || fallback;
}
