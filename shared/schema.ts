import { t } from "./text";
import { z } from "zod";

/**
 * Board data shapes, shared by the plugin, its RPC contracts (shared/board.ts) and the CLI (server/cli.ts).
 * Zod and pure text helpers: the CLI builds with production dependencies, without the Paseo SDK.
 */
export const INBOX_PROJECT_ID = "__inbox__";
/** The inbox has no folder. Where a project shows its path, the inbox shows this, in the RPCs, the dashboard and the CLI. */
// i18n-ignore: Legacy exported fixture kept for tests and consumers; production display uses getInboxDescription().
export const INBOX_DESCRIPTION = "暂不归入项目的灵感";
export const getInboxDescription = () => t("schema.inboxDescription");
/** Longest note body, in UTF-16 code units (what `string.length` and zod count). */
export const BODY_MAX_LENGTH = 32000;
/** Largest board file. Writes beyond it are refused; a board file over it (edited by hand) is left out of the overview. */
export const BOARD_FILE_LIMIT_BYTES = 32 * 1024 * 1024;
/**
 * Most board bytes one overview reply carries. The reply is one WebSocket frame, about the size of the boards it carries;
 * over the relay it travels as base64 ciphertext (4/3 of that), and the host closes a client's socket once its outbound
 * queue would pass 64 MiB. 32 MiB of boards is about 43 MiB there, which leaves room for the rest of the traffic.
 */
export const OVERVIEW_LIMIT_BYTES = 32 * 1024 * 1024;
/** Legacy field from the removed Projex sync; kept so existing boards keep one stable shape on disk. */
export const sourceSchema = /* @__PURE__ */ (() => z.object({
  system: z.literal("projex"),
  organizationId: z.string().max(64).optional(),
  projectId: z.string().max(128).optional(),
  workitemId: z.string().min(1).max(128),
  identifier: z.string().max(64).optional(),
  url: z.string().max(512).optional(),
  syncedAt: z.string().max(40).optional(),
  localEditedAt: z.string().max(40).optional(),
}))();
/** Free-form labels, shared across a project so filtering stays meaningful. */
export const tagsSchema = /* @__PURE__ */ (() => z.array(z.string().trim().min(1).max(24)).max(12))();
/** A calendar day, `YYYY-MM-DD`. No time of day: a note is due on a day, not at an instant. */
export const dueSchema = /* @__PURE__ */ (() => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, { error: () => t("schema.dueFormat") }))();

export const kindSchema = /* @__PURE__ */ (() => z.enum(["task", "prompt", "idea"]))();
export const statusSchema = /* @__PURE__ */ (() => z.enum(["inbox", "todo", "doing", "done"]))();
/** What kind of work a task is: the axis people sort by inside a pool. */
export const workTypeSchema = /* @__PURE__ */ (() => z.enum(["requirement", "bug", "chore"]))();
/** Task metadata fields a user can explicitly lock by editing in the UI, preventing background reconciler overrides. */
export const lockableTaskFieldSchema = /* @__PURE__ */ (() => z.enum(["title", "body", "poolId", "repoId", "workType", "priority", "status"]))();
export type LockableTaskField = z.infer<typeof lockableTaskFieldSchema>;
/** Distinguishes cards created by the human vs automatically registered by the background state reconciler. */
export const taskOriginSchema = /* @__PURE__ */ (() => z.enum(["user", "auto"]))();
export type TaskOrigin = z.infer<typeof taskOriginSchema>;
/** One concise AI/user session summary entry attached under a Task node. */
export const taskSummaryEntrySchema = /* @__PURE__ */ (() => z.object({
  id: z.string().min(1).max(64),
  taskId: z.string().uuid(),
  workspaceId: z.string().max(160).nullable().optional(),
  agentId: z.string().max(160).nullable().optional(),
  summary: z.string().min(1).max(1200),
  branch: z.string().max(200).nullable().optional(),
  headCommit: z.string().max(64).nullable().optional(),
  source: z.enum(["agent", "reconciler", "user"]).default("agent"),
  createdAt: z.string(),
}))();
export type TaskSummaryEntry = z.infer<typeof taskSummaryEntrySchema>;

const MACHINE_NOISE_SUMMARY_PATTERNS: readonly RegExp[] = [
  /当前会话已有代码改动.*自动推进/,
  /Active coding changes detected.*moved to doing/i,
  /未见客观代码变更.*已拦截自动完成/,
  /No objective code changes.*blocked auto-completion/i,
  /自动推进为(?:进行中|已完成)/,
];

const RAW_INTERNAL_ID_RE = /\b(?:dsn-[0-9a-f]{6,}|ws-[0-9a-f]{6,}|wks_[a-z0-9]{8,}|note-[0-9a-f-]{8,})(?:\/[a-z0-9._-]+)?\b/gi;

