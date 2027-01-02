import { INBOX_PROJECT_ID, type BoardItem } from "../shared/board";
import type { DesignStatus } from "../shared/launch";
import type { SpacePage } from "../shared/spaces";
import { t } from "../shared/text";
import type { LaunchLinks } from "./launch-chip";
import { launchEntries, primaryLaunch, type LaunchEntry, type LaunchPhase } from "./launch-status";
import { pagePhase, pageRole } from "./space-page-helpers";

const FAILED_PHASES = new Set(["failed", "rejected", "check"]);
const ACTIVE_LAUNCH_PHASES = new Set(["running", "starting", "launching"]);

/** A note's launches from the shared directory and records; the detail and the phone footer read the same phase. */
export function detailLaunchInfo(launches: LaunchLinks | undefined, itemId: string): { entries: LaunchEntry[]; primary: LaunchEntry | null; phase: LaunchPhase | null; launchId: string | null; agentId: string | null } {
  const entries = launches ? launchEntries(launches.directory, itemId, launches.records(itemId)) : [];
  const primary = primaryLaunch(entries);
  return { entries, primary, phase: primary?.phase ?? null, launchId: primary?.launchId ?? null, agentId: primary?.agentId ?? null };
}

export type DetailActionId = "restore" | "copy" | "choose" | "start" | "edit" | "session" | "designMain" | "wake" | "reopen" | "delete" | "queued" | "cancelQueued";

export interface DetailActionSpec {
  id: DetailActionId; label: string; icon: string; variant: "primary" | "secondary";
  tone?: "info" | "danger"; disabled: boolean; busy: boolean;
}

export interface DetailActionInput {
  item: BoardItem; phase: LaunchPhase | null; launchId?: string | null; pages?: readonly SpacePage[];
  design?: DesignStatus | null; startDesign?: boolean; busy?: boolean; cancelling?: boolean;
  hasSession?: boolean; hasChooseAgent?: boolean; hasDesignAction?: boolean; blocked?: boolean;
}

export interface DetailActionResolution {
  isQueued: boolean; isRunning: boolean; waiting: boolean; failed: boolean; needImplement: boolean;
  designNeedsAttention: boolean; designOpens: boolean; queuedLaunchId: string | null;
  queuedPosition: number | undefined; actions: DetailActionSpec[];
}

/** One state machine for a note's primary actions shared by desktop inline row and phone sticky footer. */
export function resolveDetailActions(input: DetailActionInput): DetailActionResolution {
  const { item, phase, launchId = null, pages = [], design = null, startDesign = false, busy = false, cancelling = false,
    hasSession = false, hasChooseAgent = false, hasDesignAction = false, blocked = false } = input;
  const trashed = item.deletedAt !== null;
  const queuedPages = pages.filter(p => pagePhase(p) === "queued").sort((a, b) => a.at.localeCompare(b.at));
  const queuedPage = queuedPages.find(p => p.launchId === launchId) ?? queuedPages[0];
  const queuedPosition = queuedPage ? queuedPages.indexOf(queuedPage) + 1 : undefined;
  const queuedLaunchId = queuedPage?.launchId ?? (phase === "queued" ? launchId : null);
  const isQueued = phase === "queued" || (queuedPages.length > 0 && (!phase || !ACTIVE_LAUNCH_PHASES.has(phase)));
  const isRunning = (phase !== null && ACTIVE_LAUNCH_PHASES.has(phase)) || pages.some(p => pagePhase(p) === "running");
  const hasImplementPage = pages.some(p => pageRole(p) === "implement");
  const needImplement = !hasImplementPage && pages.some(p => pageRole(p) === "design" && ["idle", "archived", "ended"].includes(pagePhase(p)));
  const waiting = phase === "needs" || phase === "unread";
  const failed = phase !== null && FAILED_PHASES.has(phase);
  const designApproved = design?.lifecycleState === "approved";
  const designRevisionDraft = design?.lifecycleState === "drafting" && Boolean(design?.activeBaseline);
  const designNeedsAttention = design?.lifecycleState === "in_review" || designRevisionDraft || (designApproved && Boolean(design?.needsDevSync));
  const designOpens = designApproved && !design?.needsDevSync && !hasImplementPage;
  const legacyImplement = needImplement && !design?.lifecycleState;
  const blockedStart = busy || blocked;
  const isPooledTask = item.kind === "task" && (item.poolId ?? item.projectId) !== INBOX_PROJECT_ID;
  const startLabel = isPooledTask
    ? (designOpens ? t("detailUi.developFromDesign") : legacyImplement ? t("detailUi.implementDesign") : startDesign ? t("detail.startDesign") : t("detail.start"))
    : (legacyImplement ? t("detailUi.implementDesign") : t("detail.start"));
  const designMainLabel = design?.lifecycleState === "in_review" ? t("detailUi.reviewDesign")
    : designRevisionDraft ? t("detailUi.viewRevision") : t("detailUi.syncDev");
  const spec = (id: DetailActionId, label: string, icon: string, variant: DetailActionSpec["variant"], extra: Partial<DetailActionSpec> = {}): DetailActionSpec =>
    ({ id, label, icon, variant, disabled: false, busy: false, ...extra });
  const copy = spec("copy", t("detail.copy"), "Copy", item.kind === "prompt" && !trashed ? "primary" : "secondary");
  const edit = spec("edit", t("detail.edit"), "Pencil", "secondary", { disabled: busy, busy });
  const start = spec("start", startLabel, "Play", item.kind === "prompt" ? "secondary" : "primary", { tone: item.kind === "prompt" ? "info" : undefined, disabled: blockedStart, busy });
  const choose = hasChooseAgent ? spec("choose", t("detail.chooseAgent"), "Bot", "secondary", { disabled: busy }) : null;
  const session = hasSession ? spec("session", t("detailUi.openSession"), "ArrowUpRight", "primary") : null;
  const designMain = hasDesignAction ? spec("designMain", designMainLabel, "Palette", "primary") : null;
  const wake = spec("wake", t("detailUi.wake"), "RotateCcw", session ? "secondary" : "primary", { disabled: blockedStart, busy });
  const reopen = spec("reopen", t("detailUi.reopen"), "RotateCcw", "primary", { busy });
  const queued = spec("queued", queuedPosition ? t("detailUi.queuedPosition", { position: queuedPosition }) : t("detailUi.queued"), "Clock", "primary", { disabled: true });
  const cancelQueued = queuedLaunchId ? spec("cancelQueued", t("detailUi.cancelQueued"), "X", "secondary", { busy: cancelling, disabled: busy }) : null;

  const rawActions: (DetailActionSpec | null)[] = trashed ? [spec("restore", t("detail.restore"), "RotateCcw", "primary", { busy }), copy]
    : item.kind !== "task" ? [copy, choose, start, edit]
    : item.status === "done" ? [reopen, session, copy, edit]
    : isQueued ? [queued, cancelQueued, edit]
    : designNeedsAttention && designMain ? [designMain, session, edit, copy]
    : designOpens || needImplement ? [start, session, edit, copy]
    : isRunning || waiting ? [session ?? wake, edit, copy]
    : failed ? [wake, session, edit, copy]
    : phase ? [session ?? wake, copy, edit]
    : [start, choose, edit, copy];
  return {
    isQueued, isRunning, waiting, failed, needImplement, designNeedsAttention, designOpens, queuedLaunchId, queuedPosition,
    actions: rawActions.filter((a): a is DetailActionSpec => a !== null),
  };
}
