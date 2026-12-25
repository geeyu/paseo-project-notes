> **归档说明（Archive Notice）**  
> 本文档为 **v0.22 前的历史设计草稿**，仅保留作为设计演进讨论素材与背景参考，不代表现行实现全貌。  
> 现行权威规范与使用说明请查阅 [`README.md`](../README.md) 与 [`skills/project-notes/SKILL.md`](../skills/project-notes/SKILL.md)。

# 项目插件 · 全链路重设计（Space 复用 + 工作流配置化）

状态：设计稿，未施工。2026-12-17。
依据：现状代码 `server/launch.ts`、`server/orchestrate.ts`、`server/analyze.ts`、`shared/locales/*`、`shared/taxonomy.ts`。

## 1. 现状问题（事实）

| 问题 | 现状证据 |
| --- | --- |
| 每个任务都新建一个 Space | `launch.ts:342` 每次 `launch/orchestrate` 都 `workspaces.create`（worktree 或 directory）；同一仓库多任务 → 多个 Space、多个 worktree，上下文与工作区都散了 |
| 私有流程写死在插件里 | 编排提示词与技能约定曾硬编码在 locale 与代码里，无法按团队/个人定制 |
| 角色/模型写死 | `orchestrate.ts:33-35` 按 id `"implementation"` + provider `"omp"` 选预设；普通会话取「第一个 ready 的 Agent」 |
| 技能不可配置 | 技能名只出现在提示词文本里，插件不知道技能目录，也不校验技能是否存在 |
| 转发即泄私 | 插件目录里既有通用代码又有个人提示词/技能约定；别人拿到要么带着我的私有流程，要么什么都没有 |
| 空间模型与任务模型耦合 | 任务 = Space；任务完成即归档 Space；再加一个任务只能再建 Space |

## 2. 目标模型（从零设计）

### 2.1 实体与归属

```
需求池 Pool ──绑定──▶ 仓库 Repo（Paseo project）
   │                     │ 1:N（按配置）
   │ 1:N                 ▼
任务 Note            Space（Paseo workspace，复用，不随任务建/删）
   │ 1:N                 │ 1:N
   ▼                     ▼
页面 Page = 一个 agent 会话页（一次启动 / 一个工作流阶段）
```

- **Space 归属仓库（或需求池，可配）**：一个仓库一个长期 Space，任务启动只在这个 Space 里**新开页面**（`workspace.agents.create`），不再 `workspaces.create`。
- **任务归属需求池**：不变。
- **Page 归属任务**：`agent.labels["project-notes.item-id"]`；一个任务可有多页（设计页、实现页、评审页）。
- **Space 生命周期与任务联动**：Space 状态由 Space 内活跃任务聚合推导——有活跃任务 → active；无活跃任务（全部完成或删除）→ Space 自动归档并记「任务全部结束」。任务重新打开 / 从回收站恢复 / 同 Space 起新任务 → 自动解档复用同一个 Space（找不到才新建并绑定）。仓库解绑 / 需求池删除 / 用户显式「关闭 Space」也归档 Space 并记入同一份归档日志，需二次确认。任务完成时同步归档该任务的页面（agent）。
- **需求池绑定有序仓库列表**：taxonomy.json 里 `pool.repoIds`，第一个为默认；默认仓库解析顺序：显式指定 → 手记 repoId → 需求池绑定顺序 → 第一个项目。已移除二级分组（模块）概念。
- **设计产物**：仍归 design-canvas，但绑定从「Space 级单值 metadata」改成「按任务的 key」，见 2.1.1；快照存 `plugin-data/project-notes/designs`（独立 git 仓库，`note-<itemId>/`），任务/Space 归档不影响回看（设计稿列表 + 复用 design-canvas 白板）。
- **导出分享**：内置快照导出（可交互 HTML），局域网只读服务给出分享 URL；不依赖外部私有工具。

### 2.1.1 跨插件设计命名空间（与 design-canvas 的契约）

现状冲突：design-canvas 的 `designKey` 是 Space 级 metadata 单值（`workspace.metadata["design.key"]`），registry 的 `entryForDir` 一个目录只对应一个 key，`designRoot(root)` 纯按目录解析。Space 复用一个仓库/池后，同 Space 多任务会互相覆盖 metadata、全落进同一个设计目录。

改成「key 归任务」：

- **key 规则不变**：`note-<itemId>`；目录 `paseo-designs/designs/note-<itemId>/` 不变（每个任务一个设计目录）。
- **解析顺序**（design-canvas `ensureDesign` / `designRoot(root, key?)`）：
  1. 显式 `itemId`（面板按手记打开，`DesignLine` 已知 itemId）；
  2. agent label `project-notes.item-id`（agent 会话内，`agent.open.before` 拿得到）；
  3. Space metadata 映射表 `design.keys: JSON object`（`{ "<itemId>": "note-<itemId>" }`，供列表/浏览用）——project-notes 每次写一个 key 是合并而不是覆盖；
  4. 旧的单值 `design.key`（兼容旧 Space）；
  5. registry 按目录 → 只有当目录下只有一个 key 时才有效；
  6. 兜底 `ws-<hash(目录)>` 仅旧路径保留，共享 Space 不允许回落。
