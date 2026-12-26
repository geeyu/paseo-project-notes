/**
 * Single source of truth for sanitizing and resolving human-friendly display labels
 * across server RPCs, client React Native / Web surfaces, CLI output, and HTML reports.
 *
 * Pure zero-dependency TypeScript (Hermes / RN / Node / standalone CLI safe).
 * Guarantees that raw internal IDs (`wks_*`, `pool:*`, `prj_*`, `__inbox__`, `__none__`,
 * `note-<uuid>`, `dsn-*`, `ws-*`, full UUIDs, etc.) never leak into user-facing titles,
 * while preserving legitimate human titles such as `pool_party`, `agent-sdk`, `design-system-2026`.
 */

const WORKSPACE_ID_RE = /^wks_[a-z0-9_-]{6,}$/i;
const COLON_INTERNAL_ID_RE = /^(?:pool|repo|filter):[^\s]+$/i;
const DESIGN_KEY_RE = /^(?:pn:(?:key|snap):)?(?:note-[0-9a-f-]{8,}|(?:dsn|ws)-[a-f0-9]{6,})(?:\/[^\s]*)?$/i;
const CANVAS_ENTITY_ID_RE = /^(?:[rdct]-[0-9a-f]{8,12}|link-[0-9a-f]{8,}|perm-[a-z0-9-]+-[0-9a-f]{6,})$/i;
const EXPORT_ID_RE = /^exp-(?:[0-9a-f-]{8,}|\d{8,}[a-z0-9_-]*)$/i;
const DESIGN_LAUNCH_ID_RE = /^design-[a-z0-9]{6,}-[0-9a-f]{6,}$/i;
const FULL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCRATCH_DIR_RE = /^(?:notes|space|task)-[0-9a-f]{6,}$/i;
const PREFIXED_HIGH_ENTROPY_RE = /^(?:(?:pool|prj|ag|agent|srv|turn|task|ws)_|(?:agent|launch|bind|restart|dispatch|orchestrator)-)([a-z0-9_-]{4,})$/i;
const PLACEHOLDER_SPACE_NAME_RE = /^(?:\u65b0\u5bf9\u8bdd|\u672a\u547d\u540d|\u672a\u547d\u540d\u4f1a\u8bdd|\u72ec\u7acb\u4f1a\u8bdd|new\s+(?:chat|session|workspace)|untitled(?:\s+session)?|managed-workspaces|design-workspaces|reconcile|analyze)$/i;

const SENTINEL_IDS = new Set(["__inbox__", "__none__"]);

/**
 * Checks whether the suffix of a prefixed identifier (e.g. `prj_*`, `agent-*`, `srv_*`) looks like a
 * machine-generated token rather than a human English phrase (`pool_party`, `agent-sdk`, `launch-presets`).
 */
function isOpaqueTokenSuffix(suffix: string): boolean {
  if (/^[0-9a-f]{6,}$/i.test(suffix)) return true;
  if (FULL_UUID_RE.test(suffix)) return true;
  // Trailing random/hex segment after separator (e.g. `prj_gone_1234abcd`, `agent_remotion_01`, `bind-new-01234567`).
  const segments = suffix.split(/[-_]+/).filter(Boolean);
  const last = segments[segments.length - 1] ?? "";
  if (segments.length >= 2 && (/^[0-9a-f]{6,}$/i.test(last) || /^\d{2,}$/.test(last))) return true;
  // Mixed digits + letters of length >= 6 without spaces (e.g. `abc12345`, `01234567`, `1a2b3c4d`).
  if (suffix.length >= 6 && /\d/.test(suffix) && !/^(?:v\d+|20\d{2})$/i.test(suffix)) {
    // Reject obvious human version/year phrases like `v2_beta` or `system-2026`.
    if (!segments.some(seg => /^(?:20\d{2}|v\d+)$/i.test(seg))) return true;
  }
  // Mixed-case high-entropy random ID like Paseo server IDs (`prhWEKXRxu0g`).
  if (suffix.length >= 10 && /[a-z]/.test(suffix) && /[A-Z]/.test(suffix) && !/[-_]/.test(suffix)) return true;
  return false;
}

/** Returns true when `value` looks like an opaque internal identifier that should not be rendered as a title. */
export function isRawInternalId(value: string | null | undefined): boolean {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) return false;
  if (SENTINEL_IDS.has(trimmed)) return true;
  if (WORKSPACE_ID_RE.test(trimmed)) return true;
  if (COLON_INTERNAL_ID_RE.test(trimmed)) return true;
  if (DESIGN_KEY_RE.test(trimmed)) return true;
  if (CANVAS_ENTITY_ID_RE.test(trimmed)) return true;
  if (EXPORT_ID_RE.test(trimmed)) return true;
  if (DESIGN_LAUNCH_ID_RE.test(trimmed)) return true;
  if (FULL_UUID_RE.test(trimmed)) return true;
  if (SCRATCH_DIR_RE.test(trimmed)) return true;
  const prefixed = PREFIXED_HIGH_ENTROPY_RE.exec(trimmed);
  if (prefixed && prefixed[1] && isOpaqueTokenSuffix(prefixed[1])) return true;
  return false;
}

