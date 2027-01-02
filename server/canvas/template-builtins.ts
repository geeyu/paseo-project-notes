import type { Artboard, DesignArchetype, DesignKind } from "../../shared/canvas/design";
import type { UiTokenTheme } from "../../shared/canvas/themes";
import { escapeHtml } from "../../shared/html-utils";
import type { DesignTemplateCategory, DesignTemplateMeta } from "../../shared/report-schema";
import { UI_TOKEN_PRESET_CSS } from "./generated-presets";

export interface BuiltinDesignTemplateDefinition {
  meta: DesignTemplateMeta;
  kind: DesignKind;
  artboards: ReadonlyArray<{
    id: string;
    title: string;
    file: string;
    width: number;
    height?: number;
    layout?: "flow" | "diagram";
    renderHtml: (vars: TemplateRenderVars) => string;
  }>;
}

export interface TemplateRenderVars {
  title: string;
  description: string;
  projectName: string;
}

function wrapPage(opts: {
  title: string;
  css: string;
  body: string;
  script?: string;
}): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(opts.title)}</title>
<link rel="stylesheet" href="tokens.css">
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    background-color: var(--color-bg-canvas);
    color: var(--color-text-primary);
    font: 15px/1.6 system-ui, -apple-system, "PingFang SC", "Noto Sans CJK SC", sans-serif;
    padding: var(--space-6);
  }
  main { max-width: 1120px; margin: 0 auto; display: grid; gap: var(--space-5); }
  .card {
    background-color: var(--color-bg-surface);
    border: var(--border-width-default) solid var(--color-border-subtle);
    border-radius: var(--radius-lg);
    padding: var(--space-5);
    box-shadow: var(--shadow-card);
  }
  .eyebrow {
    display: inline-block;
    padding: 4px 10px;
    border-radius: var(--radius-full);
    background-color: var(--color-bg-subtle);
    color: var(--color-text-secondary);
    font-size: var(--font-size-xs);
    font-weight: var(--font-weight-semibold);
    margin-bottom: var(--space-2);
  }
  h1 { margin: 0 0 var(--space-2); font-size: var(--font-size-xl); line-height: var(--font-line-height-tight); }
  h2 { margin: 0 0 var(--space-3); font-size: var(--font-size-lg); line-height: var(--font-line-height-snug); }
  h3 { margin: 0 0 var(--space-2); font-size: var(--font-size-base); line-height: var(--font-line-height-snug); }
  p { margin: 0; color: var(--color-text-secondary); font-size: var(--font-size-sm); }
  button:focus-visible, input:focus-visible, [tabindex]:focus-visible {
    outline: 2px solid var(--color-accent-primary);
    outline-offset: 2px;
  }
  ${opts.css}
  @media (max-width: 820px) {
    body { padding: var(--space-4); }
    .card { padding: var(--space-4); }
    h1 { font-size: 22px; }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
  }