/** Detects system/reconciler boilerplate or guardrail error messages that must never pollute user-facing summaries. */
export function isMachineNoiseSummary(raw: string | null | undefined): boolean {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return true;
  return MACHINE_NOISE_SUMMARY_PATTERNS.some((re) => re.test(text));
}

/** Strips raw internal IDs and rejects machine noise; returns null when nothing meaningful remains. */
export function sanitizeUserFacingSummary(raw: string | null | undefined): string | null {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text || isMachineNoiseSummary(text)) return null;
  const cleaned = text
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(RAW_INTERNAL_ID_RE, (token) => {
      const slash = token.indexOf("/");
      return slash >= 0 ? token.slice(slash + 1) : "";
    })
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 1200) : null;
}

/** Compact, pointer-only engineering handover snapshot (≤20 lines) kept fresh by the reconciler without bloating `body`. */
export const taskSnapshotSchema = /* @__PURE__ */ (() => z.object({
  updatedAt: z.string().optional(),
  goal: z.string().max(300).optional(),
  /** Human-readable reference docs (.md, spec/*.yaml, .proto), external URLs (https://), or knowledge URIs (viking://) ONLY. Never put source code files (.ts/.tsx/.go/.py) or git commit hashes here (use headCommit for code commits and linkDesignIds/pm_link for designs). */
  authorityRefs: z.array(z.string().max(240)).max(8).optional().describe("Human-readable reference docs (.md, spec/*.yaml, .proto), external URLs (https://), or viking:// URIs ONLY; NEVER source code files (.ts/.tsx/.go/.py) or git commit strings (use headCommit for commits and linkDesignIds/pm_link for designs). Omit for pure code-change tasks."),
  repo: z.string().max(160).optional(),
  branch: z.string().max(200).optional(),
  headCommit: z.string().max(64).optional(),
  completed: z.array(z.string().max(240)).max(6).optional(),
  nextSteps: z.array(z.string().max(240)).max(6).optional(),
  pitfalls: z.array(z.string().max(240)).max(4).optional(),
  verified: z.string().max(300).optional(),
  source: z.enum(["reconciler", "agent", "user"]).optional(),
}))();
export type TaskSnapshot = z.infer<typeof taskSnapshotSchema>;
export const fieldsSchema = /* @__PURE__ */ (() => z.object({
  kind: kindSchema,
  title: z.string().trim().min(1, { error: () => t("schema.titleRequired") }).max(160),
  body: z.string().max(BODY_MAX_LENGTH),
  status: statusSchema,
  priority: z.enum(["normal", "high"]),
  pinned: z.boolean(),
  /** Absent on notes written before deadlines existed. */
  due: dueSchema.nullable().optional(),
  tags: tagsSchema.optional(),
  source: sourceSchema.nullable().optional(),
  /** Parent WorkNode UUID forming an infinite-depth, cycle-checked task hierarchy. */
  parentId: z.string().uuid().nullable().optional(),
  /** The pool (需求池) a task is filed under. Absent on tasks written before the library. */
  poolId: z.string().max(512).nullable().optional(),
  /** The Paseo project (code repository) this note starts in; a pool's first bound repository fills it. */
  repoId: z.string().max(512).nullable().optional(),
  workType: workTypeSchema.optional(),
  /** When the card last entered `done`: set on the transition, cleared on leaving it. Read-only for clients. */
  completedAt: z.string().nullable().optional(),
  /** Whether the task was created explicitly by the human or registered automatically by the reconciler. */
  origin: taskOriginSchema.optional(),
  /** Metadata fields explicitly edited by the user in the UI; automatic reconcilers must never overwrite them. */
  lockedFields: z.array(lockableTaskFieldSchema).max(10).optional(),
  /** Live pointer-only engineering handover snapshot kept in sync with reality. */
  snapshot: taskSnapshotSchema.nullable().optional(),
  /** Actor that last changed this task's status or summary. */
  lastActor: z.enum(["user", "reconciler", "agent"]).optional(),
  /** Compact 1-line automatic summary surfaced on flat task cards without overwriting `body`. */
  autoSummary: z.string().max(300).optional(),
  /** Last automatic status transition, enabling 1-click undo + automatic status lock. */
  lastAutoTransition: z.object({
    from: statusSchema,
    to: statusSchema,
    at: z.string(),
    reason: z.string().max(300),
  }).nullable().optional(),
  /** Idempotency cursor for background reconciliation. */
  reconcileCursor: z.object({
    turnId: z.string().max(160).optional(),
    headCommit: z.string().max(64).optional(),
    at: z.string(),
  }).optional(),
}))();
export const noteVersionSchema = /* @__PURE__ */ (() => fieldsSchema.extend({
  revision: z.number().int().positive(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
}))();
export const itemSchema = /* @__PURE__ */ (() => fieldsSchema.extend({
  id: z.string().uuid(),
  projectId: z.string().min(1).max(512),
  revision: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
  deletedAt: z.string().nullable(),
  historyCount: z.number().int().nonnegative().optional(),
  bodyTruncated: z.boolean().optional(),
  hasBody: z.boolean().optional(),
}))();
export const snapshotSchema = /* @__PURE__ */ (() => z.object({
  projectId: z.string(),
  revision: z.number().int().nonnegative(),
  items: z.array(itemSchema),
  trashCount: z.number().int().nonnegative().optional(),
}))();
export const projectSchema = /* @__PURE__ */ (() => z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  retired: z.boolean().optional(),
}))();
/**
 * A board the overview left out instead of failing: `file` when the board alone is over BOARD_FILE_LIMIT_BYTES, `total`
 * when it would push the reply past OVERVIEW_LIMIT_BYTES (it still reads and writes on its own). `projectId` is null when
 * the plugin cannot tell whose board it is (a removed project whose board it never read).
 */
