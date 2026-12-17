# 项目插件 · UI 与交互设计（Space 复用版）

状态：设计稿，未施工。2026-12-17。
画板：`paseo-designs/designs/ws-622f6d5cd2b0/project-notes-ui/`（13 张：`board` / `launch` / `space` / `search` / `archive` / `library` / `create` / `records` / `quick` / `settings` / `onboarding` / `mobile` / `states`；全部自适应高度，不写死 `height`，避免在设计插件里被裁剪）。
配套：`docs/redesign-full-flow.md`（模型、配置、切片、验收）。

## 1. 信息架构

```
顶栏：需求池 ▾ · 搜索 · 筛选 · [看板 | 列表] · 设置 ⚙ · Space 面板 ▢ · + 新建任务
主区：需求池内按状态三列（待办 / 进行中 / 已完成），需求池/模块分组
右栏（窄屏为全屏详情）：选中任务详情
浮层：新建/编辑、启动设置、Space 面板、设置页、确认（删除 / 关闭 Space / 恢复默认）
```

- 不改现有顶栏结构与移动端三状态 Tab；新增「Space 面板（▢）」「设置（⚙）」两个入口。
- 卡片不引入新的分组维度；Space 与页面状态只以 pill 呈现。
- 任务详情右栏（桌面）或全屏 sheet（手机）是主要操作面。

## 2. 界面清单

| 界面 | 画板 | 关键点 |
| --- | --- | --- |
| 主界面 · 看板 | `board.html` | 卡片 = 任务（标题 + 归类 + 页面 pills + Space 小标）；详情固定「本任务的页面」「Space」「正文」，启动记录其后 |
| 启动设置 | `launch.html` | 工作流 + 阶段预览、Agent 配置（角色预选可改）、仓库、Space 目标（复用 W1 / 首次新建 W1）、并发排队提示；底部摘要 + 幂等说明 |
| Space 面板 | `space.html` | 顶部指标（运行 / 排队 / 任务数 / 页面数）；按运行中 / 排队中 / 空闲分组，按任务列页面；侧栏绑定信息与「关闭 Space…」 |
| 搜索与筛选 | `search.html` | 关键词（标题/正文/标签/模块/Space/页面）+ 固定筛选面板：页面状态、任务状态、Space、池/模块、类型/优先级、标签、截止日、包含回收站/有设计稿/等待确认；空结果提示 |
| 归档与回收站 | `archive.html` | 已完成（页面归档、Space 保留）、回收站（恢复/彻底删除）、Space 归档记录；归档策略；关闭 Space 二次确认 |
| 需求池 / 仓库 / Space 绑定 | `library.html` | 池列表、有序仓库绑定、Space 绑定（含解绑/重建/打开）、模块管理；与设置页分工 |
| 新建 / 编辑任务 | `create.html` | 标题、正文（Markdown/图片/附件）、归属、类型、优先级/截止、标签、父子任务、启动工作流、Agent 配置（选智能体…）、仓库、Space 目标 |
| 过程记录 | `records.html` | 启动记录（运行/排队 #N/uncertain 重试/取消/完成）、版本历史（预览/回滚）、需求整理（采纳/丢弃，提示词可配） |
| 一键发送与批量 | `quick.html` | 提示词清单（发送到当前 Space/编辑/删除）、多选批量条（移动/改状态/改归属/删除） |
| 设置页 | `settings.html` | 四个 tab：空间 / 角色 / 工作流 / 模板与技能；右上导入 / 导出 / 恢复默认；底部校验结果 |
| 首次引导与空状态 | `onboarding.html` | 三步引导、配置检查清单（带直接入口）、空看板、空需求池/无 Space、导入导出说明 |
| 手机端 | `mobile.html` | 三状态 Tab；卡片带页面 pills；底部主按钮「+ 新建任务」；顶栏 Space 与设置入口；详情全屏 |
| 状态矩阵 | `states.html` | 手记状态 × 页面状态决定主操作；校验失败态；排队与取消；生命周期反馈位 |

## 3. 组件延续与新增

- **沿用**：卡片（`NoteCard` 现有形态）、`StatusSegmented`、`Button/Chip/Icon`（kit）、`LaunchChip`/`LaunchHistory`（扩展 pill 文案与 phase/status 映射）、`DesignLine`、`EditorForm`、`LaunchDialog`、`Sheet/Modal`。
- **新增 / 改造**：
  - 卡片 pill 行：`PagePill`（阶段 · 状态 + 运行点）、`SpaceTag`（`W1`，点击进 Space 面板）。
  - 详情区：`TaskPages`（本任务页面列表：角色 / 工作流 · 时间 / 状态 / 打开会话·打开设计）、`SpaceSection`（Space 名 + 并发 + 打开 Space）。
  - `LaunchDialog` 增加三块：工作流选择 + 阶段预览、Space 目标、排队提示；角色映射显示在 Agent 配置标签上。
  - `SpacePanel`：指标 + 分组列表 + 绑定信息 + 关闭 Space 确认。
  - `SettingsPage`：四 tab + 校验区；保存走 `workflows.json`（revision 校验）。