</style>
</head>
<body>
${opts.body}
${opts.script ? `<script>${opts.script}</script>` : ""}
</body>
</html>
`;
}

function renderArchBlueprint(vars: TemplateRenderVars): string {
  const safeTitle = escapeHtml(vars.title);
  const safeDesc = escapeHtml(vars.description || "分层职责边界、核心数据流与故障降级路径总览。");
  const safeProject = escapeHtml(vars.projectName || "系统架构");
  return wrapPage({
    title: vars.title,
    css: `
  .svg-wrap { width: 100%; overflow-x: auto; background: var(--color-bg-canvas); border: 1px solid var(--color-border-subtle); border-radius: var(--radius-md); padding: var(--space-4); margin-top: var(--space-4); }
  .svg-wrap svg { width: 100%; min-width: 720px; height: auto; display: block; }
  .node-box { cursor: pointer; }
  .detail-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-4); margin-top: var(--space-4); }
  .detail-box { background: var(--color-bg-canvas); border: 1px solid var(--color-border-subtle); border-radius: var(--radius-md); padding: var(--space-4); }
  .detail-box.active { border-color: var(--color-accent-primary); border-width: 2px; }
  @media (max-width: 820px) { .detail-grid { grid-template-columns: 1fr; } }`,
    body: `<main data-dc-id="arch-root">
  <section class="card" data-dc-id="arch-hero">
    <div class="eyebrow">${safeProject} · 系统架构与数据流蓝图</div>
    <h1 data-dc-id="arch-title">${safeTitle}</h1>
    <p data-dc-id="arch-desc">${safeDesc}</p>
    <div class="svg-wrap" data-dc-id="arch-topology">
      <svg viewBox="0 0 960 220" role="img" aria-label="三层系统架构拓扑图">
        <defs>
          <marker id="arch-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--color-accent-primary)"/>
          </marker>
        </defs>
        <rect x="0" y="0" width="960" height="220" rx="8" fill="var(--color-bg-canvas)"/>
        <g class="node-box" tabindex="0" data-node="ingress" data-dc-id="node-ingress">
          <rect x="24" y="42" width="240" height="136" rx="10" fill="var(--color-bg-surface)" stroke="var(--color-accent-primary)" stroke-width="2"/>
          <text x="44" y="76" font-size="14" font-weight="700" fill="var(--color-text-primary)">1. 接入与鉴权层</text>
          <text x="44" y="106" font-size="12" fill="var(--color-text-secondary)">• 契约校验与速率限制</text>
          <text x="44" y="130" font-size="12" fill="var(--color-text-secondary)">• 幂等键与上下文透传</text>
          <text x="44" y="154" font-size="12" fill="var(--color-text-muted)">SLA: P99 &lt; 50ms</text>
        </g>
        <line x1="266" y1="110" x2="354" y2="110" stroke="var(--color-accent-primary)" stroke-width="2" marker-end="url(#arch-arrow)"/>
        <g class="node-box" tabindex="0" data-node="domain" data-dc-id="node-domain">
          <rect x="360" y="42" width="240" height="136" rx="10" fill="var(--color-bg-surface)" stroke="var(--color-border-strong)" stroke-width="2"/>
          <text x="380" y="76" font-size="14" font-weight="700" fill="var(--color-text-primary)">2. 领域编排与状态机</text>
          <text x="380" y="106" font-size="12" fill="var(--color-text-secondary)">• 唯一事实源不变量校验</text>
          <text x="380" y="130" font-size="12" fill="var(--color-text-secondary)">• 事务 Outbox 异步事件</text>
          <text x="380" y="154" font-size="12" fill="var(--color-text-muted)">零外部隐式耦合</text>
        </g>
        <line x1="602" y1="110" x2="690" y2="110" stroke="var(--color-accent-primary)" stroke-width="2" marker-end="url(#arch-arrow)"/>
        <g class="node-box" tabindex="0" data-node="storage" data-dc-id="node-storage">
          <rect x="696" y="42" width="240" height="136" rx="10" fill="var(--color-bg-surface)" stroke="var(--color-border-strong)" stroke-width="2"/>
          <text x="716" y="76" font-size="14" font-weight="700" fill="var(--color-text-primary)">3. 持久化与只读投影</text>
          <text x="716" y="106" font-size="12" fill="var(--color-text-secondary)">• WAL 事务存储与索引</text>
          <text x="716" y="130" font-size="12" fill="var(--color-text-secondary)">• 独立查询视图与审计</text>
          <text x="716" y="154" font-size="12" fill="var(--color-text-muted)">支持零损回滚与对账</text>
        </g>
      </svg>
    </div>
  </section>
  <section class="card" data-dc-id="arch-boundaries">
    <h2>核心边界与不变量</h2>
    <div class="detail-grid">
      <article class="detail-box active" data-detail="ingress" data-dc-id="detail-ingress">
        <h3>接入与鉴权层</h3>
        <p>所有入口经由统一 Zod 契约校验；拒绝未鉴权写请求，敏感字段脱敏记入审计日志。</p>
      </article>
      <article class="detail-box" data-detail="domain" data-dc-id="detail-domain">
        <h3>领域编排与状态机</h3>
        <p>严格校验乐观锁与人类锁定字段，跨实体关联在单事务内原子提交并写入 Outbox。</p>
      </article>
      <article class="detail-box" data-detail="storage" data-dc-id="detail-storage">
        <h3>持久化与只读投影</h3>
        <p>保留底层专用存储优势，上层提供增量投影与全量一致性对账命令。</p>
      </article>
    </div>
  </section>
