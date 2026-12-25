> **归档说明（Archive Notice）**  
> 本文档为 **v0.22 前的历史设计草稿**，仅保留作为设计演进讨论素材与背景参考，不代表现行实现全貌。  
> 现行权威规范与使用说明请查阅 [`README.md`](../README.md) 与 [`skills/project-notes/SKILL.md`](../skills/project-notes/SKILL.md)。

# V1 方案与契约：设计稿数据模型、状态机与 RPC 协议

> 状态：V1 方案稿（待确认后施工）  
> 对应概念稿：[design-workflow-concepts.md](./design-workflow-concepts.md)  
> 配套页面规格：[v2-pages-and-interactions.md](./v2-pages-and-interactions.md)  
> 衔接代码基线：`shared/canvas/design.ts`、`shared/canvas/rpc.ts`、`shared/launch.ts`、`shared/report.ts`、`shared/report-rpc.ts`、`server/design-library.ts`

---

## 1. 设计原则与边界裁定

1. **数据归属定文件位置，写权限分离**：
   - `design.json` 归**画板结构**（Agent 编辑设计稿时可改）；
   - `workflow.json` 归**业务流转、基线与用户决策**（用户拍板写权威；Agent 只能通过窄工具新增待决策项、提交待审、记录修订摘要，**无权擅自把状态改为已确认**）；
   - `comments.json` 归**画板元素批注**（沿用现有格式）；
   - `reports.json` + `reports/*` 归**内附只读报告**（调研/评审/验收对比），与 `artboards[]` 彻底隔离；
   - `plugin-data/project-notes/exports/` 归**外发分享包（Snapshot）**，与内附报告彻底隔离。
2. **改值与动作分离**：修改标题/描述/画板位置是编辑接口；「提交待确认」「确认锁基线」「发起修订」「将变更同步给开发」「拍板决策」是带副作用的状态动作，各自独立 RPC。
3. **零破坏兼容存量设计稿**：旧设计目录只有 `design.json`（无 `stages`、无 `workflow.json`、无 `reports.json`）时，服务端按确定规则自动推导出兼容视图，不要求批量迁移旧文件。
4. **四个边界裁定（按默认生效）**：
   - 任务与设计稿默认 **1:1**（`key = note-<itemId>`），内部通过「章节」组织多阶段，不建多个平行设计稿；无任务的长期专题放设计库需求池文件夹；
   - 手机端默认落点：有未拍板决策 / `in_review` / 新修订摘要时优先落「00 总览与决策」，否则回到上次停在的画板；
   - 开发中修订**绝不自动打断**正在跑的实现 Agent，必须由用户确认新基线后显式点击「将变更同步给开发」；
   - 外发分享包归「导出与分享」，内附报告归设计稿/任务的「报告区」。

---

## 2. 目录与文件存储模型

一份设计稿在活跃设计仓库（`<design-repo>/designs/<key>/<slug>/`）与快照库（`plugin-data/project-notes/designs/<key>/<slug>/`）内保持**同构目录**：

```text
<design-root>/<key>/<slug>/
├── design.json              # 清单：标题、总览摘要、章节表 stages[]、画板表 artboards[]、tweaks
├── workflow.json            # 业务流转：状态、当前/历史基线、待决策项、修订日志、开发同步记录
├── comments.json            # 元素锚点批注（沿用现有 schema）
├── reports.json             # 内附只读报告索引（调研 / 评审 / 验收对比）
├── reports/                 # 内附报告正文与对比数据
│   ├── research-auth.md
│   ├── critique-v1.html
│   └── verify-v1.json
├── references/              # 实拍参考截图（.webp，沿用现有规则）
├── 01-concept.html          # 各章节 HTML 画板（沿用现有规则）
├── 03-main-flow.html
└── 04-mobile-sheet.html
```

- **基线持久化方式**：每次用户点击「确认设计 / 确认修订」时，服务端把当前目录快照到 `plugin-data/project-notes/designs/<key>/<slug>/` 的独立 git 仓库，生成一条带版本号的 commit（同时记下 `commitHash` 与 `version`，如 `v1.0`、`v1.1`），写回 `workflow.json.baselines[]`。
- 归档任务或 Space 时只清理运行态工作区，设计库快照和基线历史永久保留。