## 4. 关键交互

### 4.1 开始处理 / 开始设计
- 默认工作流取下配置的默认；首个 stage 是 `design` 时按钮写「开始设计」。
- 点击直接走「默认工作流 + 角色默认 Agent」的快捷路径（与现在「一键开始」一致），若要改则点「选工作流 / 智能体」进启动设置；启动设置提交与一键开始走同一 `orchestrateRpc`。
- 「选智能体…」（新建表单）保存为待办后打开启动设置；关闭不改状态、不显示假进行中。
- 提交前校验角色、技能、provider；失败显示原因 + 「去设置」按钮，禁用提交，不建 Space / 不建页面。

### 4.2 Space 目标与排队
- 启动设置固定展示 Space 区块：已有绑定显示「复用 W1 + 将新开页面『标题』」；首次显示「将新建 Space W1（隔离方式）」。
- 若同 Space 运行中页面数 ≥ concurrent：提交仍允许，但展示排队提示；launch 记 `queued`，看板 pill 显示「阶段 · 排队中 #N」；前页 idle 后自动补建（同一 launchId 幂等）；排队中可取消。
- 任务完成只归档该任务页面；Space 归档只发生在仓库解绑 / 删池 / 显式「关闭 Space…」（二次确认，列出受影响运行中页面）。

### 4.3 设置页
- 空间 tab：mode、isolation、concurrent、title 模板；concurrent 调到 2+ 时弹出风险确认。
- 角色 tab：三个逻辑角色各选 Paseo Agent 配置；未配置角色被引用时校验区标红但不阻止保存。
- 工作流 tab：选择默认工作流；编辑 stage（角色、技能、模板、同步手记、标签、前置）；「+ 新建」导入 JSON。
- 模板与技能 tab：task / syncNote / analyze 模板与 `skills.roots` / `skills.default`；变量提示行。
- 保存写入个人配置，立即影响下一次启动；不影响在跑页面。「恢复默认」只清用户覆盖层。

## 5. 状态与按钮矩阵

见 `states.html`。规则摘要：
- 待办 + 无页面 → 主按钮「开始处理 / 开始设计」；次按钮「选工作流 / 智能体」「编辑」「复制」。
- 进行中 + 运行中 → 主按钮「打开会话」；运行中再次启动提示不重复建页。
- 有 `design` 已完成且无 `implement` → 主按钮「按设计实现」（同 Space 新开页面）。
- 排队中 → 主按钮禁用「排队中…」+ 取消排队。
- 空闲 ≠ 完成：显示「等待确认 / 重新唤醒」，不自动改手记状态。
- 已完成 → 「重新打开 / 查看会话 / 删除」，页面已归档，Space 仍在。
- 校验失败 / 技能缺失 / 角色未配 → 禁用主按钮 + 原因 + 「去设置」。

## 6. 与跨插件的关系

- 设计产物目录按任务 `note-<itemId>` 分开，同 Space 多任务互不覆盖；解析顺序见 `docs/redesign-full-flow.md` §2.1.1。
- `DesignLine`「打开设计」传当前手记的 itemId（面板按任务解析 key）；画布不嵌入详情，只在画布打开。
- 卡片 Space 小标进入 `SpacePanel`，不跳 Paseo；打开真实 Space 只在面板顶部按钮。

## 7. 搜索与筛选

- 入口：顶栏搜索框（`⌘K` 聚焦）、顶栏 `≡` 筛选、手机端顶栏放大镜；搜索页与看板共用同一筛选状态，切视图不丢。
- 搜索范围：手记标题、正文、标签、模块/需求池名、Space 名、页面标题与失败原因；不读 agent 对话正文。
- 筛选项：页面状态（运行中/排队中/空闲/已完成/无页面）、任务状态（待办/进行中/已完成）、Space（具体或未绑定）、需求池/模块、类型、优先级、标签、截止日（今天/本周/逾期）、附加（包含回收站 / 有设计稿 / 等待确认）。
- 交互：已选筛选以 chip 展示在最上方，可单个移除或「清除全部」；空结果显示命中的条件说明；筛选面板与看板顶栏 `≡` 为同一组件。

## 8. 归档与回收站

- 已完成视图：任务按完成时间倒序，展示「页面已归档，Space 保留」，可重新打开 / 查看会话 / 打开设计 / 移到回收站。
- 回收站：删除的手记保留可恢复；「恢复」回原状态与原 Space；「彻底删除…」二次确认，只删手记与本地记录，不删会话。
- Space 归档记录：仅记录（时间、Space、原因：解绑/删池/手动关闭、受影响页面数），不可逆操作不提供「撤销」，只提示如何重建。
- 归档策略可见化：任务完成只归档页面；任务删除进回收站；Space 归档只发生在解绑/删池/显式关闭，需二次确认。

## 9. 需求池 · 模块 · 仓库与 Space 绑定