export const unavailableBoardSchema = /* @__PURE__ */ (() => z.object({
  projectId: z.string().nullable(),
  bytes: z.number().int().nonnegative(),
  reason: z.enum(["file", "total"]),
}))();
export const dashboardSchema = /* @__PURE__ */ (() => z.object({
  projects: z.array(projectSchema),
  retiredProjectIds: z.array(z.string()).optional(),
  boards: z.array(snapshotSchema),
  unavailable: z.array(unavailableBoardSchema).optional(),
}))();
/**
 * `revision` is a content hash of the whole dashboard. Sending the last one back returns
 * `{ unchanged: true }` when nothing changed, or only the boards (and project list) that
 * changed since that revision. An unknown revision gets the full dashboard. Every reply
 * with data carries the full `unavailable` list; older servers leave it out.
 */
export const dashboardUpdateSchema = /* @__PURE__ */ (() => z.union([
  z.object({ unchanged: z.literal(true), revision: z.string() }),
  dashboardSchema.partial({ projects: true }).extend({
    unchanged: z.literal(false).optional(), revision: z.string().optional(),
    mode: z.enum(["full", "delta"]).optional(), baseRevision: z.string().optional(),
    removedProjectIds: z.array(z.string()).optional(),
  }),
]))();
export const writeBoardInputSchema = /* @__PURE__ */ (() => z.object({
  projectId: z.string().min(1).max(512),
  requestId: z.string().min(8).max(160),
  compactResponse: z.boolean().optional(),
  operation: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("create"), fields: fieldsSchema,
      /** The metadata the client filled locally on a new card; a background agent may refine exactly these. */
      organize: z.object({
        title: z.boolean().optional(), workType: z.boolean().optional(), priority: z.boolean().optional(),
        pool: z.boolean().optional(),
      }).optional(),
    }),
    z.object({
      type: z.literal("update"), id: z.string().uuid(), expectedRevision: z.number().int().positive(),
      fields: fieldsSchema.partial(),
    }),
    z.object({ type: z.literal("delete"), id: z.string().uuid(), expectedRevision: z.number().int().positive() }),
    z.object({ type: z.literal("restore"), id: z.string().uuid(), expectedRevision: z.number().int().positive() }),
    z.object({ type: z.literal("purge"), id: z.string().uuid(), expectedRevision: z.number().int().positive() }),
    z.object({ type: z.literal("emptyTrash"), expectedRevision: z.number().int().nonnegative() }),
    z.object({ type: z.literal("repairHistory"), id: z.string().uuid(), expectedRevision: z.number().int().positive() }),
    z.object({ type: z.literal("restoreVersion"), id: z.string().uuid(), expectedRevision: z.number().int().positive(), revision: z.number().int().positive() }),
  ]),
}))();
export type NoteVersion = z.infer<typeof noteVersionSchema>;
export type NoteKind = z.infer<typeof kindSchema>;
export type TaskStatus = z.infer<typeof statusSchema>;
export type NoteFields = z.infer<typeof fieldsSchema>;
export type BoardItem = z.infer<typeof itemSchema>;
export type BoardSnapshot = z.infer<typeof snapshotSchema>;
export type BoardProject = z.infer<typeof projectSchema>;
export type DashboardSnapshot = z.infer<typeof dashboardSchema>;
export type DashboardUpdate = z.infer<typeof dashboardUpdateSchema>;
export type UnavailableBoard = z.infer<typeof unavailableBoardSchema>;
export type WriteBoardInput = z.infer<typeof writeBoardInputSchema>;
