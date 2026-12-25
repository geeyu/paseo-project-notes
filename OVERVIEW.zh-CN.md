「项目（Project Notes）」将 Paseo daemon 主机上的每个项目升级为自治对账工程工作台，集中管理任务、指令、灵感与交互式设计画布。任务在待办、进行中与已完成之间流转；指令支持可复用的 `{{变量}}`；未归类的随手记录保存在收集箱。每个项目可绑定一个或多个代码仓库（第一个为默认仓库）；工具栏下方的独立筛选栏直接露出项目目录、需要处理、类型与重点筛选，高频操作一键直达。

卡片与列表行上的状态图标为只读指示，避免误点修改状态；标记为「已完成」前统一弹窗二次确认，防止意外触发 Space 归档。新建任务时只填正文即可保存或直接「创建并开始」；高级选项（仓库、Worktree、Agent 配置）随时按需展开。内置设计画布支持多阶段可交互 HTML 画板、内附报告、决策拍板与基线对比；在设计列表或画布内点击分享都会走同一套去套娃内置只读分享服务，并直接将链接复制到剪贴板。

可从侧栏、工作区面板或命令中心打开「项目」。`/notes` 打开面板，`/notes <文字>` 保存一条想法到收集箱，`/prompt` 打开指令库。

## 准备工作

需要 Paseo **0.22.0** 或更新版本（Daemon 与桌面/手机端 App）。不需要账号、Token 或任何外部私有工具。从 Git 安装时，准备步骤会按锁文件从公共 npm 仓库获取生产依赖并构建 CLI，主机需具备 Node.js 22+ 与公共仓库访问能力。启动任务需要 Paseo 中已配置的 Provider 与 Agent 配置。

## 语言

内置简体中文与英文，覆盖客户端界面、全部服务端文案（含后台对账提示）与 CLI。界面默认跟随 Paseo 与设备语言，服务端与 CLI 按 `$PASEO_HOME/plugin-data/paseo-project-notes/i18n-state.json` 或环境变量（`PASEO_LANG` / `LC_ALL` / `LANG`）解析语言，缺失文案自动回退英文。在 `$PASEO_HOME/plugin-data/paseo-project-notes/locales/<code>.json` 中放置自定义语言包即可扩展其他语言；任务与手记正文保留原始书写语言。

## 自治对账工程状态引擎与多任务 Space

- **设计稿 6 态生命周期与决策 4 态收敛**：设计稿完整支持 `drafting → in_review → approved → implementing → delivered`（外加 `revising`）6 态演进；决策项支持 `open / resolved / converged / dropped` 4 态流转，全程沉淀 `actor`、可追溯 `evidence`、交付元数据 `delivery` 与时间序 `stateHistory`。
- **零 LLM 门控两阶段 `StateReconciler`**：挂钩 `agent.turn.after`、`workspace.archive.after` 与任务完成事件。闲聊与只读查资料 0ms 直接短路、零 Token 消耗；高置信状态推进（`todo → doing`、`approved → implementing`、`done → delivered`）纯确定性执行；可选后台 JSON 语义规划克制立项（`origin: "auto"`）并刷新交接快照；随时可在设计库点击「对账」或执行 `node bin/notes.mjs reconcile --all --apply` 清理存量状态（省略 `--apply` 默认预览）。
- **≤20 行指针式 `TaskSnapshot`**：记录目标、权威指针（设计 ID、文档路径）、仓库/分支/提交、已完成项、下一步、避坑提示与验证结论，只保留精简指针，永不覆写或撑爆任务 `body`。
- **人类主权锁与子 Agent 只读隔离**：用户在界面修改任务字段自动锁定 `lockedFields`；撤回或手动回退自动对账结果自动加锁 `userLockedState`，支持一键撤回与单条决策重开，人类已拍板决策永不被覆盖。子 Agent 与后台助手严格限定为只读工具（`pm_overview`、`pm_query`、`pm_get`）。
- **多任务 Space 统一事实源与实时推流**：合并 `links.json` 与 `launches/` 作为唯一事实源，经 `WorkspaceStateBus` 向会话底栏实时推送变更并提供 `+N` 多任务切换器；防跨任务抢占设计稿，并保护仍有活跃任务的 Space 不被误归档。

## 手记、筛选与指令库

