import { SIZE_PRESETS, type DesignArchetype } from "../../shared/canvas/design";
import type { UiTokenTheme } from "../../shared/canvas/themes";
import { TWEAKS_CSS, TWEAKS_FILE } from "../../shared/canvas/tweaks";
import { escapeHtml } from "../../shared/html-utils";

const sizes = Object.entries(SIZE_PRESETS)
  .map(([name, size]) => `${name} ${size.width}x${size.height}`)
  .join(", ");

/** Prefix used to detect current auto-generated README.md guides so user-authored READMEs stay untouched. */
export const GUIDE_START = "# Paseo Design Canvas 编写指南";

/** Legacy English prefix so older auto-generated README.md files upgrade cleanly on refresh. */
export const LEGACY_GUIDE_START = "# Designs\n\nThis folder holds designs shown on the Design canvas in Paseo.";

export interface DesignAuthoringGuideOptions {
  archetype: DesignArchetype;
  theme?: UiTokenTheme;
  designId?: string;
  directory?: string;
  artboards?: ReadonlyArray<{ id: string; title: string; file: string }>;
}

const ARCHETYPE_LABELS: Record<DesignArchetype, string> = {
  diagram: "图解 / 流程 / 架构图",
  spec: "技术方案 / API / 数据建模",
  ui: "交互界面 / 原型 / 动效",
};

function archetypeSectionLines(archetype: DesignArchetype): string[] {
  if (archetype === "diagram") {
    return [
      "- 用内联 `<svg viewBox=\"0 0 W H\">` 搭配 `<g data-dc-id>` 点击高亮与联动详情卡，文字 ≥10px 且不溢出框体。",
      "- 节点留白充足（≥48px，带标签通道 ≥80px）、连线绕行不穿字压框；标签压在连线上时先画不透明背景 `<rect>` 再画 `<text>`。",
      "- 若做分步讲解白板，可在 `design.json` 配 `x`/`y`、`connections` 与 `storyOrder`（白板支持 `S` 渐进引出、`L` 激光笔、`D` 临时画笔）。",
    ];
  }
  if (archetype === "spec") {
    return [
      "- 先读目标仓真实代码和同域约定再动笔，沿用既有路由、错误码与表命名，不造平行概念。",
      "- 按问题复杂度自然拆板（单接口/单表 1 板直出，复杂系统按正交视角拆解，不强制 4 板）；内含结构/ER 矢量图时保持 `viewBox`、留白与不穿字压框。",
      "- 把需要人拍板的取舍用 `design_mutate(op=\"add_decision\")` 登记，便于用户在「00 总览与决策」一键拍板。",
    ];
  }
  return [
    "- 多页交互优先单入口连贯应用原型（如 `app.html`），或用 `data-dc-link` + `window.__dcState` 跨页连通。",
    "- 用真实业务数据（空值用 `—` 或「无记录」，不造假 `0`）并覆盖关键交互态（默认/空/加载/错态等）；若已生成 `tokens.css` 直接复用 semantic 变量、避免散落裸色值。",
    "- 动效仅过渡 `transform`/`opacity`（禁 `transition: all`）、时长乘 `var(--dc-motion-scale, 1)`、监听 `dc:replay` 并遵循 `prefers-reduced-motion`；保留 `:focus-visible` 焦点环。",
  ];
}

/**
 * Progressive, archetype-scoped authoring tutorial returned by `design_create` and
 * `pm_get(entity="design", include=["guide"])`. Keeps creative structure free while making
 * sandbox boundaries and archetype essentials unmistakable in ~25–35 lines.
 */