</main>`,
    script: `(function(){var boxes=document.querySelectorAll('[data-node]');var details=document.querySelectorAll('[data-detail]');function select(id){details.forEach(function(d){d.classList.toggle('active',d.getAttribute('data-detail')===id);});}boxes.forEach(function(b){b.addEventListener('click',function(){select(b.getAttribute('data-node'));});b.addEventListener('keydown',function(ev){if(ev.key==='Enter'||ev.key===' '){ev.preventDefault();select(b.getAttribute('data-node'));}});});})();`,
  });
}

function renderApiContract(vars: TemplateRenderVars): string {
  const safeTitle = escapeHtml(vars.title);
  const safeDesc = escapeHtml(vars.description || "接口路径、入参出参结构、幂等语义与错误码契约基线。");
  const safeProject = escapeHtml(vars.projectName || "API 契约");
  return wrapPage({
    title: vars.title,
    css: `
  .table-wrap { width: 100%; overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; min-width: 600px; font-size: var(--font-size-sm); }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--color-border-subtle); vertical-align: top; }
  th { font-size: var(--font-size-xs); color: var(--color-text-muted); background: var(--color-bg-canvas); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 13px; background: var(--color-bg-subtle); padding: 2px 6px; border-radius: var(--radius-sm); }
  .pill { display: inline-block; padding: 2px 8px; border-radius: var(--radius-full); font-size: var(--font-size-xs); font-weight: 600; background: var(--color-bg-subtle); color: var(--color-text-primary); }
  .filter-row { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-4); }
  .filter-btn { min-height: 44px; padding: 0 var(--space-4); border-radius: var(--radius-md); border: 1px solid var(--color-border-strong); background: var(--color-bg-surface); color: var(--color-text-primary); font: 600 14px/1 system-ui, sans-serif; cursor: pointer; }
  .filter-btn[aria-pressed="true"] { background: var(--color-accent-primary); border-color: var(--color-accent-primary); color: var(--color-text-on-accent); }`,
    body: `<main data-dc-id="api-root">
  <section class="card" data-dc-id="api-hero">
    <div class="eyebrow">${safeProject} · 技术方案与契约规格</div>
    <h1 data-dc-id="api-title">${safeTitle}</h1>
    <p data-dc-id="api-desc">${safeDesc}</p>
  </section>
  <section class="card" data-dc-id="api-endpoints">
    <h2>接口契约矩阵</h2>
    <div class="filter-row" role="group" aria-label="按读写类型筛选接口">
      <button type="button" class="filter-btn" aria-pressed="true" data-kind="all" data-dc-id="api-filter-all">全部接口</button>
      <button type="button" class="filter-btn" aria-pressed="false" data-kind="read" data-dc-id="api-filter-read">只读查询</button>
      <button type="button" class="filter-btn" aria-pressed="false" data-kind="write" data-dc-id="api-filter-write">变更写入</button>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr><th>方法与路径</th><th>类型</th><th>核心入参</th><th>出参契约与不变量</th></tr>
        </thead>
        <tbody>
          <tr data-row-kind="read"><td><code>GET /v1/resources</code></td><td><span class="pill">READ</span></td><td><code>cursor, limit, filter</code></td><td>确定性分页，按 <code>updatedAt DESC</code> 排序，响应耗时 P95 &lt; 30ms</td></tr>
          <tr data-row-kind="write"><td><code>POST /v1/resources</code></td><td><span class="pill">WRITE</span></td><td><code>requestId, payload</code></td><td>按 <code>requestId</code> 幂等重放，返回 <code>id + revision=1</code></td></tr>
          <tr data-row-kind="write"><td><code>PATCH /v1/resources/:id</code></td><td><span class="pill">WRITE</span></td><td><code>expectedRevision, patch</code></td><td>校验乐观锁，冲突返回 <code>CONFLICT_REVISION</code></td></tr>
        </tbody>
      </table>
    </div>
  </section>
  <section class="card" data-dc-id="api-errors">
    <h2>标准错误码契约</h2>
    <div class="table-wrap">
      <table>
        <thead><tr><th>错误码</th><th>HTTP</th><th>语义与客户端处理策略</th></tr></thead>
        <tbody>
          <tr><td><code>VALIDATION_ERROR</code></td><td>400</td><td>参数未通过 Schema 校验，不重试，直接高亮对应字段</td></tr>
          <tr><td><code>NOT_FOUND</code></td><td>404</td><td>目标实体不存在或已软删，引导刷新列表</td></tr>
          <tr><td><code>CONFLICT_REVISION</code></td><td>409</td><td>乐观锁版本冲突，拉取最新版本后提示用户合并</td></tr>
        </tbody>
      </table>
    </div>
  </section>