---

## 3. 核心 Schema 定义（字段级契约）

### 3.1 `design.json` 扩展（兼容 `version: 1`）

在现有 `manifestSchema`（`shared/canvas/design.ts`）上做**向后兼容的增量扩展**：

```ts
// 画板排版语义：决定手机端默认阅读策略
export const artboardLayoutSchema = z.enum([
  "flow",     // 流式文档 / 概念说明 / 响应式页面 → 手机端默认按屏宽流式重排直读
  "diagram",  // 架构图 / 流程图 / 状态机图 → 手机端默认适应屏宽 + 支持双指放大平移
  "fixed",    // 固定尺寸 UI 界面稿（如 1440×900 桌面页或 390×844 手机框）→ 保持设计比例缩放查看
]);

// 章节标准类型
export const stageKindSchema = z.enum([
  "concept",   // 01 概念与边界
  "structure", // 02 结构与契约
  "flow",      // 03 完整流程
  "screens",   // 04 页面与状态
  "delivery",  // 05 交付与验收
  "custom",    // 自定义章节
]);

export const stageSchema = z.object({
  id: slugSchema,                       // 如 "concept" | "structure" | "flow" | "screens"
  title: z.string().min(1).max(80),     // 如 "01 概念与边界"
  kind: stageKindSchema.default("custom"),
  summary: z.string().max(500).optional(),
  order: z.number().int().min(0),
});

// 结构化总览：供手机端与桌面端原生渲染「00 总览与决策」页
export const designOverviewSchema = z.object({
  goal: z.string().max(1000).optional(),              // 一句话目标
  audience: z.string().max(400).optional(),           // 目标对象/角色
  inScope: z.array(z.string().max(240)).max(20).optional(),
  outOfScope: z.array(z.string().max(240)).max(20).optional(),
});
```

`artboardSchema` 新增可选字段：
- `stageId?: string`：指向 `stages[].id`（优先级高于 `group`）。
- `layout?: "flow" | "diagram" | "fixed"`：缺省推导规则——`kind === "image"` 或 `height != null` 视为 `"fixed"`，否则视为 `"flow"`。
- `viewport?: "desktop" | "mobile" | "both"`：标记该画板设计面向的端侧，方便目录与卡片显示徽章。

`manifestSchema` 新增可选字段：
- `stages?: Stage[]`：缺省时，服务端按现有 `artboards[].group` 出现顺序自动聚合成虚拟 `stages[]`（无 `group` 的归入默认章节「画板」）。
- `overview?: DesignOverview`：缺省时用 `description` 兜底展示。

> **关于 `designKindSchema`**：`designKindSchema` 保留 `"report"` 仅用于只读兼容历史上已写入 `designs/reports/*` 的旧文件；新建设计稿不允许选择 `"report"`，新建报告一律走内附 Report 或导出快照。

---

### 3.2 `workflow.json`（业务流转、基线、决策与修订记录）