export function designAuthoringGuide(options: DesignAuthoringGuideOptions): string {
  const sections: string[] = [];
  sections.push(`# Paseo Design Canvas 编写指南（${options.archetype} · ${ARCHETYPE_LABELS[options.archetype]}）`);

  const placementLines: string[] = [];
  if (options.designId) placementLines.push(`- designId: \`${options.designId}\``);
  if (options.directory) placementLines.push(`- 设计目录: \`${options.directory}\``);
  if (options.theme) placementLines.push(`- 主题变量: 已生成 \`tokens.css\`（\`${options.theme}\`），直接复用 semantic 变量`);
  if (options.artboards?.length) {
    const list = options.artboards.map((a) => `\`${a.file}\`（id: \`${a.id}\`，${a.title}）`).join("、");
    placementLines.push(`- 初始画板（直接编辑即可）: ${list}`);
  }
  if (placementLines.length > 0) {
    sections.push(["## 本次设计落点", ...placementLines].join("\n"));
  }

  sections.push(
    [
      "## 画布沙箱 4 条核心机制",
      "1. **离线自包含**：禁外链 CDN、`localStorage`/`sessionStorage`、`fetch`；跨页状态统一用内置 `window.__dcState`（`get/set/patch/reset/subscribe`）。",
      "2. **稳定锚点与无障碍**：关键区块和交互控件加稳定 `data-dc-id`（修订保留旧 id）；每个 `<button>` / `[role=\"button\"]` 必须有可见文案或 `aria-label`。",
      "3. **桌面 & 手机双端友好**：常规长页省略 `height` 并写 `@media (max-width: 820px)` 390px 单列回流（正文 ≥14px、输入框 ≥16px、零横向溢出）；仅手机真机框（`390×844`）或幻灯片才设固定 `height`（手机阅读器支持自动适配与手动锁「手机/桌面」视图且切页不重置）。",
      "4. **内容自由、壳体归画布**：由你根据问题本质自主决定最清晰的页数、版式和叙事顺序，**不要套固定模板或硬凑空章节**；画布自带翻页/白板/演示/质检壳体，`diagram`/`spec` 勿在画板顶部重复自造导航条或重播/主题栏。",
    ].join("\n"),
  );

  sections.push(
    [
      `## 当前形态创作指南（${options.archetype}）`,
      ...archetypeSectionLines(options.archetype),
    ].join("\n"),
  );

  sections.push(
    [
      "## 收口动作",
      "- 编辑完成后运行 `design_check` 清零全部 `error`，再调 `design_transition(action=\"submit_review\")`（不可自行审批或覆盖人类已拍板决策）。",
    ].join("\n"),
  );

  return `${sections.join("\n\n")}\n`;
}

/**
 * Written as the design folder's README.md (and workspace canvas root README.md) so agents
 * browsing files directly get the same clean, up-to-date Chinese reference.
 */
