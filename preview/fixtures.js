// In-memory stand-in for the plugin server: realistic bilingual (en / zh-CN) synthetic notes, spaces,
// prompts, and interactive design canvases matching the exact RPC semantics and Zod contracts of
// server/store.ts, server/dashboard.ts, server/launch.ts, server/spaces.ts, and server/canvas/*.
// `?lang=en|zh-CN` selects language; `?scenario=` switches failure and timing modes.
// Every RPC call is logged to `globalThis.__notesCalls`.
import { inferFields } from "../shared/infer";
import workflowsDefaults from "../shared/workflows.defaults.json";

export const NOW = Date.parse("2026-09-23T15:00:00Z");
const minutes = value => new Date(NOW - value * 60_000).toISOString();
const hours = value => minutes(value * 60);
const days = value => minutes(value * 1440);
const searchStr = typeof location !== "undefined" ? location.search : "";
const urlParams = new URLSearchParams(searchStr);
const scenario = urlParams.get("scenario") ?? "";

export function resolvePreviewLang(search = searchStr) {
  const params = new URLSearchParams(search);
  const explicit = (params.get("lang") ?? params.get("language") ?? "").trim().toLowerCase();
  if (explicit === "en" || explicit.startsWith("en-")) return "en";
  if (explicit === "zh" || explicit.startsWith("zh-")) return "zh-CN";
  const browserLang = (typeof navigator !== "undefined" ? navigator.language : "") || "";
  return browserLang.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export const previewLang = resolvePreviewLang();
const isEn = previewLang === "en";
const pick = (enText, zhText) => (isEn ? enText : zhText);

globalThis.__notesCalls = [];

/** Stand-in for a stored attachment screenshot so embedded markdown images render offline. */
const PREVIEW_IMAGE = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  isEn
    ? '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#e5e9f0"/><rect x="20" y="20" width="280" height="140" rx="10" fill="#ffffff" stroke="#d0d7e2"/><rect x="36" y="38" width="248" height="32" rx="6" fill="#fef2f2" stroke="#fecaca"/><rect x="48" y="49" width="140" height="10" rx="3" fill="#b91c1c" opacity="0.75"/><rect x="218" y="45" width="54" height="18" rx="4" fill="#20744a"/><rect x="36" y="86" width="190" height="12" rx="4" fill="#94a3b8"/><rect x="36" y="108" width="236" height="10" rx="3" fill="#cbd5e1"/><rect x="36" y="126" width="164" height="10" rx="3" fill="#cbd5e1"/></svg>'
    : '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#c9d3df"/><rect x="24" y="24" width="272" height="132" rx="8" fill="#e8edf3"/><rect x="44" y="48" width="180" height="14" rx="4" fill="#8d9db1"/><rect x="44" y="74" width="232" height="10" rx="3" fill="#b3c0cf"/><rect x="44" y="92" width="196" height="10" rx="3" fill="#b3c0cf"/></svg>',
)}`;

const projects = [
  { id: "__inbox__", name: pick("Inbox", "随手记"), path: pick("Quick notes not assigned to a project yet", "暂不归入项目的灵感") },
  { id: "prj_web", repoIds: ["prj_web"], name: "web-app", path: "/workspace/projects/web-app", kind: "git" },
  { id: "prj_checkout", repoIds: ["prj_checkout"], name: "checkout-service", path: "/workspace/projects/checkout-service", kind: "git" },
  { id: "prj_release", repoIds: ["prj_release"], name: "release-pipeline", path: "/workspace/projects/release-pipeline", kind: "git" },
  { id: "prj_monitor", repoIds: ["prj_monitor"], name: "infra-monitor", path: "/workspace/projects/infra-monitor", kind: "directory" },
  { id: "prj_docs", repoIds: ["prj_docs"], name: pick("design-system", "design-docs"), path: pick("/workspace/projects/design-system", "/workspace/projects/design-docs"), kind: "git" },
  { id: "prj_retired_7f3a9c21", name: pick("Archived repo · 7f3a9c21", "历史项目 · 7f3a9c21"), path: pick("Repository removed; notes kept for reference", "项目已移除，手记仍保留"), retired: true },
];

let sequence = 0;
const nextUuid = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function note(projectId, kind, title, body, { status = "todo", high = false, pinned = false, updated = hours(1), created, deleted = null, workType, parentId = null, origin, lockedFields, snapshot, lastActor, autoSummary, lastAutoTransition } = {}) {
  return {
    id: nextUuid(),
    projectId,
    revision: 1,
    kind,
    title,
    body,
    status,
    priority: high ? "high" : "normal",
    pinned,
    parentId: parentId ?? null,
    createdAt: created ?? updated,
    updatedAt: updated,
    deletedAt: deleted,
    completedAt: status === "done" ? updated : null,
    ...(workType ? { workType } : {}),
    ...(origin ? { origin } : {}),
    ...(lockedFields ? { lockedFields } : {}),
    ...(snapshot ? { snapshot } : {}),
    ...(lastActor ? { lastActor } : {}),
    ...(autoSummary ? { autoSummary } : {}),
    ...(lastAutoTransition ? { lastAutoTransition } : {}),
  };
}

const seed = isEn
  ? [
      note("prj_web", "task", "Add retry banner for checkout on flaky mobile networks", "Mobile submissions occasionally time out after 30s on weak LTE, leaving only a generic \"Sync interrupted\" toast.\n\n![Top retry banner on timeout](media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png)\n\n- Keep cart items intact after timeout\n- Show inline top banner with one-tap Retry\n- Never auto-resubmit duplicate orders\n\nAcceptance checklist: [retry-checklist.md](</workspace/projects/web-app/docs/retry-checklist.md>)", { high: true, pinned: true, updated: hours(2), workType: "bug" }),
      note("prj_web", "task", "Prepare v2.0 migration checklist and rollback runbook", "List package versions, CHANGELOG highlights, and device smoke checks before tagging release.", { updated: days(1), workType: "chore" }),
      note("prj_checkout", "task", "Review checkout-service P99 load test report", "Compare Sep 18 and Sep 20 load test P99 latency to verify whether the connection pool tuning took effect.", { high: true, updated: days(3), workType: "requirement" }),
      note("__inbox__", "task", "Triage three inbox ideas into sprint tasks", "", { updated: days(2), workType: "requirement" }),
      note("prj_release", "task", "Investigate intermittent nightly build failures in release-pipeline", "Failures cluster during container image pull, likely registry rate limiting. Add structured retry telemetry first, then tune backoff.", {
        status: "doing",
        updated: minutes(40),
        workType: "bug",
        autoSummary: "Added HTTP 429/503 telemetry; next: ship jittered backoff in pull worker",
        snapshot: {
          updatedAt: minutes(12),
          goal: "Eliminate intermittent nightly image-pull failures with structured retry telemetry and jittered backoff.",
          authorityRefs: [
            "design:note-preview-3/flow",
            "docs/release-retry-runbook.md",
          ],
          repo: "release-pipeline",
          branch: "fix/nightly-registry-backoff",
          headCommit: "b2c3d4e",
          completed: [
            "Added registry HTTP 429/503 structured telemetry fields",
            "Confirmed 15s timeout budget & fallback contract in flow baseline v1.0",
          ],
          nextSteps: [
            "Ship capped exponential backoff with jitter in pull worker",
            "Re-run nightly soak pipeline across 20 consecutive builds",
          ],
          pitfalls: [
            "Do not retry non-idempotent manifest pushes without digest verification",
          ],
          verified: "unit retry matrix 18/18 green · waiting on nightly soak",
          source: "reconciler",
        },
      }),
      note("prj_monitor", "task", "Rewrite alert severity tiers for infra-monitor", "P0 pages on-call immediately, P1 posts to the ops channel, and P2 aggregates into the daily digest.", {
        status: "doing",
        pinned: true,
        updated: hours(5),
        workType: "bug",
        origin: "auto",
        lastActor: "reconciler",
        autoSummary: "3 alert-tier files modified on branch; auto-promoted to In progress",
        lastAutoTransition: {
          from: "todo",
          to: "doing",
          at: minutes(18),
          reason: "Workspace coding activity detected (3 files changed)",
        },
      }),
      note("prj_release", "task", "Run v2.4 production release & rollback drill", "", { status: "done", updated: days(4), workType: "requirement" }),
      note("prj_web", "task", "Fix product grid column width on landscape iPad", "Three columns collapsed at 1024px viewport width, clipping product titles to a single line.", { status: "done", updated: days(6), workType: "bug" }),
      note("prj_web", "task", "Document CLI --json output schema", "", { status: "done", updated: days(8), workType: "chore" }),
      note("__inbox__", "prompt", "Code Review: Correctness Only", "Review this diff strictly for correctness issues:\n1. Identify concrete inputs that cause wrong output, crashes, or data loss;\n2. For each issue, list trigger input, actual behavior, and expected behavior;\n3. Skip formatting, naming, or style nits;\n4. Mark uncertain findings as \"Needs verification\".", { pinned: true, updated: days(5) }),
      note("prj_web", "prompt", "Write User-Facing Changelog", "Draft a concise user-facing CHANGELOG entry from {{diff}}: lead with observable behavior changes, note any compatibility impact, keep within 3 lines, and omit internal function names.", { updated: days(1) }),
      note("prj_monitor", "prompt", "Incident Triage (Read-Only)", "You are the on-call SRE. First scope blast radius (affected services, error rate, start time), then propose the top 3 hypotheses with read-only verification commands. Do not mutate any production config.", { high: true, updated: hours(3) }),
      note("__inbox__", "prompt", "Turn Meeting Notes into Action Items", "Convert the notes below into an action list: start each line with an action verb, include owner and target date, and mark unknown owners as \"TBD\".", { updated: days(9) }),
      note("prj_checkout", "prompt", "Generate k6 Load Test Script", "Write a k6 load test targeting {{endpoint}}: ramp up to {{target_rps}} RPS over 10 minutes, track P50/P95/P99 latency and error rate, and emit a JSON summary.", { updated: days(12) }),
      note("prj_web", "idea", "Drag-and-drop cart item reordering", "Mouse drag on desktop; long-press to enter reorder mode on touch screens.", { high: true, updated: hours(6) }),
      note("__inbox__", "idea", "Prompt variable placeholders with quick-fill modal", "Support placeholders like {{diff}} and {{branch}} with a compact fill-in sheet before sending.", { updated: days(1) }),
      note("__inbox__", "idea", "Weekly Friday digest of completed tasks", "Generate a markdown summary grouped by project with links to each agent session.", { updated: days(3) }),
      note("prj_monitor", "idea", "Auto-create tasks from P0 monitor alerts", "Create a high-priority task in infra-monitor on P0 trigger and mark done once recovered.", { updated: days(7) }),
      note("prj_retired_7f3a9c21", "idea", "Legacy repo migration notes", "Export issue labels and milestones before archiving the repository.", { updated: days(40) }),
      note("prj_web", "task", "Legacy PanResponder cart drag prototype", "Conflicted with native scroll gestures on iOS; shelved in favor of gesture handler.", { updated: days(10), deleted: days(2), workType: "requirement" }),
      note("__inbox__", "idea", "Project cover image thumbnails", "", { updated: days(5), deleted: days(1) }),
      note("prj_docs", "prompt", "Weekly status email template", "Summarize this week's shipped work, blockers, and next priorities in three bullet points.", { updated: days(20), deleted: days(7) }),
    ]
  : [
      note("prj_web", "task", "弱网时给购物车加上重试提示", "手机网络差时提交偶尔 30 秒超时，界面只显示「同步中断」。\n\n![提交失败时的顶部提示](media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png)\n\n- 超时后保留购物车内容\n- 顶部一行提示 + 重试\n- 不要自动重复提交\n\n验收清单：[retry-checklist.md](</workspace/projects/web-app/docs/retry-checklist.md>)", { high: true, pinned: true, updated: hours(2), workType: "bug" }),
      note("prj_web", "task", "整理 2.0 迁移后的发布清单", "列出各个包的版本号、CHANGELOG，以及需要在真机上核对的流程。", { updated: days(1), workType: "chore" }),
      note("prj_checkout", "task", "复核 checkout-service 压测报告", "对比 9 月 18 日与 9 月 20 日两次压测的 P99，确认连接池调整是否生效。", { high: true, updated: days(3), workType: "requirement" }),
      note("__inbox__", "task", "从随手记里挑三条想法转成任务", "", { updated: days(2), workType: "requirement" }),
      note("prj_release", "task", "排查 release-pipeline 夜间构建偶发失败", "失败都发生在拉取镜像阶段，怀疑是镜像仓库限流。先补日志，再看重试策略。", {
        status: "doing",
        updated: minutes(40),
        workType: "bug",
        autoSummary: "已补齐 429/503 重试观测日志，下一步落地指数退避",
        snapshot: {
          updatedAt: minutes(12),
          goal: "通过结构化重试日志与抖动退避策略，根治 release-pipeline 夜间拉取镜像偶发失败。",
          authorityRefs: [
            "design:note-preview-3/flow",
            "docs/release-retry-runbook.md",
          ],
          repo: "release-pipeline",
          branch: "fix/nightly-registry-backoff",
          headCommit: "b2c3d4e",
          completed: [
            "已补充镜像仓库 HTTP 429/503 结构化观测日志",
            "已对照核心链路架构基线 v1.0 锁定 15 秒超时与降级契约",
          ],
          nextSteps: [
            "在镜像拉取 worker 落地带随机抖动的指数退避重试",
            "连续跑满 20 轮夜间构建回归验证稳定性",
          ],
          pitfalls: [
            "未校验镜像 digest 前禁止对写操作触发盲目重试",
          ],
          verified: "重试状态机单测 18/18 通过 · 待夜间全量流水线验收",
          source: "reconciler",
        },
      }),
      note("prj_monitor", "task", "重写 infra-monitor 的告警分级", "P0 直接电话，P1 发到值班群，P2 只进日报。", {
        status: "doing",
        pinned: true,
        updated: hours(5),
        workType: "bug",
        origin: "auto",
        lastActor: "reconciler",
        autoSummary: "检测到 3 个告警分级文件变更，已自动推进为进行中",
        lastAutoTransition: {
          from: "todo",
          to: "doing",
          at: minutes(18),
          reason: "工作区已有代码改动（3 个文件），自动推进为进行中",
        },
      }),
      note("prj_release", "task", "v2.4 发版与回滚演练", "", { status: "done", updated: days(4), workType: "requirement" }),
      note("prj_web", "task", "修复商品网格在 iPad 横屏下的列宽", "三列在 1024 px 宽时被挤压，商品标题只剩一行。", { status: "done", updated: days(6), workType: "bug" }),
      note("prj_web", "task", "补齐 CLI 的 --json 输出文档", "", { status: "done", updated: days(8), workType: "chore" }),
      note("__inbox__", "prompt", "代码评审：只看正确性", "请只评审这次改动的正确性问题：\n1. 找出会导致错误结果、崩溃或数据丢失的具体场景；\n2. 每条给出触发输入、实际结果与期望结果；\n3. 不要提风格、命名或可读性建议；\n4. 没有把握的问题标注「待确认」。", { pinned: true, updated: days(5) }),
      note("prj_web", "prompt", "写一条 CHANGELOG", "根据下面的 diff 写一条面向用户的中文 CHANGELOG：先说用户能感受到的变化，再说兼容性影响；不超过 3 行，不要出现内部函数名。", { updated: days(1) }),
      note("prj_monitor", "prompt", "排查线上告警", "你是值班工程师。先确认影响面（哪些服务、多少请求、从何时开始），再给出最可能的三个原因和各自的验证命令。只做只读操作，不要改配置。", { high: true, updated: hours(3) }),
      note("__inbox__", "prompt", "把会议纪要整理成待办", "把下面的纪要整理成待办清单：每条以动词开头，写明负责人和截止日期；无法确定的负责人写「待定」。", { updated: days(9) }),
      note("prj_checkout", "prompt", "生成 k6 压测脚本", "用 k6 写一个压测脚本：阶梯加压到 800 RPS，持续 10 分钟，记录 P50 / P95 / P99 与错误率，结果输出为 JSON。", { updated: days(12) }),
      note("prj_web", "idea", "购物车支持拖拽排序", "桌面端拖拽调整顺序；手机端长按进入排序模式。", { high: true, updated: hours(6) }),
      note("__inbox__", "idea", "提示词支持变量占位", "例如 {{diff}}、{{branch}}，复制时弹出一个小表单填值。", { updated: days(1) }),
      note("__inbox__", "idea", "每周五自动汇总已完成任务", "生成一段周报草稿，按项目分组，附上对应的 Agent 会话链接。", { updated: days(3) }),
      note("prj_monitor", "idea", "告警与任务联动", "P0 告警自动在 infra-monitor 下建一条待办，恢复后自动完成。", { updated: days(7) }),
      note("prj_retired_7f3a9c21", "idea", "旧仓库的迁移备忘", "迁移前导出 issue 标签与里程碑。", { updated: days(40) }),
      note("prj_web", "task", "旧版购物车的拖拽实验", "用 PanResponder 做的原型，手机上和滚动手势冲突，先放弃。", { updated: days(10), deleted: days(2), workType: "requirement" }),
      note("__inbox__", "idea", "给每个项目配一张封面图", "", { updated: days(5), deleted: days(1) }),
      note("prj_docs", "prompt", "英文周报模板", "Summarize this week's progress in three bullet points…", { updated: days(20), deleted: days(7) }),
    ];

// 2–3 level nested parentId subtasks (with autoSummary & snapshot) + Inbox triage items.
// Appended after uuid(1)..uuid(22) so all existing fixture UUIDs and E2E selectors remain stable.
const webSubtask1 = note(
  "prj_web",
  "task",
  pick("Write distinct copy for timeout vs offline errors", "补齐弱网重试的失败提示文案"),
  pick("Differentiate \"Request timed out\" from \"No internet connection\" in the top banner, each with a clear next action.", "顶部提示区分「等待超时」和「是否未连上网络」，各自给出下一步。"),
  {
    status: "done",
    parentId: uuid(1),
    updated: minutes(30),
    workType: "requirement",
    autoSummary: pick("Shipped timeout vs offline banner copy and bilingual i18n keys", "已完成超时与断网两套文案及中英文词条"),
  },
);
const webSubtask2 = note(
  "prj_web",
  "task",
  pick("Implement cart idempotency key and double-submit lock", "实现购物车幂等键与防重复提交锁"),
  pick("Attach deterministic X-Idempotency-Key per cart revision and lock in-flight checkout taps.", "按购物车修订号生成幂等键，并在提交中禁用重复触发。"),
  {
    status: "doing",
    parentId: uuid(1),
    updated: minutes(15),
    workType: "bug",
    autoSummary: pick("Wired cart_rev idempotency key in checkout hook; adding rapid-tap lock tests", "已在结账 Hook 接入 cart_rev 幂等键，待补弱网并发单测"),
    snapshot: {
      updatedAt: minutes(15),
      goal: pick("Prevent duplicate order submissions across flaky mobile retries.", "防止弱网重试场景下重复提交订单或重复扣款。"),
      authorityRefs: ["design:note-preview-3/flow", "docs/retry-checklist.md"],
      repo: "web-app",
      branch: "feat/checkout-idempotency-lock",
      headCommit: "a4d9c12",
      completed: [
        pick("Generated deterministic idempotency key from cartId + revision", "基于 cartId + revision 生成确定性幂等键"),
      ],
      nextSteps: [
        pick("Finish rapid-tap debounce & reconnect recovery assertions", "补齐快速连点防重与断网恢复测试断言"),
      ],
      pitfalls: [
        pick("Reset key only after confirmed order or cart item mutation", "仅在订单确认或购物车内容变更后才轮换幂等键"),
      ],
      verified: pick("checkout hook unit suite 14/14 passing", "结账 Hook 单测 14/14 通过"),
      source: "reconciler",
    },
  },
);
const webGrandchild = note(
  "prj_web",
  "task",
  pick("Add LTE 30s timeout and rapid-tap E2E coverage", "补充 LTE 30s 超时与快速连点 E2E 用例"),
  pick("Verify zero cart loss and single POST submission under throttled network profiles.", "在弱网模拟下验证购物车零丢失且仅发出一次下单请求。"),
  {
    status: "todo",
    parentId: webSubtask2.id,
    updated: minutes(10),
    workType: "chore",
    autoSummary: pick("Queued behind idempotency lock PR; covers offline & rapid-tap edge cases", "等待幂等锁合入后执行，覆盖断网与连点边界"),
  },
);
const releaseSubtask1 = note(
  "prj_release",
  "task",
  pick("Collect structured registry 429/503 retry telemetry", "采集镜像仓库 429/503 结构化重试日志"),
  pick("Record status code, registry mirror, and elapsed pull latency on every failed attempt.", "在每次拉取失败时记录状态码、镜像源与耗时指标。"),
  {
    status: "done",
    parentId: uuid(5),
    updated: minutes(50),
    workType: "chore",
    autoSummary: pick("Structured HTTP 429/503 metrics live in nightly build logs", "结构化 429/503 观测日志已上线夜间构建流水线"),
  },
);
const releaseSubtask2 = note(
  "prj_release",
  "task",
  pick("Ship capped jittered backoff in pull worker", "落地带随机抖动的指数退避拉取策略"),
  pick("Apply capped exponential backoff (2s → 4s → 8s + jitter) for idempotent image pulls.", "对幂等镜像拉取实施带随机抖动的上限指数退避（2s → 4s → 8s）。"),
  {
    status: "doing",
    parentId: uuid(5),
    updated: minutes(20),
    workType: "bug",
    autoSummary: pick("Implemented jittered pull backoff; waiting on 20-build soak run", "已落地抖动指数退避 worker，待跑满 20 轮夜间回归"),
    snapshot: {
      updatedAt: minutes(14),
      goal: pick("Stabilize nightly container pulls against registry burst throttling.", "在镜像仓库突发限流下稳定夜间容器拉取。"),
      authorityRefs: ["design:note-preview-3/flow"],
      repo: "release-pipeline",
      branch: "fix/nightly-registry-backoff",
      headCommit: "b2c3d4e",
      completed: [pick("Added jittered backoff state machine and unit tests (18/18)", "完成抖动退避状态机与 18/18 单测")],
      nextSteps: [pick("Run 20-build nightly soak verification", "触发 20 轮夜间构建回归验证")],
      pitfalls: [pick("Never retry manifest push without digest verification", "未校验 digest 前禁止重试写操作")],
      verified: pick("retry matrix 18/18 green", "重试矩阵单测 18/18 通过"),
      source: "reconciler",
    },
  },
);
const releaseGrandchild = note(
  "prj_release",
  "task",
  pick("Run 20-build nightly soak stability verification", "执行 20 轮夜间构建稳定性压测回归"),
  pick("Confirm zero unrecovered image-pull flakes across 20 consecutive CI runs.", "确认连续 20 轮 CI 构建无未恢复的镜像拉取失败。"),
  {
    status: "todo",
    parentId: releaseSubtask2.id,
    updated: minutes(12),
    workType: "chore",
    autoSummary: pick("Ready to trigger once backoff PR merges to main", "待退避改动合入主分支后自动触发"),
  },
);
const inboxNote1 = note(
  "__inbox__",
  "task",
  pick("Explore keyboard-first triage shortcuts for Inbox", "调研收集箱全键盘快捷键整理流"),
  pick("Support Enter to capture, T to move to To do, and Space to peek details without leaving keyboard.", "支持回车秒记、快捷键排进待办与侧栏预览，减少鼠标跳转。"),
  { status: "inbox", updated: minutes(18), workType: "requirement" },
);
const inboxNote2 = note(
  "prj_web",
  "task",
  pick("Audit dark-mode contrast on checkout promo badges", "排查深色模式下购物车促销角标对比度"),
  pick("Verify promo pill text hits >= 4.5:1 WCAG contrast on dark surfaces.", "核对深色主题下促销标签对比度满足 WCAG >= 4.5:1。"),
  { status: "inbox", high: true, updated: hours(2), workType: "bug" },
);
const inboxNote3 = note(
  "prj_monitor",
  "task",
  pick("Sketch weekly on-call digest card layout", "构思值班周报摘要卡片排版"),
  pick("Group P0/P1 incidents, MTTR trend, and linked remediation tasks in one summary card.", "将 P0/P1 告警、MTTR 趋势与整改任务聚合在一张周报卡内。"),
  { status: "inbox", updated: hours(6), workType: "chore" },
);

seed.push(
  webSubtask1,
  webSubtask2,
  webGrandchild,
  releaseSubtask1,
  releaseSubtask2,
  releaseGrandchild,
  inboxNote1,
  inboxNote2,
  inboxNote3,
);

// Project directory (pools) with repository bindings.
const taxonomy = {
  revision: 1,
  pools: scenario === "empty" ? [] : [
    { id: "prj_web", repoIds: ["prj_web"], name: pick("Web App", "Web 应用"), color: "blue", order: 0, createdAt: new Date(NOW).toISOString() },
    { id: "prj_checkout", repoIds: ["prj_checkout"], name: pick("Checkout API", "管理平台"), color: "violet", order: 1, createdAt: new Date(NOW).toISOString() },
    { id: "prj_monitor", repoIds: ["prj_monitor"], name: pick("Observability", "监控"), color: "green", order: 2, createdAt: new Date(NOW).toISOString() },
    { id: "prj_release", repoIds: ["prj_release"], name: pick("Release CI", "发布流程"), color: "amber", order: 3, createdAt: new Date(NOW).toISOString() },
    { id: "prj_docs", repoIds: ["prj_docs"], name: pick("Design System", "设计文档"), color: "cyan", order: 4, createdAt: new Date(NOW).toISOString() },
    { id: "__inbox__", repoIds: ["prj_web"], name: pick("Inbox", "收集箱"), color: "gray", order: 5, createdAt: new Date(NOW).toISOString() },
  ],
  filters: [],
};

for (const item of seed) {
  if (item.kind !== "task") continue;
  item.poolId = item.projectId;
  if (!item.workType) {
    item.workType = /fail|fix|timeout|alert|error|失败|修复|超时|告警|偶发|错误/i.test(item.title)
      ? "bug"
      : /checklist|doc|runbook|清单|文档|整理/i.test(item.title)
        ? "chore"
        : "requirement";
  }
}

const boards = new Map();
function board(projectId) {
  let value = boards.get(projectId);
  if (!value) {
    value = { projectId, revision: 0, items: [] };
    boards.set(projectId, value);
  }
  return value;
}

if (scenario !== "empty") {
  for (const item of seed) {
    const target = board(item.projectId);
    target.items.push(item);
    target.revision = Math.max(target.revision, 1);
  }
}

if (scenario === "many") {
  const kinds = ["task", "prompt", "idea"];
  const statuses = ["todo", "doing", "done"];
  for (let index = 0; index < 180; index++) {
    const project = projects[1 + (index % 5)].id;
    const kind = kinds[index % 3];
    const title = isEn
      ? `Batch item ${index + 1}: ${kind === "task" ? "Verify two-line title truncation and consistent card height across columns" : kind === "prompt" ? "Reusable prompt template" : "Product exploration idea"}`
      : `批量条目 ${index + 1}：${kind === "task" ? "检查一个较长的任务标题在两行内如何截断，并确认卡片高度保持一致" : kind === "prompt" ? "常用提示词" : "一个想法"}`;
    const body = isEn
      ? "First line gives task background and goal.\nSecond line adds acceptance context so list summaries clamp neatly."
      : "正文第一行，说明背景。\n第二行补充细节，用来确认摘要只显示一到两行。";
    board(project).items.push(note(project, kind, title, body, { status: statuses[Math.floor(index / 3) % 3], updated: minutes(index * 37) }));
  }
}

let revisionCounter = 1;

/** Decoupled global PromptStore state seeded with the same UUIDs as legacy prompts so quick prompts resolve cleanly. */
const previewPromptsFile = {
  version: 1,
  revision: 1,
  migratedLegacyAt: new Date(NOW - 30 * 60_000).toISOString(),
  prompts: scenario === "empty"
    ? []
    : seed
        .filter(item => item.kind === "prompt")
        .map(item => ({
          id: item.id,
          title: item.title,
          body: item.body,
          tags: item.projectId === "prj_monitor"
            ? [pick("sre", "值班")]
            : item.projectId === "prj_checkout"
              ? [pick("perf", "压测")]
              : item.projectId === "prj_web"
                ? [pick("release", "发布")]
                : [pick("review", "评审")],
          pinned: Boolean(item.pinned),
          revision: item.revision,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          deletedAt: item.deletedAt,
        })),
};
const promptReceipts = new Map();

/** One-tap prompt setting for the fixture preview. */
export const quickState = {
  revision: "quick-1",
  prompts: scenario === "empty" ? [] : [
    { projectId: "__inbox__", itemId: uuid(10), label: pick("Code Review: Correctness Only", "代码评审：只看正确性"), template: false, hidden: false, revision: 1 },
    { projectId: "prj_monitor", itemId: uuid(12), label: pick("Incident Triage (Read-Only)", "排查线上告警"), template: false, hidden: false, revision: 1 },
    { projectId: "prj_web", itemId: uuid(11), label: pick("Write User-Facing Changelog", "写一条 CHANGELOG"), template: isEn, hidden: false, revision: 1 },
  ],
};

/** Launch records: running, waiting approval, finished unread, archived, rejected, ended. */
const launchRecords = scenario === "empty" ? [] : [
  { launchId: "launch-preview-1", itemId: uuid(5), stage: "started", workspaceId: "wks_agent_7c21e0", agentId: "agent_7c21e0", spaceId: "wks_agent_7c21e0", error: null, at: new Date(NOW - 90 * 60_000).toISOString() },
  { launchId: "launch-preview-2", itemId: uuid(6), stage: "started", workspaceId: "wks_agent_51d2a4", agentId: "agent_51d2a4", spaceId: "wks_agent_51d2a4", error: null, at: new Date(NOW - 80 * 60_000).toISOString() },
  { launchId: "launch-preview-3", itemId: uuid(7), stage: "started", workspaceId: "wks_agent_93be10", agentId: "agent_93be10", spaceId: "wks_agent_93be10", error: null, at: new Date(NOW - 4 * 1440 * 60_000).toISOString() },
  { launchId: "launch-preview-4", itemId: uuid(1), stage: "started", workspaceId: "wks_archived", agentId: "agent_archived", spaceId: "wks_archived", error: null, at: new Date(NOW - 26 * 60 * 60_000).toISOString() },
  { launchId: "launch-preview-5", itemId: uuid(3), stage: "rejected", workspaceId: null, agentId: null, error: pick("Selected provider is unavailable. Refresh models and try again. No workspace or agent was created.", "所选 provider 当前不可用，请刷新模型列表。尚未创建工作区或代理。"), at: new Date(NOW - 3 * 1440 * 60_000).toISOString() },
  { launchId: "launch-preview-6", itemId: uuid(2), stage: "started", workspaceId: "wks_ended", agentId: "agent_ended", spaceId: "wks_ended", error: null, at: new Date(NOW - 28 * 60 * 60_000).toISOString() },
];

/** Localized live agent directory + quick store matching client/agent-directory.ts and client/quick-store.ts. */
export function createPreviewServices() {
  const ago = m => new Date(NOW - m * 60_000).toISOString();
  const makeAgent = (id, itemId, launchId, patch) => ({
    id,
    workspaceId: `wks_${id}`,
    provider: "claude",
    status: "idle",
    pending: [],
    attention: null,
    turn: null,
    title: null,
    createdAt: ago(90),
    updatedAt: ago(5),
    lastUserMessageAt: null,
    attentionAt: null,
    itemId,
    launchId,
    parentId: null,
    ...patch,
  });
  const liveAgents = new Map([
    makeAgent("agent_7c21e0", uuid(5), "launch-preview-1", { status: "running", title: pick("Investigate nightly build flake", "排查夜间构建失败"), turn: `turn-1@${ago(3)}`, updatedAt: ago(1) }),
    makeAgent("agent_7c21e1", null, null, { status: "running", title: pick("Add registry retry telemetry", "补充重试日志"), parentId: "agent_7c21e0" }),
    makeAgent("agent_51d2a4", uuid(6), "launch-preview-2", { status: "running", provider: "example-acp", title: pick("Rewrite alert severity tiers", "重写告警分级"), pending: ["perm-1"], updatedAt: ago(2) }),
    makeAgent("agent_93be10", uuid(7), "launch-preview-3", { title: pick("v2.4 rollback drill", "v2.4 回滚演练"), attention: "finished", attentionAt: ago(12), updatedAt: ago(12) }),
  ].map(entry => [entry.id, entry]));

  const directory = {
    ready: () => true,
    get: id => liveAgents.get(id),
    list: () => [...liveAgents.values()],
    version: () => 1,
    subscribe: () => () => {},
    dispose() {},
  };

  const listeners = new Set();
  let quickVersion = 0;
  const quick = {
    entries: () => quickState.prompts,
    revision: () => quickState.revision,
    ready: () => true,
    version: () => quickVersion,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    adopt(values, revision) {
      quickState.prompts = values.prompts;
      quickState.revision = revision;
      quickVersion++;
      for (const listener of [...listeners]) listener();
    },
    refresh: async () => {},
    dispose() {},
  };

  return { directory, quick };
}

const snapshot = value => structuredClone({ projectId: value.projectId, revision: value.revision, items: value.items });
const receipts = new Map();
const histories = new Map();
const launches = new Map();
let workflowState = { revision: 1, config: structuredClone(workflowsDefaults) };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let dashboardCount = 0;

const agents = [
  { id: "implementation", name: pick("Implementation", "实现"), provider: "claude", model: "opus-5.5", modeId: "default", thinkingOptionId: "high", notes: pick("Builds features, fixes bugs, and runs test suites directly from task specs.", "用于写代码、改代码、修 bug、跑测试，按任务说明直接开工。") },
  { id: "review", name: pick("Code Review", "审查"), provider: "cursor", model: "composer-2.5", modeId: "agent", thinkingOptionId: "high", notes: pick("Reviews diffs for correctness, regressions, and actionable fixes.", "用于代码审查、方案复核与风险排查，给出可执行的修改意见。") },
  { id: "gemini-neon", name: "Gemini 4 Neon", provider: "antigravity", model: "gemini-4-neon", modeId: "ask", thinkingOptionId: "medium", notes: pick("Architecture design, technical discovery, and open-ended tradeoff analysis.", "用于架构讨论、资料调研与开放问题分析。") },
];

const providers = [
  {
    id: "claude",
    label: "Claude Code",
    status: "ready",
    error: null,
    defaultModeId: "default",
    models: [
      { id: "opus-5.5", label: "Opus 5.5", isDefault: true, thinkingOptions: [{ id: "low", label: pick("Low", "低") }, { id: "medium", label: pick("Medium", "中") }, { id: "high", label: pick("High", "高") }], defaultThinkingOptionId: "medium" },
      { id: "sonnet-5", label: "Sonnet 5", isDefault: false, thinkingOptions: [], defaultThinkingOptionId: null },
    ],
    modes: [{ id: "default", label: pick("Default", "默认") }, { id: "acceptEdits", label: pick("Accept Edits", "自动接受编辑") }, { id: "plan", label: pick("Plan Mode", "计划模式") }],
  },
  {
    id: "codex",
    label: "Codex",
    status: "ready",
    error: null,
    defaultModeId: "auto",
    models: [{ id: "gpt-5.5", label: "GPT-5.5", isDefault: true, thinkingOptions: [{ id: "medium", label: pick("Medium", "中") }, { id: "high", label: pick("High", "高") }], defaultThinkingOptionId: "medium" }],
    modes: [{ id: "auto", label: pick("Auto", "自动") }, { id: "read-only", label: pick("Read-only", "只读") }],
  },
  {
    id: "opencode",
    label: "OpenCode",
    status: "unavailable",
    error: pick("opencode binary not found on this host. Install it to enable this provider.", "找不到 opencode 命令，请先在这台主机上安装。"),
    models: [],
    modes: [],
    defaultModeId: null,
  },
];

function progress(launch) {
  const stages = scenario === "launch-hold"
    ? ["creating_workspace", "workspace_ready", "creating_agent"]
    : ["creating_workspace", "workspace_ready", "creating_agent", "agent_ready", "sending", "started"];
  let index = 0;
  const step = () => {
    if (scenario === "launch-reject") {
      Object.assign(launch, {
        stage: "rejected",
        error: pick("Selected provider is unavailable. Refresh models and try again. No workspace or agent was created.", "所选 provider 当前不可用，请刷新模型列表。尚未创建工作区或代理，可以修改选项后重试。"),
      });
      return;
    }
    const stage = stages[index++];
    if (!stage) return;
    launch.stage = stage;
    if (stage === "workspace_ready") launch.workspaceId = "wks_5d2f8a41c7e9";
    if (stage === "agent_ready") launch.agentId = "agent_0f41c9d2";
    setTimeout(step, 450);
  };
  setTimeout(step, 450);
}

// ── Reusable Spaces fixtures ────────────────────────────────────────────────────────────────────────────
const previewSpaces = scenario === "empty" ? [] : [
  {
    entry: {
      key: "pool:prj_release",
      workspaceId: "wks_agent_7c21e0",
      title: pick("Release CI", "发布流程"),
      projectId: "prj_release",
      poolId: "prj_release",
      isolation: "local",
      state: "active",
      createdAt: days(5),
      updatedAt: minutes(1),
    },
    running: 1,
    queued: 0,
    activeTasks: 1,
    pages: [{ ...launchRecords[0], liveStatus: "running", queued: false }],
    tasks: [{ itemId: uuid(5), title: seed[4].title, status: "doing", deleted: false, active: true, launchIds: ["launch-preview-1"] }],
  },
  {
    entry: {
      key: "pool:prj_monitor",
      workspaceId: "wks_agent_51d2a4",
      title: pick("Observability", "监控"),
      projectId: "prj_monitor",
      poolId: "prj_monitor",
      isolation: "local",
      state: "active",
      createdAt: days(4),
      updatedAt: minutes(2),
    },
    running: 1,
    queued: 0,
    activeTasks: 1,
    pages: [{ ...launchRecords[1], liveStatus: "running", queued: false }],
    tasks: [{ itemId: uuid(6), title: seed[5].title, status: "doing", deleted: false, active: true, launchIds: ["launch-preview-2"] }],
  },
];
const previewSpaceLog = scenario === "empty" ? [] : [
  { at: days(4), workspaceId: "wks_agent_93be10", key: "pool:prj_release:v24", reason: "tasks-finished", archivedPages: 1 },
];

// ── Zero-Burden Space Live Checklists & Project Overrides ───────────────────────────────────────────────
let checklistSeq = 100;
const spacePoolOverrides = new Map();
const spaceChecklists = new Map();
const dismissedNeedsYouRefs = new Set();

function computeChecklistStatsLocal(file) {
  let open = 0;
  let done = 0;
  let suggested = 0;
  for (const item of file.items) {
    if (item.kind === "suggested") {
      if (!item.done) suggested += 1;
      continue;
    }
    if (item.done) done += 1;
    else open += 1;
  }
  return { open, done, suggested, updatedAt: file.updatedAt };
}

function emptyChecklistFile(workspaceId) {
  return {
    version: 1,
    revision: 0,
    workspaceId,
    updatedAt: "1970-01-01T00:00:00.000Z",
    archivedAt: null,
    summaryDigest: null,
    items: [],
  };
}

function getOrCreateChecklist(workspaceId) {
  let file = spaceChecklists.get(workspaceId);
  if (!file) {
    file = emptyChecklistFile(workspaceId);
    spaceChecklists.set(workspaceId, file);
  }
  return file;
}

if (scenario !== "empty") {
  spaceChecklists.set("wks_agent_7c21e0", {
    version: 1,
    revision: 3,
    workspaceId: "wks_agent_7c21e0",
    updatedAt: minutes(8),
    archivedAt: null,
    summaryDigest: {
      text: pick(
        "Registry 429/503 telemetry landed; next step is capped exponential backoff and 20-build soak verification.",
        "镜像仓库 429/503 观测日志已落地，下一步推进抖动指数退避与 20 轮夜间回归。",
      ),
      turnId: "turn-rel-12",
      headCommit: "b2c3d4e",
      at: minutes(8),
    },
    items: [
      {
        id: "chk-rel-1",
        text: pick("Verify registry 429 retry jitter in staging logs", "在测试环境核对镜像仓库 429 抖动退避日志"),
        done: false,
        locked: true,
        source: "user",
        kind: "item",
        promotedTaskId: null,
        createdAt: minutes(45),
        updatedAt: minutes(45),
        lastTurnId: null,
      },
      {
        id: "chk-rel-2",
        text: pick("Add 20-build nightly soak assertion to CI pipeline", "补充连续 20 轮夜间构建回归断言"),
        done: false,
        locked: false,
        source: "agent",
        kind: "item",
        promotedTaskId: null,
        createdAt: minutes(20),
        updatedAt: minutes(20),
        lastTurnId: "turn-rel-12",
      },
      {
        id: "chk-rel-3",
        text: pick("Emit structured status codes in pull worker", "在拉取 worker 输出结构化状态码日志"),
        done: true,
        locked: true,
        source: "user",
        kind: "item",
        promotedTaskId: null,
        createdAt: hours(2),
        updatedAt: minutes(30),
        lastTurnId: null,
      },
      {
        id: "chk-rel-4",
        text: pick("Double-check fallback timeout stays 15s in runbook", "核对 runbook 中的超时降级阈值仍为 15 秒"),
        done: false,
        locked: false,
        source: "reconciler",
        kind: "suggested",
        promotedTaskId: null,
        createdAt: minutes(8),
        updatedAt: minutes(8),
        lastTurnId: "turn-rel-12",
      },
    ],
  });
  spaceChecklists.set("wks_agent_51d2a4", {
    version: 1,
    revision: 2,
    workspaceId: "wks_agent_51d2a4",
    updatedAt: minutes(5),
    archivedAt: null,
    summaryDigest: {
      text: pick(
        "Rewrote P0/P1/P2 alert tiers across 3 monitor modules; waiting on approval to run webhook smoke test.",
        "已完成 3 个告警分级模块改动，等待审批后执行值班通道冒烟测试。",
      ),
      turnId: "turn-mon-05",
      headCommit: "a9f8e7d",
      at: minutes(5),
    },
    items: [
      {
        id: "chk-mon-1",
        text: pick("Verify P0 alert triggers on-call webhook escalation", "核对 P0 告警触发值班电话通道"),
        done: false,
        locked: true,
        source: "user",
        kind: "item",
        promotedTaskId: null,
        createdAt: minutes(25),
        updatedAt: minutes(25),
        lastTurnId: null,
      },
      {
        id: "chk-mon-2",
        text: pick("Confirm P2 daily digest cutoff at 09:00 UTC", "确认 P2 日报汇总截断时间为每日 09:00"),
        done: false,
        locked: false,
        source: "reconciler",
        kind: "decision_pin",
        promotedTaskId: null,
        createdAt: minutes(5),
        updatedAt: minutes(5),
        lastTurnId: "turn-mon-05",
      },
    ],
  });
}

function resolveSpacePoolId(workspaceId, fallback = null) {
  if (spacePoolOverrides.has(workspaceId)) return spacePoolOverrides.get(workspaceId);
  const matched = previewSpaces.find(space => space.entry.workspaceId === workspaceId);
  return matched?.entry.poolId ?? fallback;
}

function buildSpaceInbox(input = {}) {
  const filterPoolId = input?.poolId ?? null;
  const filterWorkspaceId = input?.workspaceId ?? null;
  const poolNameById = new Map(taxonomy.pools.map(pool => [pool.id, pool.name]));
  const allTasks = [...boards.values()].flatMap(b => b.items).filter(item => item.deletedAt === null && item.kind === "task");
  const scopedTasks = filterPoolId ? allTasks.filter(item => (item.poolId ?? item.projectId) === filterPoolId) : allTasks;

  const needsYou = [];
  if (scenario !== "empty") {
    const monPoolId = resolveSpacePoolId("wks_agent_51d2a4", "prj_monitor");
    if ((!filterPoolId || monPoolId === filterPoolId) && (!filterWorkspaceId || filterWorkspaceId === "wks_agent_51d2a4")) {
      needsYou.push({
        id: "ny-perm-51d2a4",
        kind: "permission",
        title: pick("Approval needed · Rewrite alert severity tiers", "等待审批 · 重写 infra-monitor 的告警分级"),
        subtitle: poolNameById.get(monPoolId) ?? pick("Observability", "监控"),
        workspaceId: "wks_agent_51d2a4",
        agentId: "agent_51d2a4",
        itemId: uuid(6),
        poolId: monPoolId,
        count: 1,
        at: minutes(2),
      });
    }
    for (const design of previewDesigns) {
      if (design.archived) continue;
      if (filterPoolId && design.poolId !== filterPoolId) continue;
      if (filterWorkspaceId) continue;
      const wf = getWorkflowFor(design);
      const openDecisions = wf.decisions.filter(d => d.status === "open").length;
      if (wf.state === "in_review" || openDecisions > 0) {
        needsYou.push({
          id: `ny-design-${design.slug}`,
          kind: openDecisions > 0 ? "decision" : "design_review",
          title: openDecisions > 0
            ? pick(`Design review · ${design.title} (${openDecisions} decisions)`, `设计待确认 · ${design.title}（${openDecisions} 项待拍板）`)
            : pick(`Design review · ${design.title}`, `设计待确认 · ${design.title}`),
          subtitle: design.poolName ?? (design.poolId ? poolNameById.get(design.poolId) : undefined),
          designKey: design.key,
          designSlug: design.slug,
          itemId: design.noteId ?? null,
          poolId: design.poolId ?? null,
          ...(openDecisions > 0 ? { count: openDecisions } : {}),
          at: design.updatedAt ?? design.createdAt,
        });
      } else if (design.needsDevSync) {
        needsYou.push({
          id: `ny-sync-${design.slug}`,
          kind: "dev_sync",
          title: pick(`Sync official version · ${design.title}`, `待同步正式版 · ${design.title}`),
          subtitle: design.poolName ?? (design.poolId ? poolNameById.get(design.poolId) : undefined),
          designKey: design.key,
          designSlug: design.slug,
          itemId: design.noteId ?? null,
          poolId: design.poolId ?? null,
          at: design.updatedAt ?? design.createdAt,
        });
      }
    }
  }

  const workspaceIds = new Set(previewSpaces.map(space => space.entry.workspaceId));
  for (const wsId of spaceChecklists.keys()) workspaceIds.add(wsId);

  const spaces = [];
  for (const workspaceId of workspaceIds) {
    if (filterWorkspaceId && workspaceId !== filterWorkspaceId) continue;
    const panelSpace = previewSpaces.find(space => space.entry.workspaceId === workspaceId);
    const poolId = resolveSpacePoolId(workspaceId, panelSpace?.entry.poolId ?? null);
    if (filterPoolId && poolId !== filterPoolId) continue;
    const checklist = spaceChecklists.get(workspaceId) ?? emptyChecklistFile(workspaceId);
    const stats = computeChecklistStatsLocal(checklist);
    const primaryPage = panelSpace?.pages[0];
    const linkedTaskIds = new Set((panelSpace?.tasks ?? []).map(entry => entry.itemId));
    for (const item of checklist.items) {
      if (item.promotedTaskId) linkedTaskIds.add(item.promotedTaskId);
    }
    // Expand linked tasks to include nested descendants so Space Cockpit renders multi-level task trees.
    let grew = true;
    while (grew) {
      grew = false;
      for (const task of allTasks) {
        if (task.parentId && linkedTaskIds.has(task.parentId) && !linkedTaskIds.has(task.id)) {
          linkedTaskIds.add(task.id);
          grew = true;
        }
      }
    }
    const taskById = new Map(allTasks.map(task => [task.id, task]));
    const rootAncestorId = id => {
      let current = taskById.get(id);
      const seen = new Set();
      while (current?.parentId && taskById.has(current.parentId) && !seen.has(current.id)) {
        seen.add(current.id);
        current = taskById.get(current.parentId);
      }
      return current?.id ?? id;
    };
    const activeSpaceDesigns = previewDesigns.filter(
      design => !design.archived && ((design.noteId && linkedTaskIds.has(design.noteId)) || (poolId && design.poolId === poolId && design.noteId && linkedTaskIds.has(design.noteId))),
    );
    const designRefsByTaskId = new Map();
    const taskIdsByDesignKey = new Map();
    for (const design of activeSpaceDesigns) {
      const ref = `${design.key}/${design.slug}`;
      const matchedIds = [];
      for (const id of linkedTaskIds) {
        if (design.noteId === id || (design.noteId && rootAncestorId(id) === design.noteId)) {
          matchedIds.push(id);
          const list = designRefsByTaskId.get(id) ?? [];
          if (!list.includes(ref)) list.push(ref);
          designRefsByTaskId.set(id, list);
        }
      }
      taskIdsByDesignKey.set(ref, matchedIds);
    }
    const linkedTasks = [...linkedTaskIds]
      .map(id => taskById.get(id))
      .filter(Boolean)
      .map(task => ({
        projectId: task.projectId,
        itemId: task.id,
        parentId: task.parentId ?? null,
        title: task.title,
        body: task.body ?? "",
        status: task.status,
        workType: task.workType ?? "requirement",
        priority: task.priority ?? "normal",
        pinned: Boolean(task.pinned),
        poolId: task.poolId ?? task.projectId,
        repoId: task.repoId ?? null,
        revision: task.revision ?? 1,
        ...(task.autoSummary ? { autoSummary: task.autoSummary } : {}),
        ...(task.snapshot ? { snapshot: structuredClone(task.snapshot) } : {}),
        ...(task.lastActor ? { lastActor: task.lastActor } : {}),
        hasUndo: Boolean(task.lastAutoTransition && task.lastActor === "reconciler"),
        designRefs: designRefsByTaskId.get(task.id) ?? [],
        createdAt: task.createdAt ?? "",
        updatedAt: task.updatedAt ?? "",
      }));
    const linkedDesigns = activeSpaceDesigns.map(design => {
      const wf = getWorkflowFor(design);
      const ref = `${design.key}/${design.slug}`;
      return {
        key: design.key,
        slug: design.slug,
        title: design.title,
        lifecycleState: wf.state,
        openDecisions: wf.decisions.filter(d => d.status === "open").length,
        needsDevSync: Boolean(design.needsDevSync),
        activeBaseline: design.activeBaseline ?? wf.activeBaseline ?? null,
        workingVersion: design.workingVersion ?? wf.workingVersion ?? null,
        taskIds: taskIdsByDesignKey.get(ref) ?? (design.noteId ? [design.noteId] : []),
      };
    });
    spaces.push({
      workspaceId,
      title: panelSpace?.entry.title ?? workspaceId,
      projectId: panelSpace?.entry.projectId ?? poolId,
      poolId,
      poolName: poolId ? (poolNameById.get(poolId) ?? null) : null,
      agentId: primaryPage?.agentId ?? null,
      agentStatus: primaryPage?.liveStatus ?? "idle",
      attention: workspaceId === "wks_agent_51d2a4" ? "permission" : null,
      archived: panelSpace?.entry.state === "archived",
      summaryDigest: checklist.summaryDigest ? structuredClone(checklist.summaryDigest) : null,
      linkedTasks,
      linkedDesigns,
      updatedAt: checklist.updatedAt !== "1970-01-01T00:00:00.000Z" ? checklist.updatedAt : (panelSpace?.entry.updatedAt ?? new Date(NOW).toISOString()),
    });
  }

  let activeSpaces = 0;
  for (const entry of spaces) {
    if (!entry.archived) activeSpaces += 1;
  }
  let inboxTasks = 0;
  let todoTasks = 0;
  let doingTasks = 0;
  let doneTasks = 0;
  for (const task of scopedTasks) {
    if (task.status === "inbox") inboxTasks += 1;
    else if (task.status === "todo") todoTasks += 1;
    else if (task.status === "doing") doingTasks += 1;
    else if (task.status === "done") doneTasks += 1;
  }

  const filteredNeedsYou = needsYou.filter(entry => !(entry.designKey && entry.designSlug && dismissedNeedsYouRefs.has(`${entry.designKey}/${entry.designSlug}`)));
  return {
    generatedAt: new Date().toISOString(),
    needsYou: filteredNeedsYou,
    spaces,
    totals: {
      needsYouCount: filteredNeedsYou.length,
      activeSpaces,
      activeTasks: todoTasks + doingTasks,
      inboxTasks,
      todoTasks,
      doingTasks,
      doneTasks,
    },
  };
}

// ── Interactive Design Gallery & Canvas fixtures (with spatial connections + real HTML artboards) ───────
const artboardCss = `
  *{box-sizing:border-box}
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Noto Sans SC",sans-serif;background:#f8fafc;color:#0f172a;-webkit-font-smoothing:antialiased}
  .frame{padding:28px 30px;min-height:100%}
  .kicker{font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#20744a}
  h1{margin:8px 0 6px;font-size:22px;line-height:1.25;font-weight:700;color:#0f172a}
  .sub{margin:0;font-size:13px;line-height:1.5;color:#475569}
  .card{margin-top:18px;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;padding:18px;box-shadow:0 1px 2px rgba(15,23,42,.04)}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:16px}
  .tile{background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:14px}
  .tile h3{margin:0 0 6px;font-size:14px;font-weight:600;color:#0f172a}
  .tile p{margin:0;font-size:12px;line-height:1.5;color:#475569}
  .banner{display:flex;align-items:center;justify-content:space-between;gap:12px;background:#fef2f2;border:1px solid #fecaca;border-radius:10px;padding:12px 14px;margin-top:16px}
  .banner-ok{background:#ecfdf5;border-color:#a7f3d0}
  .pill{display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:600;background:#eef2ff;color:#3730a3}
  .pill-green{background:#dcfce7;color:#166534}
  .pill-amber{background:#fef3c7;color:#92400e}
  .pill-red{background:#fee2e2;color:#991b1b}
  .row{display:flex;align-items:center;justify-content:space-between;padding:10px 0;border-top:1px solid #f1f5f9;font-size:13px}
  .row:first-child{border-top:0;padding-top:0}
  .btn{border:0;border-radius:9px;padding:9px 16px;font-size:13px;font-weight:600;background:#20744a;color:#fff;cursor:pointer}
  .btn:hover{background:#185c3a}
  .code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;background:#0f172a;color:#e2e8f0;border-radius:10px;padding:12px 14px;line-height:1.55;margin-top:12px;overflow:auto}
`;

function htmlPage(title, bodyHtml) {
  return `<!doctype html><html lang="${previewLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${artboardCss}</style></head><body>${bodyHtml}</body></html>`;
}

const previewArtboardHtml = {
  "flow.html": htmlPage(
    pick("01 · Request Entry & Idempotency", "01 · 业务流程图 · 请求入口"),
    `<main class="frame" data-dc-id="entry-root">
      <div class="kicker" data-dc-id="kicker">${pick("STAGE 01 · ENTRY", "阶段 01 · 请求入口")}</div>
      <h1 data-dc-id="title">${pick("Checkout Submit & Idempotency Guard", "结账提交与幂等保护")}</h1>
      <p class="sub">${pick("Client attaches a deterministic key per cart revision so retries never double-charge.", "客户端按购物车修订号生成幂等键，弱网重试不会重复扣款。")}</p>
      <div class="grid">
        <div class="tile" data-dc-id="tile-key">
          <span class="pill pill-green">${pick("Idempotent", "幂等键")}</span>
          <h3 style="margin-top:8px">${pick("Header Contract", "请求头契约")}</h3>
          <p>${pick("X-Idempotency-Key: cart_9f2a_r4 · TTL 15m", "X-Idempotency-Key: cart_9f2a_r4 · 有效期 15 分钟")}</p>
        </div>
        <div class="tile" data-dc-id="tile-budget">
          <span class="pill pill-amber">${pick("Budget 15s", "超时预算 15s")}</span>
          <h3 style="margin-top:8px">${pick("Adaptive Timeout", "自适应超时")}</h3>
          <p>${pick("Surface retry UX at 15s instead of hanging for 30s on weak LTE.", "弱网 15 秒触发可重试提示，避免死等 30 秒超时。")}</p>
        </div>
      </div>
      <div class="card">
        <div class="row"><span>${pick("Cart items preserved locally", "本地购物车内容保留")}</span><span class="pill pill-green">100%</span></div>
        <div class="row"><span>${pick("Duplicate order guard", "防重复下单校验")}</span><span class="pill">Redis SETNX</span></div>
      </div>
    </main>`,
  ),
  "retry-banner.html": htmlPage(
    pick("02 · Flaky Network Retry Banner", "02 · 弱网重试顶部提示"),
    `<main class="frame" data-dc-id="retry-root">
      <div class="kicker">${pick("STAGE 02 · RETRY UX", "阶段 02 · 弱网体验")}</div>
      <h1 data-dc-id="title">${pick("Inline Retry Banner (Zero Cart Loss)", "顶部内联重试条（零丢单）")}</h1>
      <p class="sub">${pick("Distinguishes request timeout from offline state and lets the user retry explicitly.", "区分请求超时与网络断开，由用户显式点击重试，不静默重复提交。")}</p>
      <div class="banner" id="status-bar" data-dc-id="retry-banner">
        <div>
          <strong style="font-size:13px;color:#991b1b" id="bar-title">${pick("Connection timed out — cart is saved", "网络连接超时，购物车内容已保留")}</strong>
          <div style="font-size:12px;color:#7f1d1d;margin-top:2px" id="bar-sub">${pick("Tap Retry to reuse the same order key safely.", "点击重试将沿用同一幂等键，不会重复扣款。")}</div>
        </div>
        <button class="btn" data-dc-id="retry-btn" onclick="var b=document.getElementById('status-bar');b.classList.add('banner-ok');document.getElementById('bar-title').textContent='${pick("Retrying with cart_9f2a_r4… Order confirmed", "已沿用幂等键重试成功 · 订单已确认")}';document.getElementById('bar-sub').textContent='${pick("Synced in 420ms · zero duplicate charges.", "耗时 420ms · 无重复扣款。")}';">${pick("Retry", "重试")}</button>
      </div>
      <div class="card">
        <div class="row"><span>${pick("Wireless Keyboard × 1", "无线机械键盘 × 1")}</span><strong>$129.00</strong></div>
        <div class="row"><span>${pick("USB-C Hub × 1", "扩展坞 × 1")}</span><strong>$49.00</strong></div>
        <div class="row"><span><strong>${pick("Total (preserved)", "合计（已保留）")}</strong></span><strong>$178.00</strong></div>
      </div>
    </main>`,
  ),
  "fallback.html": htmlPage(
    pick("03 · Circuit Breaker & Fallback", "03 · 熔断与降级策略"),
    `<main class="frame" data-dc-id="fallback-root">
      <div class="kicker">${pick("STAGE 03 · RESILIENCE", "阶段 03 · 降级保护")}</div>
      <h1>${pick("3x Retry Exhausted → Async Queue", "3 次重试失败 → 异步补偿队列")}</h1>
      <p class="sub">${pick("Protects checkout-service connection pool during upstream spikes while keeping users informed.", "上游抖动时保护连接池，同时给用户清晰的排队与凭证反馈。")}</p>
      <div class="grid">
        <div class="tile">
          <span class="pill pill-red">${pick("P99 > 2.4s", "P99 > 2.4s")}</span>
          <h3 style="margin-top:8px">${pick("Half-Open Probe", "半开探测")}</h3>
          <p>${pick("Allow 5% canary traffic every 20s before closing breaker.", "每 20 秒放行 5% 探测流量验证恢复。")}</p>
        </div>
        <div class="tile">
          <span class="pill pill-green">${pick("Zero Drop", "零丢失")}</span>
          <h3 style="margin-top:8px">${pick("Saved Draft Receipt", "草稿凭证")}</h3>
          <p>${pick("Order draft persists locally with a one-click resume link.", "本地持久化订单草稿，恢复网络后一键续交。")}</p>
        </div>
      </div>
    </main>`,
  ),
  "model.html": htmlPage(
    pick("04 · State Machine & Data Contract", "04 · 状态机与数据模型"),
    `<main class="frame" data-dc-id="model-root">
      <div class="kicker">${pick("STAGE 04 · CONTRACT", "阶段 04 · 数据契约")}</div>
      <h1>${pick("Deterministic Checkout State Machine", "确定性结账状态机")}</h1>
      <p class="sub">${pick("Explicit states prevent double-submit races between optimistic UI and network callbacks.", "用显式状态消除乐观 UI 与网络回调间的并发竞争。")}</p>
      <pre class="code">{
  "state": "idle | submitting | retryable | queued | confirmed",
  "idempotencyKey": "cart_&lt;id&gt;_rev_&lt;n&gt;",
  "attempt": 1,
  "maxAttempts": 3,
  "preserveCart": true
}</pre>
    </main>`,
  ),
  "default.html": htmlPage(
    pick("Result Page · Default", "结果页 · 默认"),
    `<main class="frame" data-dc-id="result-default" style="padding:36px 44px;max-width:1100px;margin:0 auto">
      <div class="kicker" data-dc-id="kicker">${pick("CHECKOUT · RESULT PAGE", "示例产品 · 结果页")}</div>
      <h1 data-dc-id="title" style="font-size:30px">${pick("Diagnostics complete: 3 items need attention", "已完成检查，共发现 3 处待处理项")}</h1>
      <p class="sub" data-dc-id="subtitle">${pick("Sorted by severity with direct jump links and one-tap verification.", "按严重程度排好了修改顺序，逐条处理即可。")}</p>
      <section class="grid" data-dc-id="summary" style="margin-top:22px;gap:16px">
        <div class="tile" data-dc-id="issue-1" style="padding:18px;background:#fff">
          <span class="pill pill-red">${pick("High", "高优")}</span>
          <h3 style="margin-top:10px">${pick("1. Missing retry fallback branch", "第 1 项 · 边界未覆盖")}</h3>
          <p>${pick("Add explicit timeout banner and manual retry CTA without auto-resubmitting.", "关键异常分支未补齐，建议补充重试与降级说明。")}</p>
        </div>
        <div class="tile" data-dc-id="issue-2" style="padding:18px;background:#fff">
          <span class="pill pill-amber">${pick("Medium", "中优")}</span>
          <h3 style="margin-top:10px">${pick("2. Unit mismatch between chart & CSV", "第 2 项 · 单位格式不一致")}</h3>
          <p>${pick("Normalize latency readouts to milliseconds across dashboard cards and exports.", "图表与导出明细的单位需要统一。")}</p>
        </div>
      </section>
      <div style="margin-top:22px">
        <button class="btn" data-dc-id="next" onclick="document.querySelector('[data-dc-id=title]').textContent='${pick("Reviewing finding 1 of 3…", "已进入逐项检查")}'">${pick("Inspect findings", "开始逐项检查")}</button>
      </div>
    </main>`,
  ),
  "diagnosed.html": htmlPage(
    pick("Result Page · With Diagnostics", "结果页 · 有详情"),
    `<main class="frame" data-dc-id="result-diagnosed" style="padding:36px 44px;max-width:1100px;margin:0 auto;background:#eef2ff">
      <div class="kicker" style="color:#4338ca" data-dc-id="kicker">${pick("CHECKOUT · DIAGNOSTIC DETAIL", "示例产品 · 结果详情")}</div>
      <h1 data-dc-id="title" style="font-size:30px;color:#1e1b4b">${pick("Core flow passed · 2 polish items left", "检查结论：主流程通过，细节需修正")}</h1>
      <section class="card" data-dc-id="findings" style="border-color:#c7d2fe">
        <div class="row" data-dc-id="finding-1"><span class="pill pill-green">${pick("Located", "已定位")}</span><span>${pick("Timeout recovery branch verified against v1.0 spec", "第 1 项缺少关键异常分支")}</span></div>
        <div class="row" data-dc-id="finding-2"><span class="pill pill-green">${pick("Located", "已定位")}</span><span>${pick("Latency metric formatter unified to ms", "第 2 项单位格式不统一")}</span></div>
      </section>
    </main>`,
  ),
  "login.html": htmlPage(
    pick("Sign-In · Error State", "登录 · 失败"),
    `<main class="frame" data-dc-id="login-error" style="padding:36px 44px;background:#fff7ed">
      <div class="kicker" style="color:#c2410c">${pick("AUTH · ERROR STATE", "认证 · 异常状态")}</div>
      <h1 data-dc-id="title" style="color:#7c2d12">${pick("Verification code expired", "登录失败：验证码已过期")}</h1>
      <div class="card" data-dc-id="hint" style="border-color:#fdba74">${pick("Request a fresh code or switch to password sign-in.", "请重新获取验证码，或使用密码登录。")}</div>
      <div style="margin-top:16px">
        <button class="btn" style="background:#ea580c" data-dc-id="retry" onclick="document.querySelector('[data-dc-id=hint]').textContent='${pick("New verification code sent", "已重新发送验证码")}'">${pick("Resend code", "重新获取")}</button>
      </div>
    </main>`,
  ),
  "hello-mobile.html": htmlPage(
    pick("Mobile Quick Capture", "Hello World 演示卡片"),
    `<main class="frame" data-dc-id="mobile-card" style="padding:22px 18px">
      <div class="kicker">${pick("MOBILE · 390PX", "移动端 · 390px")}</div>
      <h1>${pick("Quick Capture Card", "快速记录卡片")}</h1>
      <p class="sub">${pick("Single-column touch-friendly capture flow with 44px targets.", "验证手机端画布标注与最小交互演示。")}</p>
      <div class="card">
        <div class="row"><span>${pick("Tap to pin note", "点击置顶手记")}</span><span class="pill pill-green">44px</span></div>
        <div class="row"><span>${pick("Swipe status tabs", "滑动切换状态列")}</span><span class="pill">${pick("Smooth", "流畅")}</span></div>
      </div>
    </main>`,
  ),
};

const previewDesigns = [
  {
    key: "note-preview-1",
    slug: "result-page",
    title: pick("Checkout Result Page Redesign", "结果页改版"),
    description: pick("Restructure verdict summary and action button placement for rapid review", "结果页结论与操作按钮布局调整"),
    summary: pick("Displays diagnostic summary and next actions above the fold with explicit failure states.", "结果页展示分析结论与下一步操作，补齐异常状态提示。"),
    commit: "a1b2c3d4e5f6",
    createdAt: new Date(NOW - 30 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 30 * 60_000).toISOString(),
    archived: false,
    live: true,
    agentId: null,
    noteId: uuid(1),
    noteTitle: seed[0].title,
    poolId: "prj_web",
    poolName: pick("Web App", "Web 应用"),
    taskStatus: "todo",
    lifecycleState: "in_review",
    workingVersion: "v1.0",
    openDecisions: 2,
    commentCount: 2,
    reportCount: 1,
    stageTitles: [pick("01 Result Overview", "结果页总览"), pick("02 Diagnostic States", "异常状态")],
    artboardCount: 2,
    artboards: [pick("Result · Default", "结果页 · 默认"), pick("Result · Diagnostics", "结果页 · 有详情")],
    artboardRefs: [
      { id: "default", title: pick("Result · Default", "结果页 · 默认"), file: "default.html", width: 1120 },
      { id: "diagnosed", title: pick("Result · Diagnostics", "结果页 · 有详情"), file: "diagnosed.html", width: 1120 },
    ],
  },
  {
    key: "note-preview-2",
    slug: "login",
    title: pick("Unified Sign-In Error States", "统一登录失败提示"),
    description: pick("Consistent auth error copy and code-resend affordances", "登录失败提示文案与重试入口"),
    summary: pick("Unifies sign-in failure messaging with expired-code recovery and retry entry.", "统一登录失败提示文案，提供重试入口与验证码过期状态。"),
    commit: "d4e5f6a7b8c9",
    createdAt: new Date(NOW - 26 * 60 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 26 * 60 * 60_000).toISOString(),
    archived: true,
    noteId: "note-preview-2",
    noteTitle: pick("Unified Sign-In Error States", "统一登录失败提示"),
    poolId: "prj_checkout",
    poolName: pick("Checkout API", "管理平台"),
    taskStatus: "done",
    lifecycleState: "approved",
    activeBaseline: "v1.0",
    workingVersion: "v1.0",
    artboardCount: 1,
    artboards: [pick("Sign-In · Error", "登录 · 失败")],
    artboardRefs: [{ id: "login-error", title: pick("Sign-In · Error", "登录 · 失败"), file: "login.html", width: 960 }],
  },
  {
    key: "note-preview-3",
    slug: "flow",
    title: pick("Checkout Retry & Fallback Flow", "核心链路架构"),
    description: pick("End-to-end spatial flow from cart submit to flaky-network retry and circuit-breaker fallback", "输入、处理、校验到报告的全链路"),
    summary: pick("Maps request validation, flaky-network retry UX, state machine, and circuit-breaker fallback.", "梳理请求输入、核心处理与结果页状态机，约定超时降级策略。"),
    commit: "b2c3d4e5f6a7",
    createdAt: new Date(NOW - 2 * 60 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 2 * 60 * 60_000).toISOString(),
    archived: false,
    live: true,
    agentId: null,
    noteId: uuid(5),
    noteTitle: seed[4].title,
    poolId: "prj_web",
    poolName: pick("Web App", "Web 应用"),
    taskStatus: "doing",
    lifecycleState: "approved",
    activeBaseline: "v1.0",
    workingVersion: "v1.0",
    needsDevSync: true,
    reportCount: 2,
    stageTitles: [pick("01 Request Flow", "业务流程图"), pick("02 Retry UX", "重试体验"), pick("03 Fallback & Contract", "降级与数据模型")],
    artboardCount: 4,
    artboards: [
      pick("01 · Entry & Idempotency", "业务流程图"),
      pick("02 · Flaky Network Retry", "重试提示"),
      pick("03 · Circuit Breaker", "降级策略"),
      pick("04 · State Machine", "数据模型"),
    ],
    artboardRefs: [
      { id: "flow", title: pick("01 · Entry & Idempotency", "业务流程图"), file: "flow.html", width: 620, height: 420 },
      { id: "retry-banner", title: pick("02 · Flaky Network Retry", "重试提示"), file: "retry-banner.html", width: 620, height: 420 },
      { id: "fallback", title: pick("03 · Circuit Breaker", "降级策略"), file: "fallback.html", width: 620, height: 420 },
      { id: "model", title: pick("04 · State Machine", "数据模型"), file: "model.html", width: 620, height: 400 },
    ],
  },
  {
    key: "ws-preview-4",
    slug: "plugin-rework",
    title: pick("Cross-Platform Plugin Experience", "项目插件全端体验重构"),
    description: pick("Unified mobile and desktop interaction grammar for tasks and designs", "移动端与桌面端统一的交互体验"),
    summary: pick("Aligns desktop kanban, standalone filter bar, mobile review sheet, and session lifecycle.", "移动端与桌面端统一设计横条卡、任务详情与会话管理体验。"),
    commit: "c3d4e5f6a7b8",
    createdAt: new Date(NOW - 26 * 60 * 60_000).toISOString(),
    updatedAt: hours(2),
    archived: false,
    live: true,
    agentId: null,
    poolId: "prj_docs",
    poolName: pick("Design System", "设计文档"),
    lifecycleState: "delivered",
    activeBaseline: "v1.0",
    workingVersion: "v1.0",
    lastActor: "reconciler",
    delivery: {
      deliveredAt: hours(2),
      commit: "c3d4e5f6a7b8",
      branch: "feat/plugin-canvas-v023",
      taskId: uuid(7),
      summary: pick(
        "Shipped unified desktop workbench, 390px mobile reader, and de-nested share bundle; verified against baseline v1.0.",
        "已交付桌面三段式工作台、390px 移动沉浸阅读与去套娃离线分享，已对照基线 v1.0 完成核验。",
      ),
      actor: "reconciler",
    },
    reportCount: 0,
    stageTitles: [pick("Canvas Bar", "画布底栏"), pick("Review Pins", "批注输入"), pick("Card Layout", "卡片重排"), pick("Share Flow", "导出重构")],
    artboardCount: 4,
    artboards: [pick("Canvas Bar", "画布底栏"), pick("Review Pins", "批注输入"), pick("Card Layout", "卡片重排"), pick("Share Flow", "导出重构")],
    artboardRefs: [
      { id: "rework", title: pick("Canvas Bar", "画布底栏"), file: "default.html", width: 1120 },
      { id: "review-pins", title: pick("Review Pins", "批注输入"), file: "diagnosed.html", width: 1120 },
    ],
  },
  {
    key: "note-preview-5",
    slug: "motion",
    title: pick("Card Motion & Micro-Interaction Spec", "信息卡片动效权重梳理"),
    description: pick("Choreography timing for enter, flip, and completion feedback", "首屏、翻转与完成反馈的动效节奏"),
    summary: pick("Defines enter curves, elevation shifts, and reduced-motion fallbacks for status cards.", "梳理信息卡片首屏入场、翻转与完成反馈的动效节奏。"),
    commit: "d4e5f6a7b8c9",
    createdAt: new Date(NOW - 27 * 60 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 27 * 60 * 60_000).toISOString(),
    archived: false,
    live: true,
    agentId: null,
    noteId: "note-preview-5",
    noteTitle: pick("Card motion choreography", "动效出现位置与权重"),
    poolId: "prj_checkout",
    poolName: pick("Checkout API", "管理平台"),
    lifecycleState: "implementing",
    activeBaseline: "v1.0",
    workingVersion: "v1.1",
    lastActor: "reconciler",
    reportCount: 0,
    stageTitles: [pick("Hero Enter", "首屏入场"), pick("Card Flip", "卡片翻转"), pick("Done Feedback", "完成反馈")],
    artboardCount: 3,
    artboards: [pick("Hero Enter", "首屏入场"), pick("Card Flip", "卡片翻转"), pick("Done Feedback", "完成反馈")],
    artboardRefs: [{ id: "motion", title: pick("Hero Enter", "首屏入场"), file: "default.html", width: 1120 }],
  },
  {
    key: "ws-preview-6",
    slug: "hello",
    title: pick("Mobile Quick Capture Card", "Hello World 演示卡片"),
    description: pick("Single-screen mobile viewport verification", "单页演示"),
    summary: pick("Verifies 390px mobile canvas annotations and touch target geometry.", "验证手机端画布标注与最小交互演示。"),
    commit: "e5f6a7b8c9d0",
    createdAt: new Date(NOW - 2 * 1440 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 2 * 1440 * 60_000).toISOString(),
    archived: false,
    live: true,
    agentId: null,
    poolId: "prj_monitor",
    poolName: pick("Observability", "监控"),
    lifecycleState: "drafting",
    workingVersion: "v0.1",
    reportCount: 0,
    stageTitles: [pick("Mobile Card", "Hello World")],
    artboardCount: 1,
    artboards: [pick("Mobile Card", "Hello World")],
    artboardRefs: [{ id: "hello", title: pick("Mobile Card", "Hello World"), file: "hello-mobile.html", width: 390, height: 844 }],
  },
  {
    key: "ws-preview-7",
    slug: "export-panel",
    title: pick("Read-Only Share & Export Flow", "导出面板独立探索"),
    description: pick("Unassigned design exploration", "未归类设计稿"),
    summary: pick("Explores minimal LAN share links and offline static bundle exports.", "独立探索分享管理与导出面板的极简流程。"),
    commit: "f6a7b8c9d0e1",
    createdAt: new Date(NOW - 3 * 1440 * 60_000).toISOString(),
    updatedAt: new Date(NOW - 3 * 1440 * 60_000).toISOString(),
    archived: false,
    live: true,
    agentId: null,
    poolId: null,
    lifecycleState: "drafting",
    workingVersion: "v0.1",
    reportCount: 0,
    stageTitles: [pick("Share Flow", "导出流程")],
    artboardCount: 2,
    artboards: [pick("Share Flow", "导出流程"), pick("Link Preview", "分享结果")],
    artboardRefs: [
      { id: "export", title: pick("Share Flow", "导出流程"), file: "default.html", width: 1120 },
      { id: "share-result", title: pick("Link Preview", "分享结果"), file: "diagnosed.html", width: 1120 },
    ],
  },
];

// Stateful per-design canvas workflow & comments maps so interactive clicks in preview persist in session.
const canvasWorkflowState = new Map();
const canvasCommentsState = new Map();

function buildInitialWorkflow(target) {
  const slug = target?.slug ?? "result-page";
  if (slug === "result-page") {
    return {
      version: 1,
      state: target?.lifecycleState ?? "in_review",
      workingVersion: target?.workingVersion ?? "v1.0",
      activeBaseline: target?.activeBaseline ?? null,
      updatedAt: new Date(NOW - 25 * 60_000).toISOString(),
      decisions: [
        {
          id: "d-retry01",
          title: pick("Should retry reuse the same idempotency key?", "重试按钮是否默认复用原幂等键？"),
          context: pick("Reusing the key guarantees zero duplicate charges when an earlier response was lost on LTE.", "复用同一幂等键可保证弱网丢包场景下绝不重复扣款。"),
          stageId: "screens",
          artboardId: "default",
          blocking: true,
          options: [
            { id: "reuse-key", label: pick("Reuse original key", "复用原幂等键"), description: pick("Safest for checkout mutations.", "支付与下单变更最安全。"), recommended: true },
            { id: "fresh-key", label: pick("Mint new key on manual click", "手动点击时生成新键"), description: pick("Requires server dedup window.", "需要服务端短窗口去重。") },
          ],
          status: "open",
          chosenOptionId: null,
          createdAt: hours(3),
          resolvedAt: null,
        },
        {
          id: "d-banner02",
          title: pick("Dismiss retry banner automatically after reconnect?", "网络恢复后是否自动收起顶部重试提示？"),
          context: pick("Keeping the banner until retry succeeds avoids hiding an unsubmitted cart.", "保留提示直到用户重试成功，避免误以为订单已提交。"),
          stageId: "screens",
          artboardId: "default",
          blocking: false,
          options: [
            { id: "keep-until-retry", label: pick("Keep until user retries", "保留至重试成功"), recommended: true },
            { id: "auto-dismiss", label: pick("Auto-hide after 5s online", "恢复联网 5 秒后自动收起") },
          ],
          status: "open",
          chosenOptionId: null,
          createdAt: hours(2),
          resolvedAt: null,
        },
      ],
      baselines: [],
      pendingChanges: [],
    };
  }
  if (slug === "flow") {
    return {
      version: 1,
      state: target?.lifecycleState ?? "approved",
      workingVersion: "v1.0",
      activeBaseline: "v1.0",
      updatedAt: new Date(NOW - 90 * 60_000).toISOString(),
      decisions: [
        {
          id: "d-timeout01",
          title: pick("Client timeout threshold before showing retry banner", "触发弱网重试提示的超时阈值"),
          stageId: "flow",
          artboardId: "flow",
          blocking: true,
          options: [
            { id: "15s", label: pick("15 seconds", "15 秒"), recommended: true },
            { id: "30s", label: pick("30 seconds (Legacy)", "30 秒（旧默认）") },
          ],
          status: "resolved",
          chosenOptionId: "15s",
          resolutionNote: pick("Confirmed 15s threshold with mobile checkout team.", "与移动端结账组确认采用 15 秒阈值。"),
          createdAt: days(1),
          resolvedAt: hours(4),
        },
      ],
      baselines: [
        {
          version: "v1.0",
          commit: "b2c3d4e5f6a7",
          approvedAt: hours(3),
          note: pick("Baseline v1.0 approved for checkout-service & web-app implementation.", "v1.0 基线已确认，可进入 web-app 与 checkout-service 实现。"),
          changes: [
            { artboardId: "retry-banner", stageId: "retry", kind: "added", summary: pick("Added inline retry banner with cart preservation.", "新增保留购物车内容的顶部重试条。") },
            { artboardId: "fallback", stageId: "fallback", kind: "modified", summary: pick("Defined 3x retry circuit-breaker fallback.", "补充 3 次重试失败后的熔断降级方案。") },
          ],
          syncedAgentIds: [],
        },
      ],
      pendingChanges: [],
    };
  }
  if (slug === "plugin-rework") {
    return {
      version: 1,
      state: target?.lifecycleState ?? "delivered",
      workingVersion: "v1.0",
      activeBaseline: "v1.0",
      lastActor: "reconciler",
      userLockedState: false,
      updatedAt: hours(2),
      delivery: structuredClone(target?.delivery ?? {
        deliveredAt: hours(2),
        commit: "c3d4e5f6a7b8",
        branch: "feat/plugin-canvas-v023",
        taskId: uuid(7),
        summary: pick(
          "Shipped unified desktop workbench, 390px mobile reader, and de-nested share bundle; verified against baseline v1.0.",
          "已交付桌面三段式工作台、390px 移动沉浸阅读与去套娃离线分享，已对照基线 v1.0 完成核验。",
        ),
        actor: "reconciler",
      }),
      stateHistory: [
        {
          id: "aud-rework-01",
          from: "approved",
          to: "implementing",
          actor: "reconciler",
          reason: pick("Workspace coding activity detected across 9 canvas files.", "检测到关联工作区已有 9 个画布文件变更，自动推进为施工中。"),
          evidence: { filesChanged: 9, taskId: uuid(7) },
          at: hours(6),
        },
        {
          id: "aud-rework-02",
          from: "implementing",
          to: "delivered",
          actor: "reconciler",
          reason: pick("Linked task completed and verification passed; automatically marked delivered.", "关联任务已完成且验收通过，自动收敛为已落地。"),
          evidence: {
            commit: "c3d4e5f6a7b8",
            taskId: uuid(7),
            filesChanged: 9,
            quote: pick("All desktop workbench and 390px mobile reading acceptance checks passed.", "桌面工作台与 390px 移动端阅读验收条目全部通过。"),
          },
          at: hours(2),
          settledDecisionIds: ["d-mobilebar01"],
        },
      ],
      decisions: [
        {
          id: "d-mobilebar01",
          title: pick("Keep mobile reading controls in a single bottom thumb pill?", "手机端阅读控制是否收口为底部单手拇指胶囊？"),
          context: pick("A single floating pill preserves 88%+ vertical reading space at 390px while keeping zoom, paging, and comments within thumb reach.", "单条悬浮胶囊在 390px 屏下保留 88% 以上阅读面积，同时单手拇指可达缩放、翻页与批注。"),
          stageId: "screens",
          artboardId: "rework",
          blocking: false,
          options: [
            { id: "thumb-pill", label: pick("Single bottom thumb pill", "底部单手拇指胶囊"), description: pick("Keeps artboards unobstructed in immersive reading mode.", "沉浸阅读模式下不遮挡画板主体。"), recommended: true },
            { id: "two-row-bar", label: pick("Two-row top toolbar", "双行顶部工具栏"), description: pick("Always visible but consumes 96px vertical height.", "常驻可见但额外占用 96px 垂直高度。") },
          ],
          status: "converged",
          chosenOptionId: "thumb-pill",
          resolutionNote: pick("Auto-converged on delivery: adopted recommended single bottom thumb pill.", "随交付自动收敛：采纳推荐方案「底部单手拇指胶囊」。"),
          actor: "reconciler",
          evidence: {
            turnId: "turn-reconcile-023",
            commit: "c3d4e5f6a7b8",
            taskId: uuid(7),
            filesChanged: 9,
            quote: pick("Shipped single-row bottom thumb pill in mobile reader and verified at 390px.", "手机端阅读器已按推荐方案落地底部单手拇指胶囊，390px 实测通过。"),
            note: pick("Converged automatically when linked implementation shipped commit c3d4e5f.", "关联实现提交 c3d4e5f 交付后由状态对账器自动收敛。"),
          },
          createdAt: days(2),
          resolvedAt: hours(2),
        },
      ],
      baselines: [
        {
          version: "v1.0",
          commit: "c3d4e5f6a7b8",
          approvedAt: days(1),
          note: pick("Baseline v1.0 locked for desktop & mobile canvas rework.", "v1.0 基线已锁定，用于桌面与移动端画布体验重构。"),
          changes: [
            { artboardId: "rework", stageId: "screens", kind: "modified", summary: pick("Consolidated mobile reading bar into single bottom thumb pill.", "手机端阅读控制收口为底部单手拇指胶囊。") },
          ],
          syncedAgentIds: [],
        },
      ],
      pendingChanges: [],
    };
  }
  if (slug === "motion") {
    return {
      version: 1,
      state: target?.lifecycleState ?? "implementing",
      workingVersion: "v1.1",
      activeBaseline: "v1.0",
      lastActor: "reconciler",
      userLockedState: false,
      updatedAt: hours(1),
      stateHistory: [
        {
          id: "aud-motion-01",
          from: "approved",
          to: "implementing",
          actor: "reconciler",
          reason: pick("Coding started in linked workspace (4 motion token files changed).", "关联工作区已开始编码（4 个动效令牌文件变更），自动推进为施工中。"),
          evidence: { filesChanged: 4, commit: "d4e5f6a7b8c9" },
          at: hours(1),
        },
      ],
      decisions: [],
      baselines: [
        { version: "v1.0", commit: "d4e5f6a7b8c9", approvedAt: days(1), note: pick("Initial motion token spec", "首版动效令牌规范"), changes: [], syncedAgentIds: [] },
      ],
      pendingChanges: [
        { artboardId: "motion", stageId: "screens", kind: "modified", summary: pick("Shortened enter transition from 240ms to 160ms.", "首屏入场时长从 240ms 收紧至 160ms。") },
      ],
    };
  }
  return {
    version: 1,
    state: target?.lifecycleState ?? "drafting",
    workingVersion: target?.workingVersion ?? "v0.1",
    activeBaseline: target?.activeBaseline ?? null,
    updatedAt: new Date(NOW).toISOString(),
    decisions: [],
    baselines: target?.activeBaseline ? [{ version: target.activeBaseline, commit: target.commit || "c3d4e5f6a7b8", approvedAt: days(1), changes: [], syncedAgentIds: [] }] : [],
    pendingChanges: [],
  };
}

function getWorkflowFor(target) {
  const key = `${target?.key ?? "default"}:${target?.slug ?? "result-page"}`;
  if (!canvasWorkflowState.has(key)) canvasWorkflowState.set(key, buildInitialWorkflow(target));
  return canvasWorkflowState.get(key);
}

function getCommentsFor(target, live) {
  const key = `${target?.key ?? "default"}:${target?.slug ?? "result-page"}`;
  if (!canvasCommentsState.has(key)) {
    const initial = live && (target?.slug === "result-page" || target?.slug === "flow")
      ? [{
          id: "c-prev0001",
          number: 1,
          body: pick(
            "Keep the retry button right-aligned inside the banner so thumb reach stays consistent on 390px screens.",
            "仓库下拉这里要显示默认来自需求池，不要让用户以为只能选一个。",
          ),
          status: "pending",
          createdAt: NOW - 15 * 60_000,
          anchor: {
            artboardId: target?.slug === "flow" ? "retry-banner" : "default",
            dcId: target?.slug === "flow" ? "retry-btn" : "kicker",
            path: "body > main:nth-of-type(1) > div:nth-of-type(1)",
            tag: "div",
            text: pick("CHECKOUT · RESULT PAGE", "示例产品 · 结果页"),
            html: `<div class="kicker" data-dc-id="kicker">${pick("CHECKOUT · RESULT PAGE", "示例产品 · 结果页")}</div>`,
            rect: { x: 56, y: 48, width: 180, height: 22 },
          },
        }]
      : [];
    canvasCommentsState.set(key, initial);
  }
  return canvasCommentsState.get(key);
}

const previewReportsById = {
  "r-arch-review": {
    meta: {
      id: "r-arch-review",
      title: pick("Checkout Retry Architecture Review", "核心链路重试架构评审报告"),
      kind: "review",
      format: "markdown",
      file: "reports/arch-review.md",
      summary: pick("Validates idempotency key TTL, 15s timeout budget, and zero duplicate charges under packet loss.", "验证幂等键有效期、15 秒超时预算及丢包场景下防重复扣款设计。"),
      baselineVersion: "v1.0",
      stageId: "flow",
      createdBy: "agent",
      createdAt: hours(3),
      updatedAt: hours(2),
    },
    markdown: isEn
      ? "# Checkout Retry Architecture Review\n\n## Summary\n- **Idempotency key** scopes to `(cartId, cartRevision)` with a 15-minute Redis TTL.\n- **Timeout budget** drops from 30s to 15s on mobile networks, surfacing the inline retry banner immediately.\n- **Circuit breaker** shifts to async draft queue after 3 consecutive upstream 5xx responses.\n\n## Verdict\nApproved for implementation against baseline `v1.0`."
      : "# 核心链路重试架构评审报告\n\n## 核心结论\n- **幂等键**按 `(cartId, cartRevision)` 生成，Redis TTL 为 15 分钟。\n- **超时预算**由 30 秒调整为 15 秒，弱网下更快展示顶部内联重试条。\n- **熔断降级**在连续 3 次上游 5xx 后切入异步草稿补偿队列。\n\n## 结论\n已通过评审，可按基线 `v1.0` 进入工程实现。",
  },
  "r-verify-v1": {
    meta: {
      id: "r-verify-v1",
      title: pick("v1.0 Acceptance Checklist", "v1.0 验收对照清单"),
      kind: "verify",
      format: "compare",
      file: "reports/verify-v1.json",
      summary: pick("All 3 acceptance criteria verified against the v1.0 flow baseline.", "3 项核心验收条目均已对照 v1.0 基线完成核验。"),
      baselineVersion: "v1.0",
      stageId: "retry",
      createdBy: "agent",
      createdAt: hours(1),
      updatedAt: minutes(45),
    },
    compare: {
      baselineVersion: "v1.0",
      verdict: "pass",
      summary: pick("Retry banner preserves cart items and reuses the idempotency key across repeated taps.", "弱网重试保留购物车且多次点击复用同一幂等键。"),
      pairs: [],
      checklist: [
        { id: "chk-1", label: pick("Cart items remain intact after timeout", "超时后购物车内容完整保留"), checked: true, evidence: pick("Verified in mobile LTE throttling test", "已在弱网模拟测试验证") },
        { id: "chk-2", label: pick("Banner distinguishes timeout vs offline", "提示条区分请求超时与无网络"), checked: true, evidence: pick("Separate copy rendered for navigator.onLine=false", "断网态展示独立提示文案") },
        { id: "chk-3", label: pick("Rapid taps send only one checkout request", "快速连点只发起一次提交"), checked: true, evidence: pick("In-flight lock + X-Idempotency-Key verified", "已验证防重锁与幂等键") },
      ],
    },
  },
  "r-ux-audit": {
    meta: {
      id: "r-ux-audit",
      title: pick("Result Page Contrast & Touch Audit", "结果页对比度与触控审查"),
      kind: "review",
      format: "markdown",
      file: "reports/ux-audit.md",
      summary: pick("0 contrast findings; all primary CTAs meet >= 44px touch target requirement.", "0 处对比度问题；全部主操作按钮满足 >= 44px 触控高度。"),
      baselineVersion: null,
      stageId: "screens",
      createdBy: "agent",
      createdAt: hours(1),
      updatedAt: minutes(35),
    },
    markdown: isEn
      ? "# Result Page UX Audit\n\n- Contrast ratio: **>= 7.1:1** for primary headings, **>= 4.6:1** for secondary copy.\n- Touch targets: Primary retry button height is `44px` on mobile.\n- Zero horizontal overflow at `390px` viewport width."
      : "# 结果页交互与视觉审查\n\n- 对比度：主标题 `>= 7.1:1`，次要说明文案 `>= 4.6:1`。\n- 触控尺寸：移动端主操作按钮高度均 `>= 44px`。\n- `390px` 窄屏下 0 横向溢出。",
  },
};

function reportsForDesign(slug) {
  if (slug === "flow") return [previewReportsById["r-arch-review"].meta, previewReportsById["r-verify-v1"].meta];
  if (slug === "result-page") return [previewReportsById["r-ux-audit"].meta];
  return [];
}

function buildManifestFor(target, live) {
  const slug = target?.slug ?? "result-page";
  if (slug === "flow") {
    return {
      version: 1,
      title: target.title,
      kind: "prototype",
      archetype: "diagram",
      description: target.description,
      overview: {
        goal: pick(
          "Eliminate cart loss and duplicate charges during flaky mobile checkout while protecting checkout-service under upstream spikes.",
          "消除手机弱网结账丢单与重复扣款风险，并在上游抖动时保护 checkout-service 连接池。",
        ),
        audience: pick("Mobile shoppers, web-app engineers, and checkout SREs", "移动端用户、Web 前端与结账后端工程师"),
        inScope: [
          pick("Deterministic client idempotency key per cart revision", "按购物车修订号生成客户端幂等键"),
          pick("15s adaptive timeout + inline manual retry banner", "15 秒自适应超时与顶部内联重试条"),
          pick("3x failure circuit-breaker fallback to async draft queue", "3 次失败后熔断降级至异步草稿队列"),
        ],
        outOfScope: [
          pick("Payment gateway protocol replacement", "更换底层支付网关协议"),
          pick("Offline multi-device cart sync", "多设备离线购物车实时同步"),
        ],
      },
      stages: [
        { id: "flow", title: pick("01 Request Flow", "01 业务流程图"), kind: "flow", summary: pick("Entry validation & idempotency budget", "入口校验与幂等预算"), order: 0 },
        { id: "retry", title: pick("02 Retry Experience", "02 弱网重试体验"), kind: "screens", summary: pick("Inline retry banner & preserved cart state", "顶部重试条与购物车保留"), order: 1 },
        { id: "fallback", title: pick("03 Fallback & Contract", "03 降级与数据模型"), kind: "structure", summary: pick("Circuit breaker & deterministic state machine", "熔断降级与状态机契约"), order: 2 },
      ],
      artboards: [
        { id: "flow", title: pick("01 · Entry & Idempotency", "01 · 请求入口与幂等保护"), file: "flow.html", width: 620, height: 420, stageId: "flow", layout: "diagram", viewport: "both", x: 40, y: 40 },
        { id: "retry-banner", title: pick("02 · Flaky Network Retry", "02 · 弱网重试顶部提示"), file: "retry-banner.html", width: 620, height: 420, stageId: "retry", layout: "fixed", viewport: "both", x: 920, y: 40 },
        { id: "fallback", title: pick("03 · Circuit Breaker", "03 · 熔断与降级策略"), file: "fallback.html", width: 620, height: 420, stageId: "fallback", layout: "diagram", viewport: "desktop", x: 1800, y: 40 },
        { id: "model", title: pick("04 · State Machine", "04 · 状态机与数据契约"), file: "model.html", width: 620, height: 400, stageId: "fallback", layout: "flow", viewport: "both", x: 920, y: 740 },
      ],
      connections: [
        { id: "conn-timeout", from: "flow", to: "retry-banner", label: pick("Timeout > 15s", "超时 > 15s"), style: "emphasis", color: "accent", fromPort: "right", toPort: "left" },
        { id: "conn-breaker", from: "retry-banner", to: "fallback", label: pick("3x Retry Failed", "3 次重试失败"), style: "dashed", color: "danger", fromPort: "right", toPort: "left" },
        { id: "conn-contract", from: "retry-banner", to: "model", label: pick("Idempotency Key", "幂等键校验"), style: "solid", color: "default", fromPort: "bottom", toPort: "top" },
        { id: "conn-recover", from: "model", to: "fallback", label: pick("Degraded Recovery", "降级恢复"), style: "solid", color: "success", fromPort: "right", toPort: "bottom" },
      ],
      storyOrder: ["flow", "retry-banner", "model", "fallback"],
    };
  }
  if (slug === "result-page") {
    return {
      version: 1,
      title: target.title,
      kind: "prototype",
      archetype: "ui",
      description: target.description,
      overview: {
        goal: pick("Surface diagnostic conclusions and primary actions immediately without scrolling.", "将诊断结论与下一步主操作提至首屏，减少定位成本。"),
        audience: pick("End users & support engineers", "终端用户与值班支持工程师"),
        inScope: [pick("Summary verdict banner", "首屏诊断结论卡"), pick("Drill-down detail view", "逐项定位详情页")],
      },
      stages: [
        { id: "screens", title: pick("01 Result Screens", "01 页面设计"), kind: "screens", order: 0 },
      ],
      artboards: [
        { id: "default", title: pick("Result · Default", "结果页 · 默认"), file: "default.html", width: 960, height: 520, stageId: "screens", layout: "flow", viewport: "desktop", x: 40, y: 40 },
        { id: "diagnosed", title: pick("Result · Diagnostics", "结果页 · 有详情"), file: "diagnosed.html", width: 960, height: 520, stageId: "screens", layout: "flow", viewport: "desktop", x: 1100, y: 40 },
      ],
      connections: [
        { id: "conn-inspect", from: "default", to: "diagnosed", label: pick("Inspect findings", "进入逐项检查"), style: "emphasis", color: "accent", fromPort: "right", toPort: "left" },
      ],
      storyOrder: ["default", "diagnosed"],
    };
  }
  const refs = target?.artboardRefs?.length
    ? target.artboardRefs
    : [{ id: "default", title: target?.title ?? pick("Design Preview", "设计稿"), file: "default.html", width: 1120 }];
  return {
    version: 1,
    title: target?.title ?? pick("Design Preview", "设计稿"),
    kind: "prototype",
    ...(target?.description ? { description: target.description } : {}),
    stages: [{ id: "screens", title: pick("01 Screens", "01 页面设计"), kind: "screens", order: 0 }],
    artboards: refs.map((ref, idx) => ({
      id: ref.id,
      title: ref.title,
      file: ref.file,
      width: ref.width ?? 1120,
      ...(ref.height ? { height: ref.height } : {}),
      stageId: "screens",
      x: 40 + idx * ((ref.width ?? 1120) + 90),
      y: 40,
    })),
  };
}

// ── Revision snapshots & historical artboard diff helpers (for baseline/revision compare in preview) ────
const previewRevisionsBySlug = {
  flow: [
    {
      id: "r-20260922-01",
      createdAt: days(1),
      commit: "99a0b1c2d3e4",
      trigger: "review",
      commentNumbers: [1],
      summary: pick("Before tightening timeout budget from 30s to 15s", "超时预算由 30 秒收紧至 15 秒前的初稿快照"),
    },
  ],
  "plugin-rework": [
    {
      id: "r-20260922-02",
      createdAt: days(1),
      commit: "88b1c2d3e4f5",
      trigger: "resolve",
      commentNumbers: [1],
      summary: pick("Before consolidating mobile reading controls into a single bottom thumb pill", "收口手机端阅读控制为底部单手拇指胶囊前的修订快照"),
    },
  ],
  motion: [
    {
      id: "r-20260922-03",
      createdAt: days(1),
      commit: "77c2d3e4f5a6",
      trigger: "review",
      commentNumbers: [],
      summary: pick("Initial 240ms enter curve before tightening to 160ms", "入场时长由 240ms 收紧至 160ms 前的基线快照"),
    },
  ],
};

function buildHistoricalArtboardHtml(html, artboard, versionLabel) {
  let variant = html;
  if (artboard.file === "flow.html") {
    variant = variant
      .replace(/Budget 15s/g, "Budget 30s")
      .replace(/超时预算 15s/g, "超时预算 30s")
      .replace(/at 15s instead of hanging for 30s/g, "at legacy 30s timeout threshold")
      .replace(/弱网 15 秒触发可重试提示，避免死等 30 秒超时。/g, "弱网沿用旧 30 秒超时阈值后再提示重试。");
  } else if (artboard.file === "retry-banner.html") {
    variant = variant
      .replace(/Inline Retry Banner \(Zero Cart Loss\)/g, "Legacy Toast Timeout Warning (v1.0 Draft)")
      .replace(/顶部内联重试条（零丢单）/g, "旧版顶部超时提示（基线快照）");
  } else if (artboard.file === "default.html") {
    variant = variant
      .replace(/Diagnostics complete: 3 items need attention/g, "Diagnostics complete: 4 items queued (baseline)")
      .replace(/已完成检查，共发现 3 处待处理项/g, "已完成检查，共发现 4 处待处理项（历史快照）");
  }
  const badgeText = isEn ? `Historical Snapshot · ${versionLabel}` : `历史快照 · ${versionLabel}`;
  const banner = `<div style="padding:7px 14px;background:#fef3c7;color:#92400e;border-bottom:1px solid #fcd34d;font:600 11.5px/1.4 -apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:space-between"><span>${badgeText}</span><span>${artboard.title}</span></div>`;
  return variant.replace("<body>", `<body>${banner}`);
}

// ── Live workspace state subscription bridge (no-op empty subscription + in-memory push) ────────────────
let workspaceStateVersion = 1;
const workspaceStateListeners = new Set();

function emitWorkspaceState(workspaceId = "*", reason = "reconciled") {
  workspaceStateVersion += 1;
  const event = {
    version: workspaceStateVersion,
    workspaceId,
    reason,
    at: new Date().toISOString(),
  };
  for (const listener of [...workspaceStateListeners]) {
    if (listener.workspaceId === "*" || workspaceId === "*" || listener.workspaceId === workspaceId) {
      try { listener.onEvent(event); } catch { /* ignore preview listener errors */ }
    }
  }
  globalThis.__emitPreviewSubscription?.("project-notes.watch-workspace-state", event);
  return event;
}

/** In-memory subscription stand-in supporting `watchWorkspaceStateSub` (`project-notes.watch-workspace-state`). */
export function subscribe(contractOrName, input, onEvent) {
  const name = typeof contractOrName === "string" ? contractOrName : contractOrName?.name ?? "";
  if (name !== "project-notes.watch-workspace-state" || typeof onEvent !== "function") {
    return () => {};
  }
  const entry = { workspaceId: input?.workspaceId ?? "*", onEvent };
  workspaceStateListeners.add(entry);
  return () => workspaceStateListeners.delete(entry);
}

// ── Read-only LAN share / export fixtures ───────────────────────────────────────────────────────────────
const previewExports = [
  {
    id: "exp-preview-1",
    url: "http://192.168.1.20:18788/s/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
    dir: "/tmp/export",
    title: pick("Checkout Retry & Fallback Flow", "核心链路架构"),
    scope: "design",
    designKey: "note-preview-3",
    designSlug: "flow",
    createdAt: new Date(NOW - 12 * 60_000).toISOString(),
    snapshotAt: new Date(NOW - 12 * 60_000).toISOString(),
    shareId: "a".repeat(32),
    host: "192.168.1.20",
    port: 18788,
    status: "serving",
  },
  {
    id: "exp-preview-2",
    url: "http://192.168.1.20:18788/s/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/",
    dir: "/tmp/export",
    title: pick("Previous Board Snapshot", "旧导出记录"),
    scope: "board",
    createdAt: new Date(NOW - 2 * 1440 * 60_000).toISOString(),
    snapshotAt: new Date(NOW - 2 * 1440 * 60_000).toISOString(),
    shareId: "b".repeat(32),
    host: "192.168.1.20",
    port: 18788,
    status: "stopped",
  },
];
let exportSequence = 2;
const previewHostCandidates = [
  { address: "192.168.1.20", kind: "lan", label: pick("LAN en0", "局域网 en0") },
  { address: "100.64.0.10", kind: "virtual", label: pick("Virtual utun4", "虚拟网卡 utun4") },
  { address: "127.0.0.1", kind: "local", label: pick("Localhost", "本机") },
];
let previewShareConfig = { mode: "lan" };

function resolveTargetDesign(input) {
  const wsId = typeof input?.workspaceId === "string" ? input.workspaceId : "";
  const live = wsId.startsWith("pn:key:");
  const workspaceKey = live ? wsId.slice(7) : wsId.startsWith("pn:snap:") ? wsId.slice(8) : null;
  const target = previewDesigns.find(design => (workspaceKey ? design.key === workspaceKey : true) && design.slug === input?.slug)
    ?? previewDesigns.find(design => design.slug === input?.slug)
    ?? previewDesigns[0];
  return { live, workspaceKey, target };
}

export async function call(method, input) {
  globalThis.__notesCalls.push({ method, input: structuredClone(input) });
  await wait(scenario === "slow" && method === "project-notes.dashboard" ? 3_600_000 : scenario === "slow-write" && method === "project-notes.write" ? 1_500 : 60);

  switch (method) {
    case "project-notes.projects":
      return { projects: structuredClone(projects) };

    case "project-notes.prompt.environment":
      return {
        languages: input.projectId === "__inbox__" ? [] : ["TypeScript"],
        testCommands: input.projectId === "__inbox__" ? [] : ["npm run test"],
        notices: [],
      };

    case "project-notes.media.read":
      return { images: input.refs.map(ref => ({ ref, dataUrl: PREVIEW_IMAGE, width: 320, height: 180 })) };

    case "project-notes.media.upload":
    case "project-notes.media.upload-path":
      return { ref: "media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png" };

    case "project-notes.file.read":
      return {
        kind: "text",
        name: input.path.split("/").at(-1),
        path: input.path,
        size: 412,
        mime: "text/markdown",
        text: isEn
          ? "# Flaky Network Retry Checklist\n\n- [x] Cart items stay intact after offline timeout\n- [x] Top retry banner is dismissible\n- [ ] Banner clears once retry succeeds\n- [ ] Rapid repeated taps submit only once\n"
          : "# 弱网重试验收清单\n\n- [x] 断网后提交，购物车内容仍在\n- [x] 顶部提示可关闭\n- [ ] 重试成功后不再提示\n- [ ] 连续快速点按只提交一次\n",
        truncated: false,
      };

    case "project-notes.analyze": {
      if (scenario === "ai") {
        return { suggestion: { title: pick("AI-refined task title", "AI 整理的标题"), workType: "bug", priority: "high", tags: ["AI"], poolId: null }, source: "ai" };
      }
      return { suggestion: inferFields({ body: input.body, title: input.title, kind: input.kind, pools: input.pools, knownTags: input.knownTags }), source: "local" };
    }

    case "project-notes.taxonomy.read":
      return structuredClone(taxonomy);

    case "project-notes.taxonomy.write": {
      const next = structuredClone(taxonomy);
      const op = input.operation;
      if (op.type === "pool.create") next.pools.push({ id: `pool:${nextUuid()}`, name: op.name, color: op.color ?? "blue", order: next.pools.length, createdAt: new Date(NOW).toISOString(), repoIds: [] });
      if (op.type === "pool.update") {
        const pool = next.pools.find(value => value.id === op.id);
        if (pool && op.name) pool.name = op.name;
        if (pool && op.repoIds) pool.repoIds = op.repoIds;
      }
      if (op.type === "pool.delete") next.pools = next.pools.filter(value => value.id !== op.id);
      if (op.type === "filter.create") next.filters.push({ ...op.filter, id: `filter:${nextUuid()}` });
      if (op.type === "filter.update") next.filters = next.filters.map(value => (value.id === op.id ? { ...op.filter, id: op.id } : value));
      if (op.type === "filter.move") {
        const index = next.filters.findIndex(value => value.id === op.id);
        const [moved] = next.filters.splice(index, 1);
        next.filters.splice(Math.min(next.filters.length, Math.max(0, index + op.delta)), 0, moved);
      }
      if (op.type === "filter.delete") next.filters = next.filters.filter(value => value.id !== op.id);
      next.revision = taxonomy.revision + 1;
      Object.assign(taxonomy, next);
      return structuredClone(next);
    }

    case "project-notes.history":
      return {
        versions: structuredClone(histories.get(input.itemId) ?? []),
        missing: false,
        missingCount: 0,
        itemRevision: board(input.projectId).items.find(item => item.id === input.itemId)?.revision ?? 1,
      };

    case "project-notes.dashboard": {
      dashboardCount++;
      if (scenario === "error") throw new Error(pick("Connection to host timed out. Check network and retry.", "连接主机超时，请检查网络后重试。"));
      if (scenario === "stale" && dashboardCount > 1) throw new Error(pick("Network disconnected", "网络已断开"));
      const revision = `rev-${revisionCounter}`;
      if (input.revision === revision && !input.refreshProjectIds?.length) return { unchanged: true, revision };
      return {
        ...(input.revision ? { mode: "delta", baseRevision: input.revision } : { mode: "full" }),
        revision,
        projects,
        boards: [...boards.values()].map(snapshot),
      };
    }

    case "project-notes.write": {
      if (scenario === "write-error") throw new Error(pick("This note was updated on another device. Your draft is preserved—refresh and retry.", "这条记录已在另一台设备更新。你的草稿仍保留，请刷新记录后重新编辑。"));
      const target = board(input.projectId);
      const operation = input.operation;
      const hash = JSON.stringify(operation);
      const receipt = receipts.get(input.requestId);
      if (receipt) {
        if (receipt.hash !== hash) throw new Error(pick("Request ID was already used for another write. Refresh and try again.", "请求标识已用于另一项修改，请刷新后重试。"));
        return { board: snapshot(target), itemId: receipt.itemId, replayed: true };
      }
      const now = new Date().toISOString();
      let itemId;
      if (operation.type === "create") {
        itemId = crypto.randomUUID();
        target.items.unshift({ ...operation.fields, id: itemId, projectId: input.projectId, revision: 1, createdAt: now, updatedAt: now, deletedAt: null });
      } else if (operation.type === "emptyTrash") {
        if (target.revision !== operation.expectedRevision) throw new Error(pick("Trash changed on another device. Refresh and confirm again.", "回收站已在另一台设备更新，请刷新后重新确认。"));
        for (const item of target.items.filter(item => item.deletedAt)) histories.delete(item.id);
        target.items = target.items.filter(item => !item.deletedAt);
        itemId = "";
      } else {
        itemId = operation.id;
        const index = target.items.findIndex(item => item.id === operation.id);
        if (index < 0) throw new Error(pick("This note no longer exists. Please refresh.", "这条记录已不存在，请刷新。"));
        const existing = target.items[index];
        if (existing.revision !== operation.expectedRevision) throw new Error(pick("This note was updated on another device. Your draft is preserved—refresh and retry.", "这条记录已在另一台设备更新。你的草稿仍保留，请刷新记录后重新编辑。"));
        if (operation.type !== "restore" && operation.type !== "purge" && existing.deletedAt) throw new Error(pick("This note is in Trash. Restore it first.", "这条记录已在回收站，请先恢复。"));
        if (operation.type === "restore" && !existing.deletedAt) throw new Error(pick("This note is already restored. Please refresh.", "这条记录已经恢复，请刷新。"));
        if (operation.type === "purge") {
          if (!existing.deletedAt) throw new Error(pick("Move this note to Trash before purging.", "请先把这条记录移入回收站。"));
          target.items.splice(index, 1);
          histories.delete(existing.id);
        } else {
          const history = histories.get(existing.id) ?? [];
          const restored = operation.type === "restoreVersion" ? history.find(version => version.revision === operation.revision) : null;
          if (operation.type === "restoreVersion" && !restored) throw new Error(pick("This snapshot no longer exists. Please refresh.", "这个修改快照已不存在，请刷新。"));
          const changes = operation.type === "update"
            ? operation.fields
            : operation.type === "repairHistory"
              ? {}
              : restored
                ? { kind: restored.kind, title: restored.title, body: restored.body, status: restored.status, priority: restored.priority, pinned: restored.pinned }
                : { deletedAt: operation.type === "delete" ? now : null };
          if (changes.status !== undefined) changes.completedAt = changes.status === "done" ? existing.completedAt ?? now : null;
          if (["title", "body", "kind"].some(key => key in changes && changes[key] !== existing[key])) {
            history.push({ kind: existing.kind, title: existing.title, body: existing.body, status: existing.status, priority: existing.priority, pinned: existing.pinned, revision: existing.revision, updatedAt: existing.updatedAt, deletedAt: existing.deletedAt });
            histories.set(existing.id, history.slice(-10));
          }
          target.items[index] = { ...existing, ...changes, historyCount: histories.get(existing.id)?.length ?? 0, revision: existing.revision + 1, updatedAt: now };
        }
      }
      target.revision++;
      revisionCounter++;
      receipts.set(input.requestId, { hash, itemId });
      emitWorkspaceState("*", "board");
      return { board: snapshot(target), itemId, replayed: false };
    }

    case "project-notes.space.checklist-read":
      return structuredClone(getOrCreateChecklist(input.workspaceId));

    case "project-notes.space.checklist-mutate": {
      const file = getOrCreateChecklist(input.workspaceId);
      if (input.expectedRevision !== undefined && file.revision !== input.expectedRevision) {
        throw new Error(pick("Checklist changed elsewhere. Refresh and retry.", "清单已在别处更新，请刷新后重试。"));
      }
      const now = new Date().toISOString();
      const op = input.op;
      let promotedTaskId = null;
      let promotedProjectId = null;

      if (op.type === "add") {
        const text = op.text.trim();
        if (!text) throw new Error(pick("Checklist text cannot be empty.", "清单内容不能为空。"));
        const source = op.source ?? "user";
        file.items.push({
          id: `chk-${++checklistSeq}`,
          text: text.slice(0, 300),
          done: false,
          locked: source === "user",
          source,
          kind: op.kind ?? "item",
          promotedTaskId: null,
          createdAt: now,
          updatedAt: now,
          lastTurnId: null,
        });
        if (file.items.length > 60) file.items = file.items.slice(-60);
      } else if (op.type === "toggle") {
        const item = file.items.find(entry => entry.id === op.id);
        if (!item) throw new Error(pick("Checklist item not found.", "找不到这条清单项。"));
        item.done = op.done !== undefined ? Boolean(op.done) : !item.done;
        item.locked = true;
        item.updatedAt = now;
      } else if (op.type === "edit") {
        const item = file.items.find(entry => entry.id === op.id);
        if (!item) throw new Error(pick("Checklist item not found.", "找不到这条清单项。"));
        item.text = op.text.trim().slice(0, 300);
        item.locked = true;
        item.updatedAt = now;
      } else if (op.type === "remove" || op.type === "dismiss") {
        file.items = file.items.filter(entry => entry.id !== op.id);
      } else if (op.type === "accept") {
        const item = file.items.find(entry => entry.id === op.id);
        if (!item) throw new Error(pick("Checklist item not found.", "找不到这条清单项。"));
        item.kind = "item";
        item.locked = true;
        item.updatedAt = now;
      } else if (op.type === "promote_task") {
        const item = file.items.find(entry => entry.id === op.id);
        if (!item) throw new Error(pick("Checklist item not found.", "找不到这条清单项。"));
        const targetPoolId = op.poolId ?? resolveSpacePoolId(input.workspaceId, "__inbox__") ?? "__inbox__";
        const pool = taxonomy.pools.find(entry => entry.id === targetPoolId);
        const targetProjectId = projects.some(project => project.id === targetPoolId) ? targetPoolId : "__inbox__";
        if (item.promotedTaskId) {
          promotedTaskId = item.promotedTaskId;
          promotedProjectId = targetProjectId;
        } else {
          const targetBoard = board(targetProjectId);
          const createdId = crypto.randomUUID();
          targetBoard.items.unshift({
            id: createdId,
            projectId: targetProjectId,
            revision: 1,
            kind: "task",
            title: item.text.slice(0, 160),
            body: item.text,
            status: "todo",
            priority: "normal",
            pinned: false,
            poolId: targetPoolId,
            repoId: pool?.repoIds?.[0] ?? null,
            workType: "requirement",
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            completedAt: null,
            origin: "user",
            lastActor: "user",
          });
          targetBoard.revision += 1;
          revisionCounter += 1;
          item.promotedTaskId = createdId;
          item.kind = "item";
          item.locked = true;
          item.updatedAt = now;
          promotedTaskId = createdId;
          promotedProjectId = targetProjectId;
          emitWorkspaceState(input.workspaceId, "board");
        }
      } else if (op.type === "clear_done") {
        file.items = file.items.filter(entry => !(entry.done && entry.kind !== "suggested"));
      }

      file.revision += 1;
      file.updatedAt = now;
      const stats = computeChecklistStatsLocal(file);
      emitWorkspaceState(input.workspaceId, "checklist");
      return {
        file: structuredClone(file),
        stats,
        ...(promotedTaskId ? { promotedTaskId, promotedProjectId } : {}),
      };
    }

    case "project-notes.space.set-project": {
      const poolId = input.poolId ?? null;
      spacePoolOverrides.set(input.workspaceId, poolId);
      const panelSpace = previewSpaces.find(space => space.entry.workspaceId === input.workspaceId);
      if (panelSpace) panelSpace.entry.poolId = poolId;
      let migratedTasks = 0;
      if (input.migrateSpaceTasks && panelSpace) {
        const linkedIds = new Set((panelSpace.tasks ?? []).map(entry => entry.itemId));
        for (const candidate of boards.values()) {
          for (const item of candidate.items) {
            if (item.deletedAt === null && item.kind === "task" && linkedIds.has(item.id) && (item.poolId ?? null) !== poolId) {
              item.poolId = poolId;
              item.revision += 1;
              item.updatedAt = new Date().toISOString();
              migratedTasks += 1;
            }
          }
        }
        if (migratedTasks > 0) revisionCounter += 1;
      }
      emitWorkspaceState(input.workspaceId, "link");
      return { ok: true, workspaceId: input.workspaceId, poolId, migratedTasks };
    }

    case "project-notes.space.resolve-project-action": {
      const now = new Date().toISOString();
      const op = input.operation;
      const panelSpace = previewSpaces.find(space => space.entry.workspaceId === input.workspaceId);
      const currentPoolId = resolveSpacePoolId(input.workspaceId, panelSpace?.entry.poolId ?? null);
      if (op === "dismiss") {
        const currentPool = currentPoolId ? taxonomy.pools.find(pool => pool.id === currentPoolId) : null;
        return {
          ok: true,
          workspaceId: input.workspaceId,
          poolId: currentPoolId,
          poolName: currentPool?.name ?? null,
          createdPool: false,
          migratedTasks: 0,
        };
      }
      let nextPoolId = null;
      let nextPoolName = null;
      let createdPool = false;
      if (op === "undo") {
        nextPoolId = input.previousPoolId ?? null;
        nextPoolName = nextPoolId ? (taxonomy.pools.find(pool => pool.id === nextPoolId)?.name ?? null) : null;
      } else {
        const requestedId = input.targetPoolId ?? null;
        const existingPool = requestedId
          ? taxonomy.pools.find(pool => pool.id === requestedId)
          : input.targetPoolName
            ? taxonomy.pools.find(pool => pool.name.toLowerCase() === input.targetPoolName.trim().toLowerCase())
            : null;
        if (existingPool) {
          nextPoolId = existingPool.id;
          nextPoolName = existingPool.name;
          if (input.repoId && !(existingPool.repoIds ?? []).includes(input.repoId)) {
            existingPool.repoIds = [...(existingPool.repoIds ?? []), input.repoId];
            taxonomy.revision += 1;
          }
        } else if (input.targetPoolName?.trim()) {
          const created = {
            id: `pool:${nextUuid()}`,
            name: input.targetPoolName.trim().slice(0, 60),
            color: "blue",
            order: taxonomy.pools.length,
            createdAt: now,
            repoIds: input.repoId ? [input.repoId] : [],
          };
          taxonomy.pools.push(created);
          taxonomy.revision += 1;
          nextPoolId = created.id;
          nextPoolName = created.name;
          createdPool = true;
        } else {
          nextPoolId = requestedId;
          nextPoolName = null;
        }
      }

      spacePoolOverrides.set(input.workspaceId, nextPoolId);
      if (panelSpace) panelSpace.entry.poolId = nextPoolId;

      let migratedTasks = 0;
      if (input.migrateSpaceTasks !== false && panelSpace) {
        const linkedIds = new Set((panelSpace.tasks ?? []).map(entry => entry.itemId));
        for (const candidate of boards.values()) {
          for (const item of candidate.items) {
            if (item.deletedAt === null && item.kind === "task" && (linkedIds.has(item.id) || (item.parentId && linkedIds.has(item.parentId)))) {
              if ((item.poolId ?? null) !== nextPoolId) {
                item.poolId = nextPoolId;
                item.revision += 1;
                item.updatedAt = now;
                migratedTasks += 1;
              }
            }
          }
        }
        if (migratedTasks > 0) revisionCounter += 1;
      }

      emitWorkspaceState(input.workspaceId, "link");
      return {
        ok: true,
        workspaceId: input.workspaceId,
        poolId: nextPoolId,
        poolName: nextPoolName,
        createdPool,
        migratedTasks,
      };
    }

    case "project-notes.prompts.read": {
      const includeDeleted = Boolean(input?.includeDeleted);
      return {
        version: 1,
        revision: previewPromptsFile.revision,
        migratedLegacyAt: previewPromptsFile.migratedLegacyAt,
        prompts: structuredClone(
          includeDeleted
            ? previewPromptsFile.prompts
            : previewPromptsFile.prompts.filter(entry => entry.deletedAt === null),
        ),
      };
    }

    case "project-notes.prompts.write": {
      const op = input.operation;
      const hash = JSON.stringify(op);
      if (input.requestId) {
        const prior = promptReceipts.get(input.requestId);
        if (prior) {
          if (prior.hash !== hash) {
            throw new Error(pick("Request ID was already used for another prompt write.", "请求标识已用于另一项指令修改。"));
          }
          return {
            file: structuredClone(previewPromptsFile),
            promptId: prior.promptId,
            replayed: true,
          };
        }
      }
      const now = new Date().toISOString();
      let promptId;
      if (op.type === "create") {
        promptId = crypto.randomUUID();
        previewPromptsFile.prompts.unshift({
          id: promptId,
          title: op.fields.title.trim().slice(0, 160),
          body: op.fields.body ?? "",
          tags: Array.isArray(op.fields.tags) ? op.fields.tags : [],
          pinned: Boolean(op.fields.pinned),
          revision: 1,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        });
      } else {
        promptId = op.id;
        const idx = previewPromptsFile.prompts.findIndex(entry => entry.id === op.id);
        if (idx < 0) throw new Error(pick("Prompt not found.", "找不到这条指令。"));
        const existing = previewPromptsFile.prompts[idx];
        if (op.expectedRevision !== undefined && existing.revision !== op.expectedRevision) {
          throw new Error(pick("Prompt was updated elsewhere. Refresh and try again.", "指令已在别处更新，请刷新后重试。"));
        }
        if (op.type === "update") {
          previewPromptsFile.prompts[idx] = {
            ...existing,
            ...(op.fields.title !== undefined ? { title: op.fields.title.trim().slice(0, 160) } : {}),
            ...(op.fields.body !== undefined ? { body: op.fields.body } : {}),
            ...(op.fields.tags !== undefined ? { tags: op.fields.tags } : {}),
            ...(op.fields.pinned !== undefined ? { pinned: Boolean(op.fields.pinned) } : {}),
            revision: existing.revision + 1,
            updatedAt: now,
          };
        } else if (op.type === "delete") {
          previewPromptsFile.prompts[idx] = { ...existing, deletedAt: now, revision: existing.revision + 1, updatedAt: now };
        } else if (op.type === "restore") {
          previewPromptsFile.prompts[idx] = { ...existing, deletedAt: null, revision: existing.revision + 1, updatedAt: now };
        } else if (op.type === "purge") {
          previewPromptsFile.prompts.splice(idx, 1);
        }
      }
      previewPromptsFile.revision += 1;
      if (input.requestId) promptReceipts.set(input.requestId, { hash, promptId });
      return {
        file: structuredClone(previewPromptsFile),
        promptId,
        replayed: false,
      };
    }

    case "project-notes.space.inbox":
      return buildSpaceInbox(input);

    case "project-notes.space.dismiss-needs-you": {
      let dismissedCount = 0;
      for (const ref of input.designRefs ?? []) {
        dismissedNeedsYouRefs.add(ref);
        dismissedCount += 1;
      }
      emitWorkspaceState("*", "attention");
      return { ok: true, dismissedCount };
    }

    case "project-notes.task.undo-auto-transition": {
      let targetBoard = board(input.projectId);
      let existing = targetBoard.items.find(item => item.id === input.itemId);
      if (!existing) {
        for (const candidate of boards.values()) {
          const found = candidate.items.find(item => item.id === input.itemId);
          if (found) { targetBoard = candidate; existing = found; break; }
        }
      }
      if (!existing) throw new Error(pick("This task no longer exists. Please refresh.", "这条任务已不存在，请刷新。"));
      const now = new Date().toISOString();
      const restoredStatus = existing.lastAutoTransition?.from ?? (existing.status === "done" ? "doing" : "todo");
      existing.status = restoredStatus;
      existing.completedAt = restoredStatus === "done" ? (existing.completedAt ?? now) : null;
      existing.lastActor = "user";
      existing.lastAutoTransition = null;
      existing.lockedFields = Array.from(new Set([...(existing.lockedFields ?? []), "status"]));
      existing.revision += 1;
      existing.updatedAt = now;
      targetBoard.revision += 1;
      revisionCounter += 1;
      emitWorkspaceState("*", "board");
      return { ok: true, restoredStatus };
    }

    case "project-notes.task-context": {
      const allItems = boards.flatMap(b => b.items.map(it => ({ ...structuredClone(it), projectId: b.projectId })));
      const byId = new Map(allItems.map(it => [it.id, it]));
      const found = byId.get(input.itemId) ?? null;
      if (!found) return { task: null, ancestors: [], descendants: [], linkedSpaces: [], linkedDesigns: [] };
      const ancestors = [];
      const seen = new Set([found.id]);
      let cur = found.parentId ? byId.get(found.parentId) ?? null : null;
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        ancestors.unshift(cur);
        cur = cur.parentId ? byId.get(cur.parentId) ?? null : null;
      }
      const descendants = [];
      const queue = [found.id];
      const visited = new Set([found.id]);
      while (queue.length > 0) {
        const pid = queue.shift();
        for (const it of allItems) {
          if (it.deletedAt === null && it.parentId === pid && !visited.has(it.id)) {
            visited.add(it.id);
            descendants.push(it);
            queue.push(it.id);
          }
        }
      }
      const linkedSpaces = previewSpaces
        .filter(s => s.tasks?.some(t => t.itemId === found.id) || s.pages?.some(p => p.itemId === found.id))
        .map(s => ({ workspaceId: s.entry.workspaceId, title: s.entry.title, agentId: s.pages?.[0]?.agentId ?? null }));
      const linkedDesigns = previewDesigns
        .filter(d => !d.archived && (d.noteId === found.id || (Array.isArray(d.taskIds) && d.taskIds.includes(found.id))))
        .map(d => ({
          key: d.key,
          slug: d.slug,
          title: d.title,
          lifecycleState: d.lifecycleState,
          openDecisions: d.openDecisions ?? 0,
          versionCount: d.versionCount ?? 2,
          branchCount: d.branchCount ?? 1,
        }));
      const summaries = found.autoSummary
        ? [
            {
              id: `sum-${found.id.slice(0, 8)}-1`,
              taskId: found.id,
              summary: found.autoSummary,
              branch: found.snapshot?.branch ?? null,
              headCommit: found.snapshot?.headCommit ?? null,
              source: "agent",
              createdAt: found.updatedAt,
            },
            {
              id: `sum-${found.id.slice(0, 8)}-2`,
              taskId: found.id,
              summary: pick("Initial scoping completed and linked design blueprint verified.", "已完成前期结构梳理并确认核心设计蓝图。"),
              branch: found.snapshot?.branch ?? null,
              headCommit: null,
              source: "agent",
              createdAt: found.createdAt,
            },
          ]
        : [];
      return { task: found, ancestors, descendants, linkedSpaces, linkedDesigns, summaries };
    }

    case "project-notes.space-panel":
      return { spaces: structuredClone(previewSpaces), log: structuredClone(previewSpaceLog) };

    case "project-notes.space-close": {
      const space = previewSpaces.find(item => (input.workspaceId && item.entry.workspaceId === input.workspaceId) || (input.key && item.entry.key === input.key)) ?? previewSpaces[0];
      if (!space) throw new Error(pick("Space not found.", "找不到该 Space。"));
      space.entry.state = "archived";
      space.entry.updatedAt = new Date().toISOString();
      previewSpaceLog.push({ at: space.entry.updatedAt, workspaceId: space.entry.workspaceId, key: space.entry.key, reason: "manual-close", archivedPages: space.pages.length });
      return { ok: true, entry: structuredClone(space.entry) };
    }

    case "project-notes.design-status": {
      const out = {};
      for (const itemId of input.itemIds ?? []) {
        const matched = previewDesigns.filter(design => !design.archived && design.noteId === itemId);
        if (!matched.length) {
          out[itemId] = null;
          continue;
        }
        const first = matched[0];
        const firstReports = reportsForDesign(first.slug).map(r => ({ id: r.id, title: r.title, kind: r.kind }));
        const manifest = buildManifestFor(first, true);
        const stageArtboards = (manifest.stages ?? []).map(stage => ({
          stageId: stage.id,
          stageTitle: stage.title,
          artboards: manifest.artboards.filter(ab => (ab.stageId ?? "screens") === stage.id).map(ab => ({ id: ab.id, title: ab.title })),
        })).filter(group => group.artboards.length > 0);
        out[itemId] = {
          branch: "main",
          commit: first.commit || "a1b2c3d4e5f6",
          updatedAt: first.updatedAt ?? first.createdAt,
          key: first.key,
          slug: first.slug,
          title: first.title,
          lifecycleState: first.lifecycleState,
          activeBaseline: first.activeBaseline ?? null,
          workingVersion: first.workingVersion,
          openDecisions: first.openDecisions ?? 0,
          openComments: first.commentCount ?? 0,
          reportCount: firstReports.length,
          needsDevSync: Boolean(first.needsDevSync),
          stageArtboards,
          reports: firstReports,
          designs: matched.map(design => ({
            slug: design.slug,
            title: design.title,
            lifecycleState: design.lifecycleState,
            activeBaseline: design.activeBaseline ?? null,
            workingVersion: design.workingVersion,
            openDecisions: design.openDecisions ?? 0,
            openComments: design.commentCount ?? 0,
            reportCount: reportsForDesign(design.slug).length,
            needsDevSync: Boolean(design.needsDevSync),
          })),
        };
      }
      return out;
    }

    case "project-notes.launch-options": {
      const launchable = projects.filter(project => project.kind).map(({ id: projectId, name, path, kind }) => ({ id: projectId, name, path, kind }));
      const project = launchable.find(value => value.id === input.projectId) ?? null;
      if (scenario === "options-error" && project) throw new Error(pick("Timed out loading agent options. Try again shortly.", "读取代理选项超时，请稍后重新读取。"));
      return project ? { projects: launchable, project, providers, agents } : { projects: launchable, project: null, providers: [], agents };
    }

    case "project-notes.orchestrate":
    case "project-notes.launch": {
      const existing = launches.get(input.launchId);
      if (existing) return { ...existing, replayed: true };
      const launch = { launchId: input.launchId, stage: "prepared", workspaceId: null, agentId: null, error: null };
      launches.set(input.launchId, launch);
      progress(launch);
      return { ...launch, replayed: false };
    }

    case "project-notes.launch-status": {
      const launch = launches.get(input.launchId);
      return launch ? { ...launch, replayed: true } : null;
    }

    case "project-notes.launch-cancel-queued": {
      const index = launchRecords.findIndex(record => record.launchId === input.launchId);
      if (index >= 0) launchRecords.splice(index, 1);
      return { ok: true };
    }

    case "project-notes.bindable-workspaces":
      return {
        workspaces: [{
          id: "wks_external",
          name: pick("External Workspace", "外部工作区"),
          title: pick("External Workspace", "外部工作区"),
          projectId: "prj_web",
          projectName: "web-app",
          directory: "/tmp/external",
          status: "running",
          activityAt: new Date(NOW - 5 * 60_000).toISOString(),
          agentId: "agent_7c21e0",
          agentTitle: pick("External Session", "外部会话"),
          provider: "claude",
        }],
      };

    case "project-notes.bind-workspace": {
      const record = { launchId: `bind-${input.itemId.slice(0, 8)}`, itemId: input.itemId, stage: "started", workspaceId: input.workspaceId, agentId: null, error: null, at: new Date(NOW).toISOString(), bound: true };
      launchRecords.push(record);
      return record;
    }

    case "project-notes.unbind-workspace": {
      const index = launchRecords.findIndex(record => record.launchId === input.launchId);
      if (index >= 0) launchRecords.splice(index, 1);
      return { ok: true };
    }

    case "project-notes.launches": {
      if (input.itemId) {
        return {
          revision: "launches-1",
          records: launchRecords.filter(record => record.itemId === input.itemId),
          agents: input.itemId === uuid(1)
            ? [{
                agentId: "agent_archived",
                launchId: "launch-preview-4",
                workspaceId: "wks_archived",
                title: pick("Flaky network retry banner", "弱网重试提示"),
                provider: "claude",
                status: "idle",
                archivedAt: new Date(NOW - 20 * 60 * 60_000).toISOString(),
                createdAt: launchRecords[3].at,
                updatedAt: launchRecords[3].at,
              }]
            : [],
        };
      }
      return input.revision === "launches-1" ? { unchanged: true, revision: "launches-1" } : { revision: "launches-1", records: launchRecords };
    }

    case "project-notes.launch-restore": {
      const record = launchRecords.find(entry => entry.launchId === input.launchId);
      if (record) record.archivedAt = null;
      return { mode: "restored", agentId: input.agentId ?? record?.agentId ?? null, workspaceId: input.workspaceId ?? record?.workspaceId ?? null };
    }

    case "project-notes.report.list":
      return { exports: structuredClone(previewExports), shareConfig: structuredClone(previewShareConfig), hostCandidates: structuredClone(previewHostCandidates) };

    case "project-notes.report.share-config": {
      previewShareConfig = { mode: input.mode, ...(input.customOrigin ? { customOrigin: input.customOrigin } : {}) };
      return structuredClone(previewShareConfig);
    }

    case "project-notes.report.export": {
      const exportId = `exp-preview-${++exportSequence}`;
      const isStatic = input.mode === "static";
      const shareId = String(exportSequence).padStart(32, "a");
      const design = input.scope?.kind === "design" ? previewDesigns.find(entry => entry.slug === input.scope.slug && (!input.scope.key || entry.key === input.scope.key)) : null;
      const title = input.title || design?.title || pick("Shared Design", "设计分享");
      const now = new Date(NOW).toISOString();
      const record = {
        id: exportId,
        url: isStatic ? `file:///workspace/exports/${exportId}/index.html` : `http://192.168.1.20:18788/s/${shareId}/`,
        dir: `/tmp/export/${exportId}`,
        title,
        ...(input.scope?.kind === "design" ? { scope: "design", designKey: input.scope.key ?? design?.key, designSlug: input.scope.slug } : { scope: "board" }),
        createdAt: now,
        snapshotAt: now,
        shareId,
        host: isStatic ? "" : "192.168.1.20",
        port: isStatic ? 0 : 18788,
        status: isStatic ? "exported" : "serving",
      };
      if (!isStatic) previewExports.push(record);
      return record;
    }

    case "project-notes.report.stop": {
      const target = previewExports.find(entry => entry.id === input.id);
      if (target) target.status = "stopped";
      return { id: input.id, status: "stopped", serverStopped: true };
    }

    case "settings.quick-prompts.read":
      return { status: "ready", values: { prompts: quickState.prompts }, revision: quickState.revision };

    case "settings.quick-prompts.write": {
      if (input.revision !== quickState.revision) return { status: "conflict", error: "Settings changed on another client. Reload before saving again." };
      const revision = `quick-${Number(quickState.revision.slice(6)) + 1}`;
      Object.assign(quickState, { prompts: structuredClone(input.values.prompts), revision });
      return { status: "saved", values: input.values, revision };
    }

    case "project-notes.quick.note": {
      const fromStore = previewPromptsFile.prompts.find(item => item.id === input.itemId && !item.deletedAt);
      if (fromStore) {
        return {
          id: fromStore.id,
          projectId: input.projectId || "__inbox__",
          projectName: pick("Global prompt", "全局指令"),
          kind: "prompt",
          title: fromStore.title,
          body: fromStore.body,
          status: "todo",
          priority: "normal",
          pinned: fromStore.pinned,
          tags: fromStore.tags,
          revision: fromStore.revision,
          createdAt: fromStore.createdAt,
          updatedAt: fromStore.updatedAt,
          deletedAt: null,
        };
      }
      const found = board(input.projectId).items.find(item => item.id === input.itemId && !item.deletedAt && item.kind === "prompt");
      return found ? { ...structuredClone(found), projectName: projects.find(project => project.id === input.projectId)?.name ?? "" } : null;
    }

    case "project-notes.workflows.read":
      return { revision: workflowState.revision, config: structuredClone(workflowState.config), defaults: structuredClone(workflowsDefaults), issues: [] };

    case "project-notes.workflows.write": {
      if (input.expectedRevision !== workflowState.revision) throw new Error(pick("Workflow configuration changed elsewhere. Refresh before saving.", "工作流配置已被另一处修改，请刷新后重新保存。"));
      workflowState = { revision: workflowState.revision + 1, config: structuredClone(input.config) };
      return { revision: workflowState.revision, config: structuredClone(workflowState.config), defaults: structuredClone(workflowsDefaults), issues: [] };
    }

    case "project-notes.watch-workspace-state":
      return {
        version: workspaceStateVersion,
        workspaceId: input?.workspaceId ?? "*",
        reason: "reconciled",
        at: new Date(NOW).toISOString(),
      };

    case "project-notes.reconcile-now": {
      const dryRun = Boolean(input?.dryRun);
      const scope = input?.scope ?? "all";
      const allTasks = [...boards.values()].flatMap(b => b.items).filter(i => !i.deletedAt && i.kind === "task");
      const activeDesigns = previewDesigns.filter(design => !design.archived);
      const actions = [];
      const now = new Date().toISOString();

      for (const design of activeDesigns) {
        const wf = getWorkflowFor(design);
        if (wf.userLockedState) continue;
        const linkedTask = design.noteId ? allTasks.find(t => t.id === design.noteId) : null;

        // Deterministic Rule 3: approved design with a linked task in `doing` advances to `implementing`.
        if (wf.state === "approved" && linkedTask && linkedTask.status === "doing") {
          const reason = pick(
            `Linked task “${linkedTask.title}” is in progress`,
            `关联任务「${linkedTask.title}」正在施工中`,
          );
          actions.push({
            entity: "design",
            id: `${design.key}/${design.slug}`,
            title: design.title,
            action: "transitioned",
            from: "approved",
            to: "implementing",
            reason,
            applied: !dryRun,
          });
          if (!dryRun) {
            wf.state = "implementing";
            wf.lastActor = "reconciler";
            wf.updatedAt = now;
            wf.stateHistory = [
              ...(wf.stateHistory ?? []),
              {
                id: `aud-rec-${Date.now().toString(36).slice(-6)}`,
                from: "approved",
                to: "implementing",
                actor: "reconciler",
                reason,
                evidence: { taskId: linkedTask.id },
                at: now,
              },
            ].slice(-40);
            design.lifecycleState = "implementing";
            design.lastActor = "reconciler";
            design.updatedAt = now;
          }
        }

        // Deterministic Rule 2: approved/delivered design converges remaining open decisions not reopened by user.
        if ((wf.state === "approved" || wf.state === "delivered") && !wf.userLockedState) {
          for (const decision of wf.decisions) {
            if (decision.status !== "open" || decision.actor === "user") continue;
            const rec = decision.options.find(opt => opt.recommended) ?? decision.options[0];
            const reason = pick(
              "Design is approved/delivered; converging remaining open decision",
              "设计稿已定稿/落地，按推荐口径收敛残留待拍板决策",
            );
            actions.push({
              entity: "decision",
              id: `${design.key}/${design.slug}#${decision.id}`,
              title: decision.title,
              action: "converged",
              from: "open",
              to: "converged",
              reason,
              applied: !dryRun,
            });
            if (!dryRun) {
              decision.status = "converged";
              decision.actor = "reconciler";
              decision.chosenOptionId = rec?.id ?? null;
              decision.resolutionNote = reason;
              decision.resolvedAt = now;
              decision.evidence = { note: reason };
            }
          }
          if (!dryRun) {
            design.openDecisions = wf.decisions.filter(d => d.status === "open").length;
          }
        }
      }

      if (!dryRun && actions.length > 0) {
        emitWorkspaceState(input?.workspaceId ?? "*", "reconciled");
      }

      return {
        scope,
        dryRun,
        checkedTasks: allTasks.length,
        checkedDesigns: activeDesigns.length,
        changedCount: actions.length,
        actions,
        ranAt: now,
      };
    }

    case "project-notes.design-library.list": {
      const attachedReports = previewDesigns
        .filter(design => !design.archived)
        .flatMap(design => reportsForDesign(design.slug).map(meta => ({
          ...meta,
          designKey: design.key,
          designSlug: design.slug,
          designTitle: design.title,
          ...(design.noteId ? { noteId: design.noteId } : {}),
          poolId: design.poolId ?? null,
        })));
      return { designs: structuredClone(previewDesigns), attachedReports };
    }

    case "project-notes.design-library.update-meta": {
      const target = previewDesigns.find(design => design.key === input.key && design.slug === input.slug);
      if (!target) throw new Error(pick(`Design not found: ${input.key}/${input.slug}`, `设计不存在：${input.key}/${input.slug}`));
      if (input.title !== undefined) target.title = input.title;
      if (input.poolId !== undefined) {
        target.poolId = input.poolId;
        target.poolName = input.poolId ? taxonomy.pools.find(pool => pool.id === input.poolId)?.name : undefined;
      }
      if (input.noteId !== undefined) {
        target.noteId = input.noteId ?? undefined;
        target.noteTitle = input.noteId ? [...boards.values()].flatMap(b => b.items).find(item => item.id === input.noteId)?.title ?? target.noteTitle : undefined;
      }
      if (Array.isArray(input.taskIds)) {
        target.taskIds = [...input.taskIds];
        target.noteId = input.taskIds[0] ?? undefined;
        target.noteTitle = target.noteId ? [...boards.values()].flatMap(b => b.items).find(item => item.id === target.noteId)?.title ?? target.noteTitle : undefined;
      }
      if (input.lifecycleState !== undefined) {
        const wf = getWorkflowFor(target);
        const prev = wf.state;
        target.lifecycleState = input.lifecycleState;
        target.lastActor = "user";
        wf.state = input.lifecycleState;
        wf.lastActor = "user";
        if ((prev === "delivered" || prev === "implementing") && input.lifecycleState !== prev) {
          wf.userLockedState = true;
        }
        if (input.lifecycleState !== "delivered") {
          wf.delivery = null;
          target.delivery = null;
        }
        if (input.lifecycleState === "approved" && !target.activeBaseline) {
          target.activeBaseline = target.workingVersion ?? "v1.0";
          wf.activeBaseline = target.activeBaseline;
        }
      }
      if (input.archived !== undefined) target.archived = Boolean(input.archived);
      target.updatedAt = new Date(NOW).toISOString();
      emitWorkspaceState("*", "design");
      return { key: target.key, slug: target.slug, title: target.title, poolId: target.poolId ?? null, noteId: target.noteId ?? null, lifecycleState: target.lifecycleState, archived: Boolean(target.archived), updatedAt: target.updatedAt };
    }

    case "project-notes.design-library.create-blank": {
      const slug = `manual-${previewDesigns.length + 1}`;
      const key = `dsn-prev${String(previewDesigns.length + 1).padStart(4, "0")}`;
      const taskIds = Array.isArray(input.taskIds) ? [...input.taskIds] : [];
      const created = {
        key,
        slug,
        title: input.title,
        description: input.description ?? "",
        archetype: input.archetype ?? "ui",
        commit: "",
        createdAt: new Date(NOW).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
        archived: false,
        live: true,
        ...(taskIds[0] ? { noteId: taskIds[0] } : {}),
        ...(taskIds.length ? { taskIds } : {}),
        ...(input.poolId ? { poolId: input.poolId, poolName: taxonomy.pools.find(pool => pool.id === input.poolId)?.name } : { poolId: null }),
        lifecycleState: "drafting",
        workingVersion: "v1.0",
        versionCount: 1,
        branchCount: 1,
        currentVersionId: "v1",
        primaryVersionId: "v1",
        stageTitles: [pick("01 Screens", "01 页面设计")],
        artboardCount: 1,
        artboards: [input.initialArtboardTitle ?? pick("Main Canvas", "主画板")],
        artboardRefs: [{ id: "main", title: input.initialArtboardTitle ?? pick("Main Canvas", "主画板"), file: "default.html", width: 1280 }],
      };
      previewDesigns.unshift(created);
      emitWorkspaceState("*", "design");
      return {
        key,
        slug,
        title: created.title,
        directory: `~/.paseo/plugin-data/paseo-project-notes/designs/${key}/${slug}`,
        poolId: created.poolId ?? null,
        taskIds,
        versionId: "v1",
      };
    }

    case "project-notes.design-library.start-design": {
      const created = {
        key: input.noteId ? `note-${input.noteId}` : `ws-preview-${previewDesigns.length + 1}`,
        slug: `design-${previewDesigns.length + 1}`,
        title: input.brief.slice(0, 32),
        description: input.brief,
        commit: "",
        createdAt: new Date(NOW).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
        archived: false,
        live: true,
        agentId: "agent_design_preview",
        ...(input.noteId ? { noteId: input.noteId } : {}),
        ...(input.poolId ? { poolId: input.poolId, poolName: taxonomy.pools.find(pool => pool.id === input.poolId)?.name } : {}),
        lifecycleState: "drafting",
        workingVersion: "v0.1",
        stageTitles: [],
        artboardCount: 0,
        artboards: [],
        artboardRefs: [],
      };
      previewDesigns.unshift(created);
      return { agentId: "agent_design_preview", workspaceId: "wks_design_preview", ...(input.noteId ? { noteId: input.noteId } : {}) };
    }

    case "project-notes.design-library.clean": {
      const index = previewDesigns.findIndex(design => design.key === input.key && design.slug === input.slug);
      if (index >= 0) previewDesigns.splice(index, 1);
      return { removed: [`${input.key}/${input.slug}`], commit: null };
    }

    case "project-notes.canvas.list_designs": {
      const key = input.workspaceId.startsWith("pn:key:") ? input.workspaceId.slice(7) : null;
      const owned = key ? previewDesigns.filter(design => design.key === key) : [];
      const list = (owned.length ? owned : previewDesigns.slice(0, 1)).map(design => ({
        slug: design.slug,
        title: design.title,
        kind: "prototype",
        artboards: design.artboardCount ?? 0,
        openComments: design.commentCount ?? 0,
        error: null,
      }));
      return { initialized: true, designs: list, version: "preview-v1" };
    }

    case "project-notes.canvas.get_design_version":
      return { version: "preview-v1" };

    case "project-notes.canvas.get_design": {
      const { live, workspaceKey, target } = resolveTargetDesign(input);
      const manifest = buildManifestFor(target, live);
      const workflow = structuredClone(getWorkflowFor(target));
      const reports = reportsForDesign(target?.slug ?? input.slug);
      const revisions = structuredClone(previewRevisionsBySlug[target?.slug ?? input.slug] ?? []);
      const directory = live
        ? `~/.paseo/plugin-data/paseo-project-notes/designs/${workspaceKey ?? "note-preview-1"}`
        : "~/.paseo/plugin-data/paseo-project-notes/designs/note-preview-2";
      const stages = manifest.stages ?? [{ id: "screens", title: pick("01 Screens", "01 页面设计"), kind: "screens", order: 0 }];

      const requestedVersionRef = input.versionId ?? input.baselineVersion ?? null;
      if (!workflow.versions || workflow.versions.length === 0) {
        workflow.versions = [
          { id: "v1", label: "v1", parentId: null, branch: "main", snapshotRef: "versions/v1", fingerprint: "aaaa1111aaaa", approved: true, note: pick("Initial baseline", "初始初版"), createdAt: days(2), createdBy: "user" },
          { id: "v2", label: "v2", parentId: "v1", branch: "main", snapshotRef: "versions/v2", fingerprint: "bbbb2222bbbb", approved: false, note: pick("Refined layout", "精简信息层级"), createdAt: hours(5), createdBy: "user" },
          { id: "alt-compact", label: pick("Compact fork", "紧凑分叉方案"), parentId: "v2", branch: "alt-compact", snapshotRef: "versions/alt-compact", fingerprint: "cccc3333cccc", approved: false, note: pick("Explore compact layout", "探索紧凑双栏布局"), createdAt: hours(1), createdBy: "user" },
        ];
        workflow.currentVersionId = "alt-compact";
        workflow.primaryVersionId = "v2";
      }

      if (requestedVersionRef) {
        const revisionMatch = revisions.find(rev => rev.id === requestedVersionRef);
        const baselineIdx = workflow.baselines.findIndex(b => b.version === requestedVersionRef);
        const baselineMatch = baselineIdx >= 0 ? workflow.baselines[baselineIdx] : null;
        const versionMatch = workflow.versions.find(v => v.id === requestedVersionRef || v.snapshotRef === requestedVersionRef) ?? null;
        if (!revisionMatch && !baselineMatch && !versionMatch) {
          throw new Error(pick(`Baseline or revision not found: ${requestedVersionRef}`, `找不到历史基线或版本快照：${requestedVersionRef}`));
        }
        const versionTag = revisionMatch ? `preview-rev-${revisionMatch.id}` : baselineMatch ? `preview-baseline-${baselineMatch.version}` : `preview-ver-${versionMatch.id}`;
        const historicalArtboards = manifest.artboards.map(artboard => {
          const baseHtml = previewArtboardHtml[artboard.file] ?? previewArtboardHtml["default.html"];
          return {
            ...artboard,
            kind: "html",
            html: buildHistoricalArtboardHtml(baseHtml, artboard, requestedVersionRef),
            image: null,
            error: null,
            version: versionTag,
            source: `preview-source-${requestedVersionRef}`,
          };
        });
        const snapshotWorkflow = baselineMatch
          ? {
              ...workflow,
              state: "approved",
              activeBaseline: baselineMatch.version,
              workingVersion: baselineMatch.version,
              pendingChanges: [],
              baselines: workflow.baselines.slice(0, baselineIdx + 1),
            }
          : workflow;
        return {
          slug: input.slug,
          directory,
          manifest,
          error: null,
          commentsError: null,
          artboards: historicalArtboards,
          comments: [],
          tweakValues: {},
          version: versionTag,
          stages,
          workflow: snapshotWorkflow,
          reports,
          devAgents: [],
          revisions,
        };
      }

      const artboards = manifest.artboards.map(artboard => ({
        ...artboard,
        kind: "html",
        html: previewArtboardHtml[artboard.file] ?? previewArtboardHtml["default.html"],
        image: null,
        error: null,
        version: "preview-v1",
        source: "preview-source",
      }));
      const comments = structuredClone(getCommentsFor(target, live));
      const devAgents = target?.slug === "flow"
        ? [{ agentId: "agent_7c21e0", title: pick("Investigate nightly build flake", "排查夜间构建失败"), status: "running", syncedVersion: null }]
        : [];
      return {
        slug: input.slug,
        directory,
        manifest,
        error: null,
        commentsError: null,
        artboards,
        comments,
        tweakValues: {},
        version: "preview-v1",
        stages,
        workflow,
        reports,
        devAgents,
        revisions,
      };
    }

    case "project-notes.canvas.get_report": {
      const found = previewReportsById[input.reportId] ?? previewReportsById["r-arch-review"];
      return structuredClone(found);
    }

    case "project-notes.canvas.add_comment": {
      const { live, target } = resolveTargetDesign(input);
      const list = getCommentsFor(target, live);
      const created = { id: `c-prev${String(list.length + 1).padStart(4, "0")}`, number: list.length + 1, body: input.body, anchor: input.anchor, status: "pending", createdAt: NOW };
      list.push(created);
      return { comment: structuredClone(created) };
    }

    case "project-notes.canvas.update_comment": {
      const { live, target } = resolveTargetDesign(input);
      const list = getCommentsFor(target, live);
      const existing = list.find(c => c.id === input.id);
      if (existing) {
        if (input.body !== undefined) existing.body = input.body;
        if (input.status !== undefined) existing.status = input.status;
        return { comment: structuredClone(existing) };
      }
      return { comment: { id: input.id, number: 1, body: input.body ?? pick("Comment", "评论"), anchor: { artboardId: "default", path: "body > main:nth-of-type(1)", tag: "main", text: "", html: "", rect: { x: 0, y: 0, width: 1, height: 1 } }, status: input.status ?? "pending", createdAt: NOW } };
    }

    case "project-notes.canvas.delete_comment": {
      const { live, target } = resolveTargetDesign(input);
      const list = getCommentsFor(target, live);
      const idx = list.findIndex(c => c.id === input.id);
      if (idx >= 0) list.splice(idx, 1);
      return {};
    }

    case "project-notes.canvas.mark_comments_sent": {
      const { live, target } = resolveTargetDesign(input);
      const list = getCommentsFor(target, live);
      const sentIds = new Set(input.ids ?? []);
      for (const c of list) if (sentIds.has(c.id)) c.status = "sent";
      return {};
    }

    case "project-notes.canvas.submit_review": {
      const { target } = resolveTargetDesign(input);
      const wf = getWorkflowFor(target);
      wf.state = "in_review";
      wf.updatedAt = new Date().toISOString();
      if (target) target.lifecycleState = "in_review";
      return { workflow: structuredClone(wf) };
    }

    case "project-notes.canvas.save_version": {
      const { target } = resolveTargetDesign(input);
      const wf = getWorkflowFor(target);
      wf.versions = wf.versions ?? [];
      const nextId = `v${wf.versions.length + 1}`;
      const node = {
        id: nextId,
        label: input.label || nextId,
        parentId: wf.currentVersionId ?? wf.versions[wf.versions.length - 1]?.id ?? null,
        branch: input.branch || "main",
        snapshotRef: `versions/${nextId}`,
        fingerprint: `prev${String(wf.versions.length + 1).padStart(8, "0")}`,
        approved: Boolean(input.approved),
        ...(input.note ? { note: input.note } : {}),
        createdAt: new Date().toISOString(),
        createdBy: "user",
      };
      wf.versions.push(node);
      wf.currentVersionId = nextId;
      if (target) target.versionCount = wf.versions.length;
      return { versionNode: structuredClone(node), workflow: structuredClone(wf) };
    }

    case "project-notes.canvas.fork_version": {
      const { target } = resolveTargetDesign(input);
      const wf = getWorkflowFor(target);
      wf.versions = wf.versions ?? [];
      const clean = (input.branch || "fork").toLowerCase().replace(/[^a-z0-9-]+/g, "-") || "fork";
      const nextId = `${clean}-${wf.versions.length + 1}`;
      const node = {
        id: nextId,
        label: input.label || input.branch || nextId,
        parentId: input.fromVersionId ?? wf.currentVersionId ?? null,
        branch: input.branch || clean,
        snapshotRef: `versions/${nextId}`,
        fingerprint: `fork${String(wf.versions.length + 1).padStart(8, "0")}`,
        approved: false,
        ...(input.note ? { note: input.note } : {}),
        createdAt: new Date().toISOString(),
        createdBy: "user",
      };
      wf.versions.push(node);
      wf.currentVersionId = nextId;
      if (target) {
        target.versionCount = wf.versions.length;
        target.branchCount = new Set(wf.versions.map(v => v.branch)).size;
      }
      return { versionNode: structuredClone(node), workflow: structuredClone(wf) };
    }

    case "project-notes.canvas.switch_version": {
      const { target } = resolveTargetDesign(input);
      const wf = getWorkflowFor(target);
      const activeVersion = (wf.versions ?? []).find(v => v.id === input.versionId) ?? (wf.versions ?? [])[0];
      wf.currentVersionId = activeVersion?.id ?? input.versionId;
      return { activeVersion: structuredClone(activeVersion), autoSavedVersion: null, workflow: structuredClone(wf) };
    }

    case "project-notes.canvas.set_primary_version": {
      const { target } = resolveTargetDesign(input);
      const wf = getWorkflowFor(target);
      wf.primaryVersionId = input.versionId;
      return { primaryVersionId: input.versionId, workflow: structuredClone(wf) };
    }

    case "project-notes.canvas.add_manual_artboard": {
      const { target } = resolveTargetDesign(input);
      const id = `board-${Date.now().toString(36).slice(-4)}`;
      const artboard = { id, title: input.title, file: "default.html", layout: input.layout ?? "flow", width: 1280 };
      if (target) {
        target.artboards = [...(target.artboards ?? []), input.title];
        target.artboardRefs = [...(target.artboardRefs ?? []), artboard];
        target.artboardCount = target.artboardRefs.length;
      }
      return { artboard, version: `preview-${id}` };
    }

    case "project-notes.canvas.approve_design": {
      const { target } = resolveTargetDesign(input);
      const wf = getWorkflowFor(target);
      const version = wf.workingVersion || "v1.0";
      const commit = "e1f2a3b4c5d6";
      if (input.acceptRecommendedDefaults) {
        for (const d of wf.decisions) {
          if (d.status === "open") {
            d.status = "resolved";
            d.chosenOptionId = d.options.find(o => o.recommended)?.id ?? d.options[0]?.id ?? null;
            d.resolvedAt = new Date().toISOString();
          }
        }
      }
      const baseline = { version, commit, approvedAt: new Date().toISOString(), ...(input.note ? { note: input.note } : {}), changes: structuredClone(wf.pendingChanges), syncedAgentIds: input.syncedAgentId ? [input.syncedAgentId] : [] };
      wf.state = "approved";
      wf.activeBaseline = version;
      wf.baselines.push(baseline);
      wf.pendingChanges = [];
      wf.updatedAt = baseline.approvedAt;
      if (target) {
        target.lifecycleState = "approved";
        target.activeBaseline = version;
      }
      return { workflow: structuredClone(wf), baseline: structuredClone(baseline), snapshotCommit: commit };
    }

    case "project-notes.canvas.start_revision": {
      const { target } = resolveTargetDesign(input);
      const wf = getWorkflowFor(target);
      wf.state = "revising";
      const match = /^v(\d+)\.(\d+)$/.exec(wf.activeBaseline ?? "v1.0");
      wf.workingVersion = match ? `v${match[1]}.${Number(match[2]) + 1}` : "v1.1";
      wf.updatedAt = new Date().toISOString();
      if (target) target.lifecycleState = "revising";
      return { workflow: structuredClone(wf) };
    }

    case "project-notes.canvas.discard_revision": {
      const { target } = resolveTargetDesign(input);
      const wf = getWorkflowFor(target);
      wf.state = "approved";
      wf.workingVersion = wf.activeBaseline ?? "v1.0";
      wf.pendingChanges = [];
      wf.updatedAt = new Date().toISOString();
      if (target) target.lifecycleState = "approved";
      return { workflow: structuredClone(wf) };
    }

    case "project-notes.canvas.resolve_decision": {
      const { target } = resolveTargetDesign(input);
      const wf = getWorkflowFor(target);
      let decision = wf.decisions.find(d => d.id === input.decisionId);
      if (decision) {
        decision.status = "resolved";
        if (input.chosenOptionId !== undefined) decision.chosenOptionId = input.chosenOptionId;
        if (input.resolutionNote !== undefined) decision.resolutionNote = input.resolutionNote;
        decision.resolvedAt = new Date().toISOString();
      } else {
        decision = { id: input.decisionId, title: pick("Decision", "决策项"), blocking: false, options: [], status: "resolved", chosenOptionId: input.chosenOptionId ?? null, resolutionNote: input.resolutionNote, createdAt: new Date(NOW).toISOString(), resolvedAt: new Date().toISOString() };
      }
      wf.updatedAt = new Date().toISOString();
      if (target) target.openDecisions = wf.decisions.filter(d => d.status === "open").length;
      return { decision: structuredClone(decision), workflow: structuredClone(wf) };
    }

    case "project-notes.canvas.reopen_decision":
    case "project-notes.design-reopen-decision": {
      const { target } = resolveTargetDesign(input);
      const wf = getWorkflowFor(target);
      const decision = wf.decisions.find(d => d.id === input.decisionId);
      if (decision) {
        decision.status = "open";
        decision.resolvedAt = null;
        delete decision.resolutionNote;
        decision.actor = "user";
      }
      if (wf.state === "approved" || wf.state === "delivered") {
        wf.userLockedState = true;
      }
      wf.updatedAt = new Date().toISOString();
      if (target) target.openDecisions = wf.decisions.filter(d => d.status === "open").length;
      emitWorkspaceState("*", "design");
      return { decisionId: input.decisionId, status: "open" };
    }

    case "project-notes.canvas.undo_reconcile":
    case "project-notes.design-undo-reconcile": {
      const { target } = resolveTargetDesign(input);
      const wf = getWorkflowFor(target);
      const history = wf.stateHistory ?? [];
      let latestAudit = null;
      for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].actor === "reconciler" && history[i].to === wf.state) {
          latestAudit = history[i];
          break;
        }
      }
      const prevState = wf.state;
      const restoredState = latestAudit?.from
        ?? (wf.state === "delivered" ? "implementing" : wf.state === "implementing" ? "approved" : "in_review");
      const reopenDecisionsFlag = input?.reopenDecisions !== false;
      let reopenedDecisions = 0;
      if (reopenDecisionsFlag && latestAudit?.settledDecisionIds?.length) {
        const idSet = new Set(latestAudit.settledDecisionIds);
        for (const d of wf.decisions) {
          if (idSet.has(d.id) && d.status !== "open") {
            d.status = "open";
            d.resolvedAt = null;
            delete d.resolutionNote;
            d.actor = "user";
            reopenedDecisions += 1;
          }
        }
      }
      const now = new Date().toISOString();
      wf.state = restoredState;
      wf.lastActor = "user";
      wf.userLockedState = true;
      if (restoredState !== "delivered") wf.delivery = null;
      wf.updatedAt = now;
      wf.stateHistory = [
        ...history,
        {
          id: `aud-undo-${Date.now().toString(36).slice(-6)}`,
          from: prevState,
          to: restoredState,
          actor: "user",
          reason: pick("User undid automatic reconciliation and locked design state.", "用户撤回自动对账推进并锁定设计状态。"),
          at: now,
        },
      ].slice(-40);
      if (target) {
        target.lifecycleState = restoredState;
        target.lastActor = "user";
        if (restoredState !== "delivered") target.delivery = null;
        target.openDecisions = wf.decisions.filter(d => d.status === "open").length;
        target.updatedAt = now;
      }
      emitWorkspaceState("*", "design");
      return { restoredState, reopenedDecisions };
    }

    case "project-notes.canvas.sync_revision_to_dev": {
      const { target } = resolveTargetDesign(input);
      const wf = getWorkflowFor(target);
      const targetAgentId = input.targetAgentId ?? "agent_7c21e0";
      const baseline = wf.baselines.find(b => b.version === input.baselineVersion);
      if (baseline && !baseline.syncedAgentIds.includes(targetAgentId)) baseline.syncedAgentIds.push(targetAgentId);
      if (target) target.needsDevSync = false;
      return {
        syncedAgentId: targetAgentId,
        sentMessagePreview: pick(`Synced baseline ${input.baselineVersion} updates to implementation agent.`, `已将基线 ${input.baselineVersion} 变更摘要同步给开发会话。`),
        workflow: structuredClone(wf),
      };
    }

    case "project-notes.canvas.run_gate": {
      const { target } = resolveTargetDesign(input);
      const count = target?.artboardCount ?? 2;
      return {
        passed: true,
        errors: 0,
        warnings: 0,
        artboardCount: count,
        summary: pick(`Quality gate passed across ${count} artboards (0 errors, 0 warnings).`, `质量检查通过：共 ${count} 张画板（0 错误，0 警告）。`),
        checkedAt: new Date(NOW).toISOString(),
        byCategory: { html: 0, css: 0, color: 0, svg: 0, a11y: 0 },
        externalUiGate: { status: "skipped", message: pick("External UI gate skipped in preview sandbox.", "预览沙箱已跳过外部 UI 门禁。") },
        issues: [],
      };
    }

    case "project-notes.canvas.move_element":
    case "project-notes.canvas.edit_text":
      return { source: "preview-source", version: "preview-v1" };

    case "project-notes.canvas.move_artboard":
      return {};

    case "project-notes.canvas.save_tweaks":
      return { values: input.values, versions: {} };

    case "project-notes.canvas.rename_design": {
      const { target } = resolveTargetDesign(input);
      if (target) target.title = input.title;
      return { title: input.title };
    }

    case "project-notes.canvas.delete_design":
      return { trashedTo: `.trash/${input.slug}` };

    case "project-notes.canvas.export_design":
      return { fileName: `${input.slug}.zip`, base64: "" };

    case "project-notes.canvas.import_design":
      return { slug: "imported", title: pick("Imported Design", "导入设计"), kept: [] };

    case "project-notes.canvas.publish_design": {
      const { target } = resolveTargetDesign(input);
      const shareId = String(++exportSequence).padStart(32, "a");
      const baseUrl = `http://192.168.1.20:18788/s/${shareId}/`;
      return {
        id: `exp-preview-${exportSequence}`,
        url: baseUrl,
        demoUrl: `${baseUrl}demo.html`,
        title: input.title || target?.title || pick("Shared Design", "设计分享"),
        artboards: (target?.artboardRefs ?? []).map(ref => ({ id: ref.id, title: ref.title, file: ref.file, png: null })),
      };
    }

    case "project-notes.canvas.handoff_design":
      return { prompt: pick("Implement according to the confirmed design baseline.", "按已确认的设计基线进行工程实现。") };

    case "project-notes.deferred.list":
      return [];

    case "project-notes.deferred.cancel":
    case "project-notes.deferred.resume":
      return null;

    case "project-notes.composer.search": {
      const q = (input?.query ?? "").trim().toLowerCase();
      const matched = previewPromptsFile.prompts
        .filter(entry => entry.deletedAt === null)
        .filter(entry => !q || `${entry.title}\n${entry.body}\n${(entry.tags ?? []).join(" ")}`.toLowerCase().includes(q))
        .map(entry => ({
          id: entry.id,
          projectId: "__inbox__",
          projectName: pick("Global prompt", "全局指令"),
          kind: "prompt",
          title: entry.title,
          body: entry.body,
          status: "todo",
          priority: "normal",
          pinned: entry.pinned,
          tags: entry.tags,
          revision: entry.revision,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
          deletedAt: null,
        }));
      return { items: matched, unavailable: 0, truncated: false };
    }

    case "project-notes.composer.capabilities":
      return { steerableProviders: [], slashSteerableProviders: [] };

    case "project-notes.entity.search": {
      const q = String(input?.query ?? "").trim().toLowerCase();
      const kinds = Array.isArray(input?.kinds) && input.kinds.length ? new Set(input.kinds) : null;
      const poolFilter = input?.poolId || null;
      const resolvePoolName = (pid) =>
        taxonomy.pools.find(p => p.id === pid)?.name
        ?? projects.find(p => p.id === pid)?.name
        ?? "";
      const nodes = [];
      for (const board of boards.values()) {
        for (const item of board.items) {
          if (item.deletedAt) continue;
          const poolId = item.poolId ?? (item.projectId !== "__inbox__" ? item.projectId : null);
          nodes.push({
            uid: `task:${item.id}`,
            kind: "task",
            id: item.id,
            title: item.title,
            subtitle: resolvePoolName(poolId ?? item.projectId),
            snippet: (item.autoSummary || item.body || "").slice(0, 140),
            status: item.status,
            poolId,
            poolName: resolvePoolName(poolId ?? item.projectId) || null,
            parentUid: item.parentId ? `task:${item.parentId}` : null,
            updatedAt: item.updatedAt,
            meta: { taskProjectId: item.projectId, pinned: item.pinned, priority: item.priority, workType: item.workType },
          });
        }
      }
      for (const d of previewDesigns) {
        const ref = `${d.key}/${d.slug}`;
        const dPoolId = d.poolId ?? (d.projectId && d.projectId !== "__inbox__" ? d.projectId : null);
        nodes.push({
          uid: `design:${ref}`,
          kind: "design",
          id: ref,
          title: d.title,
          subtitle: d.workingVersion || "v1.0",
          snippet: d.description || "",
          status: d.lifecycleState || d.workflow?.state || "drafting",
          poolId: dPoolId,
          poolName: d.poolName ?? (dPoolId ? resolvePoolName(dPoolId) : null),
          parentUid: d.noteId ? `task:${d.noteId}` : null,
          updatedAt: d.updatedAt || d.createdAt || new Date(NOW).toISOString(),
          meta: { designKey: d.key, designSlug: d.slug, workingVersion: d.workingVersion || "v1.0", versionCount: d.versionCount || 2, branchCount: d.branchCount || 1 },
        });
        const wf = d.workflow;
        for (const dec of wf?.decisions ?? []) {
          nodes.push({
            uid: `decision:${ref}#${dec.id}`,
            kind: "decision",
            id: `${ref}#${dec.id}`,
            title: dec.title,
            subtitle: d.title,
            status: dec.status,
            poolId: dPoolId,
            poolName: d.poolName ?? (dPoolId ? resolvePoolName(dPoolId) : null),
            parentUid: `design:${ref}`,
            updatedAt: dec.resolvedAt || dec.createdAt || d.updatedAt || new Date(NOW).toISOString(),
            meta: { designKey: d.key, designSlug: d.slug, decisionId: dec.id, userLockedState: dec.status === "resolved" },
          });
        }
      }
      for (const sp of previewSpaces) {
        const entry = sp.entry || sp;
        const wsId = entry.workspaceId;
        if (!wsId) continue;
        nodes.push({
          uid: `space:${wsId}`,
          kind: "space",
          id: wsId,
          title: entry.title || wsId,
          subtitle: resolvePoolName(entry.poolId ?? entry.projectId),
          status: entry.state === "archived" ? "archived" : "active",
          poolId: entry.poolId ?? entry.projectId ?? null,
          poolName: resolvePoolName(entry.poolId ?? entry.projectId) || null,
          parentUid: null,
          updatedAt: entry.updatedAt || new Date(NOW).toISOString(),
          meta: { workspaceId: wsId, agentId: sp.pages?.[0]?.agentId ?? null, archived: entry.state === "archived" },
        });
      }
      for (const pr of previewPromptsFile.prompts) {
        if (pr.deletedAt) continue;
        nodes.push({
          uid: `prompt:${pr.id}`,
          kind: "prompt",
          id: pr.id,
          title: pr.title,
          snippet: (pr.body || "").slice(0, 140),
          status: "active",
          poolId: null,
          poolName: null,
          parentUid: null,
          updatedAt: pr.updatedAt,
          meta: { pinned: pr.pinned, tags: pr.tags },
        });
      }
      const filtered = nodes.filter(n => {
        if (kinds && !kinds.has(n.kind)) return false;
        if (poolFilter && n.poolId !== poolFilter) return false;
        if (!q) return true;
        return `${n.title}\n${n.subtitle || ""}\n${n.snippet || ""}\n${n.status}`.toLowerCase().includes(q);
      });
      return { query: input?.query ?? "", tookMs: 1.8, total: filtered.length, items: filtered.slice(0, input?.limit ?? 40) };
    }

    case "project-notes.entity.graph": {
      const searchRes = await call("project-notes.entity.search", { query: "", limit: 100, poolId: input?.poolId ?? null });
      const allNodes = searchRes.items;
      const tasks = allNodes.filter(n => n.kind === "task").map(node => ({
        node,
        depth: node.parentUid ? 1 : 0,
        parentUid: node.parentUid ?? null,
        childCount: allNodes.filter(c => c.kind === "task" && c.parentUid === node.uid).length,
        linkedSpaceUids: previewSpaces.filter(s => (s.tasks || []).some(t => t.itemId === node.id)).map(s => `space:${(s.entry || s).workspaceId}`),
        linkedDesignUids: previewDesigns.filter(d => d.noteId === node.id || (d.taskIds || []).includes(node.id)).map(d => `design:${d.key}/${d.slug}`),
      }));
      const spaces = allNodes.filter(n => n.kind === "space").map(node => {
        const sp = previewSpaces.find(s => (s.entry || s).workspaceId === node.id);
        const entry = sp?.entry || sp;
        return {
          node,
          archived: entry?.state === "archived",
          agentId: sp?.pages?.[0]?.agentId ?? null,
          linkedTaskUids: (sp?.tasks || []).map(t => `task:${t.itemId}`),
          linkedDesignUids: previewDesigns.filter(d => d.workspaceId === node.id).map(d => `design:${d.key}/${d.slug}`),
        };
      });
      const designs = allNodes.filter(n => n.kind === "design").map(node => {
        const d = previewDesigns.find(x => `${x.key}/${x.slug}` === node.id);
        return {
          node,
          versionCount: d?.versionCount || 2,
          branchCount: d?.branchCount || 1,
          currentVersionId: "v1",
          primaryVersionId: "v1",
          versions: [
            { id: "v1", label: d?.activeBaseline || "v1.0", branch: "main", parentId: null, isCurrent: true, isPrimary: true, baselineVersion: d?.activeBaseline || "v1.0", createdAt: node.updatedAt },
          ],
          decisions: allNodes.filter(x => x.kind === "decision" && x.parentUid === node.uid),
          linkedTaskUids: d?.noteId ? [`task:${d.noteId}`] : [],
          linkedSpaceUids: d?.workspaceId ? [`space:${d.workspaceId}`] : [],
        };
      });
      const edges = [];
      for (const d of designs) {
        for (const tUid of d.linkedTaskUids) edges.push({ id: `dt:${d.node.uid}->${tUid}`, relation: "design_task", fromUid: d.node.uid, toUid: tUid, role: "primary", mutable: true });
        for (const sUid of d.linkedSpaceUids) edges.push({ id: `ds:${d.node.uid}->${sUid}`, relation: "design_space", fromUid: d.node.uid, toUid: sUid, role: null, mutable: true });
      }
      for (const s of spaces) {
        for (const tUid of s.linkedTaskUids) edges.push({ id: `st:${s.node.uid}->${tUid}`, relation: "space_task", fromUid: s.node.uid, toUid: tUid, role: null, mutable: true });
      }
      return { focusUid: input?.focusUid ?? null, nodes: allNodes, edges, trees: { tasks, spaces, designs }, generatedAt: new Date(NOW).toISOString() };
    }

    case "project-notes.entity.backlinks": {
      const graph = await call("project-notes.entity.graph", { focusUid: input?.uid ?? null });
      const byUid = new Map(graph.nodes.map(n => [n.uid, n]));
      const node = byUid.get(input?.uid) ?? null;
      const incoming = graph.edges.filter(e => e.toUid === input?.uid && byUid.has(e.fromUid)).map(edge => ({ edge, node: byUid.get(edge.fromUid) }));
      const outgoing = graph.edges.filter(e => e.fromUid === input?.uid && byUid.has(e.toUid)).map(edge => ({ edge, node: byUid.get(edge.toUid) }));
      const allPeers = [...incoming, ...outgoing].map(x => x.node);
      return {
        node,
        incoming,
        outgoing,
        counts: {
          total: allPeers.length,
          task: allPeers.filter(n => n.kind === "task").length,
          design: allPeers.filter(n => n.kind === "design").length,
          space: allPeers.filter(n => n.kind === "space").length,
          decision: allPeers.filter(n => n.kind === "decision").length,
          prompt: allPeers.filter(n => n.kind === "prompt").length,
        },
      };
    }

    case "project-notes.entity.timeline":
      return {
        items: [
          {
            id: "ev-preview-1",
            uid: input?.uid ?? "task:preview",
            kind: "task",
            eventType: "task.summary",
            actor: "agent",
            title: pick("Verified FTS5 search & cross-tree backlinks", "完成 FTS5 全局检索与跨树反链校验"),
            timestamp: minutes(12),
            source: "task_summary",
            branch: "feat/v026",
            commit: "28aeb1b",
          },
          {
            id: "ev-preview-2",
            uid: input?.uid ?? "task:preview",
            kind: "decision",
            eventType: "decision.resolved",
            actor: "user",
            title: pick("Unified EntityNode projection over separated storage", "保留分库 + 上层统一 EntityNode 投影"),
            timestamp: hours(2),
            source: "design_decision",
            locked: true,
          },
        ],
      };

    case "project-notes.entity.link":
      return { ok: true };

    case "project-notes.entity.portfolio": {
      const searchRes = await call("project-notes.entity.search", { query: "", limit: 100 });
      const allNodes = searchRes.items;
      const poolsMap = new Map();
      for (const proj of projects) {
        if (proj.id === "__inbox__" || proj.retired) continue;
        poolsMap.set(proj.id, {
          poolId: proj.id,
          poolName: proj.name,
          color: "#2563eb",
          repoCount: proj.repoIds?.length ?? 1,
          activeSpaceCount: previewSpaces.filter(s => (s.entry || s).poolId === proj.id && (s.entry || s).state !== "archived").length,
          taskCounts: { inbox: 0, todo: 0, doing: 0, done: 0, total: 0, overdue: 0, completionRate: 0 },
          designCounts: { drafting: 0, inReview: 0, approved: 0, total: 0 },
          blockingDecisions: [],
          evidenceCount: 0,
          latestEvidence: [],
          health: "healthy",
          healthReasons: [],
          updatedAt: new Date(NOW).toISOString(),
        });
      }
      for (const n of allNodes) {
        const acc = n.poolId ? poolsMap.get(n.poolId) : null;
        if (!acc) continue;
        if (n.kind === "task") {
          acc.taskCounts.total += 1;
          if (n.status === "done") acc.taskCounts.done += 1;
          else if (n.status === "doing") acc.taskCounts.doing += 1;
          else if (n.status === "inbox") acc.taskCounts.inbox += 1;
          else acc.taskCounts.todo += 1;
        } else if (n.kind === "design") {
          acc.designCounts.total += 1;
          if (n.status === "approved") acc.designCounts.approved += 1;
          else if (n.status === "in_review") acc.designCounts.inReview += 1;
          else acc.designCounts.drafting += 1;
          acc.evidenceCount += 1;
          acc.latestEvidence.push({ kind: "baseline", title: `${n.title} (v1.0)`, ref: `${n.id}@v1.0`, entityUid: n.uid, updatedAt: n.updatedAt });
        } else if (n.kind === "decision" && n.status === "open") {
          acc.blockingDecisions.push({
            uid: n.uid,
            designId: `${n.meta?.designKey || "dsn"}/${n.meta?.designSlug || "design"}`,
            designKey: n.meta?.designKey || "dsn",
            designSlug: n.meta?.designSlug || "design",
            designTitle: n.subtitle || n.title,
            decisionId: n.meta?.decisionId || "d-preview",
            title: n.title,
            updatedAt: n.updatedAt,
          });
        }
      }
      const list = [...poolsMap.values()].map(p => {
        p.taskCounts.completionRate = p.taskCounts.total ? Math.round((p.taskCounts.done / p.taskCounts.total) * 100) : 0;
        if (p.blockingDecisions.length > 0) {
          p.health = "blocked";
          p.healthReasons = [pick(`${p.blockingDecisions.length} blocking decision(s)`, `${p.blockingDecisions.length} 项阻塞决策待拍板`)];
        } else if (p.designCounts.inReview > 0) {
          p.health = "at_risk";
          p.healthReasons = [pick(`${p.designCounts.inReview} design(s) in review`, `${p.designCounts.inReview} 份设计待评审确认`)];
        }
        return p;
      });
      const totalActiveTasks = list.reduce((s, p) => s + p.taskCounts.inbox + p.taskCounts.todo + p.taskCounts.doing, 0);
      const totalDoneTasks = list.reduce((s, p) => s + p.taskCounts.done, 0);
      const total = totalActiveTasks + totalDoneTasks;
      return {
        generatedAt: new Date(NOW).toISOString(),
        summary: {
          totalProjects: list.length,
          blockedProjects: list.filter(p => p.health === "blocked").length,
          atRiskProjects: list.filter(p => p.health === "at_risk").length,
          healthyProjects: list.filter(p => p.health === "healthy").length,
          totalActiveTasks,
          totalDoneTasks,
          overallCompletionRate: total ? Math.round((totalDoneTasks / total) * 100) : 0,
          totalDesigns: list.reduce((s, p) => s + p.designCounts.total, 0),
          approvedDesigns: list.reduce((s, p) => s + p.designCounts.approved, 0),
          totalBlockingDecisions: list.reduce((s, p) => s + p.blockingDecisions.length, 0),
          totalEvidence: list.reduce((s, p) => s + p.evidenceCount, 0),
        },
        projects: list,
      };
    }

    case "project-notes.entity.views.list":
      return {
        views: [
          { id: "builtin-blocking-decisions", name: pick("Open decisions", "待拍板决策"), layout: "list", filters: { kinds: ["decision"], statuses: ["open"] }, pinned: true, sortOrder: -30, builtin: true, createdAt: minutes(60), updatedAt: minutes(60) },
          { id: "builtin-active-work", name: pick("Active work & designs", "进行中任务与设计"), layout: "board", filters: { kinds: ["task", "design"] }, pinned: true, sortOrder: -20, builtin: true, createdAt: minutes(60), updatedAt: minutes(60) },
          { id: "builtin-cross-tree", name: pick("Cross-tree canvas", "跨树实体总览"), layout: "canvas", filters: { kinds: ["task", "design", "space"] }, pinned: false, sortOrder: -10, builtin: true, createdAt: minutes(60), updatedAt: minutes(60) },
        ],
      };

    case "project-notes.entity.views.save":
      return {
        view: {
          id: input?.id || `view-${Date.now().toString(36)}`,
          name: input?.name || "Saved view",
          layout: input?.layout || "list",
          filters: input?.filters || {},
          pinned: Boolean(input?.pinned),
          sortOrder: 0,
          builtin: false,
          createdAt: new Date(NOW).toISOString(),
          updatedAt: new Date(NOW).toISOString(),
        },
      };

    case "project-notes.entity.views.delete":
      return { ok: true, deleted: true };

    case "project-notes.entity.views.query": {
      const searchRes = await call("project-notes.entity.search", { query: input?.filters?.query ?? "", kinds: input?.filters?.kinds, limit: input?.limit ?? 120 });
      const items = searchRes.items;
      const layout = input?.layout || "list";
      const lanes = [
        { key: "active", label: pick("Active / Review", "进行中 / 评审中"), items: items.filter(i => ["doing", "in_review", "active", "open"].includes(i.status)) },
        { key: "queued", label: pick("Todo / Draft", "待启动 / 草稿"), items: items.filter(i => ["todo", "inbox", "drafting"].includes(i.status)) },
        { key: "completed", label: pick("Done / Approved", "已完成 / 已定版"), items: items.filter(i => ["done", "approved", "resolved"].includes(i.status)) },
      ].filter(l => l.items.length > 0);
      const tree = items.map(node => ({ node, depth: node.parentUid ? 1 : 0, parentUid: node.parentUid ?? null }));
      const graph = await call("project-notes.entity.graph", {});
      const uidSet = new Set(items.map(n => n.uid));
      const edges = graph.edges.filter(e => uidSet.has(e.fromUid) && uidSet.has(e.toUid));
      return { layout, total: items.length, items, lanes, tree, edges, generatedAt: new Date(NOW).toISOString() };
    }

    case "project-notes.task.fork_design_branch":
      return {
        taskId: input?.taskId ?? "task-preview",
        designId: input?.designId ?? "dsn-preview/flow",
        designKey: "dsn-preview",
        designSlug: "flow",
        branch: input?.branch ?? "task-preview",
        versionId: "v2",
        versionLabel: "v2",
        linkCreated: false,
      };

    case "project-notes.design.templates.list":
      return {
        templates: [
          { id: "arch-blueprint", name: pick("Architecture Blueprint", "系统架构与数据流蓝图"), description: pick("3-tier SVG architecture diagram", "三层架构 SVG 拓扑图"), archetype: "diagram", category: "architecture", theme: "editorial-paper", artboardCount: 1, tags: ["architecture"], source: "builtin" },
          { id: "api-contract", name: pick("API Contract Spec", "API 与数据契约规格"), description: pick("API endpoints & error matrix", "接口路径与错误码契约"), archetype: "spec", category: "api", theme: "minimal-tool", artboardCount: 1, tags: ["api"], source: "builtin" },
          { id: "mobile-prototype", name: pick("390px Mobile Prototype", "390px 移动交互原型"), description: pick("Mobile-first interactive flow", "移动优先单列交互原型"), archetype: "ui", category: "mobile", theme: "glass-ios", artboardCount: 1, tags: ["mobile"], source: "builtin" },
          { id: "data-dashboard", name: pick("Metrics Dashboard", "多指标数据与告警看板"), description: pick("Dark high-contrast KPI matrix", "深色高对比 KPI 指标看板"), archetype: "ui", category: "dashboard", theme: "obsidian-dark", artboardCount: 1, tags: ["dashboard"], source: "builtin" },
        ],
        warnings: [],
      };

    case "project-notes.design.templates.save":
      return {
        template: {
          id: input?.templateId ?? "custom-tpl",
          name: input?.name ?? "Custom template",
          description: input?.description ?? "",
          archetype: "ui",
          category: input?.category ?? "custom",
          artboardCount: 1,
          tags: input?.tags ?? [],
          source: "local",
          updatedAt: new Date(NOW).toISOString(),
        },
      };

    case "project-notes.design.templates.delete":
      return { ok: true, deleted: true };

    default:
      throw new Error(pick(`Unmocked preview RPC: ${method}`, `未模拟的 RPC：${method}`));
  }
}