</main>`,
    script: `(function(){var btns=document.querySelectorAll('[data-kind]');var rows=document.querySelectorAll('[data-row-kind]');btns.forEach(function(btn){btn.addEventListener('click',function(){var k=btn.getAttribute('data-kind');btns.forEach(function(b){b.setAttribute('aria-pressed',b===btn?'true':'false');});rows.forEach(function(r){r.style.display=(k==='all'||r.getAttribute('data-row-kind')===k)?'':'none';});});});})();`,
  });
}

function renderMobilePrototype(vars: TemplateRenderVars): string {
  const safeTitle = escapeHtml(vars.title);
  const safeDesc = escapeHtml(vars.description || "390px 移动优先交互原型，支持状态切换与跨板状态同步。");
  return wrapPage({
    title: vars.title,
    css: `
  body { padding: var(--space-4); }
  main { max-width: 420px; gap: var(--space-4); }
  .seg { display: grid; grid-template-columns: repeat(2, 1fr); gap: var(--space-2); background: var(--color-bg-subtle); padding: 4px; border-radius: var(--radius-md); }
  .seg-btn { min-height: 44px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--color-text-secondary); font: 600 14px/1 system-ui, sans-serif; cursor: pointer; }
  .seg-btn[aria-pressed="true"] { background: var(--color-bg-surface); color: var(--color-text-primary); box-shadow: var(--shadow-card); }
  .field { width: 100%; min-height: 44px; padding: 10px 12px; font-size: 16px; border-radius: var(--radius-md); border: 1px solid var(--color-border-strong); background: var(--color-bg-surface); color: var(--color-text-primary); }
  .primary-btn { width: 100%; min-height: 44px; border: 0; border-radius: var(--radius-md); background: var(--color-accent-primary); color: var(--color-text-on-accent); font: 600 15px/1 system-ui, sans-serif; cursor: pointer; }
  .item-list { display: grid; gap: var(--space-2); margin-top: var(--space-3); }
  .item-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); padding: var(--space-3); border-radius: var(--radius-md); background: var(--color-bg-canvas); border: 1px solid var(--color-border-subtle); font-size: var(--font-size-sm); }`,
    body: `<main data-dc-id="mobile-root">
  <section class="card" data-dc-id="mobile-header">
    <div class="eyebrow">390px 移动交互原型</div>
    <h1 data-dc-id="mobile-title">${safeTitle}</h1>
    <p data-dc-id="mobile-desc">${safeDesc}</p>
  </section>
  <section class="card" data-dc-id="mobile-interactive">
    <div class="seg" role="group" aria-label="视图切换">
      <button type="button" class="seg-btn" aria-pressed="true" data-tab="todo" data-dc-id="mobile-tab-todo">待处理</button>
      <button type="button" class="seg-btn" aria-pressed="false" data-tab="done" data-dc-id="mobile-tab-done">已完成</button>
    </div>
    <div style="margin-top: var(--space-4); display: grid; gap: var(--space-2);">
      <label for="quick-input" style="font-size: var(--font-size-xs); color: var(--color-text-muted); font-weight: 600;">快速录入（≥16px 防缩放）</label>
      <input id="quick-input" class="field" type="text" placeholder="输入条目并点击添加…" data-dc-id="mobile-input">
      <button type="button" class="primary-btn" id="add-btn" data-dc-id="mobile-add-btn">添加到当前列表</button>
    </div>
    <div class="item-list" id="item-list" data-dc-id="mobile-list">
      <div class="item-row"><span>核对核心交互路径与空态</span><span style="color: var(--color-text-muted);">进行中</span></div>
      <div class="item-row"><span>确认手机端 390px 零横向溢出</span><span style="color: var(--color-text-muted);">待检</span></div>
    </div>
  </section>
