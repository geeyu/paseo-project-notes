# Project Notes（项目）

适用于 [Paseo](https://paseo.sh) 的项目管理、指令库与设计画布插件（版本 **0.22.0**，插件 ID `paseo-project-notes`）。

在 Paseo 内一站式管理跨项目任务、可复用指令、灵感记录与设计画布，支持直接从任务启动或排队编排 Agent，并内置只读设计分享服务与命令行工具 `bin/notes.mjs`——**开箱即用，不依赖任何外部私有工具、账号或额外服务**。

> 插件市场说明页见 [OVERVIEW.md](OVERVIEW.md) / [OVERVIEW.zh-CN.md](OVERVIEW.zh-CN.md)，版本记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 核心功能

- **多项目看板与独立筛选栏**：按项目目录组织任务、指令和灵感，支持三列看板 / 列表切换与移动端分页；工具栏下方提供可折叠的独立筛选栏，高频项（项目目录、需要处理、需求/缺陷/杂项、重点）一键切换。
- **防误触状态管理**：卡片与列表行上的状态图标为只读指示，避免误点改状态；将任务标记为「已完成」前统一弹窗二次确认，防止意外触发 Space 归档。
- **基础流程编排（开箱即用，支持按需挂载自定义 Skill）**：内置 **3 套通用工作流**（`direct` 通用直接实现、`design-first` 先设计再实现、`tech-design` 先技术方案再实现），自动按自然语言需求判型（单板 API / ER 建模 / 架构图 / 连线讲解画板 / 动效试验场 / 连贯 UI Demo），默认不绑定任何私有流程；你随时可通过 `$PASEO_HOME/plugin-data/paseo-project-notes/workflows.json` 挂载自己的本地 Skill。
- **6 套 APCA/WCAG 校验预设皮肤**：内置 `minimal-tool`（极简工具）、`tactile-playful`（温暖触感）、`obsidian-dark`（深邃暗色）、`editorial-paper`（纸感画报）、`glass-ios`（轻透液态）、`high-contrast-pro`（高对比专业），一键生成合规 `tokens.css`。
- **无限连线讲解画板（Spatial Flow）+ 激光笔/画笔**：支持在 `design.json` 中用 `x/y` 坐标与 `connections` / `storyOrder` 编排分支流程与思维导图式大画板；白板模式与离线分享页均支持 **「分步讲解 (`S`)」边讲边引出下一个画框**、**激光笔 (`L`)** 与 **临时画笔 (`D`)**。
- **一键演示 + 原生动效调试台 + 一键质检**：零评审壳全屏体验连贯 Demo（支持跨画板 `window.__dcState` 状态桥与 `demo.html` 直达链接），内置 `1× / 0.25× / 0.1×` 慢放、重播、真实 `prefers-reduced-motion` 模拟，以及零外部依赖的 AST / APCA / WCAG / OKLCH 一键质量门禁。
- **内置通用 Skill + CLI + Stdio MCP**：附带可独立复用的通用 [skills/project-notes/SKILL.md](skills/project-notes/SKILL.md)、命令行工具 `bin/notes.mjs` 与标准 MCP 服务（`node bin/notes.mjs mcp`），运行 `node bin/notes.mjs setup` 即可检查环境并获取配置。
- **指令库与一键发送胶囊**：支持 `{{变量}}` 模板、原生跨端「填入输入框」（带撤销）、输入框胶囊与常用指令「一键发送」；内置防打断发送队列。
- **多语言支持**：内置简体中文与英文（默认跟随系统），支持在 `$PASEO_HOME/plugin-data/paseo-project-notes/locales/<code>.json` 中添加自定义语言包。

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
- **会话底栏**：由任务启动的对话会在底部展示所属任务状态，可一键回看任务或打开关联设计稿；先创建的 Space 也可直接在此绑定已有任务或新建任务。

### 2. 项目目录、筛选与任务操作

- **项目管理**：点击筛选栏末尾的齿轮图标（或顶栏 `··· → 项目管理`），可创建项目并绑定一个或多个代码仓库（第一个为默认仓库）。
- **高频筛选栏**：点击顶栏「筛选」按钮可展开/收起筛选栏；项目目录、需要处理、需求/缺陷/杂项、重点均可直接点选，收起后已生效条件仍以芯片形式保留。
- **状态流转与防误触**：点击卡片或列表行打开详情后，在详情页、编辑页或批量多选栏更新状态；标记为「已完成」时会弹出确认框，确认后再归档对应 Space/工作区，避免误操作中断进行中的会话。
- **新建与启动**：新建任务时只填正文也能保存，可直接点击「创建并开始」使用项目默认仓库与 Agent 配置立即开工，或在详情/菜单点击「选智能体…」调整仓库、Worktree 与 Agent 配置。
- **图文附件**：正文输入框支持直接粘贴图片或选择本地文件；图片保存在本地 `media/` 目录，其他文件以路径引用附加，启动 Agent 时随首条消息传入。

### 3. 设计画布与一键分享

- **查看与评审**：切换到顶栏「设计」标签页（或在任务详情 / 对话底栏点击设计胶囊）进入设计画布：
  - 桌面端为「分章目录 + 无限白板/文档双模舞台 + 右侧评审抽屉」三栏工作台；
  - 移动端为单层沉浸视图，自动根据画板类型选择流式排版或缩放适配。
  - 支持在画板元素上打点批注、一键发给设计 Agent 修订、拍板决策项并锁定不可变基线版本；标注状态下按住 `⌘ + 点击`（macOS）/ `Ctrl + 点击`（Windows/Linux）可直接穿透点击页面交互或进入二级页面，松开即恢复标注（也可按 `P` 切换完整运行模式）。
- **一键分享（自动复制链接）**：
  - 在 **设计列表卡片** 点击「导出分享 / 分享中」，或在 **画布顶栏** 点击「外发只读 / 分享」，都会调用同一套内置分享服务生成只读快照与分享链接，并**自动将链接复制到剪贴板**。
  - 导出的单设计稿分享页支持动态测量画板真实高度，长页面可完整流畅滚动，不会按固定视口高度截断。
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
node bin/notes.mjs design create --slug my-flow --title "系统连线讲解" --archetype diagram --theme minimal-tool --json
node bin/notes.mjs design check <designId> --json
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
$PASEO_HOME/plugin-data/paseo-project-notes/designs/           # 设计库与基线快照
$PASEO_HOME/plugin-data/paseo-project-notes/exports/           # 导出与分享快照包
$PASEO_HOME/plugin-data/paseo-project-notes/launches/          # 任务启动记录（不含正文原文）
$PASEO_HOME/plugin-data/paseo-project-notes/media/             # 粘贴的图片附件
$PASEO_HOME/plugin-data/paseo-project-notes/locales/           # 自定义语言包（<code>.json）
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