- 工具栏下方独立筛选栏支持直接切换项目目录、需要处理、需求/缺陷/杂项与重点；支持置顶、搜索、派生子卡片、图片粘贴与本地文件引用。
- 删除移入回收站；「彻底删除」与「清空回收站」均需确认并一并清理修改快照。
- 可见看板结合实时状态总线推送与每 8 秒轮询（无变化 1 分钟后放宽至 30 秒），后台自动暂停轮询。
- 指令模板按字面替换 `{{变量}}`，基于 Paseo 原生 Composer API 在桌面、网页、手机端及分屏下均可直接填入/追加/替换草稿并撤销，全端支持复制到剪贴板。
- 发送前实时检查 Agent 状态，不会擅自打断运行中的回合或待审批项；选择「等这一轮结束再发」后由插件服务端排队并在回合结束后自动发出，App 关闭也照常送达。

## 一键发送

在指令详情中开启「一键发送」，该指令即以快捷胶囊形式出现在每个会话输入框上方（超过 3 条自动收纳为菜单胶囊）。Agent 空闲、未载入或支持插话时点按即发；否则先确认排队或立即发送。含变量的指令自动打开填参表单。列表作为宿主设置跨设备同步。

## 全面升级的设计画布、手机阅读与一键分享

- **桌面端统一三段式工作台**：整合总览、演讲、无限白板与版本对比视图；新增命令面板（`⌘K`）一键跳转画板、报告、决策、批注与操作；支持基线与修订快照的并排对比 / 叠加对比、响应式视口切换（原宽 / `1440` / `768` / `390`）、局部放大灯箱精读、无限白板小地图与浮动控制胶囊、右侧独立质检标签与一键复制评审摘要。
- **手机端 390px 专项阅读体验**：客户端桌面/移动独立分包，针对手机窄屏打造沉浸全屏阅读、单手拇指底部阅读胶囊、双指捏合缩放与边界滑页、实拍对照滑块、历史基线/修订只读回看、精确选区扩缩（扩大/缩小选区）以及按「看图与排版 / 审阅与历史 / 交付与管理」分组的工具箱。
- **无限连线讲解、预设皮肤与演示模式**：内置 6 套通过 APCA/WCAG/OKLCH 校验的预设皮肤（`minimal-tool`、`tactile-playful`、`obsidian-dark`、`editorial-paper`、`glass-ios`、`high-contrast-pro`）；无限白板与离线分享均支持有向连线（`connections`）、分步讲解 (`S`)、激光笔 (`L`) 与临时画笔 (`D`)；一键演示模式提供零评审壳沉浸舞台、跨画板 `window.__dcState`、`1× / 0.25× / 0.1×` 慢放、`dc:replay` 与真实 `prefers-reduced-motion` 模拟。
- **零依赖 SVG 几何质检门禁与去套娃离线分享**：内置 AST / APCA / WCAG / OKLCH 质检扩展为 5 大类别（`html / css / color / svg / a11y`），新增零外部依赖 SVG 几何防穿字压框检查、纯内容画板壳体污染检查与交互控件无障碍命名检查，并配合 `pm_get(include:["diff"])` 输出结构化版本差异。一键分享生成去套娃离线包（`index.html` + `demo.html`），移动端采用单行液态玻璃交互胶囊并自动复制链接。

## 启动任务、工作流、CLI 与 MCP

- 任务卡片实时展示关联 Agent 的状态（运行中、等你处理、完成未读、出错、空闲）、子 Agent 数量与最近活动时间，数据完全来自 Paseo Agent 目录与插件启动记录，不唤醒未载入会话。
- 插件内置 3 套通用基础工作流（`direct`、`design-first`、`tech-design`），默认技能列表为空，不含任何私人定制流程；可通过 `$PASEO_HOME/plugin-data/paseo-project-notes/workflows.json` 与 CLI/配置管理灵活调整 Space 复用策略（`per-task` / `per-pool` / `per-repo`）、并发上限、角色映射并按需挂载自己的本地技能。
- 插件自包含通用 Agent Skill（`skills/project-notes/SKILL.md`）、统一 12 工具 CLI（`node bin/notes.mjs setup` / `reconcile` / `--help`）与标准 Stdio MCP 服务（`node bin/notes.mjs mcp`），安装即可独立复用。

## 数据、命令行与隐私

- 全部数据保存在 `$PASEO_HOME/plugin-data/paseo-project-notes/`（默认 `~/.paseo`），与插件目录独立，升级或卸载均不丢失数据。
- `node bin/notes.mjs --help` 查看全部 CLI 命令，支持读写看板、查询项目、执行对账与管理分享；私密或长正文请用 `--body-file -` 从标准输入传入，避免暴露在命令行参数中。
- 看板与历史修改快照保存在本地 SQLite WAL 数据库（`$PASEO_HOME/plugin-data/paseo-project-notes/boards/boards.sqlite`），未做额外静态加密，请勿存放密码或 API Key。导出与分享会自动裁剪 Agent 配置、Provider 密钥与本机路径占位符，只读服务仅允许 `GET/HEAD` 与随机 128-bit 分享路径。