```ts
export const designLifecycleStateSchema = z.enum([
  "drafting",  // 草稿 / 思考与画图中
  "in_review", // 已提交待用户确认
  "approved",  // 已确认并锁定基线，可进入/正在工程开发
  "revising",  // 已存在基线，当前正在修订工作版
]);

export const decisionStatusSchema = z.enum(["open", "resolved"]);

export const decisionOptionSchema = z.object({
  id: slugSchema,
  label: z.string().min(1).max(120),
  description: z.string().max(600).optional(),
  recommended: z.boolean().optional(),
});

export const designDecisionSchema = z.object({
  id: z.string().regex(/^d-[a-z0-9]{4,32}$/),
  title: z.string().min(1).max(200),
  context: z.string().max(2000).optional(),          // 为什么需要拍板
  stageId: slugSchema.optional(),                    // 关联章节
  artboardId: slugSchema.optional(),                 // 关联画板
  blocking: z.boolean().default(true),               // true 时未拍板不可确认锁基线
  options: z.array(decisionOptionSchema).max(6).default([]),
  status: decisionStatusSchema,
  chosenOptionId: slugSchema.nullable().optional(),  // 选中的预设项
  resolutionNote: z.string().max(2000).optional(),   // 用户拍板结论/补充说明
  createdAt: z.string(),
  resolvedAt: z.string().nullable().optional(),
});

export const artboardChangeKindSchema = z.enum(["added", "modified", "deprecated"]);

export const revisionChangeItemSchema = z.object({
  artboardId: slugSchema.optional(),
  stageId: slugSchema.optional(),
  kind: artboardChangeKindSchema,
  summary: z.string().min(1).max(400),
});

export const designBaselineSchema = z.object({
  version: z.string().regex(/^v\d+\.\d+$/),          // "v1.0", "v1.1", "v2.0"
  commit: z.string().min(7).max(64),                 // 设计库 git 快照 commit hash
  approvedAt: z.string(),
  note: z.string().max(1000).optional(),             // 确认备注或本版修订摘要
  changes: z.array(revisionChangeItemSchema).max(60).default([]),
  /** 已经把该基线变更同步给了哪些开发会话（agentId） */
  syncedAgentIds: z.array(z.string().max(160)).max(20).default([]),
});

export const designWorkflowFileSchema = z.object({
  version: z.literal(1),
  state: designLifecycleStateSchema,
  /** 当前生效基线版本号，如 "v1.0"；尚未确认过为 null */
  activeBaseline: z.string().nullable(),
  /** 当前工作版正在准备的下一版本号（revising 时为 "v1.1"，drafting 时为 "v1.0"） */
  workingVersion: z.string().default("v1.0"),
  /** 当前未锁定工作版相对 activeBaseline 的增量变更摘要 */
  pendingChanges: z.array(revisionChangeItemSchema).max(60).default([]),
  baselines: z.array(designBaselineSchema).max(100).default([]),
  decisions: z.array(designDecisionSchema).max(100).default([]),
  updatedAt: z.string(),
});
```

**无 `workflow.json` 的存量设计默认推导**：`state = "drafting"`，`activeBaseline = null`，`workingVersion = "v1.0"`，`baselines = []`，`decisions = []`，`pendingChanges = []`。

---

### 3.3 `reports.json`（内附只读报告）

```ts
export const attachedReportKindSchema = z.enum([
  "research", // 前期调研 / 现状分析报告
  "review",   // 设计评审报告（Critique / Audit）
  "verify",   // 实现对照与验收报告（含设计 vs 实拍对照、验收项）
  "note",     // 其他阶段性汇报/复盘文档
]);

export const attachedReportFormatSchema = z.enum([
  "markdown", // 原生渲染的 Markdown 文档（手机端最佳阅读体验）
  "html",     // 独立只读 HTML 报告页
  "compare",  // 结构化验收对照 JSON（逐项验收清单 + 设计画板与实拍图成对对照）
]);

export const attachedReportMetaSchema = z.object({
  id: z.string().regex(/^r-[a-z0-9-]{4,48}$/),
  title: z.string().min(1).max(200),
  kind: attachedReportKindSchema,
  format: attachedReportFormatSchema,
  file: z.string().regex(/^reports\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:md|html|json)$/),
  summary: z.string().max(500).optional(),
  baselineVersion: z.string().nullable().optional(), // 针对哪个设计基线产出，如 "v1.0"
  stageId: slugSchema.optional(),                    // 关联哪个章节
  createdBy: z.enum(["agent", "user"]).default("agent"),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const reportsFileSchema = z.object({
  version: z.literal(1),
  reports: z.array(attachedReportMetaSchema).max(100),
});
```

`format === "compare"` 的 JSON 结构（用于开发完成后验收对照）：
```ts
export const compareReportBodySchema = z.object({
  baselineVersion: z.string().optional(),
  verdict: z.enum(["pass", "pass_with_notes", "blocked"]),
  summary: z.string().max(2000),
  pairs: z.array(z.object({
    title: z.string().max(120),
    artboardId: slugSchema,
    referenceFile: z.string(),              // references/*.webp
    note: z.string().max(500).optional(),
    matched: z.boolean(),
  })).max(40),
  checklist: z.array(z.object({
    id: z.string().max(40),
    label: z.string().max(300),
    checked: z.boolean(),
    evidence: z.string().max(500).optional(),
  })).max(100),
});
```

