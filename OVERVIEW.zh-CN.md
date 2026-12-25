「项目（Project Notes）」将 Paseo daemon 主机上的每个项目升级为 Notion 式统一任务树与交互式设计工作台。灵感与任务收敛为同一类无限层级 `WorkNode`（`收集箱 → 待办 → 进行中 → 已完成`），自动汇总后代 Rollup 完成率；可复用 `{{变量}}` 指令彻底解耦到独立全局指令库（`prompts.json`），不再受项目筛选隐藏。

大纲树、驾驶舱与 Side Peek 的状态圆标支持一键快捷流转（`收集箱 → 待办 → 进行中 → 已完成 → 待办`，重开跳过收集箱），卡片与详情可随时修改。全屏工作台与任务弹窗采用分级完成保护（`shouldConfirmMarkDone`），仅当任务关联活跃 Space 或运行中 Agent 时才弹确认，普通任务一键直达无摩擦。新建任务只填正文即可保存或「创建并开始」；内置设计画布支持多阶段交互 HTML 画板、基线对比与去套娃一键局域网只读分享。

可从右上角唯一开关 `project-notes-hub`（`Mod+Shift+L`）打开右侧驾驶舱，或从侧栏、可选「项目树」侧栏与命令中心进入全屏 4 视图工作台。支持 4 条斜杠命令：`/notes` 打开右侧驾驶舱、`/notes <文字>` 保存想法到收集箱、`/prompt [关键词]` 打开指令库、`/summary` 立即归纳当前 Space、`/design` 直达最新设计稿。

## 准备工作

需要 Paseo **0.22.0** 或更新版本（Daemon 与桌面/手机端 App）。不需要账号、Token 或任何外部私有工具。从 Git 安装时，准备步骤会按锁文件从公共 npm 仓库获取生产依赖并构建 CLI，主机需具备 Node.js 22+ 与公共仓库访问能力。启动任务需要 Paseo 中已配置的 Provider 与 Agent 配置。

## 语言

内置简体中文与英文，覆盖客户端界面、全部服务端文案与 CLI。界面默认跟随 Paseo 与设备语言，服务端与 CLI 按 `$PASEO_HOME/plugin-data/paseo-project-notes/i18n-state.json` 或环境变量（`PASEO_LANG` / `LC_ALL` / `LANG`）解析语言，缺失文案自动回退英文。在 `$PASEO_HOME/plugin-data/paseo-project-notes/locales/<code>.json` 中放置自定义语言包即可扩展其他语言；任务与手记正文保留原始书写语言。

## 前台 Agent 自驱记账、分级自动建池与安全网

- **前台顶层交互 Agent 启动自驱记账**：`agent.open.before` 向顶层交互 Agent 注入精简自驱协议与当前 Space 实时任务树/设计上下文，由 Agent 主动调用 `pm_task` 建树、调层级，并在完工时写入结构化 `autoSummary` 与 **≤20 行指针式 `TaskSnapshot`**（只存目标、权威指针、分支/提交、下一步与验证结论，永不覆写 `body`）。
- **后台 `StateReconciler` 确定性安全网**：挂钩 `agent.turn.after`、`workspace.archive.after` 与任务完成事件。闲聊与只读查询 0ms 短路零消耗，后台仅作确定性状态收口与交接兜底，**自动回合零自动建卡**、严格禁止越权推进设计至 `approved`。随时可在设计库点「对账」或执行 `node bin/notes.mjs reconcile --all --apply`（省略 `--apply` 默认预览）清理存量状态。
- **人类最高主权锁与子 Agent 只读隔离**：用户在界面修改任务字段自动锁定 `lockedFields`；撤回自动流转自动加锁 `userLockedState`，支持一键撤回与单条决策重开；**设计审批（`approved`）与基线锁定 100% 唯人专属**，人工拍板决策永不被覆盖。子 Agent 与后台助手严格限定 3 个只读工具（`pm_overview`、`pm_query`、`pm_get`）。
- **分级全自动项目归属与建池**：新开 Space 按仓库或 Git worktree 主仓自动匹配/创建项目池（支持 0 仓纯规划池）。高置信自动生效并在时间线推送可一键撤回的「自动归属」卡片；低置信零写盘并推送「项目建议」一键确认卡片；尚无 Agent 时暂存 24h TTL，待首个交互 Agent 打开时冲刷呈现。
- **设计稿 6 态生命周期与决策 4 态收敛**：设计稿完整支持 `drafting → in_review → approved → implementing → delivered`（外加 `revising`）6 态演进；决策项支持 `open / resolved / converged / dropped` 4 态流转，全程沉淀 `actor`、`evidence`、`delivery` 与 `stateHistory`。

## Notion 统一任务树、工作台视图与独立指令库

- **统一 `WorkNode` 无限层级树**：整合收集箱灵感与正式任务（`inbox | todo | doing | done`），`parentId` 带环路防卫并实时计算后代 Rollup 完成率；支持「升级一层 / 降级为子任务 / 无环移动层级」，旧版灵感自动无损归一。
- **全屏 4 视图与跨视图持久化**：提供「大纲树 | 看板（仅顶层 / 打平全部）| 收集箱 | 设计」4 个视图，经 `WorkbenchStateStore` 跨视图按主机持久化项目池、需要处理、需求/缺陷/杂项、重点筛选与大纲树折叠态；支持置顶、搜索、图片粘贴与本地文件引用。删除移入回收站，「彻底删除」与「清空回收站」均需确认并同步清理修改快照。
- **独立全局指令库（`prompts.json`）**：指令模板彻底从项目看板解耦到独立文件与独立全屏，按字面替换 `{{变量}}`，基于 Paseo 原生 Composer API 在桌面、网页、手机端及分屏下均可直接填入/追加/替换草稿并撤销，全端支持复制到剪贴板。发送前检查 Agent 实时状态，不擅自打断运行中回合或待审批项；选「等这一轮结束再发」由服务端 `deferred-send.json` 队列在回合结束后自动送达。

