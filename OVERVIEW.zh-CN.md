「项目（Project Notes）」在 Paseo daemon 主机上为每个项目集中管理任务、指令、灵感与设计画布。任务在待办、进行中与已完成之间流转；指令支持可复用的 `{{变量}}`；未归类的随手记录保存在收集箱。每个项目可绑定一个或多个代码仓库（第一个为默认仓库）；工具栏下方的独立筛选栏直接露出项目目录、需要处理、类型与重点筛选，高频操作一键直达。

卡片与列表行上的状态图标为只读指示，避免误点修改状态；标记为「已完成」前统一弹窗二次确认，防止意外触发 Space 归档。新建任务时只填正文即可保存或直接「创建并开始」；高级选项（仓库、Worktree、Agent 配置）随时可按需展开。内置设计画布支持多阶段可交互 HTML 画板、内附报告、决策拍板与基线锁定；在设计列表或画布内点击分享都会走同一套内置只读分享服务，并直接将链接复制到剪贴板。

可从侧栏、工作区面板或命令中心打开「项目」。`/notes` 打开面板，`/notes <文字>` 保存一条想法到收集箱，`/prompt` 打开指令库。

## 准备工作

需要 Paseo **0.22.0** 或更新版本（Daemon 与桌面/手机端 App）。不需要账号、Token 或任何外部私有工具。从 Git 安装时，准备步骤会按锁文件从公共 npm 仓库安装生产依赖并构建 CLI，主机需具备 Node.js 22+ 与 npm 访问能力。启动任务需要 Paseo 中已配置的 Provider 与 Agent 配置。

## 语言

内置简体中文与英文。界面默认跟随 Paseo 与设备语言，服务端与 CLI 按 `$PASEO_HOME/plugin-data/paseo-project-notes/i18n-state.json` 或环境变量（`PASEO_LANG` / `LC_ALL` / `LANG`）解析语言，缺失文案自动回退英文。在 `$PASEO_HOME/plugin-data/paseo-project-notes/locales/<code>.json` 中放置自定义语言包即可扩展其他语言；任务与手记正文保留原始书写语言。

## 手记、筛选与指令库

- 工具栏下方独立筛选栏支持直接切换项目目录、需要处理、需求/缺陷/杂项与重点；支持置顶、搜索、派生子卡片、图片粘贴与本地文件引用。
- 删除移入回收站；「彻底删除」与「清空回收站」均需确认并一并清理修改快照。
- 可见看板每 8 秒同步一次（无变化 1 分钟后放宽至 30 秒），后台自动暂停轮询。
- 指令模板按字面替换 `{{变量}}`，基于 Paseo 原生 Composer API 在桌面、网页、手机端及分屏下均可直接填入/追加/替换草稿并撤销，全端支持复制到剪贴板。
- 发送前实时检查 Agent 状态，不会擅自打断运行中的回合或待审批项；选择「等这一轮结束再发」后由插件服务端排队并在回合结束后自动发出，App 关闭也照常送达。

## 一键发送

在指令详情中开启「一键发送」，该指令即以快捷胶囊形式出现在每个会话输入框上方（超过 3 条自动收纳为菜单胶囊）。Agent 空闲、未载入或支持插话时点按即发；否则先确认排队或立即发送。含变量的指令自动打开填参表单。列表作为宿主设置跨设备同步。

## 设计画布、无限连线讲解与一键分享

- 桌面端提供三栏工作台、手机端提供单层沉浸视图，支持按章节浏览画板、元素打点批注、决策拍板、内附报告阅读、不可变基线版本锁定与增量同步给开发 Agent。
- 内置 6 套通过 APCA/WCAG/OKLCH 校验的预设皮肤（`minimal-tool`、`tactile-playful`、`obsidian-dark`、`editorial-paper`、`glass-ios`、`high-contrast-pro`）及自然语言自动判型（单板 API / 建表 DDL / 连线讲解画板 / 动效试验场 / 连贯 UI Demo）。
- 无限白板与离线分享页均支持画板间有向连线（`connections`）与「分步讲解 (`S`)」边讲边引出下一个画框，同时内置激光笔 (`L`) 与临时画笔 (`D`)，讲解时不污染正式评审批注。
- 一键演示模式提供零评审壳沉浸舞台、跨画板 `window.__dcState` 状态同步、`1× / 0.25× / 0.1×` 动效慢放、重播与真实 `prefers-reduced-motion` 开关；一键质检内建零外部依赖的 AST/APCA/WCAG/OKLCH 校验并支持直接挂入交付报告。
- 无论从设计列表卡片还是画布顶栏点击分享，均通过同一套内置只读服务生成 `index.html` 与零壳直达 `demo.html` 链接，并自动复制到剪贴板。

## 启动任务与状态跟踪

- 任务卡片实时展示关联 Agent 的状态（运行中、等你处理、完成未读、出错、空闲）、子 Agent 数量与最近活动时间，数据完全来自 Paseo Agent 目录与插件启动记录，不唤醒未载入会话。
- 插件内置 3 套通用基础工作流（`direct`、`design-first`、`tech-design`），默认技能列表为空，不含任何私人定制流程；可通过 `$PASEO_HOME/plugin-data/paseo-project-notes/workflows.json` 与 CLI/配置管理灵活调整 Space 复用策略（`per-task` / `per-pool` / `per-repo`）、并发上限、角色映射并按需挂载自己的本地技能。
- 插件自包含通用 Agent Skill（`skills/project-notes/SKILL.md`）、统一 CLI（`node bin/notes.mjs setup` / `--help`）与标准 Stdio MCP 服务（`node bin/notes.mjs mcp`），安装即可独立复用。

## 数据、命令行与隐私

- 全部数据保存在 `$PASEO_HOME/plugin-data/paseo-project-notes/`（默认 `~/.paseo`），与插件目录独立，升级或卸载均不丢失数据。
- `node bin/notes.mjs --help` 查看全部 CLI 命令，支持读写看板、查询项目与管理分享；私密或长正文请用 `--body-file -` 从标准输入传入，避免暴露在命令行参数中。
- 看板与历史修改快照保存在本地 SQLite WAL 数据库（`$PASEO_HOME/plugin-data/paseo-project-notes/boards/boards.sqlite`），未做额外静态加密，请勿存放密码或 API Key。导出与分享会自动裁剪 Agent 配置、Provider 密钥与本机路径占位符，只读服务仅允许 `GET/HEAD` 与随机 128-bit 分享路径。