---

## 4. 状态机定义（唯一权威口径）

### 4.1 状态迁移表

| 当前状态 | 触发动作 | 谁能触发 | 目标状态 | 前置守卫 | 服务端副作用 |
| --- | --- | --- | --- | --- | --- |
| `drafting` | `submit_review`（提交待确认） | Agent / 用户 | `in_review` | 至少有 1 张画板且 `design_check` 0 阻断错误 | 记录 `updatedAt`；通知任务卡片徽章更新 |
| `in_review` | 用户发送批注给 Agent 或 Agent 修改文件 | 用户 / Agent | `drafting` | 无 | 自动回到草稿态，等待 Agent 改完重新提交 |
| `drafting` / `in_review` | `approve_design`（确认设计并锁基线） | **仅用户** | `approved` | 无未拍板的 `blocking: true` 待决策项（或用户显式选择「全部采纳默认建议」）；无未发出的待发批注草稿（若存在需二次确认） | ① 调用 `DesignLibrary.snapshotDesign` 生成不可变 git 快照 commit；② 写入 `baselines[]`（首版 `v1.0`）；③ 清空 `pendingChanges` |
| `approved` | `start_revision`（发起修订）或 Agent 修改画板文件 / 用户在已确认稿上发送新批注 | 用户 / Agent | `revising` | 必须已存在 `activeBaseline` | `workingVersion` 自动递增 minor（如 `v1.0` → `v1.1`）；保留 `activeBaseline` 不变 |
| `revising` | `approve_design`（确认修订并更新基线） | **仅用户** | `approved` | 同首次确认守卫；建议有至少一条 `pendingChanges`（空时自动按 git diff 生成受影响画板列表） | ① 写入新 git 快照并追加 `baselines[]`（如 `v1.1`）；② 更新 `activeBaseline = "v1.1"`；③ 将该基线标记为「待同步给运行中的开发页」 |
| `revising` | `discard_revision`（放弃本次未确认修订） | **仅用户** | `approved` | 二次确认 | 从 `activeBaseline` 对应快照还原活跃目录，清空 `pendingChanges` |

> **不可达态约束**：
> - 未存在 `activeBaseline` 时不允许进入 `revising`；
> - Agent 永远不能自行把状态置为 `approved`；
> - 任务标为 `done` 不会篡改设计稿的 `state`（已确认仍显示 `v1.1 已确认`，未确认的仍保留原状），任务归档只影响运行态会话。

### 4.2 状态流转图

```mermaid
stateDiagram-v2
    [*] --> drafting : 创建设计稿
    drafting --> in_review : 提交待确认 (Agent/用户)
    in_review --> drafting : 发送批注 / 继续修改
    drafting --> approved : 用户确认锁基线 (v1.0)
    in_review --> approved : 用户确认锁基线 (v1.0)
    approved --> revising : 开发中发起修订 / 发送新批注 / 改图 (v1.1)
    revising --> approved : 用户确认新基线 (v1.1)
    revising --> approved : 用户放弃未确认修订 (还原 v1.0)
```

---

## 5. RPC 与 Agent 工具契约

### 5.1 扩展现有 RPC（保持原名，兼容旧客户端）

#### 1) `project-notes.design-status`（`shared/launch.ts`）
供**看板卡片、任务详情、聊天底栏**轻量批量查询，一次返回业务状态，不再只返回 git branch/commit：

```ts
export const designStatusSchema = z.object({
  branch: z.string().nullable(),
  commit: z.string().nullable(),
  updatedAt: z.string().nullable(),
  // ── 新增业务字段 ──
  key: z.string().nullable().optional(),
  slug: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  lifecycleState: designLifecycleStateSchema.optional(),   // drafting | in_review | approved | revising
  activeBaseline: z.string().nullable().optional(),        // "v1.0" | null
  workingVersion: z.string().nullable().optional(),        // "v1.1"
  openDecisions: z.number().int().nonnegative().optional(),
  openComments: z.number().int().nonnegative().optional(),
  reportCount: z.number().int().nonnegative().optional(),
  /** 已确认了新基线，但当前任务的活跃实现页尚未收到这次变更同步 */
  needsDevSync: z.boolean().optional(),
});
```