/** Returns true when `value` is a generic placeholder title (skip if a more specific title exists). */
export function isPlaceholderSpaceName(value: string | null | undefined): boolean {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) return true;
  return isRawInternalId(trimmed) || PLACEHOLDER_SPACE_NAME_RE.test(trimmed);
}

/** Trims a candidate display title and returns `null` when empty or an opaque internal ID. */
export function sanitizeDisplayTitle(
  raw: string | null | undefined,
  options?: { allowPlaceholder?: boolean; maxLength?: number },
): string | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return null;
  if (isRawInternalId(trimmed)) return null;
  if (options?.allowPlaceholder === false && PLACEHOLDER_SPACE_NAME_RE.test(trimmed)) return null;
  const max = options?.maxLength ?? 240;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/**
 * Canonical pool-membership resolver shared by backend (`checkPoolDeletable`, `cleanupDeletedPoolData`)
 * and frontend (`TaxonomyManager`, `board-selectors`, `PagePeek`).
 * - Explicit `poolId: null` means intentionally unassigned (NEVER falls back to legacy `projectId`).
 * - Legacy items with `poolId === undefined` fall back to `projectId` (excluding `__inbox__`).
 */
export function effectiveItemPoolId(item: { poolId?: string | null; projectId?: string | null }): string | null {
  if (item.poolId === null) return null;
  if (typeof item.poolId === "string" && item.poolId.trim()) {
    const clean = item.poolId.trim();
    return clean === "__inbox__" ? null : clean;
  }
  if (item.poolId === undefined && typeof item.projectId === "string" && item.projectId.trim()) {
    const clean = item.projectId.trim();
    return clean === "__inbox__" ? null : clean;
  }
  return null;
}

/** True iff `item` canonically belongs to `poolId`. */
export function itemBelongsToPoolCanonical(
  item: { poolId?: string | null; projectId?: string | null },
  poolId: string,
): boolean {
  return effectiveItemPoolId(item) === poolId;
}

export interface ResolveSpaceDisplayTitleInput {
  wsTitle?: string | null;
  wsName?: string | null;
  storedTitle?: string | null;
  cachedTitle?: string | null;
  agentTitle?: string | null;
  taskTitles?: ReadonlyArray<string | null | undefined>;
  archived?: boolean;
  /** Formats multi-task fallback when >1 task is linked (e.g. `「{{title}}」等 {{count}} 项任务`). */
  formatMultiTask?: (firstTitle: string, count: number) => string;
  untitledFallback?: string;
  archivedFallback?: string;
}

/**
 * Resolves a human-friendly Space display title using a strict priority chain and NEVER returns a raw `wks_*` ID.
 * Priority: wsTitle -> wsName -> storedTitle -> cachedTitle -> agentTitle -> linked task title(s) -> placeholder -> localized fallback.
 */
export function resolveSpaceDisplayTitle(input: ResolveSpaceDisplayTitleInput): string {
  const preferredCandidates = [
    input.wsTitle,
    input.wsName,
    input.storedTitle,
    input.cachedTitle,
    input.agentTitle,
  ];

  // Pass 1: prefer concrete, non-placeholder human titles.
  for (const candidate of preferredCandidates) {
    const clean = sanitizeDisplayTitle(candidate, { allowPlaceholder: false });
    if (clean) return clean;
  }

  // Pass 2: linked task title(s) are far more descriptive than "新对话" or "未命名会话".
  const cleanTaskTitles: string[] = [];
  for (const title of input.taskTitles ?? []) {
    const clean = sanitizeDisplayTitle(title, { allowPlaceholder: false });
    if (clean && !cleanTaskTitles.includes(clean)) cleanTaskTitles.push(clean);
  }
  if (cleanTaskTitles.length === 1) return cleanTaskTitles[0]!;
  if (cleanTaskTitles.length > 1) {
    return input.formatMultiTask
      ? input.formatMultiTask(cleanTaskTitles[0]!, cleanTaskTitles.length)
      : `${cleanTaskTitles[0]} (+${cleanTaskTitles.length - 1})`;
  }

  // Pass 3: allow non-ID placeholder names (e.g. "新对话") if explicitly present on workspace/agent.
  for (const candidate of preferredCandidates) {
    const clean = sanitizeDisplayTitle(candidate, { allowPlaceholder: true });
    if (clean) return clean;
  }

  // Pass 4: guaranteed neutral localized fallback (never raw workspaceId).
  if (input.archived) {
    return input.archivedFallback?.trim() || "Archived session";
  }
  return input.untitledFallback?.trim() || "Untitled session";
}