- **registry 允许一目录多 key**：`entryForDir` 返回 `entries` 列表；`entryForDir(root, key)` 精确匹配；`registry.json` 一条记录 = 一个 key，`workspaceDirs` 可与其他记录共享同一目录。
- **`isInitialized(root, key?)`**：带 key 判断该 key 目录是否已初始化；不带 key 只在目录只有一条记录时返回 true。
- **project-notes 侧**：`metadata["design.keys"]` 写入用读改写合并（并发用 metadata 版本重试），失败不建 agent；`launch` 记录仍带 `designKey`。
- **design-canvas 文档**：`docs/DESIGN-task-space.md` §8/§9「一任务一 Space」按本条标注为被本重设计覆盖；`design.key` 单值降级为兼容读取。

### 2.2 空间策略（可配置）

```json
"space": {
  "mode": "per-pool",            // per-pool | per-repo | per-task(旧行为，兼容开关)
  "isolation": "local",          // local(直接仓库目录) | worktree(每 Space 一个 worktree)
  "concurrent": 1,               // 同 Space 同时运行的页面数；超出的排队
  "title": "{{pool.name}}"       // 新 Space 标题模板
}
```

默认 `per-pool`：一个需求池一个 Space，池里各任务在同一 Space 里开新页面。`concurrent: 1` 保证同一工作目录不被两个页面同时改；排队由插件负责，前一页 idle/完成后再发下一页。`concurrent > 1` 需在设置页显式开启并提示并发改同一工作区的风险。

### 2.3 配置分层

| 层 | 位置 | 谁写 | 转发插件时带不带 |
| --- | --- | --- | --- |
| 代码与通用默认 | 插件目录 `shared/workflows.defaults.json`、`defaults/skills/*` | 插件作者 | 带（通用、无私有内容） |
| 个人/本机配置 | `$PASEO_HOME/plugin-data/project-notes/workflows.json`、`skills/` | 设置页或手改 | **不带** |
| 宿主能力 | Paseo `daemon.agentProfiles`、provider 目录 | Paseo | 宿主自己的 |
| 板数据 | `plugin-data/project-notes/boards/`、`taxonomy.json`、`spaces.json`、`launches/` | 插件 | 不带 |

合并规则：`workflows.json` 里缺的键回落 `shared/`；用户配置整体覆盖同名键。首次打开设置页时生成用户配置（不含私有内容），或全部靠默认也能跑。

### 2.4 工作流配置（核心）

`workflows.json`（用户层，示例）：

```json
{
  "version": 1,
  "roles": {
    "orchestrator": "implementation",
    "designer": "design",
    "reviewer": "review"
  },
  "skills": {
    "roots": ["~/.agents/skills", "$PASEO_HOME/plugin-data/project-notes/skills"],
    "default": ["architect"]
  },
  "workflows": {
    "orchestrate": {
      "name": "自动推进",
      "stages": [
        {
          "id": "run",
          "agent": "role:orchestrator",
          "skills": ["architect"],
          "syncNote": true,
          "prompt": "【编排模式】\n请按任务说明推进这条需求……",
          "labels": {}
        }
      ]
    },
    "design-first": {
      "name": "先设计再实现",
      "stages": [
        { "id": "design", "agent": "role:designer", "skills": ["design"], "labels": { "design-canvas/enabled": "true" } },
        { "id": "implement", "agent": "role:orchestrator", "skills": [], "after": "user" }
      ]
    }
  },
  "templates": {
    "task": "【任务】手记 #{id} · {title}\n{body}",
    "parent": "【父任务】{title}\n{body}\n\n",
    "syncNote": "- 开始时执行 `node \"{cli}\" update {itemId} --status doing` 让手记进入「进行中」。\n",
    "analyze": "你是需求整理助手，只输出 JSON……"
  }
}
```

- **角色映射**：工作流里写 `role:orchestrator`，设置页下拉选 Paseo 的 Agent 配置；代码里不再出现 `"implementation"`、`"omp"` 字样。找不到角色/配置时在启动前报明确错误。
- **技能注入**：`skills` 列表按 `roots` 解析为 `<root>/<name>/SKILL.md`；启动时把技能正文拼进提示词（`{{skill:name}}` 或 `skills` 字段），并校验存在性。插件默认带通用空白技能，私有技能放用户目录，转发插件不泄露。
- **模板变量**：`{id}` `{title}` `{body}` `{pool}` `{parent.title}` `{parent.body}` `{cli}` `{itemId}`。渲染器纯函数、有单测。
- **同步手记**：`syncNote: true` 时模板 `syncNote` 注入；`{cli}` 由服务端填 `notes.mjs` 路径。是否同步手记也变成配置。
- **整理提示**：`templates.analyze` 同样可覆盖，不再写死 locale。
- **校验**：设置页「检查配置」列出：未选角色、角色指向不存在的 Agent 配置、技能缺失、provider 未就绪、工作流阶段为空。

### 2.5 全链路

```mermaid
flowchart LR
  A[设置页<br/>空间策略/角色/工作流/模板] --> B[新建任务 或 开始处理]
  B --> C{解析需求池→仓库}
  C --> D{spaces.json 有活跃 Space?}
  D -- 有 --> E[复用该 Space]
  D -- 没有 --> F[workspaces.create<br/>写 spaces.json 与 metadata]
  E --> G[按工作流选 stage + 角色 + 技能<br/>渲染提示词]
  F --> G
  G --> H{同 Space 运行中页面 >= concurrent?}
  H -- 是 --> I[排队: launch 记 queued<br/>前页 idle 后自动开]
  H -- 否 --> J[在同一 Space 新建页面<br/>agents.create + labels + prompt]
  J --> K[看板显示页面状态 / 打开会话 / 设计面板]
  K -- 用户确认 / 下一 stage --> G
