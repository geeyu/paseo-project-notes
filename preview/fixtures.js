// In-memory stand-in for the plugin server: realistic synthetic notes and the same RPC semantics as
// server/store.ts, server/dashboard.ts and server/launch.ts (revisions, expectedRevision, request replay,
// launch stages). `?scenario=` switches failure and timing modes. Every call is logged to __notesCalls.
import { inferFields } from "../shared/infer";
import workflowsDefaults from "../shared/workflows.defaults.json";
export const NOW = Date.parse("2026-09-23T15:00:00Z");
const minutes = value => new Date(NOW - value * 60_000).toISOString();
const hours = value => minutes(value * 60);
const days = value => minutes(value * 1440);
const scenario = new URLSearchParams(location.search).get("scenario") ?? "";
globalThis.__notesCalls = [];
/** A stand-in for a stored picture: the preview has no media files, only what a body reference would show. */
const PREVIEW_IMAGE = `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#c9d3df"/><rect x="24" y="24" width="272" height="132" rx="8" fill="#e8edf3"/><rect x="44" y="48" width="180" height="14" rx="4" fill="#8d9db1"/><rect x="44" y="74" width="232" height="10" rx="3" fill="#b3c0cf"/><rect x="44" y="92" width="196" height="10" rx="3" fill="#b3c0cf"/></svg>')}`;

const projects = [
  { id: "__inbox__", name: "随手记", path: "暂不归入项目的灵感" },
  { id: "prj_web", repoIds: ["prj_web"], name: "web-app", path: "/home/user/projects/web-app", kind: "git" },
  { id: "prj_checkout", repoIds: ["prj_checkout"], name: "checkout-service", path: "/home/user/projects/checkout-service", kind: "git" },
  { id: "prj_release", repoIds: ["prj_release"], name: "release-pipeline", path: "/home/user/projects/release-pipeline", kind: "git" },
  { id: "prj_monitor", repoIds: ["prj_monitor"], name: "infra-monitor", path: "/home/user/infra-monitor", kind: "directory" },
  { id: "prj_docs", repoIds: ["prj_docs"], name: "design-docs", path: "/home/user/projects/design-docs", kind: "git" },
  { id: "prj_retired_7f3a9c21", name: "历史项目 · 7f3a9c21", path: "项目已移除，手记仍保留", retired: true },
];

let sequence = 0;
const id = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
function note(projectId, kind, title, body, { status = "todo", high = false, pinned = false, updated = hours(1), created, deleted = null, parentId = null } = {}) {
  return { id: id(), projectId, revision: 1, kind, title, body, status, priority: high ? "high" : "normal", pinned, createdAt: created ?? updated, updatedAt: updated, deletedAt: deleted, completedAt: status === "done" ? updated : null, parentId };
}

const seed = [
  note("prj_web", "task", "弱网时给购物车加上重试提示", "手机网络差时提交偶尔 30 秒超时，界面只显示「同步中断」。\n\n![提交失败时的顶部提示](media/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png)\n\n- 超时后保留购物车内容\n- 顶部一行提示 + 重试\n- 不要自动重复提交\n\n验收清单：[retry-checklist.md](</home/user/projects/web-app/docs/retry-checklist.md>)", { high: true, pinned: true, updated: hours(2) }),
  note("prj_web", "task", "整理 2.0 迁移后的发布清单", "列出各个包的版本号、CHANGELOG，以及需要在真机上核对的流程。", { updated: days(1) }),
  note("prj_checkout", "task", "复核 checkout-service 压测报告", "对比 9 月 18 日与 9 月 20 日两次压测的 P99，确认连接池调整是否生效。", { high: true, updated: days(3) }),
  note("__inbox__", "task", "从随手记里挑三条想法转成任务", "", { updated: days(2) }),
  note("prj_release", "task", "排查 release-pipeline 夜间构建偶发失败", "失败都发生在拉取镜像阶段，怀疑是镜像仓库限流。先补日志，再看重试策略。", { status: "doing", updated: minutes(40) }),
  note("prj_monitor", "task", "重写 infra-monitor 的告警分级", "P0 直接电话，P1 发到值班群，P2 只进日报。", { status: "doing", pinned: true, updated: hours(5) }),
  note("prj_release", "task", "v2.4 发版与回滚演练", "", { status: "done", updated: days(4) }),
  note("prj_web", "task", "修复商品网格在 iPad 横屏下的列宽", "三列在 1024 px 宽时被挤压，商品标题只剩一行。", { status: "done", updated: days(6) }),
  note("prj_web", "task", "补齐 CLI 的 --json 输出文档", "", { status: "done", updated: days(8) }),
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
  note("prj_web", "task", "旧版购物车的拖拽实验", "用 PanResponder 做的原型，手机上和滚动手势冲突，先放弃。", { updated: days(10), deleted: days(2) }),
  note("__inbox__", "idea", "给每个项目配一张封面图", "", { updated: days(5), deleted: days(1) }),
  note("prj_docs", "prompt", "英文周报模板", "Summarize this week's progress in three bullet points…", { updated: days(20), deleted: days(7) }),
];
// A subtask under the retry task: the preview covers the badge, the parent trail and the child list.
seed.push(note("prj_web", "task", "补齐弱网重试的失败提示文案", "顶部提示区分「等待超时」和「是否未连上网络」，各自给出下一步。", { parentId: seed[0].id, updated: minutes(30) }));

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
// The library tree. Pool ids equal legacy board ids, which is exactly how a real board becomes a pool.
const taxonomy = {
  revision: 1,
  pools: scenario === "empty" ? [] : [
    { id: "prj_web", repoIds: ["prj_web"], name: "Web 应用", color: "blue", order: 0, createdAt: new Date(NOW).toISOString() },
    { id: "prj_checkout", repoIds: ["prj_checkout"], name: "管理平台", color: "violet", order: 1, createdAt: new Date(NOW).toISOString() },
    { id: "prj_monitor", repoIds: ["prj_monitor"], name: "监控", color: "green", order: 2, createdAt: new Date(NOW).toISOString() },
    { id: "prj_release", repoIds: ["prj_release"], name: "发布流程", color: "amber", order: 3, createdAt: new Date(NOW).toISOString() },
    { id: "prj_docs", repoIds: ["prj_docs"], name: "设计文档", color: "cyan", order: 4, createdAt: new Date(NOW).toISOString() },
    { id: "__inbox__", repoIds: ["prj_web"], name: "收集箱", color: "gray", order: 5, createdAt: new Date(NOW).toISOString() },
  ],
  filters: [],
};
for (const item of seed) {
  if (item.kind !== "task") continue;
  item.poolId = item.projectId;
  item.workType = /失败|修复|超时|告警|偶发|错误/.test(item.title) ? "bug" : /清单|文档|整理/.test(item.title) ? "chore" : "requirement";
}
const boards = new Map();
function board(projectId) {
  let value = boards.get(projectId);
  if (!value) { value = { projectId, revision: 0, items: [] }; boards.set(projectId, value); }
  return value;
}
if (scenario !== "empty") for (const item of seed) { const target = board(item.projectId); target.items.push(item); target.revision = Math.max(target.revision, 1); }
if (scenario === "many") {
  const kinds = ["task", "prompt", "idea"], statuses = ["todo", "doing", "done"];
  for (let index = 0; index < 180; index++) {
    const project = projects[1 + (index % 5)].id, kind = kinds[index % 3];
    board(project).items.push(note(project, kind, `批量条目 ${index + 1}：${kind === "task" ? "检查一个较长的任务标题在两行内如何截断，并确认卡片高度保持一致" : kind === "prompt" ? "常用提示词" : "一个想法"}`, "正文第一行，说明背景。\n第二行补充细节，用来确认摘要只显示一到两行。", { status: statuses[Math.floor(index / 3) % 3], updated: minutes(index * 37) }));
  }
}