export function designGuide(archetype?: DesignArchetype): string {
  const archetypeBlock = archetype
    ? [
        `## 当前形态要点（${archetype} · ${ARCHETYPE_LABELS[archetype]}）`,
        "",
        ...archetypeSectionLines(archetype),
      ].join("\n")
    : [
        "## 三种形态要点（按问题本质自由组织，不套固定模板）",
        "",
        "- **`diagram`（图解 / 流程 / 架构图）**：内联 `<svg viewBox=\"0 0 W H\">` + `<g data-dc-id>` 点击高亮与联动详情卡；节点留白 `>= 48px`、带标签通道 `>= 80px`，连线绕行不穿字压框（`svg-connector-crosses-text`）；分步讲解白板可在 `design.json` 配 `x`/`y`、`connections` 与 `storyOrder`（支持 `S` 渐进引出、`L` 激光笔、`D` 临时画笔）。",
        "- **`spec`（技术方案 / API / 数据建模）**：先读目标仓真实代码和同域约定再动笔；按复杂度自然拆板（单接口/单表 1 板直出，复杂系统按正交视角拆解，不强制 4 板）；开放取舍用 `design_mutate(op=\"add_decision\")` 登记到「00 总览与决策」。",
        "- **`ui`（交互界面 / 原型 / 动效）**：多页交互优先单入口应用原型（`app.html`），或以 `data-dc-link` + `window.__dcState` 跨页连通，确保演示模式与导出 `demo.html` 流畅可点；可选 6 套预设 `theme` 自动生成 `tokens.css`；动效仅过渡 `transform`/`opacity`、时长乘 `var(--dc-motion-scale, 1)`、监听 `dc:replay` 并遵循 `prefers-reduced-motion`。",
      ].join("\n");

  return `${GUIDE_START}

本目录存放 Paseo Design Canvas 设计稿（位于插件独立数据目录 \`$PASEO_HOME/plugin-data/paseo-project-notes/designs/<key>/<slug>/\`）。严禁在业务代码仓内创建 \`design/\` 或 \`canvas.json\`；任务、关联图与协作状态统一由插件 SQLite v2 WAL 数据库（\`boards/boards.sqlite\`）维护，请始终通过统一 12 工具（\`pm_overview\`、\`pm_query\`、\`pm_get\`、\`design_create\`、\`design_mutate\`、\`design_check\`、\`design_transition\`、\`design_share\`）读写，不要手动扫描磁盘或编辑旧版 JSON 元数据文件。

## 目录结构

- \`design.json\`：画板清单（\`archetype\`: \`diagram | spec | ui\`、\`kind\`、画板 \`width\` 预设：${sizes}，可选 \`height\` / \`x\` / \`y\` / \`connections\` / \`storyOrder\`）。
- \`<artboard>.html\`：每个画板一个离线自包含 HTML 文件（连贯原型推荐单入口 \`app.html\`）。
- \`references/<id>.webp\`：通过 \`design_mutate(op="add_reference", pairWith="<artboardId>")\` 压缩写入的参考图或实现验收截图。
- \`${TWEAKS_FILE}\` 与 \`${TWEAKS_CSS}\`：画布实时调参输出（勿手工修改；用 \`design_mutate(op="set_tweaks")\` 声明，并在页面 \`<head>\` 末尾引入 \`<link rel="stylesheet" href="${TWEAKS_CSS}">\`）。

${archetypeBlock}

## 沙箱机制与质检底线

- **离线自包含与跨板状态**：沙箱禁用外链 CDN、\`localStorage\`/\`sessionStorage\` 与 \`fetch\`；跨画板状态统一通过内置同步桥 \`window.__dcState\`（\`get/set/patch/reset/subscribe\`）读写。
- **桌面 & 手机双端适配**：常规长页省略 \`height\`，必写 \`<meta name="viewport" content="width=device-width, initial-scale=1">\` 与 \`@media (max-width: 820px)\` 390px 单列回流（正文 ≥14px、输入框 ≥16px、零横向溢出）；仅手机真机框（\`390x844\`）或幻灯片才设固定 \`height\`。手机阅读器支持自动适配与手动锁「手机/桌面」视图且切页不重置。
- **内容自由、壳体归画布（\`duplicate-page-shell\`）**：根据问题本质自主决定页数与叙事结构，勿在 \`diagram\`/\`spec\` 画板顶部重复自造跨页导航条或重播/主题按钮。
- **锚点与无障碍（\`unlabeled-control\`）**：关键区块和交互控件加稳定 \`data-dc-id\`（修订保留旧 id，作废画板移入 \`99 作废\` 组）；每个 \`<button>\` / \`[role="button"]\` 必须有可见文案或 \`aria-label\`；\`:focus-visible\` 保留清晰焦点环。
- **SVG 几何 hygiene（\`svg-connector-crosses-text\`）**：图表 \`<svg>\` 必带 \`viewBox\`、文字 ≥10px 不溢出框体、节点间距 \`>= 48px\`、带标签通道 \`>= 80px\`、连线绕行不穿字压框。
- **动效与演示（\`demo.html\`）**：仅过渡 \`transform\`/\`opacity\`（禁 \`transition: all\`），时长乘 \`var(--dc-motion-scale, 1)\`，监听 \`dc:replay\` 并提供 \`prefers-reduced-motion\` 降级。

## 协作与交付流

1. 新建设计调 \`design_create\`（返回按形态裁剪的 \`authoringGuide\`）；修改已有设计可随时用 \`pm_get(entity="design", id="<designId>", include=["guide"])\` 获取指南，或 \`pm_get(entity="design", id="<designId>", include=["diff"])\` 查看基线/修订差异。
2. 登记开放决策用 \`design_mutate(op="add_decision")\` / \`converge_decision\`；处理评论用 \`design_mutate(op="resolve_comments")\`；附加核验/对比报告用 \`design_mutate(op="add_report")\`。
3. 交付前运行 \`design_check\` 将 \`error\` 清零，再调 \`design_transition(action="submit_review")\` 提交评审（审批与锁基线由人类确认，Agent 不可自行审批或覆盖已拍板决策）。
`;
}

export interface StarterArtboardOptions {
  title: string;
  artboardTitle: string;
  archetype: DesignArchetype;
  theme?: UiTokenTheme;
  description?: string;
}