</main>`,
    script: `(function(){var tab='todo';var tabs=document.querySelectorAll('[data-tab]');var input=document.getElementById('quick-input');var btn=document.getElementById('add-btn');var list=document.getElementById('item-list');function sync(next){tab=next;tabs.forEach(function(b){b.setAttribute('aria-pressed',b.getAttribute('data-tab')===tab?'true':'false');});if(window.__dcState)window.__dcState.set('mobileTab',tab);}tabs.forEach(function(b){b.addEventListener('click',function(){sync(b.getAttribute('data-tab'));});});btn.addEventListener('click',function(){var v=(input.value||'').trim();if(!v)return;var row=document.createElement('div');row.className='item-row';var s1=document.createElement('span');s1.textContent=v;var s2=document.createElement('span');s2.style.color='var(--color-text-muted)';s2.textContent=tab==='done'?'已完成':'待处理';row.appendChild(s1);row.appendChild(s2);list.prepend(row);input.value='';});})();`,
  });
}

function renderDataDashboard(vars: TemplateRenderVars): string {
  const safeTitle = escapeHtml(vars.title);
  const safeDesc = escapeHtml(vars.description || "核心业务指标、健康度分层与异常告警追踪看板。");
  const safeProject = escapeHtml(vars.projectName || "指标看板");
  return wrapPage({
    title: vars.title,
    css: `
  .kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-4); }
  .kpi-card { background: var(--color-bg-surface); border: 1px solid var(--color-border-subtle); border-radius: var(--radius-lg); padding: var(--space-4); display: grid; gap: var(--space-1); }
  .kpi-label { font-size: var(--font-size-xs); color: var(--color-text-muted); }
  .kpi-val { font-size: 28px; font-weight: 700; color: var(--color-text-primary); font-variant-numeric: tabular-nums; }
  .kpi-sub { font-size: var(--font-size-xs); color: var(--color-accent-primary); }
  .table-wrap { width: 100%; overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; min-width: 560px; font-size: var(--font-size-sm); }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--color-border-subtle); }
  th { font-size: var(--font-size-xs); color: var(--color-text-muted); }
  .tag { display: inline-block; padding: 2px 8px; border-radius: var(--radius-full); font-size: var(--font-size-xs); font-weight: 600; background: var(--color-bg-subtle); color: var(--color-text-primary); }
  .tag.warn { color: var(--color-accent-secondary); }
  .tag.danger { color: var(--color-accent-danger); }
  @media (max-width: 820px) { .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }`,
    body: `<main data-dc-id="dash-root">
  <section class="card" data-dc-id="dash-hero">
    <div class="eyebrow">${safeProject} · 数据看板与健康度矩阵</div>
    <h1 data-dc-id="dash-title">${safeTitle}</h1>
    <p data-dc-id="dash-desc">${safeDesc}</p>
  </section>
  <section class="kpi-grid" data-dc-id="dash-kpis">
    <article class="kpi-card"><span class="kpi-label">可用性 SLA</span><span class="kpi-val">99.96%</span><span class="kpi-sub">目标 ≥ 99.95%</span></article>
    <article class="kpi-card"><span class="kpi-label">检索 P95 延迟</span><span class="kpi-val">11.4 ms</span><span class="kpi-sub">预算 &lt; 30 ms</span></article>
    <article class="kpi-card"><span class="kpi-label">阻塞决策</span><span class="kpi-val">2</span><span class="kpi-sub">需今日拍板</span></article>
    <article class="kpi-card"><span class="kpi-label">交付证据通过率</span><span class="kpi-val">100%</span><span class="kpi-sub">全量门禁已锁</span></article>
  </section>
  <section class="card" data-dc-id="dash-matrix">
    <h2>核心服务状态明细</h2>
    <div class="table-wrap">
      <table>
        <thead><tr><th>模块 / 链路</th><th>健康状态</th><th>P95 延迟</th><th>最近核验说明</th></tr></thead>
        <tbody>
          <tr><td>统一实体 FTS5 索引</td><td><span class="tag">HEALTHY</span></td><td>0.8 ms</td><td>100% 索引与反链对账一致</td></tr>
          <tr><td>局域网实时评审 SSE</td><td><span class="tag warn">WATCH</span></td><td>487 ms</td><td>手机回传桌面端 &lt; 1s 达标</td></tr>
          <tr><td>冷启动与分包预算</td><td><span class="tag">HEALTHY</span></td><td>1.2 s</td><td>服务端与客户端全量预算通过</td></tr>
        </tbody>
      </table>
    </div>
  </section>