let revisionCounter = 1;
/** The one-tap prompt setting (a host setting in Paseo). */
export const quickState = { revision: "quick-1", prompts: scenario === "empty" ? [] : [
  { projectId: "__inbox__", itemId: uuid(10), label: "代码评审：只看正确性", template: false, hidden: false, revision: 1 },
  { projectId: "prj_monitor", itemId: uuid(12), label: "排查线上告警", template: false, hidden: false, revision: 1 },
  { projectId: "prj_web", itemId: uuid(11), label: "写一条 CHANGELOG", template: false, hidden: false, revision: 1 },
] };
/** Launch records: started (agents live in preview/live.js), one whose agent was archived, one refused. */
const launchRecords = scenario === "empty" ? [] : [
  { launchId: "launch-preview-1", itemId: uuid(5), stage: "started", workspaceId: "wks_agent_7c21e0", agentId: "agent_7c21e0", error: null, at: new Date(NOW - 90 * 60_000).toISOString() },
  { launchId: "launch-preview-2", itemId: uuid(6), stage: "started", workspaceId: "wks_agent_51d2a4", agentId: "agent_51d2a4", error: null, at: new Date(NOW - 80 * 60_000).toISOString() },
  { launchId: "launch-preview-3", itemId: uuid(7), stage: "started", workspaceId: "wks_agent_93be10", agentId: "agent_93be10", error: null, at: new Date(NOW - 4 * 1440 * 60_000).toISOString() },
  { launchId: "launch-preview-4", itemId: uuid(1), stage: "started", workspaceId: "wks_archived", agentId: "agent_archived", error: null, at: new Date(NOW - 26 * 60 * 60_000).toISOString() },
  { launchId: "launch-preview-5", itemId: uuid(3), stage: "rejected", workspaceId: null, agentId: null, error: "所选 provider 当前不可用，请刷新模型列表。尚未创建工作区或代理。", at: new Date(NOW - 3 * 1440 * 60_000).toISOString() },
  { launchId: "launch-preview-6", itemId: uuid(2), stage: "started", workspaceId: "wks_ended", agentId: "agent_ended", error: null, at: new Date(NOW - 28 * 60 * 60_000).toISOString() },
];
const snapshot = value => structuredClone({ projectId: value.projectId, revision: value.revision, items: value.items });
const receipts = new Map();
const histories = new Map();
const launches = new Map();
let workflowState = { revision: 1, config: structuredClone(workflowsDefaults) };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
let dashboardCount = 0;

const agents = [
  { id: "implementation", name: "实现", provider: "omp", model: "acme/model-fast", modeId: "full", thinkingOptionId: "max", notes: "用于写代码、改代码、修 bug、跑测试，按任务说明直接开工。" },
  { id: "review", name: "审查", provider: "cursor", model: "composer-2.5", modeId: "agent", thinkingOptionId: "high", notes: "用于代码审查、方案复核与风险排查，给出可执行的修改意见。" },
  { id: "gemini-neon", name: "Gemini 4 Neon", provider: "antigravity", model: "gemini-4-neon", modeId: "ask", thinkingOptionId: "medium", notes: "用于架构讨论、资料调研与开放问题分析。" },
];
const providers = [
  { id: "claude", label: "Claude Code", status: "ready", error: null, defaultModeId: "default",
    models: [{ id: "opus-5.5", label: "Opus 5.5", isDefault: true, thinkingOptions: [{ id: "low", label: "低" }, { id: "medium", label: "中" }, { id: "high", label: "高" }], defaultThinkingOptionId: "medium" },
      { id: "sonnet-5", label: "Sonnet 5", isDefault: false, thinkingOptions: [], defaultThinkingOptionId: null }],
    modes: [{ id: "default", label: "默认" }, { id: "acceptEdits", label: "自动接受编辑" }, { id: "plan", label: "计划模式" }] },
  { id: "codex", label: "Codex", status: "ready", error: null, defaultModeId: "auto",
    models: [{ id: "gpt-5.5", label: "GPT-5.5", isDefault: true, thinkingOptions: [{ id: "medium", label: "中" }, { id: "high", label: "高" }], defaultThinkingOptionId: "medium" }],
    modes: [{ id: "auto", label: "自动" }, { id: "read-only", label: "只读" }] },
  { id: "opencode", label: "OpenCode", status: "unavailable", error: "找不到 opencode 命令，请先在这台主机上安装。", models: [], modes: [], defaultModeId: null },
];
function progress(launch) {
  const stages = scenario === "launch-hold" ? ["creating_workspace", "workspace_ready", "creating_agent"] : ["creating_workspace", "workspace_ready", "creating_agent", "agent_ready", "sending", "started"];
  let index = 0;
  const step = () => {
    if (scenario === "launch-reject") { Object.assign(launch, { stage: "rejected", error: "所选 provider 当前不可用，请刷新模型列表。尚未创建工作区或代理，可以修改选项后重试。" }); return; }
    const stage = stages[index++];
    if (!stage) return;
    launch.stage = stage;
    if (stage === "workspace_ready") launch.workspaceId = "wks_5d2f8a41c7e9";
    if (stage === "agent_ready") launch.agentId = "agent_0f41c9d2";
    setTimeout(step, 450);
  };
  setTimeout(step, 450);
}