- 现有 taxonomy 管理对话框扩展：左列需求池，中间改名 / 有序仓库绑定 / Space 绑定 / 模块管理，右列当前空间策略与绑定键值。
- 仓库列表顺序决定默认仓库；增删仓库只在 Paseo 项目里做，这里只做绑定。
- Space 绑定显示 `workspaceId`、isolation、并发、页面数；操作：打开 Space / 解绑 / 重建 Space；解绑弹窗可选「只解绑、保留 Space」或「关闭 Space」。
- 删除仍绑定 Space 的需求池：先置空绑定，再询问是否关闭 Space；删除模块只把手记回「未归类」。

## 10. 新建 / 编辑任务

- 与现有表单同结构，新增可选块：启动工作流、Agent 配置（「选智能体…」保存为待办后打开启动设置）、仓库（默认取池绑定首个）、Space 目标只读预览、父子任务、附件/图片。
- 底部动作：取消 / 保存待办 / 选智能体… / 创建并开始（首个阶段为 design 时文案变「创建并开始设计」）。编辑模式只保留「保存」。
- 「选智能体…」绝不先把状态改成进行中（已修，见测试 `board-ui.test.tsx`）。

## 11. 过程记录

- 启动记录：每次启动/重试/排队一条，状态 running / queued #N / uncertain / rejected / done；queued 可取消；uncertain 只能重试或放弃，重试沿用同一 launchId。
- 版本历史：保存/状态变更各一条版本，可预览、回滚（生成新版本并提示）、修复历史。
- 需求整理（analyze）：展示原文与解析结果（标题/归属/类型/优先级/截止），可「采纳并新建任务 / 只改当前手记 / 丢弃」；永不自动落地；提示词从 `templates.analyze` 读取。

## 12. 一键发送与批量操作

- 一键发送保留现有 clean quick 清单（个人提示词）：发送到当前 Space 新开提示词页面（受并发约束，排队可取消），不自动建手记，除非勾选「同时建一条手记」。
- 批量多选：看板/列表卡片左上角勾选或长按；批量条提供移到、改状态、改归属、删除（确认后进回收站）、取消。批量改状态不触发启动/归档。

## 13. 首次引导与空状态

- 首次打开（个人配置为空）：三步（确认需求池与仓库 → 选一次角色 → 新建第一条任务），允许「稍后再说」。
- 配置检查（设置页/启动前共用）：逐项展示 ✓ / ! 原因与直接入口（去角色设置 / 去模板与技能）；不阻止保存，只阻止引用它的启动。
- 空状态：空看板（新建任务 / 一键发送 / 导入工作流）、空需求池绑定、无 Space（将新建）文案分别写清。
- 导入/导出入口常驻设置页右上；导出工作流不含技能文件与本机绝对路径。

## 14. 配置总表（可配项与归属）

| 配置项 | 存放位置 | 默认 | 谁消费 |
| --- | --- | --- | --- |
| `space.mode`（per-pool / per-repo / per-task） | `plugin-data/project-notes/workflows.json` | `per-pool` | Space 解析、Space 面板、绑定展示 |
| `space.isolation`（local / worktree） | 同上 | `local`（git 仓库） | 首次 `workspaces.create` |
| `space.concurrent`（1 起） | 同上 | `1` | 启动排队闸门 |
| `space.title`（模板） | 同上 | `{{pool.name}}` | 新建 Space 标题 |
| `roles.{orchestrator,designer,reviewer}` | 同上 | 空（未配置时启动前报错/可现场选） | 工作流 stage 角色解析 |
| `skills.roots` | 同上 | `~/.agents/skills`, `plugin-data/.../skills` | 技能解析 |
| `skills.default` | 同上 | 空 | 工作流未指定技能时兜底 |
| `workflows.<id>.stages[]`（角色、技能、模板、同步手记、标签、前置） | 同上 | `defaults/workflows.json` 两个通用骨架 | 启动 prompt 渲染、阶段推进 |
| `workflows.default` | 同上 | `通用直接实现` | 一键「开始处理」 |
| `templates.task / parent / syncNote / analyze` | 同上 | `defaults` 通用模板 | 渲染提示词、整理 |
| `taxonomy.json`：需求池、模块、仓库绑定顺序、标签 | `plugin-data/project-notes/taxonomy.json` | 空 | 归属选择、默认仓库、看板分组 |
| `spaces.json`：poolId/repoId → workspaceId、title、isolation、createdAt | `plugin-data/project-notes/spaces.json` | 空 | Space 复用、Space 面板 |
| 看板偏好（视图、筛选状态、折叠分组） | `plugin-data/project-notes/prefs.json` | 默认看板 | 看板 UI |
| quick 清单 | `plugin-data/project-notes/quick.json` | 空 | 一键发送 |
| Paseo Agent 配置 / provider / 模型 | Paseo `daemon.agentProfiles` | 宿主自管 | 角色选择弹窗只读引用 |
| 环境模板变量来源（`{cli}` / `{itemId}` / `{title}` / `{body}` / `{parent.*}` / `{pool}` / `{module}`） | 运行时注入 | — | 模板渲染器 |
| 插件通用默认（工作流骨架、空白技能） | 插件目录 `defaults/` | 随插件 | 空用户配置时回落 |

以上「plugin-data」全部不进插件目录，转发插件不带走个人流程与数据。
