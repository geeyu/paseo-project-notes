# Project Notes（项目）

适用于 [Paseo](https://paseo.sh) 的项目管理、指令库与设计画布插件（版本 **0.23.0**，插件 ID `paseo-project-notes`）。

在 Paseo 内一站式管理跨项目任务、可复用指令、灵感记录与交互式设计画布，内置**自治对账工程状态引擎**、全面升级的**桌面/移动/离线分享设计画布**、只读局域网分享服务与命令行工具 `bin/notes.mjs`——**开箱即用，不依赖任何外部私有工具、账号或额外服务**。

> 插件市场说明页见 [OVERVIEW.md](OVERVIEW.md) / [OVERVIEW.zh-CN.md](OVERVIEW.zh-CN.md)，版本记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 核心功能

- **自治对账工程状态引擎（StateReconciler & WorkspaceStateBus）**：
  - **6 态设计生命周期 + 4 态决策收敛**：设计稿完整支持 `drafting → in_review → approved → implementing → delivered`（加 `revising`）6 态流转，决策项支持 `open / resolved / converged / dropped` 4 态收敛，全程沉淀 `actor`、`evidence`、`delivery` 与 `stateHistory`。
  - **零 LLM 门控两阶段后台对账**：挂钩 `agent.turn.after`、`workspace.archive.after` 与任务完成事件；闲聊/查资料 0ms 零成本短路，确定性规则推进活跃任务与设计状态，后台语义规划克制立项（`origin: "auto"`）并维护 **≤20 行指针式 `TaskSnapshot`**（永不覆写 `body`）；设计库一键「对账」或 CLI `node bin/notes.mjs reconcile --all --apply`（省略 `--apply` 默认预览）可幂等清理存量状态。
  - **人类主权锁与子 Agent 只读隔离**：任务字段锁（`lockedFields`）、设计状态锁（`userLockedState`）+ 一键撤回 + 单条决策重开确保人类拍板永不被覆盖；子 Agent 仅开放只读工具（`pm_overview`、`pm_query`、`pm_get`）。
  - **多任务 Space 统一事实源与实时推流**：统一合并 `links.json` 与 `launches/`，会话底栏经 `watchWorkspaceStateSub` 实时刷新并提供 `+N` 任务切换器，防止跨任务抢占设计稿与误归档。
- **全面升级的设计画布（桌面 / 手机 390px / 离线分享）**：
  - **桌面端统一三段式工作台**：整合总览、演讲、无限连线白板与版本对比；支持命令面板 `⌘K` 快速跳转、历史基线/修订并排与叠加对比、响应式视口切换（原宽 / `1440` / `768` / `390`）、局部放大灯箱、无限白板小地图与浮动胶囊、独立「质检」抽屉页与一键复制评审摘要。
  - **手机端 390px 专项阅读体验**：桌面/移动独立分包，支持沉浸全屏阅读、单手拇指底部阅读胶囊、实拍对照滑块、双指捏合缩放与边界滑页、只读历史版本回看、精确选区扩缩（扩大/缩小选区）与三段分组工具箱。
  - **离线分享重构**：去套娃外框与编译型单页运行时，移动端单行液态玻璃交互胶囊，同时生成 `index.html` 与零壳直达 `demo.html`。
- **零依赖 SVG 几何与壳体污染质检门禁**：内置 AST / APCA / WCAG / OKLCH 质检扩展为 `html / css / color / svg / a11y` 五大类别，新增零外部依赖 SVG 几何防穿字压框/最小字号间距检查、纯内容画板壳体污染检查与控件无障碍命名检查；`pm_get` 支持 `include: ["diff"]` 输出结构化差异。
- **多项目看板与独立筛选栏**：按项目目录组织任务、指令和灵感，支持三列看板 / 列表切换与移动端分页；工具栏下方提供可折叠的独立筛选栏，高频项（项目目录、需要处理、需求/缺陷/杂项、重点）一键切换；状态图标只读防误触，标记「已完成」前二次确认。
- **基础流程编排、6 套预设皮肤与无限连线讲解**：内置 3 套通用工作流（`direct` / `design-first` / `tech-design`）与 6 套通过 APCA/WCAG/OKLCH 校验的预设皮肤（`minimal-tool`、`tactile-playful`、`obsidian-dark`、`editorial-paper`、`glass-ios`、`high-contrast-pro`）；支持 `connections` 有向连线、分步讲解 (`S`)、激光笔 (`L`)、临时画笔 (`D`) 与零评审壳演示模式（跨画板 `window.__dcState`、`1×/0.25×/0.1×` 慢放、`dc:replay`、真实 `prefers-reduced-motion`）。
- **内置通用 Skill + CLI + Stdio MCP + 指令库**：附带 [skills/project-notes/SKILL.md](skills/project-notes/SKILL.md)、`bin/notes.mjs` 与 `node bin/notes.mjs mcp`；指令库支持 `{{变量}}` 模板、原生跨端填入草稿、一键发送胶囊与防打断排队队列；内置全量简中/英文服务端与界面 i18n，支持自定义语言包。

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

确认输出中 `STATUS` 为 `running` 且 `ERROR` 为空后，重新打开或刷新 Paseo，即可在侧栏看到「项目」、在会话输入框上方看到「指令」胶囊。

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

### 1. 打开入口与斜杠命令

- **侧栏 / 工作区面板 / 命令中心 / 快捷键**：打开「项目」主看板、当前工作区面板或指令库；可在 Paseo「设置 → 快捷键」中为打开项目、打开工作区面板、打开指令库自定义快捷键。
- `/notes`：不带参数打开「项目」面板；`/notes <文字>` 直接保存一条想法到「收集箱」。
- `/prompt [关键词]`：打开指令库，检索、填参并发送给当前会话。
- **会话底栏**：实时订阅 `WorkspaceStateBus`，展示当前 Space 绑定的任务状态、自动立项标识与关联设计稿；多任务共享 Space 时提供 `+N` 切换器，未绑定的 Space 可直接在此绑定已有任务或新建任务。

### 2. 项目目录、筛选与任务操作

- **项目管理**：点击筛选栏末尾的齿轮图标（或顶栏 `··· → 项目管理`），可创建项目并绑定一个或多个代码仓库（第一个为默认仓库）。
- **高频筛选栏**：点击顶栏「筛选」按钮可展开/收起筛选栏；项目目录、需要处理、需求/缺陷/杂项、重点均可直接点选，收起后已生效条件仍以芯片形式保留。
- **状态流转与防误触**：点击卡片或列表行打开详情后，在详情页、编辑页或批量多选栏更新状态；标记为「已完成」时会弹出确认框，确认后再归档对应 Space/工作区，避免误操作中断进行中的会话。
- **新建与启动**：新建任务时只填正文也能保存，可直接点击「创建并开始」使用项目默认仓库与 Agent 配置立即开工，或在详情/菜单点击「选智能体…」调整仓库、Worktree 与 Agent 配置。
- **图文附件**：正文输入框支持直接粘贴图片或选择本地文件；图片保存在本地 `media/` 目录，其他文件以路径引用附加，启动 Agent 时随首条消息传入。

### 3. 设计画布与一键分享

- **查看与评审**：切换到顶栏「设计」标签页（或在任务详情 / 对话底栏点击设计胶囊）进入设计画布：
  - 桌面端为「分章目录 + 无限白板/演讲/版本对比舞台 + 右侧评审与质检抽屉」三段式工作台：支持 `⌘K` 命令面板快速跳转、基线/修订并排与叠加对比、响应式视口切换（原宽/`1440`/`768`/`390`）、局部放大灯箱、小地图与浮动胶囊，以及一键复制评审摘要；
  - 移动端为独立分包的 390px 专项阅读体验：支持沉浸全屏阅读、单手拇指阅读胶囊、实拍对照滑块、双指捏合缩放与边界翻页、只读历史回看、选区扩缩以及分组工具箱；
  - 支持在画板元素上打点批注、一键发给设计 Agent 修订、拍板/重开决策项、一键撤回自动对账推进并锁定不可变基线版本；标注状态下按住 `⌘ + 点击`（macOS）/ `Ctrl + 点击`（Windows/Linux）可直接穿透点击页面交互或进入二级页面，松开即恢复标注（也可按 `P` 切换完整运行模式）。
- **一键分享（去套娃离线包 + 自动复制链接）**：
  - 在 **设计列表卡片** 点击「导出分享 / 分享中」，或在 **画布顶栏** 点击「外发只读 / 分享」，都会调用同一套内置分享服务生成去套娃只读快照（`index.html` + `demo.html`）与分享链接，并**自动将链接复制到剪贴板**；移动端分享页采用单行液态玻璃交互栏并动态测量画板真实高度，长页面流畅滚动不截断。
- **分享管理与地址配置**：
  - 点击设计卡片右上角 `··· → 分享` 或顶栏 `··· → 分享管理`，可查看当前所有进行中的分享、随时「停止分享」（链接立即失效）、导出可双击打开的离线静态文件夹，或展开「访问地址设置」切换：
    - **局域网地址**（默认，仅绑定所选局域网网卡 IP，不默认监听 `0.0.0.0`）
    - **仅本机 (`127.0.0.1`)**
    - **自定义访问地址**（如 VPN / Tailscale IP `100.64.0.10` 或反向代理域名 `https://share.example.com`）
    - **跨网卡监听 (`0.0.0.0`)**（默认关闭，需手动勾选开启）

### 4. 指令库与一键发送

- 在「指令」页新建包含 `{{变量}}` 的常用提示词，会话输入框上方点击「指令」胶囊即可搜索、填参并预览。
- 在指令详情中打开「一键发送」，即可把高频无参指令固定到输入框上方的快捷胶囊中；当 Agent 正在运行且不支持插话、或存在待审批项时，插件会自动弹出确认菜单，可选「等这一轮结束再发」进入插件服务端防打断队列。

### 5. 工作流与语言配置

- **工作流配置**：通过 `$PASEO_HOME/plugin-data/paseo-project-notes/workflows.json` 与 CLI/配置管理可自定义 Space 复用策略（`per-task` / `per-pool` / `per-repo`）、并发上限、角色对应的 Agent Profile、工作流阶段与自定义技能目录。
- **语言配置**：界面默认跟随 Paseo 与设备语言，服务端与 CLI 按 `i18n-state.json` 或环境变量（`PASEO_LANG` / `LC_ALL` / `LANG`）解析语言并自动回退英文；如需添加自定义语言，在 `$PASEO_HOME/plugin-data/paseo-project-notes/locales/<code>.json` 中放置对应语言包即可。

### 6. 命令行工具（CLI）、MCP 与内置通用 Skill

插件目录内附带构建后的 `bin/notes.mjs` 与一份完全通用的 Agent 指南 [skills/project-notes/SKILL.md](skills/project-notes/SKILL.md)（不含任何私人定制规则）。安装后可先运行环境自检：

```sh
# 1. 检查 Node (>=22) / Paseo (>=0.22.0) 版本并输出 MCP 配置与内置皮肤清单
node bin/notes.mjs setup

# 2. （可选，给 Claude Code / Cursor / Codex 等外部 Agent 使用）安装通用 Skill 到 ~/.agents/skills/
node bin/notes.mjs setup --install-skill

# 3. 启动标准 Stdio MCP 服务（Paseo 会话内已自动注入全部 12 工具，无需手配）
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

插件数据保存在 `$PASEO_HOME/plugin-data/paseo-project-notes/`（默认 `~/.paseo/plugin-data/paseo-project-notes/`），与插件源码目录完全分离。**升级或卸载插件均不会删除你的看板、设计库和配置数据。**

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

> 兼容性提示：看板数据格式为版本 4（兼容自动读取并迁移版本 1–3），升级后请勿直接回滚至 0.15.x 旧版；如需备份，请将整个 `$PASEO_HOME/plugin-data/paseo-project-notes/` 目录一并备份。

### 卸载

```sh
paseo plugin remove paseo-project-notes
```

卸载仅移除 Paseo 中的插件登记配置；如需彻底清理本地数据，请手动删除 `$PASEO_HOME/plugin-data/paseo-project-notes/` 与 `$PASEO_HOME/plugin-settings/paseo-project-notes/`。

---

## 数据存储与隐私

所有本地数据均位于 `$PASEO_HOME`（默认 `~/.paseo`）下：

```text
$PASEO_HOME/plugin-data/paseo-project-notes/boards/boards.sqlite # 看板数据与历史修改快照（SQLite WAL）
$PASEO_HOME/plugin-data/paseo-project-notes/designs/           # 设计库、工作流与基线/修订快照
$PASEO_HOME/plugin-data/paseo-project-notes/links.json         # 任务 / Space / 设计稿 M:N 关联图
$PASEO_HOME/plugin-data/paseo-project-notes/exports/           # 导出与分享快照包
$PASEO_HOME/plugin-data/paseo-project-notes/launches/          # 任务启动记录（不含正文原文）
$PASEO_HOME/plugin-data/paseo-project-notes/media/             # 粘贴的图片附件
$PASEO_HOME/plugin-data/paseo-project-notes/locales/           # 自定义语言包（<code>.json）
$PASEO_HOME/plugin-data/paseo-project-notes/i18n-state.json    # 服务端与 CLI 语言状态
$PASEO_HOME/plugin-data/paseo-project-notes/workflows.json     # 个人工作流与角色配置
$PASEO_HOME/plugin-data/paseo-project-notes/share-config.json  # 分享访问地址设置
$PASEO_HOME/plugin-settings/paseo-project-notes/               # 一键发送指令列表
```

- 看板与历史快照保存在本地 SQLite WAL 数据库（`boards/boards.sqlite`），无额外静态加密，请勿在任务正文或评论中存放密码、私钥或 API Key。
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