</main>`,
  });
}

export const BUILTIN_DESIGN_TEMPLATES: readonly BuiltinDesignTemplateDefinition[] = [
  {
    meta: {
      id: "arch-blueprint",
      name: "系统架构与数据流蓝图",
      description: "三层架构 SVG 拓扑图 + 交互节点边界说明，开箱通过 design_check 0 错",
      archetype: "diagram",
      category: "architecture",
      theme: "editorial-paper",
      artboardCount: 1,
      tags: ["architecture", "svg", "diagram"],
      source: "builtin",
    },
    kind: "one-pager",
    artboards: [
      {
        id: "arch-overview",
        title: "系统架构与数据流总览",
        file: "arch-overview.html",
        width: 1200,
        layout: "diagram",
        renderHtml: renderArchBlueprint,
      },
    ],
  },
  {
    meta: {
      id: "api-contract",
      name: "API 与数据契约规格",
      description: "接口路径矩阵、读写筛选、幂等与错误码规格表，适合技术方案评审",
      archetype: "spec",
      category: "api",
      theme: "minimal-tool",
      artboardCount: 1,
      tags: ["api", "spec", "contract"],
      source: "builtin",
    },
    kind: "one-pager",
    artboards: [
      {
        id: "api-spec",
        title: "API 与错误码契约",
        file: "api-spec.html",
        width: 1440,
        layout: "flow",
        renderHtml: renderApiContract,
      },
    ],
  },
  {
    meta: {
      id: "mobile-prototype",
      name: "390px 移动交互原型",
      description: "移动优先单列交互页，含页签切换、≥16px 表单录入与 __dcState 同步",
      archetype: "ui",
      category: "mobile",
      theme: "glass-ios",
      artboardCount: 1,
      tags: ["mobile", "ui", "390px"],
      source: "builtin",
    },
    kind: "prototype",
    artboards: [
      {
        id: "mobile-home",
        title: "移动端主流程原型",
        file: "mobile-home.html",
        width: 390,
        layout: "flow",
        renderHtml: renderMobilePrototype,
      },
    ],
  },
  {
    meta: {
      id: "data-dashboard",
      name: "多指标数据与告警看板",
      description: "深色高对比 KPI 指标卡 + 状态明细矩阵，适配桌面与手机双端回流",
      archetype: "ui",
      category: "dashboard",
      theme: "obsidian-dark",
      artboardCount: 1,
      tags: ["dashboard", "kpi", "dark"],
      source: "builtin",
    },
    kind: "prototype",
    artboards: [
      {
        id: "dashboard-overview",
        title: "核心指标与告警大盘",
        file: "dashboard-overview.html",
        width: 1440,
        layout: "flow",
        renderHtml: renderDataDashboard,
      },
    ],
  },
];

export function renderBuiltinTemplateFiles(
  templateId: string,
  vars: TemplateRenderVars,
): {
  meta: DesignTemplateMeta;
  kind: DesignKind;
  archetype: DesignArchetype;
  theme?: UiTokenTheme;
  tokensCss: string | null;
  artboards: Artboard[];
  files: Record<string, string>;
} | null {
  const def = BUILTIN_DESIGN_TEMPLATES.find(t => t.meta.id === templateId);
  if (!def) return null;
  const files: Record<string, string> = {};
  const artboards: Artboard[] = def.artboards.map((ab, idx) => {
    files[ab.file] = ab.renderHtml(vars);
    return {
      id: ab.id,
      title: ab.title,
      file: ab.file,
      width: ab.width,
      ...(ab.height ? { height: ab.height } : {}),
      layout: ab.layout ?? (def.meta.archetype === "diagram" ? "diagram" : "flow"),
      x: idx * (ab.width + 80),
      y: 0,
    };
  });
  const tokensCss = def.meta.theme ? UI_TOKEN_PRESET_CSS[def.meta.theme] : null;
  return {
    meta: def.meta,
    kind: def.kind,
    archetype: def.meta.archetype,
    ...(def.meta.theme ? { theme: def.meta.theme } : {}),
    tokensCss,
    artboards,
    files,
  };
}

export const BUILTIN_TEMPLATE_CATEGORIES: readonly DesignTemplateCategory[] = [
  "architecture",
  "api",
  "mobile",
  "dashboard",
  "custom",
];