#### 2) `project-notes.canvas.get_design`（`shared/canvas/rpc.ts`）
在 `designViewSchema` 中新增：
- `stages: Stage[]`（已规范化排序的章节列表，自动兼容旧稿 `group`）
- `workflow: DesignWorkflowFile`（完整状态、基线历史、待决策项、pendingChanges）
- `reports: AttachedReportMeta[]`（内附报告索引，不含正文，点开按需拉取）
- `devAgents: Array<{ agentId: string; title: string; status: string; syncedVersion: string | null }>`（当前任务的活跃开发会话，用于显示「是否需要同步最新基线」）

#### 3) `project-notes.design-library.list`（`shared/report-rpc.ts`）
新增入参 `filter?: "all" | "designs" | "reports"`（缺省 `"designs"` 用于设计稿列表；设计库「报告与导出」Tab 传 `"reports"`）：
- 返回的每条 `DesignLibraryEntryView` 补齐 `lifecycleState`、`activeBaseline`、`openDecisions`、`reportCount`。
- 彻底把旧的 `designs/reports/*` 从设计稿文件夹网格里剥离，归入报告分栏。

---

### 5.2 新增设计流转与报告动作 RPC

| RPC 名称 | 入参 | 出参 | 语义与幂等/错误规则 |
| --- | --- | --- | --- |
| `project-notes.canvas.submit_review` | `{ workspaceId, slug }` | `{ workflow }` | 提交待确认；若无画板返回业务错 `NO_ARTBOARDS` |
| `project-notes.canvas.approve_design` | `{ workspaceId, slug, note?, acceptRecommendedDefaults?, requestId }` | `{ workflow, baseline, snapshotCommit }` | **仅用户触发**；按 `requestId` 幂等；若存在未拍板 `blocking` 决策且未勾选采纳默认，返回 `BLOCKING_DECISIONS_OPEN` + 未决列表 |
| `project-notes.canvas.start_revision` | `{ workspaceId, slug, reason? }` | `{ workflow }` | 从 `approved` 进入 `revising`；已在 `revising` 时幂等返回当前状态 |
| `project-notes.canvas.discard_revision` | `{ workspaceId, slug, confirm: true }` | `{ workflow }` | 放弃未确认修订并从 `activeBaseline` 快照还原 |
| `project-notes.canvas.resolve_decision` | `{ workspaceId, slug, decisionId, chosenOptionId?, resolutionNote? }` | `{ decision, workflow }` | 用户拍板单个待决策项（支持重改决定，状态切为 `resolved`） |
| `project-notes.canvas.sync_revision_to_dev` | `{ workspaceId, slug, baselineVersion, targetAgentId?, requestId }` | `{ syncedAgentId, sentMessagePreview, workflow }` | 将指定基线的 `changes` 摘要 + 受影响画板路径渲染成结构化消息发送给开发 Agent，并写入 `syncedAgentIds`；按 `requestId` 幂等，不重复发送；目标 Agent 运行中且不可插话时复用插件现有队列机制（`deferred-send`）或提示确认 |
| `project-notes.canvas.get_report` | `{ workspaceId, slug, reportId }` | `{ meta, markdown?, html?, compare? }` | 按需读取单份内附报告全文或结构化对比数据（校验路径在 `reports/` 内防穿越） |

---

### 5.3 Agent 侧工具契约（`server/canvas/tools.ts`）

给设计 Agent 和实现 Agent 提供窄工具，严格控制边界：

| 工具名 | 用途 | 权限边界 |
| --- | --- | --- |
| `design_create`（升级） | 创建设计稿时支持传入 `overview`、`stages[]`，画板支持 `stageId` / `layout` / `viewport` | 兼容旧参数，不传 `stages` 自动生成默认章节 |
| `design_add_decision`（新增） | 在设计稿上登记一条待决策项（标题、背景、2–4 个选项、推荐项、是否阻塞确认） | Agent 可增改未拍板项，**不可覆盖用户已拍板（`resolved`）的决策** |
| `design_record_change`（新增） | 在 `revising` 阶段记录某张画板/章节的新增、修改或作废摘要 | 写入 `workflow.json.pendingChanges` |
| `design_submit_review`（新增） | Agent 完成一轮设计后主动将状态推到 `in_review` | 仅能流转到 `in_review`，**无权调用 `approve_design`** |
| `design_add_report`（新增） | 在 `reports/` 下写入一份内附只读报告（`research` / `review` / `verify` / `note`），登记进 `reports.json` | 校验路径与格式；自动关联当前 `activeBaseline` |