// Design gallery fixtures: real, archived (filtered out) and report entries, covering all four lifecycle badges.
const previewDesigns = [
  { key: "note-preview-1", slug: "result-page", title: "结果页改版", description: "结果页结论与操作按钮布局调整", summary: "结果页展示分析结论与下一步操作，补齐异常状态提示。", commit: "a1b2c3d4e5f6", createdAt: new Date(NOW - 30 * 60_000).toISOString(), updatedAt: new Date(NOW - 30 * 60_000).toISOString(), archived: false, live: true, agentId: null, noteId: "note-preview-1", noteTitle: "结果页文案调整", poolId: "prj_web", poolName: "Web 应用", taskStatus: "doing", lifecycleState: "in_review", workingVersion: "v1.0", openDecisions: 2, commentCount: 3, reportCount: 1, stageTitles: ["结果页总览", "异常状态"], artboardCount: 2, artboards: ["结果页 · 默认", "结果页 · 有详情"], artboardRefs: [
    { id: "default", title: "结果页 · 默认", file: "default.html", width: 1440 },
    { id: "diagnosed", title: "结果页 · 有详情", file: "diagnosed.html", width: 1440 },
  ] },
  { key: "note-preview-2", slug: "login", title: "统一登录失败提示", description: "登录失败提示文案与重试入口", summary: "统一登录失败提示文案，提供重试入口与验证码过期状态。", commit: "d4e5f6a7b8c9", createdAt: new Date(NOW - 26 * 60 * 60_000).toISOString(), updatedAt: new Date(NOW - 26 * 60 * 60_000).toISOString(), archived: true, noteId: "note-preview-2", noteTitle: "统一登录失败提示", poolId: "prj_checkout", poolName: "管理平台", taskStatus: "done", lifecycleState: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", artboardCount: 1, artboards: ["登录 · 失败"], artboardRefs: [{ id: "login-error", title: "登录 · 失败", file: "login.html", width: 1440 }] },
  { key: "note-preview-3", slug: "flow", title: "核心链路架构", description: "输入、处理、校验到报告的全链路", summary: "梳理请求输入、核心处理与结果页状态机，约定超时降级策略。", commit: "b2c3d4e5f6a7", createdAt: new Date(NOW - 2 * 60 * 60_000).toISOString(), updatedAt: new Date(NOW - 2 * 60 * 60_000).toISOString(), archived: false, live: true, agentId: null, noteId: "note-preview-3", noteTitle: "核心接口重构", poolId: "prj_web", poolName: "Web 应用", lifecycleState: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", needsDevSync: true, reportCount: 2, stageTitles: ["业务流程图", "数据模型", "状态机", "降级策略"], artboardCount: 4, artboards: ["业务流程图", "数据模型", "状态机", "降级策略"], artboardRefs: [
    { id: "flow", title: "业务流程图", file: "default.html", width: 1440 },
    { id: "model", title: "数据模型", file: "diagnosed.html", width: 1440 },
  ] },
  { key: "ws-preview-4", slug: "plugin-rework", title: "项目插件全端体验重构", description: "移动端与桌面端统一的交互体验", summary: "移动端与桌面端统一设计横条卡、任务详情与会话管理体验。", commit: "c3d4e5f6a7b8", createdAt: new Date(NOW - 26 * 60 * 60_000).toISOString(), updatedAt: new Date(NOW - 26 * 60 * 60_000).toISOString(), archived: false, live: true, agentId: null, poolId: "prj_docs", poolName: "设计文档", lifecycleState: "approved", activeBaseline: "v1.0", workingVersion: "v1.0", reportCount: 0, stageTitles: ["画布底栏", "批注输入", "卡片重排", "导出重构"], artboardCount: 7, artboards: ["画布底栏", "批注输入", "卡片重排", "导出重构"], artboardRefs: [{ id: "rework", title: "画布底栏", file: "default.html", width: 1440 }] },
  { key: "note-preview-5", slug: "motion", title: "信息卡片动效权重梳理", description: "首屏、翻转与完成反馈的动效节奏", summary: "梳理信息卡片首屏入场、翻转与完成反馈的动效节奏。", commit: "d4e5f6a7b8c9", createdAt: new Date(NOW - 27 * 60 * 60_000).toISOString(), updatedAt: new Date(NOW - 27 * 60 * 60_000).toISOString(), archived: false, live: true, agentId: null, noteId: "note-preview-5", noteTitle: "动效出现位置与权重", poolId: "prj_checkout", poolName: "管理平台", lifecycleState: "revising", workingVersion: "v1.1", reportCount: 0, stageTitles: ["首屏入场", "卡片翻转", "完成反馈"], artboardCount: 3, artboards: ["首屏入场", "卡片翻转", "完成反馈"], artboardRefs: [{ id: "motion", title: "首屏入场", file: "default.html", width: 1440 }] },
  { key: "ws-preview-6", slug: "hello", title: "Hello World 演示卡片", description: "单页演示", summary: "验证手机端画布标注与最小交互演示。", commit: "e5f6a7b8c9d0", createdAt: new Date(NOW - 2 * 1440 * 60_000).toISOString(), updatedAt: new Date(NOW - 2 * 1440 * 60_000).toISOString(), archived: false, live: true, agentId: null, poolId: "prj_monitor", poolName: "监控", lifecycleState: "drafting", workingVersion: "v0.1", reportCount: 0, stageTitles: ["Hello World"], artboardCount: 1, artboards: ["Hello World"], artboardRefs: [{ id: "hello", title: "Hello World", file: "default.html", width: 390, height: 844 }] },
  { key: "ws-preview-7", slug: "export-panel", title: "导出面板独立探索", description: "未归类设计稿", summary: "独立探索分享管理与导出面板的极简流程。", commit: "f6a7b8c9d0e1", createdAt: new Date(NOW - 3 * 1440 * 60_000).toISOString(), updatedAt: new Date(NOW - 3 * 1440 * 60_000).toISOString(), archived: false, live: true, agentId: null, poolId: null, lifecycleState: "drafting", workingVersion: "v0.1", reportCount: 0, stageTitles: ["导出流程"], artboardCount: 2, artboards: ["导出流程", "分享结果"], artboardRefs: [{ id: "export", title: "导出流程", file: "default.html", width: 1440 }] },
];