## 同构驾驶舱、原生 Side Peek 与零轮询聊天壳

- **同构右侧 `SpaceCockpit`**：右上角唯一 `project-notes-hub`（`Mod+Shift+L`）一键开右侧驾驶舱，「当前窗口 | 全局」100% 同构；在全局视图下钻任意 Space 可原地展开内嵌 `<AgentChat />`，无需频繁切窗。
- **单槽 Side Peek 与摘出到新窗口**：原生 `page-peek` 面板单槽原位复用，杜绝三栏夹心；从对话或任务触发「摘出到新窗口」自动预填完整摘要、交接快照与关联设计草稿，并支持「创建并开新窗口开始」。
- **零定时轮询实时同步与可选侧栏**：聊天壳（右上角唯一开关按钮、侧栏每行 ≤1 枚徽章、单行底栏）、驾驶舱与 Side Peek 全面采用 `WorkspaceStateBus` 实时推流与元数据直读（零定时轮询）；全屏工作台采用增量 delta 同步，后台自动暂停。提供可选「项目树」侧栏（`project-tree`）按需切换，不强占默认侧栏。

## 一键发送

在指令详情中开启「一键发送」，该指令即以快捷胶囊形式出现在每个会话输入框上方（超过 3 条自动收纳为菜单胶囊）。Agent 空闲、未载入或支持插话时点按即发；否则先确认排队或立即发送。含变量的指令自动打开填参表单。列表作为宿主设置跨设备同步。

## 设计画布、手机 390px 阅读与一键分享

- **桌面端统一三栏工作台**：整合总览、演讲、无限白板与版本对比；支持 `⌘K` 命令面板跳转画板/报告/决策/批注、基线与修订并排/叠加对比、响应式视口切换（原宽 / `1440` / `768` / `390`）、局部放大灯箱、无限白板小地图与浮动胶囊、独立质检抽屉与一键复制评审摘要。
- **手机端 390px 专项阅读体验**：桌面/移动独立分包（`design-mobile` 硬锁 `< 320 KB`），提供沉浸全屏阅读、单手拇指底部阅读胶囊、双指捏合缩放与边界滑页、实拍对照滑块、历史基线/修订只读回看、精确选区扩缩以及三段分组工具箱。
- **无限连线讲解、预设皮肤与演示模式**：内置 6 套 APCA/WCAG/OKLCH 校验皮肤（`minimal-tool`、`tactile-playful`、`obsidian-dark`、`editorial-paper`、`glass-ios`、`high-contrast-pro`）；支持有向连线（`connections`）、分步讲解 (`S`)、激光笔 (`L`)、临时画笔 (`D`) 与零评审壳演示模式（跨画板 `window.__dcState`、`1× / 0.25× / 0.1×` 慢放、`dc:replay` 与真实 `prefers-reduced-motion`）。
- **5 类零依赖质检门禁与去套娃离线分享**：内置 `html / css / color / svg / a11y` 质检门禁（含零依赖 SVG 几何防穿字压框检查、纯内容画板壳体污染检查与控件无障碍命名检查）并配合 `pm_get(include:["diff"])` 输出结构化差异；一键分享生成去套娃离线包（`index.html` + `demo.html`），移动端采用单行液态玻璃交互胶囊并自动复制链接。

## 启动任务、工作流、CLI 与 MCP

- 任务卡片实时展示关联 Agent 的状态（运行中、等你处理、完成未读、出错、空闲）、子 Agent 数量与最近活动时间，数据来自 Paseo Agent 目录与插件启动记录，不唤醒未载入会话。
- 内置 3 套通用工作流（`direct`、`design-first`、`tech-design`），默认技能列表为空；可通过 `$PASEO_HOME/plugin-data/paseo-project-notes/workflows.json` 灵活配置 Space 复用策略（`per-task` / `per-pool` / `per-repo`）、并发上限、角色映射并按需挂载本地技能。
- 自包含通用 Agent Skill（`skills/project-notes/SKILL.md`）、零宿主依赖 12 工具 CLI（`node bin/notes.mjs setup` / `reconcile` / `--help`）与标准 Stdio MCP 服务（`node bin/notes.mjs mcp`）。

## 数据、命令行与隐私

- 全部数据保存在 `$PASEO_HOME/plugin-data/paseo-project-notes/`（默认 `~/.paseo`），包含 `boards/boards.sqlite`、`prompts.json`、`taxonomy.json`、`spaces.json`、`links.json`、`deferred-send.json`、`designs/`、`design-meta.json`、`exports/`、`launches/`、`media/`、`workflows.json` 与 `share-config.json`，与插件源码目录独立，升级或卸载均不丢失数据。
- `node bin/notes.mjs --help` 查看全部 CLI 命令；私密或长正文请用 `--body-file -` 从标准输入传入，避免暴露在命令行参数中。
- 本地 SQLite WAL 数据库与 JSON 状态文件未做额外静态加密，请勿存放密码或 API Key。导出与分享会自动裁剪 Agent 配置、Provider 密钥与本机路径占位符，只读服务仅允许 `GET/HEAD` 与随机 128-bit 分享路径。