function lookupRecordOrMap(
  lookup: ReadonlyMap<string, string> | Record<string, string>,
  key: string,
): string | undefined {
  if (typeof (lookup as ReadonlyMap<string, string>).get === "function") {
    return (lookup as ReadonlyMap<string, string>).get(key);
  }
  return (lookup as Record<string, string>)[key];
}

/**
 * Resolves a human-friendly project/pool name from ID + lookup, never returning raw `pool:*` / `prj_*` / sentinels.
 */
export function resolvePoolDisplayName(
  poolId: string | null | undefined,
  options?: {
    poolName?: string | null;
    lookup?: ReadonlyMap<string, string> | Record<string, string>;
    fallback?: string | null;
  },
): string | null {
  const direct = sanitizeDisplayTitle(options?.poolName, { allowPlaceholder: true });
  if (direct) return direct;
  const id = typeof poolId === "string" ? poolId.trim() : "";
  if (id && !SENTINEL_IDS.has(id) && options?.lookup) {
    const found = lookupRecordOrMap(options.lookup, id);
    const cleanFound = sanitizeDisplayTitle(found, { allowPlaceholder: true });
    if (cleanFound) return cleanFound;
  }
  if (id && !isRawInternalId(id)) return id;
  return options?.fallback ?? null;
}

/**
 * Formats a design reference / label for user-facing display without exposing `note-<uuid>` / `dsn-*` / `ws-*`.
 */
export function sanitizeDesignLabel(
  input: {
    title?: string | null;
    slug?: string | null;
    key?: string | null;
    ref?: string | null;
  },
  fallback = "Design",
): string {
  const cleanTitle = sanitizeDisplayTitle(input.title, { allowPlaceholder: true });
  if (cleanTitle) return cleanTitle;
  const cleanSlug = sanitizeDisplayTitle(input.slug, { allowPlaceholder: true });
  if (cleanSlug) return cleanSlug;
  if (input.ref) {
    const stripped = input.ref.replace(/^design:/i, "").replace(/^pn:(?:key|snap):/i, "");
    const parts = stripped.split("/").filter(Boolean);
    const tail = parts.length > 1 ? parts[parts.length - 1] : parts[0];
    const cleanTail = sanitizeDisplayTitle(tail, { allowPlaceholder: true });
    if (cleanTail) return cleanTail;
  }
  const cleanKey = sanitizeDisplayTitle(input.key, { allowPlaceholder: true });
  if (cleanKey) return cleanKey;
  return fallback;
}

/**
 * Formats an item in `snapshot.authorityRefs` for display while callers keep the raw `ref` for click actions.
 * Examples:
 * - `design:note-550e8400-.../checkout` -> `设计: 结算页` (when title found) or `设计: checkout`
 * - `commit:abc1234` -> `commit:abc1234`
 * - `file:src/app.ts` -> `src/app.ts`
 */
export function formatAuthorityRefDisplay(
  ref: string,
  options?: {
    designTitles?: ReadonlyMap<string, string> | Record<string, string>;
    designPrefix?: string;
  },
): string {
  const trimmed = ref.trim();
  if (!trimmed) return trimmed;
  if (trimmed.startsWith("design:")) {
    const rawTarget = trimmed.slice("design:".length).trim();
    const lookup = options?.designTitles;
    let resolvedTitle: string | undefined;
    if (lookup) {
      resolvedTitle = lookupRecordOrMap(lookup, rawTarget);
    }
    const label = sanitizeDesignLabel({ title: resolvedTitle, ref: rawTarget }, options?.designPrefix ?? "Design");
    const prefix = options?.designPrefix?.trim();
    return prefix && label !== prefix ? `${prefix}: ${label}` : label;
  }
  if (trimmed.startsWith("file:")) {
    const filePath = trimmed.slice("file:".length).trim();
    return filePath || trimmed;
  }
  if (isRawInternalId(trimmed)) {
    return `#${trimmed.slice(0, 8)}`;
  }
  return trimmed;
}

/** Compact non-intrusive reference tag (`#a1b2c3d4`) when a secondary identifier is genuinely needed. */
export function shortEntityTag(id: string | null | undefined): string {
  const trimmed = typeof id === "string" ? id.trim() : "";
  if (!trimmed) return "";
  // Prefer the distinctive trailing token for prefixed IDs like `exp-20261226-a1b2c3d4` or `pool:ccd25414-...`.
  const colonSplit = trimmed.includes(":") ? trimmed.slice(trimmed.lastIndexOf(":") + 1) : trimmed;
  const segments = colonSplit.split(/[-_]+/).filter(Boolean);
  const tail = segments.length > 1 ? segments[segments.length - 1]! : colonSplit;
  const token = tail.length >= 6 ? tail.slice(0, 8) : colonSplit.slice(0, 8);
  return `#${token}`;
}