```

- 页面标题 = 任务标题（或 `阶段 · 标题`）。
- `launches` 记录增加 `spaceId`（复用同一 id）、`pageId`（= agentId）、`stage`、`defId`、`workflowVersion`。
- 旧 `per-task` 行为保留开关，存量启动记录照常读。
- 设计阶段仍是工作流 `design-first` 的第一个 stage；验证按钮条件按任务在 Space 内的 design 页面记录判断。

### 2.6 并发与冲突

- 默认 `concurrent: 1`：同 Space 同一时刻只有一个页面在跑；排队页面在看板显示「排队中 · 前面还有 N 页」。
- 开启并行时，同一目录同时被多个页面改易冲突；设置页给出明确警告，并把 `concurrent` 写进提示词环境变量 `PROJECT_NOTES_CONCURRENT=1` 供 agent 参考（不自动加锁）。

### 2.7 分享边界

- 转发插件 = 插件目录（代码 + `shared/` 通用默认）；个人工作流、技能、boards、spaces 全在 `$PASEO_HOME/plugin-data`，不会被带走。
- 需要分享流程时单独「导出工作流」为 JSON（不含密钥与本机绝对路径；`skills.roots` 提醒改配）。
- README 写清：装好后进设置页选角色与空间策略，未配置也能用通用默认启动。

### 2.8 界面落点

- 设置页（插件菜单 → 设置）：四个 tab —— 空间 / 角色 / 工作流 / 模板与技能；右上「检查配置」「导入」「导出」「恢复默认」。
- 详情/卡片：启动记录从「一条任务一个 Space」改为「任务内多页」；卡片显示本任务页面状态与所属 Space；启动按钮旁「选工作流」与「选智能体」。
- 新建表单：「选智能体…」保存后打开启动设置（保持待办，不出现假进行中）。

## 3. 切片

| 切片 | 内容 | 位置 |
| --- | --- | --- |
| W1 | 配置 schema + 合并默认 + 校验 + 模板渲染器（纯函数，单测） | `shared/workflows.ts`、`server/workflows.ts` |
| W2 | 设置页 UI（空间 / 角色 / 工作流 / 模板技能；导入导出） | `client/settings.tsx` |
| S1 | Space 复用：`spaces.json` 绑定、`launch` 改为找/建 Space 并新开页面；`concurrent: 1` 排队 | `server/launch.ts`、`server/spaces.ts`、`shared/launch.ts` |
| S2 | 联动生命周期：任务 done/删除/恢复联动页面归档与 Space 聚合状态（自动归档/解档），归档日志同一次写入 | `server/lifecycle.ts` |
| O1 | 编排/整理改为配置化：移除 locale 中的私有提示词，走模板 + 角色 + 技能注入 | `server/orchestrate.ts`、`server/analyze.ts` |
| O2 | 设计阶段接入工作流 stage（跨插件 label 保留代码约定，流程可配） | `server/orchestrate.ts` |
| P1 | 分享清理：`shared/` 通用化、README、导出工作流 | `shared/`、`README.md` |

## 4. 验收口径

- 同一需求池连续启动 3 个任务：只出现 1 个 Space，里面 3 个页面（agent），各自 label 指向不同任务；`spaces.json` 只有 1 条。
- 未配置个人工作流时可用通用默认启动；设置页选角色后启动使用所选 Agent 配置；把 `~/.agents/skills` 指向的私有技能删掉后启动前报「技能缺失」。
- 转发/复制插件目录给另一台机器：`plugin-data` 不随行；默认工作流不含个人私有技能或写死文案（仅作为模板变量占位）。
- 同 Space `concurrent: 1` 时第二个任务排队，前一个页面 idle 后自动新开页面；调成 2 后两页并行。