---

## 6. 关键时序与异常保护

### 6.1 确认锁基线并进入开发时序

```mermaid
sequenceDiagram
    actor U as 用户（手机/桌面）
    participant UI as 设计稿视图
    participant S as Plugin Server
    participant LIB as DesignLibrary (git)
    participant P as Paseo Daemon

    U->>UI: 点击「确认设计」
    UI->>S: canvas.approve_design(requestId)
    S->>S: 校验无 blocking 未决项
    S->>LIB: snapshotDesign(key, slug) 生成 commit
    LIB-->>S: commitHash
    S->>S: 原子写入 workflow.json (state=approved, v1.0)
    S-->>UI: { workflow, baseline: v1.0 }
    U->>UI: 点击「按设计进入开发」
    UI->>S: project-notes.orchestrate(workflow=design-first, stage=implement)
    S->>P: 在同 Space 新开实现 Agent（prompt 显式注入基线 v1.0 路径与规则）
    P-->>UI: 返回新 agentId，可跳转对话
```

### 6.2 异常与并发处理

- **写冲突保护**：`workflow.json`、`reports.json` 与 `comments.json` 复用 `server/canvas/store.ts` 的路径级串行锁（`serialize`）+ 临时文件原子替换（`writeFileAtomic`）。
- **快照失败回滚**：`approve_design` 中如果 `DesignLibrary.snapshotDesign` 失败，绝不修改 `workflow.json.state`，保持原状态并返回可读错误。
- **开发中改文件自动进修订态**：文件监听（`watcher`）或画板写操作检测到 `state === "approved"` 的目录发生画板文件变更时，自动流转为 `revising` 并递增 `workingVersion`，避免基线和工作区默默漂移。
- **同步开发遇忙保护**：`sync_revision_to_dev` 发送前检查目标开发 Agent 是否运行中/待审批，遵循插件既有防打断原则（等待本轮结束发送或由用户显式确认）。

---

## 7. 工程施工切片与验收口径

| 切片 | 目标 | 涉及模块 | 独立验收口径 |
| --- | --- | --- | --- |
| **S1 · 数据与状态底座** | 落 `stages` / `overview` / `workflow.json` / `reports.json` schema、状态机、RPC、Agent 工具与单测 | `shared/canvas/*`、`shared/launch.ts`、`server/canvas/*`、`server/design-status.ts`、`server/design-library.ts` | ① 存量老设计稿零报错可读；② 完整单测覆盖状态流转、blocking 决策拦截、基线快照回滚、Agent 越权拒绝；③ `design-status` 返回新业务字段 |
| **S2 · 手机端体验重构 + 底栏锚定** | 手机端设计稿视图按 V2/V3 规格全面重构；聊天底栏严格锚定本任务设计稿，消除套娃顶栏 | `client/design-popover.tsx`、`client/canvas/mobile.tsx`、`client/chat-footer.tsx`、新增总览/目录抽屉/Report 阅读组件 | ① 手机 390px 顶栏仅 1 层、底栏仅 3 槽、0 横向溢出；② 分章目录可一秒跳页；③ 流式画板与 Report 无需缩放即可顺畅阅读；④ 聊天底栏只直达本任务设计稿 |
| **S3 · 桌面端与全链路闭环** | 桌面端左栏分章目录 + Report 阅读器 + 基线/决策抽屉；任务详情设计卡与报告区；开发中修订同步给开发；设计库双 Tab 分离 | `client/canvas/canvas.ts`、`client/detail.tsx`、`client/ui.tsx`、`client/designs.tsx`、`server/orchestrate.ts` | ① 完整走通「设计 → 手机确认锁 v1.0 → 进开发 → 修订锁 v1.1 → 一键同步开发 → 产出验收 Report」；② 设计库「设计稿」与「报告与导出」彻底分离 |
