# Project Notes（项目）

适用于 [Paseo](https://paseo.sh) 的统一工作节点树、指令库与交互式设计画布插件（版本 **0.24.0**，插件 ID `paseo-project-notes`）。

在 Paseo 内以统一 `WorkNode` 无限层级树管理跨项目任务与收集箱灵感，解耦独立全局指令库并内置交互式设计画布、前台 Agent 自驱记账 + 后台确定性安全网、同构右侧驾驶舱、只读局域网分享服务与命令行工具 `bin/notes.mjs`——**开箱即用，不依赖任何外部私有工具、账号或额外服务**。

> 插件市场说明页见 [OVERVIEW.md](OVERVIEW.md) / [OVERVIEW.zh-CN.md](OVERVIEW.zh-CN.md)，版本记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 核心功能

- **Notion 统一 `WorkNode` 无限层级树与解耦指令库**：
  - 将灵感与任务统一为同一类 `WorkNode`（`inbox | todo | doing | done`），通过带环路检测的 `parentId` 支持无限层级拆解与后代完成率自动 Rollup；支持一键「升级一层 / 降级为子任务 / 无环移动层级」，旧灵感数据自动无损归一。
  - **独立全局指令库**：可复用 `{{变量}}` 提示词彻底解耦至独立 `prompts.json` 与独立全屏入口，不受项目筛选隐藏；支持跨端填入草稿、一键发送胶囊与防打断排队队列。
- **前台顶层 Agent 启动自驱记账 + 后台克制安全网**：
  - **前台主 Agent 自驱记账**：`agent.open.before` 向顶层交互 Agent 注入精简自驱协议与当前 Space 实时任务树/设计上下文，由 Agent 主动调用 `pm_task` 建树、调层级，并在完工时写入结构化 `autoSummary` 与 **≤20 行指针式 `TaskSnapshot`**（永不覆写 `body`）。
  - **后台 `StateReconciler` 退守确定性安全网**：挂钩 `agent.turn.after`、`workspace.archive.after` 与任务完成事件；闲聊/查资料 0ms 零成本短路，仅执行确定性状态收口与交接兜底，**自动回合零自动建卡**、严格禁止越权推进设计至 `approved`。
  - **人类最高主权锁与子 Agent 只读隔离**：人工编辑字段自动记入 `lockedFields`，撤回自动流转锁定 `userLockedState`，审批（`approved`）与基线快照锁定 100% 唯人专属，人工拍板决策永不被覆盖；子 Agent 与后台助手严格限定 3 个只读工具（`pm_overview`、`pm_query`、`pm_get`）。随时可在设计库点击「对账」或执行 `node bin/notes.mjs reconcile --all --apply`（省略 `--apply` 默认预览）幂等收敛存量状态。
- **分级全自动项目归属与建池**：
  - 新开 Space 时按绑定仓库或 Git worktree 主仓自动匹配/创建逻辑项目池（支持 0 仓库纯规划池）。
  - 高置信匹配自动生效，并在时间线推送可一键撤回的「自动归属」卡片；低置信场景零写盘，推送「项目建议」一键确认卡片。
  - 若新建 Space 时暂未打开 Agent，则暂存待办动作（24h TTL），待首个交互 Agent 打开时自动冲刷入时间线。
- **同构右侧驾驶舱、单槽 Side Peek、4 视图工作台与零轮询聊天壳**：
  - **同构右侧 `SpaceCockpit`**：右上角唯一 `project-notes-hub`（快捷键 `Mod+Shift+L`）一键开关右侧驾驶舱，「当前窗口 | 全局」100% 同构，全局下钻支持原地展开内嵌 `<AgentChat />` 无需来回切窗。
  - **原生单槽 Side Peek（`page-peek`）与「摘出到新窗口」**：点击任务在原位单槽预览，杜绝三栏夹心；从会话或任务「摘出到新窗口」自动预填完整摘要、交接快照与关联设计草稿，并支持「创建并开新窗口开始」。
  - **全屏 4 视图与持久化状态**：提供「大纲树 | 看板（仅顶层 / 打平全部）| 收集箱 | 设计」4 个主视图，通过 `WorkbenchStateStore` 跨视图按主机持久保留项目/阻塞/类型/重点筛选与树折叠态；另有可选「项目树」侧栏（`project-tree`）按需切换，不强占默认侧栏。
  - **无摩擦状态流转与分级完成保护**：大纲树、驾驶舱与 Side Peek 状态圆标支持一键快捷流转（`收集箱 → 待办 → 进行中 → 已完成 → 待办`，重开跳过收集箱），卡片与详情随时可改；全屏工作台与任务弹窗采用分级保护（`shouldConfirmMarkDone`），仅当任务关联活跃 Space 或运行中 Agent 时才弹确认，普通任务一键直达无摩擦。
  - **零定时轮询实时同步**：聊天壳（右上角唯一按钮、侧栏每行 ≤1 枚徽章、单行底栏）、驾驶舱与 Side Peek 全面采用 `WorkspaceStateBus` 实时推流与元数据直读（零定时轮询）；全屏工作台采用增量 delta 同步并配合后台自动暂停。
- **全面升级的设计画布（桌面 / 手机 390px / 离线分享）与 5 类质检门禁**：
  - **6 态生命周期 + 4 态决策**：设计稿完整支持 `drafting → in_review → approved → implementing → delivered`（加 `revising`）6 态演进与 `open / resolved / converged / dropped` 4 态决策收敛，沉淀 `actor`、`evidence`、`delivery` 与 `stateHistory`。
  - **桌面三栏工作台 & 手机 390px 独立分包**：桌面端支持总览/演讲/无限连线白板/版本对比、`⌘K` 命令面板、响应式视口切换（原宽 / `1440` / `768` / `390`）、局部灯箱、小地图与评审摘要复制；手机端独立分包（硬锁 `< 320 KB`）提供沉浸阅读、单手拇指阅读胶囊、实拍对照滑块、双指缩放与选区扩缩；离线分享输出去套娃 `index.html` + `demo.html`。
  - **5 类零依赖质检门禁与 6 套预设皮肤**：内置 `html / css / color / svg / a11y` 质检门禁（含零依赖 SVG 几何防穿字压框与壳体污染检查）与 `pm_get(include:["diff"])` 结构化版本差异；内置 6 套 APCA/WCAG/OKLCH 校验皮肤（`minimal-tool`、`tactile-playful`、`obsidian-dark`、`editorial-paper`、`glass-ios`、`high-contrast-pro`）、3 套通用工作流（`direct` / `design-first` / `tech-design`）与零评审壳演示模式。
- **内置通用 Skill + CLI + Stdio MCP + 双语 i18n**：附带 [skills/project-notes/SKILL.md](skills/project-notes/SKILL.md)、零宿主依赖 CLI `bin/notes.mjs` 与标准 Stdio MCP（`node bin/notes.mjs mcp`）；全量简中/英文客户端、服务端与 CLI i18n，支持自定义语言包。

---

## 环境要求

- **Paseo Daemon**：`>= 0.22.0`
- **Paseo Mobile / Desktop App**：`>= 0.22.0`
- **Node.js**：`>= 22`（从 Git 安装或本地构建时需主机具备 `npm` 与公共 npm 仓库访问权限）
- **外部依赖**：无。不需要任何账号、API Token 或外部私有二进制工具；启动任务时直接使用 Paseo 中已配置的 Provider 与 Agent Profiles。

---

## 安装

### 方式一：从 Git 直接安装（推荐）

直接通过 Paseo CLI 从 GitHub 安装，Paseo 会自动拉取代码、安装生产依赖并构建 `bin/notes.mjs`：

```sh
paseo plugin install git:geeyu/paseo-project-notes
paseo plugin enable paseo-project-notes
paseo plugin ls paseo-project-notes
```

确认输出中 `STATUS` 为 `running` 且 `ERROR` 为空后，重新打开或刷新 Paseo，即可在侧栏看到「项目」、在会话右上角看到 `project-notes-hub` 开关与输入框上方看到「指令」胶囊。

> 若想锁定某个分支、标签或提交，可附加 `--ref <branch|tag|commit>`，例如：
> `paseo plugin install git:geeyu/paseo-project-notes --ref master`

### 方式二：从本地源码目录安装

适合离线环境或需要本地修改源码的场景。目录安装为**原地引用**，请将仓库克隆到长期保留的路径：

```sh
mkdir -p ~/paseo-plugins
git clone https://github.com/geeyu/paseo-project-notes.git ~/paseo-plugins/paseo-project-notes
cd ~/paseo-plugins/paseo-project-notes

npm ci
npm run build:client
npm run build

paseo plugin install ~/paseo-plugins/paseo-project-notes
paseo plugin enable paseo-project-notes
paseo plugin ls paseo-project-notes
```

> 提示：若提示插件未启用（`disabled`），请先在 Paseo「设置 → 插件」中开启信任插件开关，再执行 `paseo plugin enable paseo-project-notes`。

---

## 使用指南

### 1. 打开入口、驾驶舱与 4 条斜杠命令

- **右上角唯一驾驶舱开关（`project-notes-hub` / `Mod+Shift+L`）**：一键展开或收起右侧 `SpaceCockpit` 分屏，在「当前窗口」与「全局」之间切换；在「全局」视图下钻任意 Space 可原地展开内嵌 `<AgentChat />`。
- **侧栏、可选项目树与命令中心**：从侧栏打开「项目」全屏工作台或独立「指令」屏；可通过命令中心按需切换「项目树」侧栏（`project-tree`），默认不强占宿主侧栏。侧栏工作区每行最多展示 1 枚高优先级状态徽章，会话底部保持单行 Backlinks 底栏，全部走 `WorkspaceStateBus` 推流与元数据直读，零定时轮询。
- **全部 4 条斜杠命令**：
  - `/notes [文字]`：不带参数打开右侧 `SpaceCockpit` 驾驶舱；带文字直接保存一条想法到收集箱（`status: "inbox"`）。
  - `/prompt [关键词]`：打开独立全局指令库，检索、填参并发送给当前会话。
  - `/summary`：立即对当前 Space 执行一次进展归纳与状态对账（若分析模型不可用则诚实提示，不伪造总结）。
  - `/design`：快速打开当前 Space 最新设计稿弹窗；无最新设计稿时打开右侧驾驶舱或设计视图。

### 2. 统一 `WorkNode` 树、4 视图工作台与分级流转

- **全屏 4 视图与持久化筛选**：顶栏切换「大纲树 | 看板 | 收集箱 | 设计」。看板支持切换「仅顶层 / 打平全部」与列/列表排版；折叠筛选栏（项目池、需要处理、需求/缺陷/杂项、重点）与大纲树折叠态通过 `WorkbenchStateStore` 跨视图按主机持久保存。
- **层级管理与单槽 Side Peek**：在大纲树、驾驶舱或原生单槽 Side Peek（`page-peek`）中可随时新建子节点，执行「升级一层 / 降级为子任务 / 无环移动层级」，自动汇总后代 Rollup 完成率；`page-peek` 始终原位复用同一槽位，避免打开多个标签挤成三栏夹心。
- **一键状态循环与分级完成确认**：大纲树、驾驶舱与 Side Peek 的状态圆标支持点击按 `收集箱 → 待办 → 进行中 → 已完成 → 待办` 快捷流转（已完成重开直接回到待办，跳过收集箱），卡片与详情可随时修改。标记「已完成」采用分级保护（`shouldConfirmMarkDone`）：仅当任务关联活跃 Space 或运行中 Agent 时弹出确认以防误归档，普通任务一键完成无摩擦。
- **项目池与分级自动归属**：通过顶栏齿轮或项目设置管理项目池并绑定 0–N 个代码仓库（第一个为默认仓库）。新建 Space 时插件按仓库或 Git worktree 主仓自动归属：高置信自动生效并推送可一键撤回的「自动归属」卡片；低置信零写盘并推送「项目建议」一键确认卡片；尚无 Agent 时暂存 24h TTL，待首个交互 Agent 打开时冲刷呈现。
- **新建、摘出与图文附件**：新建任务只填正文即可保存，也可点「创建并开始」立即开工；在驾驶舱或详情使用「摘出到新窗口」会自动预填摘要、交接快照与设计草稿，支持「创建并开新窗口开始」。正文支持粘贴图片（存入 `media/`）与引用本地文件。

### 3. 设计画布与一键分享

- **查看与评审**：切换到顶栏「设计」视图、执行 `/design` 或在驾驶舱/底栏点击设计胶囊即可进入：
  - 桌面端为「分章目录 + 无限白板/演讲/版本对比舞台 + 右侧评审与质检抽屉」三栏工作台：支持 `⌘K` 命令面板快速跳转、基线/修订并排与叠加对比、响应式视口切换（原宽/`1440`/`768`/`390`）、局部放大灯箱、小地图与浮动胶囊，以及一键复制评审摘要；
  - 移动端为独立分包（`< 320 KB`）的 390px 专项阅读体验：支持沉浸全屏阅读、单手拇指阅读胶囊、实拍对照滑块、双指捏合缩放与边界翻页、只读历史回看、选区扩缩以及分组工具箱；
  - 支持在画板元素上打点批注、一键发给设计 Agent 修订、拍板/重开决策项、一键撤回自动对账推进并锁定不可变基线版本；标注状态下按住 `⌘ + 点击`（macOS）/ `Ctrl + 点击`（Windows/Linux）穿透交互（或按 `P` 切换运行模式）。
- **一键分享（去套娃离线包 + 自动复制链接）**：
  - 在设计列表卡片或画布顶栏点击分享，都会调用同一套内置分享服务生成去套娃只读快照（`index.html` + `demo.html`）与局域网链接，并**自动将链接复制到剪贴板**；移动端分享页采用单行液态玻璃交互栏并动态测量画板高度。
- **分享管理与地址配置**：
  - 通过设计卡片菜单或顶栏分享管理查看所有活跃分享、随时「停止分享」、导出离线静态文件夹，或切换监听地址：
    - **局域网地址**（默认，仅绑定所选局域网网卡 IP，不默认监听 `0.0.0.0`）
    - **仅本机 (`127.0.0.1`)**
    - **自定义访问地址**（如 VPN / Tailscale IP 或反向代理域名）
    - **跨网卡监听 (`0.0.0.0`)**（默认关闭，需手动勾选）

### 4. 独立指令库与一键发送

- 指令库独立保存在 `prompts.json` 并拥有独立全屏界面，不再受项目筛选影响。新建含 `{{变量}}` 的常用提示词后，点击会话输入框上方「指令」胶囊或执行 `/prompt [关键词]` 即可搜索、填参、原生填入草稿并撤销，或直接发送。
- 在指令详情中打开「一键发送」，可将高频无参指令固定到输入框上方的快捷胶囊中（超过 3 条自动收纳为菜单胶囊）；当 Agent 正在运行且不支持插话或存在待审批项时，插件会先确认并支持「等这一轮结束再发」，由插件服务端 `deferred-send.json` 队列在回合结束后自动投递。

### 5. 工作流与语言配置

- **工作流配置**：通过 `$PASEO_HOME/plugin-data/paseo-project-notes/workflows.json` 与 CLI/配置管理可自定义 Space 复用策略（`per-task` / `per-pool` / `per-repo`）、并发上限、角色对应的 Agent Profile、工作流阶段与自定义技能目录。
- **语言配置**：界面默认跟随 Paseo 与设备语言，服务端与 CLI 按 `i18n-state.json` 或环境变量（`PASEO_LANG` / `LC_ALL` / `LANG`）解析语言并自动回退英文；如需添加自定义语言，在 `$PASEO_HOME/plugin-data/paseo-project-notes/locales/<code>.json` 中放置对应语言包即可。

### 6. 命令行工具（CLI）、MCP 与内置通用 Skill

插件目录内附带零宿主依赖的 `bin/notes.mjs` 与通用 Agent 指南 [skills/project-notes/SKILL.md](skills/project-notes/SKILL.md)（不含任何私人定制规则）。安装后可先运行环境自检：

```sh
# 1. 检查 Node (>=22) / Paseo (>=0.22.0) 版本并输出 MCP 配置与内置皮肤清单
node bin/notes.mjs setup

# 2. （可选，给 Claude Code / Cursor / Codex 等外部 Agent 使用）安装通用 Skill 到 ~/.agents/skills/
node bin/notes.mjs setup --install-skill

# 3. 启动标准 Stdio MCP 服务（Paseo 顶层交互会话已自动注入全部 12 工具，无需手配）
node bin/notes.mjs mcp

# 4. 常用 CLI 命令（全部支持 --json）
node bin/notes.mjs --help
node bin/notes.mjs overview --json
node bin/notes.mjs reconcile --all --dry-run --json
node bin/notes.mjs design create --slug my-flow --title "系统连线讲解" --archetype diagram --theme minimal-tool --json
node bin/notes.mjs design check <designId> --json
node bin/notes.mjs design implementing <designId> --json
node bin/notes.mjs design delivered <designId> --json
node bin/notes.mjs design share <designId> --json
```

> 隐私提示：命令行参数对同主机其他用户可见，传递敏感或长文本正文时请使用 `--body-file -` 通过标准输入传入，不要直接写在 `--body` 或 `--title` 中。
> 自定义风格提示：内置 3 套工作流（`direct` / `design-first` / `tech-design`）默认 `skills: []`，你可以随时在 `$PASEO_HOME/plugin-data/paseo-project-notes/workflows.json` 中绑定自己的私人设计/研发 Skill。

---

## 如何升级

插件数据保存在 `$PASEO_HOME/plugin-data/paseo-project-notes/`（默认 `~/.paseo/plugin-data/paseo-project-notes/`），与插件源码目录完全分离。**升级或卸载插件均不会删除你的任务树、指令库、设计库和配置数据。**

### 从 Git 安装的升级方式

```sh
# 1. 检查是否有可用更新
paseo plugin update paseo-project-notes --check

# 2. 拉取最新代码、自动重新构建并重载插件
paseo plugin update paseo-project-notes

# 3. 验证运行状态
paseo plugin ls paseo-project-notes
```

如需指定分支或版本标签，可执行：

```sh
paseo plugin update paseo-project-notes --ref master --yes
```

### 从本地源码目录安装的升级方式

```sh
cd ~/paseo-plugins/paseo-project-notes
git pull
npm ci
npm run build:client
npm run build
paseo plugin reload paseo-project-notes
paseo plugin ls paseo-project-notes
```

> 兼容性提示：看板数据格式为版本 4（兼容自动读取并无损归一旧版灵感与历史指令到 `WorkNode` 与 `prompts.json`），升级后请勿直接回滚至 0.15.x 旧版；如需备份，请将整个 `$PASEO_HOME/plugin-data/paseo-project-notes/` 目录一并备份。

### 卸载

```sh
paseo plugin remove paseo-project-notes
```

卸载仅移除 Paseo 中的插件登记配置；如需彻底清理本地数据，请手动删除 `$PASEO_HOME/plugin-data/paseo-project-notes/` 与 `$PASEO_HOME/plugin-settings/paseo-project-notes/`。

---

## 数据存储与隐私

所有本地数据均位于 `$PASEO_HOME`（默认 `~/.paseo`）下：

```text
$PASEO_HOME/plugin-data/paseo-project-notes/boards/boards.sqlite # 统一 WorkNode 树与历史修改快照（SQLite WAL + FTS5）
$PASEO_HOME/plugin-data/paseo-project-notes/prompts.json         # 解耦独立全局指令库（含幂等收据与迁移标记）
$PASEO_HOME/plugin-data/paseo-project-notes/taxonomy.json        # 逻辑项目池（多仓绑定/颜色/排序）与筛选配置
$PASEO_HOME/plugin-data/paseo-project-notes/spaces.json          # Space 归档日志与工作区扩展记录
$PASEO_HOME/plugin-data/paseo-project-notes/links.json           # 项目 / 任务 / Space / 设计稿 M:N 关联图谱
$PASEO_HOME/plugin-data/paseo-project-notes/deferred-send.json   # 防打断延迟发送队列与投递账本
$PASEO_HOME/plugin-data/paseo-project-notes/designs/             # 扁平设计库（dsn-<id>/<slug>/）、工作流与基线/修订快照
$PASEO_HOME/plugin-data/paseo-project-notes/design-meta.json     # 设计稿归属、归档与阻塞忽略元数据
$PASEO_HOME/plugin-data/paseo-project-notes/exports/             # 导出与只读分享快照包
$PASEO_HOME/plugin-data/paseo-project-notes/launches/            # 任务启动记录（不含正文原文）
$PASEO_HOME/plugin-data/paseo-project-notes/media/               # 粘贴的图片附件
$PASEO_HOME/plugin-data/paseo-project-notes/locales/             # 自定义语言包（<code>.json）
$PASEO_HOME/plugin-data/paseo-project-notes/i18n-state.json      # 服务端与 CLI 语言状态
$PASEO_HOME/plugin-data/paseo-project-notes/workflows.json       # 个人工作流与角色配置
$PASEO_HOME/plugin-data/paseo-project-notes/share-config.json    # 分享访问地址设置
$PASEO_HOME/plugin-settings/paseo-project-notes/                 # 一键发送指令列表
```

- 统一 `WorkNode` 树与历史快照保存在本地 SQLite WAL 数据库（`boards/boards.sqlite`），无额外静态加密，请勿在任务正文或评论中存放密码、私钥或 API Key。
- 导出与分享会自动剥离 Agent 配置、Provider 密钥与本机绝对路径占位符，并仅提供只读 `GET/HEAD` 静态访问与随机 128-bit 分享 ID（`/s/<shareId>/`）。
- 插件自身不向外部服务器发起网络请求；仅在用户主动启动任务时通过 Paseo 将确认后的提示词发送给所选 Provider。

---

## 本地开发与测试

```sh
npm ci
npm run build:client     # 构建客户端懒加载分片（修改 client/ 或 shared/ 后必须执行）
npm run build            # 构建 CLI 产物 bin/notes.mjs
npm run typecheck        # TypeScript 类型检查
npm test                 # 运行全部 Vitest 单元测试
npm run test:ui          # 运行 Playwright 桌面 + 移动端预览回归测试
npm run preview:build -- --serve   # 在 127.0.0.1:4693 启动无 daemon 本地 UI 预览
```

测试环境由 `tests/setup.ts` 自动将 `PASEO_HOME` 隔离到临时目录，不会读写本机真实数据。

---

## 来源与许可

本项目采用 **MIT License** 开源，详见 [LICENSE](LICENSE)。

部分设计与实现参考如下（详见 [NOTICE](NOTICE)）：
- 一键发送胶囊的逐位更新思路改编自 [kingsleydon/paseo-plugins](https://github.com/kingsleydon/paseo-plugins) 的 `quick-prompts`（MIT）。
- 任务卡实时状态设计参考了 `fxbing/workboard` 与 `casonmo/tapd-workbench`（未使用其代码）。
