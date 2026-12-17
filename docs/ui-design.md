# 项目插件 · UI 与交互设计（Space 复用版）

状态：设计稿，未施工。2026-12-17。
画板：`paseo-designs/designs/ws-622f6d5cd2b0/project-notes-ui/`（`board` / `launch` / `space` / `settings` / `mobile` / `states`）。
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
| 设置页 | `settings.html` | 四个 tab：空间 / 角色 / 工作流 / 模板与技能；右上导入 / 导出 / 恢复默认；底部校验结果 |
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