const previewExports = [
  { id: "exp-preview-1", url: "http://192.168.1.20:18788/s/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/", dir: "/tmp/export", title: "核心链路架构", scope: "design", designKey: "note-preview-3", designSlug: "flow", createdAt: new Date(NOW - 12 * 60_000).toISOString(), snapshotAt: new Date(NOW - 12 * 60_000).toISOString(), shareId: "a".repeat(32), host: "192.168.1.20", port: 18788, status: "serving" },
  { id: "exp-preview-2", url: "http://192.168.1.20:18788/s/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/", dir: "/tmp/export", title: "旧导出记录", scope: "board", createdAt: new Date(NOW - 2 * 1440 * 60_000).toISOString(), snapshotAt: new Date(NOW - 2 * 1440 * 60_000).toISOString(), shareId: "b".repeat(32), host: "192.168.1.20", port: 18788, status: "stopped" },
];
let exportSequence = 2;
const previewHostCandidates = [
  { address: "192.168.1.20", kind: "lan", label: "局域网 en0" },
  { address: "100.64.0.10", kind: "virtual", label: "虚拟网卡 utun4" },
  { address: "127.0.0.1", kind: "local", label: "本机" },
];
let previewShareConfig = { mode: "lan" };

export async function call(method, input) {
  globalThis.__notesCalls.push({ method, input: structuredClone(input) });
  await wait(scenario === "slow" && method === "project-notes.dashboard" ? 3_600_000 : scenario === "slow-write" && method === "project-notes.write" ? 1_500 : 60);
  switch (method) {
    case "project-notes.prompt.environment": return { languages: input.projectId === "__inbox__" ? [] : ["TypeScript"], testCommands: input.projectId === "__inbox__" ? [] : ["npm run test"], notices: [] };
    case "project-notes.media.read": return { images: input.refs.map(ref => ({ ref, dataUrl: PREVIEW_IMAGE, width: 320, height: 180 })) };
    case "project-notes.file.read": return { kind: "text", name: input.path.split("/").at(-1), path: input.path, size: 412, mime: "text/markdown",
      text: "# 弱网重试验收清单\n\n- [x] 断网后提交，购物车内容仍在\n- [x] 顶部提示可关闭\n- [ ] 重试成功后不再提示\n- [ ] 连续快速点按只提交一次\n", truncated: false };
    case "project-notes.analyze": {
      if (scenario === "ai") return { suggestion: { title: "AI 整理的标题", workType: "bug", priority: "high", tags: ["AI"], poolId: null }, source: "ai" };
      return { suggestion: inferFields({ body: input.body, title: input.title, kind: input.kind, pools: input.pools, knownTags: input.knownTags }), source: "local" };
    }
    case "project-notes.taxonomy.read": return structuredClone(taxonomy);
    case "project-notes.taxonomy.write": {
      const next = structuredClone(taxonomy);
      const op = input.operation;
      if (op.type === "pool.create") next.pools.push({ id: `pool:${uuid(++sequence + 500)}`, name: op.name, color: op.color ?? "blue", order: next.pools.length, createdAt: new Date(NOW).toISOString(), repoIds: [] });
      if (op.type === "pool.update") { const pool = next.pools.find(value => value.id === op.id); if (pool && op.name) pool.name = op.name; if (pool && op.repoIds) pool.repoIds = op.repoIds; }
      if (op.type === "pool.delete") next.pools = next.pools.filter(value => value.id !== op.id);
      if (op.type === "filter.create") next.filters.push({ ...op.filter, id: `filter:${uuid(++sequence + 900)}` });
      if (op.type === "filter.update") next.filters = next.filters.map(value => value.id === op.id ? { ...op.filter, id: op.id } : value);
      if (op.type === "filter.move") {
        const index = next.filters.findIndex(value => value.id === op.id);
        const [moved] = next.filters.splice(index, 1);
        next.filters.splice(Math.min(next.filters.length, Math.max(0, index + op.delta)), 0, moved);
      }
      if (op.type === "filter.delete") next.filters = next.filters.filter(value => value.id !== op.id);
      // The write lands, so a second change in the same session sees the first (the real store behaves this way).
      next.revision = taxonomy.revision + 1;
      Object.assign(taxonomy, next);
      return structuredClone(next);
    }
    case "project-notes.history": return { versions: structuredClone(histories.get(input.itemId) ?? []), missing: false, missingCount: 0, itemRevision: board(input.projectId).items.find(item => item.id === input.itemId)?.revision ?? 1 };
    case "project-notes.dashboard": {
      dashboardCount++;
      if (scenario === "error") throw new Error("连接主机超时，请检查网络后重试。");
      if (scenario === "stale" && dashboardCount > 1) throw new Error("网络已断开");
      const revision = `rev-${revisionCounter}`;
      if (input.revision === revision && !input.refreshProjectIds?.length) return { unchanged: true, revision };
      return { ...(input.revision ? { mode: "delta", baseRevision: input.revision } : { mode: "full" }), revision, projects, boards: [...boards.values()].map(snapshot) };
    }
    case "project-notes.write": {
      if (scenario === "write-error") throw new Error("这条记录已在另一台设备更新。你的草稿仍保留，请刷新记录后重新编辑。");
      const target = board(input.projectId), operation = input.operation, hash = JSON.stringify(operation);
      const receipt = receipts.get(input.requestId);
      if (receipt) {
        if (receipt.hash !== hash) throw new Error("请求标识已用于另一项修改，请刷新后重试。");
        return { board: snapshot(target), itemId: receipt.itemId, replayed: true };
      }
      const now = new Date().toISOString();
      let itemId;
      if (operation.type === "create") {
        itemId = crypto.randomUUID();
        target.items.unshift({ ...operation.fields, id: itemId, projectId: input.projectId, revision: 1, createdAt: now, updatedAt: now, deletedAt: null });
      } else if (operation.type === "emptyTrash") {
        if (target.revision !== operation.expectedRevision) throw new Error("回收站已在另一台设备更新，请刷新后重新确认。");
        for (const item of target.items.filter(item => item.deletedAt)) histories.delete(item.id);
        target.items = target.items.filter(item => !item.deletedAt); itemId = "";
      } else {
        itemId = operation.id;
        const index = target.items.findIndex(item => item.id === operation.id);
        if (index < 0) throw new Error("这条记录已不存在，请刷新。");
        const existing = target.items[index];
        if (existing.revision !== operation.expectedRevision) throw new Error("这条记录已在另一台设备更新。你的草稿仍保留，请刷新记录后重新编辑。");
        if (operation.type !== "restore" && operation.type !== "purge" && existing.deletedAt) throw new Error("这条记录已在回收站，请先恢复。");
        if (operation.type === "restore" && !existing.deletedAt) throw new Error("这条记录已经恢复，请刷新。");
        if (operation.type === "purge") {
          if (!existing.deletedAt) throw new Error("请先把这条记录移入回收站。");
          target.items.splice(index, 1); histories.delete(existing.id);
        } else {
          const history = histories.get(existing.id) ?? [];
          const restored = operation.type === "restoreVersion" ? history.find(version => version.revision === operation.revision) : null;
          if (operation.type === "restoreVersion" && !restored) throw new Error("这个修改快照已不存在，请刷新。");
          const changes = operation.type === "update" ? operation.fields : operation.type === "repairHistory" ? {} : restored ? { kind: restored.kind, title: restored.title, body: restored.body, status: restored.status, priority: restored.priority, pinned: restored.pinned } : { deletedAt: operation.type === "delete" ? now : null };
          if (changes.status !== undefined) changes.completedAt = changes.status === "done" ? existing.completedAt ?? now : null;
          if (["title", "body", "kind"].some(key => key in changes && changes[key] !== existing[key])) {
            history.push({ kind: existing.kind, title: existing.title, body: existing.body, status: existing.status, priority: existing.priority, pinned: existing.pinned, revision: existing.revision, updatedAt: existing.updatedAt, deletedAt: existing.deletedAt });
            histories.set(existing.id, history.slice(-10));
          }
          target.items[index] = { ...existing, ...changes, historyCount: histories.get(existing.id)?.length ?? 0, revision: existing.revision + 1, updatedAt: now };
        }
      }
      target.revision++; revisionCounter++;
      receipts.set(input.requestId, { hash, itemId });
      return { board: snapshot(target), itemId, replayed: false };
    }
    case "project-notes.launch-options": {
      const launchable = projects.filter(project => project.kind).map(({ id: projectId, name, path, kind }) => ({ id: projectId, name, path, kind }));
      const project = launchable.find(value => value.id === input.projectId) ?? null;
      if (scenario === "options-error" && project) throw new Error("读取代理选项超时，请稍后重新读取。");
      return project ? { projects: launchable, project, providers, agents } : { projects: launchable, project: null, providers: [], agents };
    }
    case "project-notes.orchestrate": {
      const existing = launches.get(input.launchId);
      if (existing) return { ...existing, replayed: true };
      const launch = { launchId: input.launchId, stage: "prepared", workspaceId: null, agentId: null, error: null };
      launches.set(input.launchId, launch);
      progress(launch);
      return { ...launch, replayed: false };
    }
    case "project-notes.launch": {
      const existing = launches.get(input.launchId);
      if (existing) return { ...existing, replayed: true };
      const launch = { launchId: input.launchId, stage: "prepared", workspaceId: null, agentId: null, error: null };
      launches.set(input.launchId, launch);
      progress(launch);
      return { ...launch, replayed: false };
    }
    case "project-notes.bindable-workspaces": return { workspaces: [
      { id: "wks_external", name: "外部工作区", title: "外部工作区", projectId: "prj_web", projectName: "web-app", directory: "/tmp/external", status: "running", activityAt: new Date(NOW - 5 * 60_000).toISOString(), agentId: "agent_7c21e0", agentTitle: "外部会话", provider: "claude" },
    ] };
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
      if (input.itemId) return { revision: "launches-1", records: launchRecords.filter(record => record.itemId === input.itemId),
        agents: input.itemId === uuid(1) ? [{ agentId: "agent_archived", launchId: "launch-preview-4", workspaceId: "wks_archived", title: "弱网重试提示", provider: "claude", status: "idle", archivedAt: new Date(NOW - 20 * 60 * 60_000).toISOString(), createdAt: launchRecords[3].at, updatedAt: launchRecords[3].at }] : [] };
      return input.revision === "launches-1" ? { unchanged: true, revision: "launches-1" } : { revision: "launches-1", records: launchRecords };
    }
    case "project-notes.launch-restore": {
      const record = launchRecords.find(entry => entry.launchId === input.launchId);
      if (record) { record.archivedAt = null; }
      return { mode: "restored", agentId: input.agentId ?? record?.agentId ?? null, workspaceId: input.workspaceId ?? record?.workspaceId ?? null };
    }
    case "project-notes.report.list": return { exports: structuredClone(previewExports), shareConfig: structuredClone(previewShareConfig), hostCandidates: structuredClone(previewHostCandidates) };
    case "project-notes.report.share-config": {
      previewShareConfig = { mode: input.mode, ...(input.customOrigin ? { customOrigin: input.customOrigin } : {}) };
      return structuredClone(previewShareConfig);
    }
    case "project-notes.report.export": {
      const id = `exp-preview-${++exportSequence}`;
      const isStatic = input.mode === "static";
      const shareId = String(exportSequence).padStart(32, "a");
      const design = input.scope?.kind === "design" ? previewDesigns.find(entry => entry.slug === input.scope.slug && (!input.scope.key || entry.key === input.scope.key)) : null;
      const title = input.title || design?.title || "设计分享";
      const now = new Date(NOW).toISOString();
      const record = {
        id, url: isStatic ? `file:///Users/demo/exports/${id}/index.html` : `http://192.168.1.20:18788/s/${shareId}/`, dir: `/tmp/export/${id}`, title,
        ...(input.scope?.kind === "design" ? { scope: "design", designKey: input.scope.key ?? design?.key, designSlug: input.scope.slug } : { scope: "board" }),
        createdAt: now, snapshotAt: now, shareId, host: isStatic ? "" : "192.168.1.20", port: isStatic ? 0 : 18788, status: isStatic ? "exported" : "serving",
      };
      if (!isStatic) previewExports.push(record);
      return record;
    }
    case "project-notes.report.stop": {
      const target = previewExports.find(entry => entry.id === input.id);
      if (target) target.status = "stopped";
      return { id: input.id, status: "stopped", serverStopped: true };
    }
    case "settings.quick-prompts.read": return { status: "ready", values: { prompts: quickState.prompts }, revision: quickState.revision };
    case "settings.quick-prompts.write": {
      if (input.revision !== quickState.revision) return { status: "conflict", error: "Settings changed on another client. Reload before saving again." };
      const revision = `quick-${Number(quickState.revision.slice(6)) + 1}`;
      Object.assign(quickState, { prompts: structuredClone(input.values.prompts), revision });
      return { status: "saved", values: input.values, revision };
    }
    case "project-notes.quick.note": {
      const found = board(input.projectId).items.find(item => item.id === input.itemId && !item.deletedAt && item.kind === "prompt");
      return found ? { ...structuredClone(found), projectName: projects.find(project => project.id === input.projectId)?.name ?? "" } : null;
    }
    case "project-notes.workflows.read": return { revision: workflowState.revision, config: structuredClone(workflowState.config), defaults: structuredClone(workflowsDefaults), issues: [] };
    case "project-notes.workflows.write": {
      if (input.expectedRevision !== workflowState.revision) throw new Error("工作流配置已被另一处修改，请刷新后重新保存。");
      workflowState = { revision: workflowState.revision + 1, config: structuredClone(input.config) };
      return { revision: workflowState.revision, config: structuredClone(workflowState.config), defaults: structuredClone(workflowsDefaults), issues: [] };
    }
    case "project-notes.design-library.list": return { designs: structuredClone(previewDesigns) };
    case "project-notes.design-library.update-meta": {
      const target = previewDesigns.find(design => design.key === input.key && design.slug === input.slug);
      if (!target) throw new Error(`设计不存在：${input.key}/${input.slug}`);
      if (input.title !== undefined) target.title = input.title;
      if (input.poolId !== undefined) {
        target.poolId = input.poolId;
        target.poolName = input.poolId ? taxonomy.pools.find(pool => pool.id === input.poolId)?.name : undefined;
      }
      if (input.noteId !== undefined) {
        target.noteId = input.noteId ?? undefined;
        target.noteTitle = input.noteId ? [...boards.values()].flatMap(snapshot => snapshot.items).find(item => item.id === input.noteId)?.title ?? target.noteTitle : undefined;
      }
      if (input.lifecycleState !== undefined) {
        target.lifecycleState = input.lifecycleState;
        if (input.lifecycleState === "approved" && !target.activeBaseline) target.activeBaseline = target.workingVersion ?? "v1.0";
      }
      if (input.archived !== undefined) target.archived = Boolean(input.archived);
      target.updatedAt = new Date(NOW).toISOString();
      return { key: target.key, slug: target.slug, title: target.title, poolId: target.poolId ?? null, noteId: target.noteId ?? null, lifecycleState: target.lifecycleState, archived: Boolean(target.archived), updatedAt: target.updatedAt };
    }
    case "project-notes.design-library.start-design": {
      const created = { key: input.noteId ? `note-${input.noteId}` : `ws-preview-${previewDesigns.length + 1}`, slug: `design-${previewDesigns.length + 1}`, title: input.brief.slice(0, 24), description: input.brief, commit: "", createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(), archived: false, live: true, agentId: "agent_design_preview", ...(input.noteId ? { noteId: input.noteId } : {}), ...(input.poolId ? { poolId: input.poolId, poolName: taxonomy.pools.find(pool => pool.id === input.poolId)?.name } : {}), lifecycleState: "drafting", workingVersion: "v0.1", stageTitles: [], artboardCount: 0, artboards: [], artboardRefs: [] };
      previewDesigns.unshift(created);
      return { agentId: "agent_design_preview", workspaceId: "wks_design_preview", ...(input.noteId ? { noteId: input.noteId } : {}) };
    }
    case "project-notes.design-library.clean": {
      const index = previewDesigns.findIndex(design => design.key === input.key && design.slug === input.slug);
      if (index >= 0) previewDesigns.splice(index, 1);
      return { removed: [`${input.key}/${input.slug}`], commit: null };
    }
    case "project-notes.design-library.artboard": {
      const titles = { "default.html": "结果页 · 默认", "diagnosed.html": "结果页 · 有诊断", "login.html": "登录 · 失败" };
      const title = titles[input.file] ?? input.file;
      return { html: `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f5f6f8;color:#111827}.page{padding:48px 56px;max-width:1200px;margin:0 auto}.kicker{color:#2563eb;font-weight:700;font-size:14px;letter-spacing:.08em;text-transform:uppercase}.h1{font-size:44px;font-weight:800;margin:12px 0 8px}.sub{color:#6b7280;font-size:18px}.card{margin-top:32px;background:#fff;border:1px solid #e5e7eb;border-radius:18px;padding:28px;display:grid;grid-template-columns:1fr 1fr;gap:24px}.box{border:1px solid #e5e7eb;border-radius:14px;padding:20px;background:#fafafa}.box h3{margin:0 0 8px;font-size:18px}.box p{margin:0;color:#6b7280;line-height:1.6}.btn{margin-top:20px;display:inline-block;background:#2563eb;color:#fff;padding:12px 20px;border-radius:10px;font-weight:600}.row{display:flex;gap:12px;margin-top:20px}.tag{font-size:12px;background:#eef2ff;color:#3730a3;border-radius:999px;padding:4px 10px}</style></head><body><div class="page"><div class="kicker">设计稿预览 · ${title}</div><h1>${title}</h1><p class="sub">这是设计库里的真实画板 HTML，在沙盒 iframe 中按设计宽度渲染。</p><div class="card"><div class="box"><h3>诊断结论</h3><p>结果页的诊断结论改为两行，操作按钮从底部搬到结论下方。</p><div class="row"><span class="tag">需求</span><span class="tag">项目 Web 应用</span><span class="tag">高优</span></div><div class="btn">查看诊断</div></div><div class="box"><h3>操作按钮</h3><p>按钮位置随结论移动，窄屏自动换行。</p><div class="row"><span class="tag">设计快照</span><span class="tag">可回看</span></div></div></div></div></body></html>`, artboardId: input.file, title, width: 1440 };
    }
    case "project-notes.canvas.list_designs": {
      const key = input.workspaceId.startsWith("pn:key:") ? input.workspaceId.slice(7) : null;
      const owned = key ? previewDesigns.filter(design => design.key === key) : [];
      const list = (owned.length ? owned : previewDesigns.slice(0, 1)).map(design => ({ slug: design.slug, title: design.title, kind: "prototype", artboards: design.artboardCount ?? 0, openComments: 0, error: null }));
      return { initialized: true, designs: list.length ? list : [{ slug: "result-page", title: "结果页改版", kind: "prototype", artboards: 2, openComments: 1, error: null }], version: "preview-v1" };
    }
    case "project-notes.canvas.get_design_version": return { version: "preview-v1" };
    case "project-notes.canvas.get_design": {
      const live = input.workspaceId.startsWith("pn:key:");
      const resultPages = {
        "default.html": `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif;background:#f5f6f8;color:#111827}.page{padding:48px 56px;max-width:1200px;margin:0 auto}.kicker{color:#2563eb;font-weight:700;font-size:14px;letter-spacing:.08em}.h1{font-size:44px;font-weight:800;margin:12px 0 8px}.sub{color:#6b7280;font-size:18px}.card{margin-top:32px;background:#fff;border:1px solid #e5e7eb;border-radius:18px;padding:28px;display:grid;grid-template-columns:1fr 1fr;gap:24px}.box{border:1px solid #e5e7eb;border-radius:14px;padding:20px;background:#fafafa}.box h3{margin:0 0 8px;font-size:18px}.box p{margin:0;color:#6b7280;line-height:1.6}.btn{margin-top:24px;display:inline-flex;padding:12px 22px;border-radius:12px;background:#2563eb;color:#fff;font-weight:600;border:0}</style></head><body><main class="page" data-dc-id="result-default"><div class="kicker" data-dc-id="kicker">示例产品 · 结果页</div><h1 class="h1" data-dc-id="title">已完成检查，共发现 3 处待处理项</h1><p class="sub" data-dc-id="subtitle">按严重程度排好了修改顺序，逐条处理即可。</p><section class="card" data-dc-id="summary"><div class="box" data-dc-id="issue-1"><h3>第 1 项 · 边界未覆盖</h3><p>关键异常分支未补齐，建议补充重试与降级说明。</p></div><div class="box" data-dc-id="issue-2"><h3>第 2 项 · 单位格式不一致</h3><p>图表与导出明细的单位需要统一。</p></div></section><button class="btn" data-dc-id="next" onclick="document.querySelector('[data-dc-id=title]').textContent='已进入逐项检查'">开始逐项检查</button></main></body></html>`,
        "diagnosed.html": `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif;background:#eef2ff;color:#1e1b4b}.page{padding:48px 56px;max-width:1200px;margin:0 auto}.kicker{color:#4338ca;font-weight:700;font-size:14px}.h1{font-size:44px;font-weight:800;margin:12px 0 8px}.card{margin-top:28px;background:#fff;border:1px solid #c7d2fe;border-radius:18px;padding:26px}.row{display:flex;gap:12px;align-items:center;padding:14px 0;border-top:1px dashed #c7d2fe}.badge{background:#dcfce7;color:#166534;border-radius:999px;padding:4px 10px;font-size:13px;font-weight:600}</style></head><body><main class="page" data-dc-id="result-diagnosed"><div class="kicker" data-dc-id="kicker">示例产品 · 结果详情</div><h1 class="h1" data-dc-id="title">检查结论：主流程通过，细节需修正</h1><section class="card" data-dc-id="findings"><div class="row" data-dc-id="finding-1"><span class="badge">已定位</span><span>第 1 项缺少关键异常分支</span></div><div class="row" data-dc-id="finding-2"><span class="badge">已定位</span><span>第 2 项单位格式不统一</span></div></section></main></body></html>`,
      };
      const loginPages = {
        "login.html": `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",sans-serif;background:#fff7ed;color:#7c2d12}.page{padding:48px 56px;max-width:900px;margin:0 auto}.h1{font-size:40px;font-weight:800;margin:8px 0 12px}.box{background:#fff;border:1px solid #fdba74;border-radius:16px;padding:24px}.btn{margin-top:20px;padding:12px 22px;border-radius:10px;background:#ea580c;color:#fff;border:0;font-weight:600}</style></head><body><main class="page" data-dc-id="login-error"><h1 class="h1" data-dc-id="title">登录失败：验证码已过期</h1><div class="box" data-dc-id="hint">请重新获取验证码，或使用密码登录。</div><button class="btn" data-dc-id="retry" onclick="document.querySelector('[data-dc-id=hint]').textContent='已重新发送验证码'">重新获取</button></main></body></html>`,
      };
      const pages = live ? resultPages : loginPages;
      const workspaceKey = live ? input.workspaceId.slice(7) : null;
      const target = previewDesigns.find(design => (workspaceKey ? design.key === workspaceKey : true) && design.slug === input.slug)
        ?? previewDesigns.find(design => design.slug === input.slug)
        ?? previewDesigns[0];
      const manifest = target
        ? { version: 1, title: target.title, kind: "prototype", ...(target.description ? { description: target.description } : {}), artboards: (target.artboardRefs?.length ? target.artboardRefs : [{ id: "default", title: target.title, file: "default.html", width: 1440 }]).map(artboard => ({ id: artboard.id, title: artboard.title, file: artboard.file, ...(artboard.width ? { width: artboard.width } : {}) })) }
        : live
          ? { version: 1, title: "结果页改版", kind: "prototype", description: "结果页结论与操作按钮布局调整", artboards: [
              { id: "default", title: "结果页 · 默认", file: "default.html", width: 1440 },
              { id: "diagnosed", title: "结果页 · 有详情", file: "diagnosed.html", width: 1440 },
            ] }
          : { version: 1, title: "统一登录失败提示", kind: "prototype", artboards: [{ id: "login-error", title: "登录 · 失败", file: "login.html", width: 1440 }] };
      const artboards = manifest.artboards.map(artboard => ({
        ...artboard, kind: "html", html: pages[artboard.file] ?? pages["default.html"] ?? resultPages["default.html"], image: null, error: null, version: "preview-v1", source: "preview-source",
      }));
      const comments = live ? [{
        id: "c-prev0001", number: 1, body: "仓库下拉这里要显示默认来自需求池，不要让用户以为只能选一个。", status: "pending", createdAt: NOW,
        anchor: { artboardId: "default", dcId: "kicker", path: "body > main:nth-of-type(1) > div:nth-of-type(1)", tag: "div", text: "示例产品 · 结果页", html: '<div class="kicker" data-dc-id="kicker">示例产品 · 结果页</div>', rect: { x: 56, y: 48, width: 180, height: 20 } },
      }] : [];
      const stages = [{ id: "screens", title: "01 页面设计", kind: "screens", order: 1 }];
      const workflow = {
        version: 1,
        state: target?.lifecycleState ?? "drafting",
        workingVersion: target?.workingVersion ?? "v0.1",
        activeBaseline: target?.activeBaseline ?? null,
        updatedAt: new Date(NOW).toISOString(),
        decisions: [],
        baselines: [],
        pendingChanges: [],
      };
      return {
        slug: input.slug,
        directory: live ? `~/.paseo/plugin-data/paseo-project-notes/designs/${workspaceKey ?? "note-preview-1"}` : "~/.paseo/plugin-data/paseo-project-notes/designs/note-preview-2",
        manifest,
        error: null,
        commentsError: null,
        artboards,
        comments,
        tweakValues: {},
        version: "preview-v1",
        stages,
        workflow,
        reports: [],
        devAgents: [],
      };
    }
    case "project-notes.canvas.add_comment":
      return { comment: { id: "c-prev0002", number: 2, body: input.body, anchor: input.anchor, status: "pending", createdAt: NOW } };
    case "project-notes.canvas.update_comment":
      return { comment: { id: input.id, number: 1, body: input.body ?? "评论", anchor: { artboardId: "default", path: "body > main:nth-of-type(1)", tag: "main", text: "", html: "", rect: { x: 0, y: 0, width: 1, height: 1 } }, status: input.status ?? "pending", createdAt: NOW } };
    case "project-notes.canvas.delete_comment": return {};
    case "project-notes.canvas.mark_comments_sent": return {};
    case "project-notes.canvas.move_element": return { source: "preview-source", version: "preview-v1" };
    case "project-notes.canvas.edit_text": return { source: "preview-source", version: "preview-v1" };
    case "project-notes.canvas.move_artboard": return {};
    case "project-notes.canvas.save_tweaks": return { values: input.values, versions: {} };
    case "project-notes.canvas.rename_design": return { title: input.title };
    case "project-notes.canvas.delete_design": return { trashedTo: ".trash/" + input.slug };
    case "project-notes.canvas.export_design": return { fileName: input.slug + ".zip", base64: "" };
    case "project-notes.canvas.import_design": return { slug: "imported", title: "导入设计", kept: [] };
    case "project-notes.canvas.publish_design": throw new Error("预览环境不支持发布");
    case "project-notes.canvas.handoff_design": return { prompt: "按设计实现" };
    case "project-notes.launch-status": {
      const launch = launches.get(input.launchId);
      return launch ? { ...launch, replayed: true } : null;
    }
    default: throw new Error(`未模拟的 RPC：${method}`);
  }
}