/**
 * Generates a clean, minimal, 0-error `design_check`-passing editable starter HTML page for
 * `design_create` and manual blank canvases tailored to the design's archetype and optional token theme.
 */
export function starterArtboardHtml(options: StarterArtboardOptions): string {
  const safeTitle = escapeHtml(options.title);
  const safeArtboard = escapeHtml(options.artboardTitle);
  const safeDesc = options.description?.trim() ? escapeHtml(options.description.trim()) : "";
  const tokenHead = options.theme
    ? `<link rel="stylesheet" href="tokens.css">`
    : "";
  const fallbackVars = options.theme
    ? ""
    : `  :root {
    --color-bg-canvas: #f2f4f7;
    --color-bg-surface: #ffffff;
    --color-text-primary: #111827;
    --color-text-secondary: #4b5563;
    --color-text-muted: #5b6472;
    --color-text-on-accent: #ffffff;
    --color-border-subtle: #d8dee6;
    --color-border-strong: #6b7280;
    --color-accent-primary: #1d4ed8;
    --space-3: 12px;
    --space-4: 16px;
    --space-5: 20px;
    --space-6: 24px;
    --radius-md: 10px;
    --radius-lg: 14px;
    --border-width-default: 1px;
  }\n`;

  const baseCss = `${fallbackVars}  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background-color: var(--color-bg-canvas);
    color: var(--color-text-primary);
    font: 15px/1.6 system-ui, -apple-system, sans-serif;
    padding: var(--space-6);
  }
  main { max-width: 880px; margin: 0 auto; display: grid; gap: var(--space-5); }
  .cards-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-4); }
  .card {
    background-color: var(--color-bg-surface);
    border: var(--border-width-default) solid var(--color-border-subtle);
    border-radius: var(--radius-lg);
    padding: var(--space-6);
  }
  h1 { margin: 0 0 var(--space-3); font-size: 24px; line-height: 1.3; }
  h2 { margin: 0 0 var(--space-3); font-size: 18px; line-height: 1.35; }
  p { margin: 0; color: var(--color-text-secondary); }
  button:focus-visible, a:focus-visible, [tabindex]:focus-visible {
    outline: 2px solid var(--color-accent-primary);
    outline-offset: 2px;
  }
  .primary-btn {
    margin-top: var(--space-4);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    padding: 0 var(--space-5);
    border: 0;
    border-radius: var(--radius-md);
    background-color: var(--color-accent-primary);
    color: var(--color-text-on-accent);
    font: 600 15px/1 system-ui, -apple-system, sans-serif;
    cursor: pointer;
    transition: transform calc(160ms * var(--dc-motion-scale, 1)) ease-out, opacity calc(160ms * var(--dc-motion-scale, 1)) ease-out;
  }
  .primary-btn:active { transform: scale(0.98); }
  svg.diagram { width: 100%; height: auto; display: block; margin-top: var(--space-4); }
  .node-card { fill: var(--color-bg-surface); stroke: var(--color-border-strong); stroke-width: 1.5; }
  .node-title { fill: var(--color-text-primary); font-weight: 600; }
  .node-sub { fill: var(--color-text-secondary); }
  .edge-line { stroke: var(--color-border-strong); stroke-width: 2; }
  @media (max-width: 820px) {
    body { padding: var(--space-4); }
    .cards-grid { grid-template-columns: 1fr; }
    .card { padding: var(--space-4); }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
  }`;

  let body: string;
  if (options.archetype === "diagram") {
    const desc = safeDesc || "双击任意标题或说明文字可直接修改，拖拽带锚点的卡片或按方向键微调布局。";
    body = `  <main data-dc-id="diagram-root">
    <section class="card" data-dc-id="diagram-stage">
      <h1 data-dc-id="diagram-title">${safeArtboard}</h1>
      <p data-dc-id="board-description">${desc}</p>
      <svg class="diagram" viewBox="0 0 640 200" role="img" aria-label="${safeArtboard}" data-dc-id="diagram-svg">
        <line x1="240" y1="100" x2="360" y2="100" class="edge-line" />
        <g data-dc-id="node-start">
          <rect x="40" y="56" width="200" height="88" rx="12" class="node-card" />
          <text x="140" y="96" text-anchor="middle" font-size="14" class="node-title">步骤一</text>
          <text x="140" y="120" text-anchor="middle" font-size="12" class="node-sub">输入与触发条件</text>
        </g>
        <g data-dc-id="node-next">
          <rect x="360" y="56" width="220" height="88" rx="12" class="node-card" />
          <text x="470" y="96" text-anchor="middle" font-size="14" class="node-title">步骤二</text>
          <text x="470" y="120" text-anchor="middle" font-size="12" class="node-sub">处理结果与输出</text>
        </g>
      </svg>
    </section>
    <section class="card" data-dc-id="diagram-detail">
      <h2 data-dc-id="diagram-detail-title">节点说明</h2>
      <p data-dc-id="diagram-detail-body">双击此处补充各节点的职责边界、状态流转或异常分支说明。</p>
    </section>
  </main>`;
  } else if (options.archetype === "spec") {
    const desc = safeDesc || "双击此处填写背景目标、核心边界与关键约束。";
    body = `  <main data-dc-id="spec-root">
    <section class="card" data-dc-id="spec-summary">
      <h1 data-dc-id="spec-title">${safeArtboard}</h1>
      <p data-dc-id="board-description">${desc}</p>
    </section>
    <div class="cards-grid" data-dc-id="spec-cards">
      <section class="card" data-dc-id="spec-card-flow">
        <h2 data-dc-id="spec-card-flow-title">核心流程与边界</h2>
        <p data-dc-id="spec-card-flow-body">双击编辑主要模块职责、调用顺序或状态转换说明。</p>
      </section>
      <section class="card" data-dc-id="spec-card-contract">
        <h2 data-dc-id="spec-card-contract-title">数据与接口契约</h2>
        <p data-dc-id="spec-card-contract-body">双击记录关键字段、错误码与验收要点。</p>
      </section>
    </div>
  </main>`;
  } else {
    const desc = safeDesc || "双击标题或正文可直接改字，拖拽带锚点的卡片或按方向键微调位置。";
    body = `  <main data-dc-id="screen-root">
    <section class="card" data-dc-id="screen-hero">
      <h1 data-dc-id="screen-title">${safeArtboard}</h1>
      <p data-dc-id="board-description">${desc}</p>
      <button type="button" class="primary-btn" data-dc-id="primary-action">主要操作</button>
    </section>
    <div class="cards-grid" data-dc-id="screen-cards">
      <section class="card" data-dc-id="screen-card-primary">
        <h2 data-dc-id="screen-card-primary-title">核心信息块</h2>
        <p data-dc-id="screen-card-primary-body">双击编辑此区域文案，用于承载关键状态或内容摘要。</p>
      </section>
      <section class="card" data-dc-id="screen-card-secondary">
        <h2 data-dc-id="screen-card-secondary-title">辅助说明块</h2>
        <p data-dc-id="screen-card-secondary-body">双击编辑补充说明、操作引导或次级内容。</p>
      </section>
    </div>
  </main>`;
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle} · ${safeArtboard}</title>
${tokenHead ? `${tokenHead}\n` : ""}<style>
${baseCss}
</style>
</head>
<body>
${body}
</body>
</html>
`;
}

export interface DesignCheckFixSummaryItem {
  rule: string;
  level: "error" | "warn";
  category: string;
  count: number;
  hint: string;
}

/** Formats a crisp, actionable 1-line `nextStep` summary for `design_check`. */
export function formatDesignCheckNextStep(
  errors: number,
  warnings: number,
  fixSummary: readonly DesignCheckFixSummaryItem[],
): string {
  if (errors === 0) {
    return warnings > 0
      ? "0 个阻塞错误，可提交评审（design_transition action=\"submit_review\"）；建议顺手清理剩余告警。"
      : "全部检查通过（0 错），可调用 design_transition(action=\"submit_review\") 提交评审。";
  }
  const topErrors = fixSummary
    .filter((item) => item.level === "error")
    .slice(0, 4)
    .map((item) => `${item.rule}×${item.count}`)
    .join("、");
  return `仍有 ${errors} 个阻塞错误（${topErrors || "见 findings"}），请全部修复后重新运行 design_check，清零错误后再提交评审。`;
}
