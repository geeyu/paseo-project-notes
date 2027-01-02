/**
 * Offline share workbench stylesheet (Obsidian & Porcelain precision design system, light + dark,
 * Keyway embed compression `html.kw-embed`, and mobile liquid-glass capsules).
 * Inline CSS only; zero external dependencies.
 */
export const SHARE_PAGE_CSS = `
:root {
  --topbar-h: 48px;
  --t-glass-bg: linear-gradient(180deg, rgba(255, 255, 255, 0.86) 0%, rgba(255, 255, 255, 0.72) 100%);
  --t-glass-border: rgba(255, 255, 255, 0.88);
  --t-glass-shadow: 0 10px 30px rgba(15, 23, 42, 0.12), 0 2px 8px rgba(15, 23, 42, 0.05), inset 0 1px 0.5px rgba(255, 255, 255, 0.95);
}
html.kw-embed { --topbar-h: 40px; }
html[data-theme="dark"] {
  color-scheme: dark;
  --t-bg-canvas: #0f1117;
  --t-bg-surface: #171b24;
  --t-bg-subtle: rgba(148, 163, 184, 0.14);
  --t-bg-hover: rgba(148, 163, 184, 0.22);
  --t-bg-overlay: rgba(23, 27, 36, 0.94);
  --t-border-subtle: rgba(255, 255, 255, 0.08);
  --t-border-control: rgba(255, 255, 255, 0.15);
  --t-border-strong: rgba(255, 255, 255, 0.28);
  --t-text-primary: #eef2f8;
  --t-text-secondary: #a8b3c4;
  --t-text-muted: #7f8b9e;
  --t-ink-bg: #eef2f8;
  --t-ink-fg: #0f1117;
  --t-ink-hover: #dbe3ef;
  --t-accent: #60a5fa;
  --t-accent-soft: rgba(96, 165, 250, 0.16);
  --t-ok: #4ade80;
  --t-ok-soft: rgba(74, 222, 128, 0.15);
  --t-warn: #fbbf24;
  --t-warn-soft: rgba(251, 191, 36, 0.16);
  --t-danger: #f87171;
  --t-danger-soft: rgba(248, 113, 113, 0.16);
  --t-shadow-sm: 0 2px 8px rgba(0, 0, 0, 0.35), 0 0.5px 1px rgba(0, 0, 0, 0.25);
  --t-shadow-card: 0 1px 2px rgba(0, 0, 0, 0.3), 0 8px 24px -4px rgba(0, 0, 0, 0.45);
  --t-shadow-overlay: 0 20px 48px -10px rgba(0, 0, 0, 0.62), 0 2px 10px rgba(0, 0, 0, 0.35);
  --t-glass-bg: linear-gradient(180deg, rgba(28, 33, 45, 0.86) 0%, rgba(20, 24, 34, 0.78) 100%);
  --t-glass-border: rgba(255, 255, 255, 0.14);
  --t-glass-shadow: 0 12px 32px rgba(0, 0, 0, 0.46), 0 2px 8px rgba(0, 0, 0, 0.26), inset 0 1px 0.5px rgba(255, 255, 255, 0.12);
}
* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
[hidden] { display: none !important; }
html, body { margin: 0; padding: 0; width: 100%; height: 100%; }
body {
  background: var(--t-bg-canvas); color: var(--t-text-primary);
  font-family: var(--t-font-sans); font-size: var(--t-fs-body); line-height: 1.55;
  display: grid; grid-template-columns: 220px minmax(0, 1fr); grid-template-rows: var(--topbar-h) minmax(0, 1fr);
  overflow: hidden;
}
body.sidebar-collapsed { grid-template-columns: 0 minmax(0, 1fr); }
button { font: inherit; color: inherit; cursor: pointer; border: 0; background: none; }
a { color: inherit; }
.mono { font-family: var(--t-font-mono); font-variant-numeric: tabular-nums; }

.topbar {
  grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between;
  gap: var(--t-sp-3); padding: 0 var(--t-sp-3); background: var(--t-bg-surface);
  border-bottom: 1px solid var(--t-border-subtle); z-index: 20; min-width: 0;
}
.top-left { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
.top-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
html.kw-embed .standalone-only { display: none !important; }
.embed-only { display: none; }
html.kw-embed .embed-only { display: inline-flex; }
.embed-crumb { align-items: center; gap: 6px; min-width: 0; font-size: var(--t-fs-meta); color: var(--t-text-secondary); }
.embed-crumb-seq {
  display: inline-flex; align-items: center; height: 20px; padding: 0 6px; border-radius: var(--t-r-xs);
  background: var(--t-bg-subtle); color: var(--t-text-secondary); font-size: var(--t-fs-caption); font-weight: 500; flex-shrink: 0;
}
.embed-crumb-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; color: var(--t-text-primary); }
.title-wrap { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
.topbar h1 { margin: 0; font-size: var(--t-fs-body); font-weight: 600; letter-spacing: -0.01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.badge, .chip, .tag {
  display: inline-flex; align-items: center; gap: 4px; height: 20px; padding: 0 7px; border-radius: var(--t-r-pill);
  font-size: var(--t-fs-caption); font-weight: 500; white-space: nowrap; background: var(--t-bg-subtle); color: var(--t-text-secondary); flex-shrink: 0;
}
.badge.success, .tag-success { background: var(--t-ok-soft); color: var(--t-ok); }
.badge.warning, .tag-warning { background: var(--t-warn-soft); color: var(--t-warn); }
.badge.info { background: var(--t-accent-soft); color: var(--t-accent); }

.btn-sec {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 30px; padding: 0 10px;
  border-radius: var(--t-r-sm); border: 1px solid var(--t-border-control); background: var(--t-bg-surface);
  color: var(--t-text-secondary); font-size: var(--t-fs-meta); font-weight: 500; text-decoration: none; white-space: nowrap;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), border-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) { .btn-sec:hover { background: var(--t-bg-subtle); border-color: var(--t-border-strong); color: var(--t-text-primary); } }
.btn-sec:active { transform: scale(0.97); }
.btn-sec.active { background: var(--t-ink-bg); border-color: var(--t-ink-bg); color: var(--t-ink-fg); }
.btn-sec:disabled { opacity: 0.45; cursor: not-allowed; }
.icon-btn {
  display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px;
  border-radius: var(--t-r-sm); color: var(--t-text-secondary); flex-shrink: 0;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) { .icon-btn:hover { background: var(--t-bg-subtle); color: var(--t-text-primary); } }
.icon-btn:active { transform: scale(0.96); }
.icon-btn.active { background: var(--t-bg-subtle); color: var(--t-text-primary); }
.segmented { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: var(--t-r-md); background: var(--t-bg-subtle); border: 1px solid var(--t-border-subtle); }
.seg-btn {
  display: inline-flex; align-items: center; justify-content: center; height: 26px; padding: 0 9px;
  border-radius: var(--t-r-sm); font-size: var(--t-fs-caption); font-weight: 500; color: var(--t-text-secondary); white-space: nowrap;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) { .seg-btn:hover { color: var(--t-text-primary); } }
.seg-btn.active { background: var(--t-bg-surface); color: var(--t-text-primary); box-shadow: var(--t-shadow-sm); }

.sidebar { grid-column: 1; grid-row: 2; overflow-y: auto; overscroll-behavior: contain; background: var(--t-bg-surface); border-right: 1px solid var(--t-border-subtle); padding: 10px 8px 24px; }
.sidebar.collapsed, body.sidebar-collapsed .sidebar { display: none; }
.nav-filter-wrap { padding: 0 4px 8px; }
.nav-filter-input {
  width: 100%; height: 30px; padding: 0 9px; border-radius: var(--t-r-sm);
  border: 1px solid var(--t-border-subtle); background: var(--t-bg-canvas); color: var(--t-text-primary);
  font: inherit; font-size: var(--t-fs-caption);
}
.nav-filter-input:focus { outline: none; border-color: var(--t-accent); }
.nav-filter-input::placeholder { color: var(--t-text-muted); }
.nav-divider { height: 1px; background: var(--t-border-subtle); margin: 8px 6px; }
.nav-stage { margin: 8px 0 0; }
.nav-stage-title { font-size: var(--t-fs-caption); font-weight: 600; color: var(--t-text-muted); padding: 4px 10px 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nav-empty { font-size: var(--t-fs-caption); color: var(--t-text-muted); padding: 4px 10px; }
.nav-item {
  position: relative; display: flex; width: 100%; align-items: center; gap: 8px; text-align: start;
  padding: 6px 10px; border-radius: var(--t-r-sm); font-size: var(--t-fs-meta); font-weight: 450; color: var(--t-text-secondary);
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) { .nav-item:hover { background: var(--t-bg-canvas); color: var(--t-text-primary); } }
.nav-item.active { background: var(--t-bg-subtle); color: var(--t-text-primary); font-weight: 600; }
.nav-item.active::before { content: ""; position: absolute; left: 0; top: 5px; bottom: 5px; width: 2px; border-radius: 2px; background: var(--t-accent); }
.nav-seq { font-size: var(--t-fs-caption); color: var(--t-text-muted); flex-shrink: 0; width: 18px; }
.nav-item.active .nav-seq { color: var(--t-accent); }
.nav-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.nav-kind { font-size: var(--t-fs-caption); color: var(--t-text-muted); flex-shrink: 0; }

.main { grid-column: 2; grid-row: 2; overflow: hidden; position: relative; min-width: 0; }
.view { display: none; height: 100%; overflow: auto; }
.view.active { display: block; }
#view-board.active { display: flex; flex-direction: column; overflow: hidden; }

.overview-wrap { max-width: 980px; margin: 0 auto; padding: var(--t-sp-6) var(--t-sp-6) 48px; display: flex; flex-direction: column; gap: var(--t-sp-4); }
.panel { background: var(--t-bg-surface); border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-lg); padding: var(--t-sp-4) var(--t-sp-5); }
.panel h2 { margin: 0 0 10px; font-size: var(--t-fs-section); font-weight: 600; }
.panel h3 { margin: 0; font-size: var(--t-fs-body); font-weight: 600; }
.muted { color: var(--t-text-secondary); font-size: var(--t-fs-meta); margin: 6px 0 0; }
.muted-inline { color: var(--t-text-muted); font-size: var(--t-fs-meta); font-weight: 500; margin-left: 4px; }
.ov-label { font-size: var(--t-fs-caption); font-weight: 600; color: var(--t-text-muted); margin-bottom: 3px; }
.ov-block { margin-bottom: 12px; }
.ov-block:last-child { margin-bottom: 0; }
.ov-block p { margin: 0; white-space: pre-wrap; max-width: 72ch; color: var(--t-text-primary); }
.ov-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: var(--t-sp-3); }
.check-list { margin: 0; padding-left: 18px; }
.check-list li { margin: 4px 0; font-size: var(--t-fs-meta); }
.muted-list li { color: var(--t-text-secondary); }
.section-title { font-size: var(--t-fs-section); font-weight: 600; margin: 8px 2px 10px; }
.decision-list, .stage-list, .report-list { display: flex; flex-direction: column; gap: 10px; }
.decision-head, .stage-card-head, .report-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.decision-tags, .delivery-badges { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; flex-shrink: 0; }
.tag-actor { background: var(--t-accent-soft); color: var(--t-accent); }
.delivery-card { border-color: color-mix(in srgb, var(--t-ok) 32%, var(--t-border-subtle)); background: linear-gradient(180deg, color-mix(in srgb, var(--t-ok-soft) 55%, var(--t-bg-surface)) 0%, var(--t-bg-surface) 100%); }
.delivery-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 8px; flex-wrap: wrap; }
.delivery-head h2 { margin: 0; }
.delivery-summary { margin: 0 0 10px; font-size: var(--t-fs-meta); color: var(--t-text-primary); white-space: pre-wrap; max-width: 78ch; }
.delivery-meta { display: flex; flex-wrap: wrap; gap: 8px 14px; font-size: var(--t-fs-caption); color: var(--t-text-secondary); }
.delivery-meta-item { display: inline-flex; align-items: center; gap: 5px; }
.delivery-meta-key { color: var(--t-text-muted); font-weight: 500; }
.delivery-meta code { padding: 1px 6px; border-radius: var(--t-r-xs); background: var(--t-bg-subtle); color: var(--t-text-primary); font-size: var(--t-fs-caption); }
.decision-evidence { margin-top: 10px; padding: 9px 11px; border-radius: var(--t-r-md); border: 1px solid var(--t-border-subtle); background: var(--t-bg-canvas); display: flex; flex-direction: column; gap: 6px; }
.evidence-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.evidence-title { font-size: var(--t-fs-caption); font-weight: 600; color: var(--t-text-muted); }
.evidence-summary { font-size: var(--t-fs-meta); color: var(--t-text-primary); white-space: pre-wrap; }
.evidence-quote { margin: 0; padding: 4px 10px; border-left: 2px solid var(--t-accent); color: var(--t-text-secondary); font-size: var(--t-fs-meta); white-space: pre-wrap; }
.evidence-meta { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.evidence-report-btn { cursor: pointer; border: 1px solid var(--t-border-control); color: var(--t-accent); background: var(--t-bg-surface); }
.evidence-report-btn:hover { border-color: var(--t-accent); }
.decision-options { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }
.decision-option { border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-md); padding: 8px 10px; background: var(--t-bg-canvas); }
.decision-option.chosen { border-color: var(--t-ok); background: var(--t-ok-soft); }
.decision-option-head { display: flex; align-items: center; gap: 7px; }
.option-dot { width: 17px; height: 17px; border-radius: 50%; border: 1px solid var(--t-border-control); display: inline-flex; align-items: center; justify-content: center; font-size: 12px; line-height: 1; background: var(--t-bg-surface); flex-shrink: 0; }
.decision-option.chosen .option-dot { background: var(--t-ok); border-color: var(--t-ok); color: #fff; }
html[data-theme="dark"] .decision-option.chosen .option-dot { color: var(--t-ink-fg); }
.option-label { font-weight: 600; font-size: var(--t-fs-meta); }
.option-desc { font-size: var(--t-fs-caption); color: var(--t-text-secondary); margin: 3px 0 0 23px; }
.chosen-line { margin: 8px 0 0; font-size: var(--t-fs-meta); }
.resolution-note { margin-top: 9px; font-size: var(--t-fs-meta); padding: 8px 10px; border-left: 2px solid var(--t-accent); background: var(--t-bg-subtle); border-radius: 0 var(--t-r-sm) var(--t-r-sm) 0; white-space: pre-wrap; }
.resolution-note span { display: block; font-size: var(--t-fs-caption); font-weight: 600; color: var(--t-accent); margin-bottom: 2px; }
.board-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.board-chip { border: 1px solid var(--t-border-control); background: var(--t-bg-surface); border-radius: var(--t-r-sm); padding: 5px 10px; font-size: var(--t-fs-caption); font-weight: 500; color: var(--t-text-primary); }
@media (hover: hover) { .board-chip:hover { border-color: var(--t-border-strong); background: var(--t-bg-subtle); } }
.report-card { text-align: start; width: 100%; }
@media (hover: hover) { .report-card:hover { border-color: var(--t-border-strong); } }
.empty-state { padding: 48px 20px; text-align: center; color: var(--t-text-muted); font-size: var(--t-fs-meta); }

.board-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; height: 36px; padding: 0 var(--t-sp-4); background: var(--t-bg-surface); border-bottom: 1px solid var(--t-border-subtle); flex-shrink: 0; }
.board-meta { min-width: 0; display: flex; align-items: center; gap: 8px; }
#board-title { font-size: var(--t-fs-meta); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#board-note { font-size: var(--t-fs-caption); color: var(--t-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 44vw; }
#board-note:empty { display: none; }
.board-nav { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
.board-nav button, .board-nav a { display: inline-flex; align-items: center; justify-content: center; height: 26px; padding: 0 8px; border-radius: var(--t-r-sm); border: 1px solid var(--t-border-control); background: var(--t-bg-surface); font-size: var(--t-fs-caption); color: var(--t-text-secondary); text-decoration: none; }
@media (hover: hover) { .board-nav button:not(:disabled):hover, .board-nav a:hover { background: var(--t-bg-subtle); color: var(--t-text-primary); } }
.board-nav button:disabled { opacity: 0.4; cursor: not-allowed; }
#board-pos { font-size: var(--t-fs-caption); color: var(--t-text-muted); min-width: 42px; text-align: center; }

.canvas-scroll { flex: 1; min-height: 0; overflow: auto; padding: var(--t-sp-4) var(--t-sp-5) var(--t-sp-6); }
.stage-wrap { min-height: 100%; display: flex; align-items: flex-start; justify-content: center; }
.stage-wrap.actual { align-items: flex-start; justify-content: flex-start; }
#frame-scale { position: relative; overflow: hidden; background: #fff; border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-md); flex-shrink: 0; }
.stage-wrap.phone #frame-scale { border-radius: 24px; border: 5px solid var(--t-bg-surface); box-shadow: 0 0 0 1px var(--t-border-control); }
#stage-frame { position: absolute; top: 0; left: 0; border: 0; background: #fff; transform-origin: top left; display: block; }
#stage-image { display: block; max-width: 100%; height: auto; background: #fff; }

.deck-wrap { width: 100%; max-width: 1640px; margin: 0 auto; padding: var(--t-sp-4) var(--t-sp-5) 56px; display: flex; flex-direction: column; gap: var(--t-sp-4); }
.deck-hero { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: var(--t-sp-3); padding: var(--t-sp-3) var(--t-sp-4); background: var(--t-bg-surface); border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-lg); }
.deck-hero .btn-sec { padding: 0 14px; }
.deck-hero-main { flex: 1; min-width: 220px; display: flex; flex-direction: column; gap: 3px; }
.deck-hero-title-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.deck-hero h2 { margin: 0; font-size: var(--t-fs-section); font-weight: 600; letter-spacing: -0.01em; }
.deck-hero-desc { margin: 0; font-size: var(--t-fs-meta); color: var(--t-text-secondary); line-height: 1.5; max-width: 78ch; }
.deck-card { background: var(--t-bg-surface); border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-lg); overflow: visible; scroll-margin-top: 12px; transition: border-color var(--t-dur-base) var(--t-ease-out); }
.deck-card.flash { border-color: var(--t-accent); }
.deck-card-head { position: sticky; top: 0; z-index: 6; height: 36px; display: flex; align-items: center; gap: 8px; padding: 0 10px 0 12px; border-bottom: 1px solid var(--t-border-subtle); border-radius: 11px 11px 0 0; background: var(--t-bg-surface); transform: translateZ(0); }
.deck-num { display: inline-flex; align-items: center; height: 20px; padding: 0 6px; border-radius: var(--t-r-xs); background: var(--t-bg-subtle); color: var(--t-text-secondary); font-size: var(--t-fs-caption); font-weight: 600; flex-shrink: 0; }
.deck-card-meta { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; }
.deck-card-meta h3 { margin: 0; font-size: var(--t-fs-meta); font-weight: 600; color: var(--t-text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.deck-card-sub { font-size: var(--t-fs-caption); color: var(--t-text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.deck-card-actions { display: flex; align-items: center; gap: 2px; flex-shrink: 0; }
.card-icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: var(--t-r-sm); color: var(--t-text-muted); text-decoration: none; transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out); }
@media (hover: hover) { .card-icon-btn:hover { background: var(--t-bg-subtle); color: var(--t-text-primary); } }
.card-icon-btn.copied { color: var(--t-ok); background: var(--t-ok-soft); }
.card-pill-btn {
  display: inline-flex; align-items: center; justify-content: center; height: 24px; padding: 0 7px;
  border-radius: var(--t-r-sm); border: 1px solid var(--t-border-control); background: var(--t-bg-surface);
  color: var(--t-text-secondary); font-size: 12px; font-weight: 600; white-space: nowrap; margin-right: 2px;
}
.card-pill-btn.active { border-color: var(--t-accent); background: var(--t-accent-soft); color: var(--t-accent); }
html.kw-embed .deck-hero { display: none !important; }
html.kw-embed .deck-wrap { padding: var(--t-sp-3) var(--t-sp-4) 48px; gap: var(--t-sp-3); }
html.kw-embed .deck-card-head { position: static; height: 32px; padding: 0 8px 0 10px; background: var(--t-bg-canvas); border-radius: 11px 11px 0 0; }
.deck-stage-wrap { width: 100%; display: flex; justify-content: center; align-items: flex-start; overflow-x: hidden; background: #fff; border-radius: 0 0 11px 11px; contain: layout style; }
.deck-stage-wrap.actual, .deck-stage-wrap.card-actual { overflow-x: auto; justify-content: flex-start; -webkit-overflow-scrolling: touch; touch-action: pan-x pan-y; }
.deck-stage-wrap.phone { padding: 20px 12px; background: var(--t-bg-canvas); }
.deck-frame-scale { position: relative; overflow: hidden; flex-shrink: 0; background: #fff; }
.deck-stage-wrap.phone .deck-frame-scale { border-radius: 24px; border: 5px solid var(--t-bg-surface); box-shadow: 0 0 0 1px var(--t-border-control); }
.deck-frame { position: absolute; top: 0; left: 0; border: 0; background: #fff; transform-origin: top left; display: block; }
.deck-image { display: block; width: 100%; height: auto; max-width: 100%; background: #fff; }
.deck-stage-wrap.phone .deck-image { border-radius: 18px; }
.deck-top-btn { position: fixed; right: 18px; bottom: 18px; z-index: 25; display: inline-flex; align-items: center; gap: 4px; height: 32px; padding: 0 11px; border-radius: var(--t-r-pill); border: 1px solid var(--t-border-control); background: var(--t-bg-surface); box-shadow: var(--t-shadow-overlay); font-size: var(--t-fs-caption); font-weight: 500; color: var(--t-text-primary); transform: translateZ(0); }
@media (hover: hover) { .deck-top-btn:hover { border-color: var(--t-border-strong); background: var(--t-bg-subtle); } }

.report-wrap { max-width: 820px; margin: 0 auto; padding: var(--t-sp-5) var(--t-sp-6) 48px; }
.prose { background: var(--t-bg-surface); border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-lg); padding: 22px 26px; line-height: 1.7; }
.prose h1, .prose h2, .prose h3, .prose h4 { line-height: 1.3; margin: 1.15em 0 .5em; }
.prose h1:first-child, .prose h2:first-child { margin-top: 0; }
.prose h1 { font-size: var(--t-fs-page); } .prose h2 { font-size: var(--t-fs-section); } .prose h3 { font-size: var(--t-fs-body); }
.prose p { margin: .6em 0; white-space: pre-wrap; max-width: 72ch; }
.prose a { color: var(--t-accent); text-decoration: underline; text-underline-offset: 2px; }
.prose del { color: var(--t-text-muted); }
.prose ul, .prose ol { padding-left: 22px; }
.prose code { font-family: var(--t-font-mono); font-size: var(--t-fs-caption); background: var(--t-bg-subtle); border-radius: var(--t-r-xs); padding: 1px 5px; }
.prose pre { background: var(--t-bg-canvas); border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-md); padding: 12px 14px; overflow: auto; }
.prose pre code { background: transparent; padding: 0; }
.prose blockquote { margin: .7em 0; padding: 4px 12px; border-left: 2px solid var(--t-accent); color: var(--t-text-secondary); }
.prose hr { border: 0; border-top: 1px solid var(--t-border-subtle); margin: 1.2em 0; }
.prose table { border-collapse: collapse; width: 100%; margin: .8em 0; font-size: var(--t-fs-meta); }
.prose th, .prose td { border-bottom: 1px solid var(--t-border-subtle); padding: 7px 9px; text-align: start; vertical-align: top; }
.prose th { font-weight: 600; color: var(--t-text-secondary); }
.report-html-frame { width: 100%; min-height: 70vh; border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-lg); background: #fff; }
.compare-wrap { display: flex; flex-direction: column; gap: 12px; }
.compare-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.compare-check { display: flex; align-items: flex-start; gap: 8px; padding: 7px 0; border-bottom: 1px solid var(--t-border-subtle); }
.compare-check:last-child { border-bottom: 0; }
.compare-mark { font-weight: 700; }

.comments-drawer { position: fixed; top: var(--topbar-h); right: 0; bottom: 0; width: min(360px, 94vw); background: var(--t-bg-surface); border-left: 1px solid var(--t-border-subtle); box-shadow: var(--t-shadow-overlay); z-index: 40; display: flex; flex-direction: column; }
.comments-drawer[hidden] { display: none; }
.drawer-head { display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-bottom: 1px solid var(--t-border-subtle); font-size: var(--t-fs-meta); font-weight: 600; gap: 8px; }
.drawer-head-left { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.live-dot-inline { width: 7px; height: 7px; border-radius: 50%; background: var(--t-ok); flex-shrink: 0; }
.live-review-pill { display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 7px; border-radius: var(--t-r-pill); background: var(--t-ok-soft); color: var(--t-ok); font-size: 11px; font-weight: 600; }
.live-review-pill.is-offline { background: var(--t-warn-soft); color: var(--t-warn); }
.live-review-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
.live-review-composer { padding: 10px 12px; border-bottom: 1px solid var(--t-border-subtle); background: var(--t-bg-canvas); display: flex; flex-direction: column; gap: 8px; }
.live-review-row { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr); gap: 6px; }
.live-review-select, .live-review-input, .live-review-textarea { width: 100%; max-width: 100%; border-radius: var(--t-r-sm); border: 1px solid var(--t-border-control); background: var(--t-bg-surface); color: var(--t-text-primary); font: inherit; font-size: 16px; line-height: 1.4; padding: 7px 10px; }
.live-review-select, .live-review-input { min-height: 38px; }
.live-review-textarea { resize: vertical; min-height: 76px; }
.live-review-select:focus, .live-review-input:focus, .live-review-textarea:focus { outline: none; border-color: var(--t-accent); }
.live-review-actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.live-review-feedback { font-size: var(--t-fs-caption); color: var(--t-text-secondary); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.live-review-feedback.is-ok { color: var(--t-ok); }
.live-review-feedback.is-err { color: var(--t-danger); }
.live-review-submit { display: inline-flex; align-items: center; justify-content: center; min-height: 36px; padding: 0 14px; border-radius: var(--t-r-sm); background: var(--t-ink-bg); color: var(--t-ink-fg); font-size: var(--t-fs-meta); font-weight: 600; white-space: nowrap; flex-shrink: 0; }
.live-review-submit:disabled { opacity: 0.45; cursor: not-allowed; }
@media (max-width: 899px) {
  .live-review-row { grid-template-columns: minmax(0, 1fr); }
  .live-review-submit { min-height: 44px; padding: 0 18px; }
  .live-review-select, .live-review-input { min-height: 44px; }
}
.comments-filter { display: flex; align-items: center; gap: 4px; padding: 8px 12px; border-bottom: 1px solid var(--t-border-subtle); background: var(--t-bg-canvas); }
.comments-filter-btn {
  flex: 1; display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 26px; padding: 0 8px;
  border-radius: var(--t-r-sm); font-size: var(--t-fs-caption); font-weight: 500; color: var(--t-text-secondary); background: transparent;
}
.comments-filter-btn.active { background: var(--t-bg-surface); color: var(--t-text-primary); font-weight: 600; box-shadow: var(--t-shadow-sm); }
.drawer-body { padding: 12px 14px 24px; overflow-y: auto; overscroll-behavior: contain; display: flex; flex-direction: column; gap: 8px; }
.comment-card { border: 1px solid var(--t-border-subtle); border-radius: var(--t-r-md); padding: 10px 12px; background: var(--t-bg-canvas); }
.comment-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 6px; }
.comment-number { font-weight: 600; font-size: var(--t-fs-caption); color: var(--t-text-secondary); }
.comment-board { color: var(--t-accent); font-size: var(--t-fs-caption); font-weight: 500; text-decoration: underline; text-underline-offset: 2px; }
.comment-body { margin: 0; white-space: pre-wrap; font-size: var(--t-fs-meta); color: var(--t-text-primary); }

.mobile-bar, .mobile-drawer, .mobile-board-tools { display: none; }

/* Lightbox inspection overlay */
.lightbox-backdrop { position: fixed; inset: 0; z-index: 90; display: flex; flex-direction: column; background: color-mix(in srgb, var(--t-bg-canvas) 94%, #000); -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px); }
.lightbox-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; height: 48px; padding: 0 12px; background: var(--t-bg-surface); border-bottom: 1px solid var(--t-border-subtle); flex-shrink: 0; overflow-x: auto; scrollbar-width: none; }
.lightbox-bar::-webkit-scrollbar { display: none; }
.lightbox-bar-left { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1 1 auto; }
.lightbox-title { font-size: var(--t-fs-meta); font-weight: 600; color: var(--t-text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lightbox-bar-group { display: inline-flex; align-items: center; gap: 3px; flex-shrink: 0; }
.lightbox-close-btn { font-size: 18px; width: 28px; justify-content: center; }
.lightbox-stage { position: relative; flex: 1; min-height: 0; overflow: hidden; cursor: grab; touch-action: none; user-select: none; }
.lightbox-stage.is-dragging { cursor: grabbing; }
.lightbox-backdrop.is-interactive .lightbox-stage { cursor: default; }
.lightbox-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.lightbox-surface { position: relative; background: #fff; border-radius: 10px; overflow: hidden; box-shadow: 0 18px 48px rgba(0, 0, 0, 0.28); border: 1px solid var(--t-border-subtle); }
.lightbox-frame, .lightbox-image { display: block; border: 0; background: #fff; }
.lightbox-pan-shield { position: absolute; inset: 0; z-index: 2; background: transparent; touch-action: none; }
body.lightbox-open { overflow: hidden; }

/* Quick Palette & Shortcuts Modals */
.overlay-backdrop { position: fixed; inset: 0; z-index: 95; display: flex; align-items: flex-start; justify-content: center; padding: min(12vh, 88px) 16px 24px; background: rgba(15, 23, 42, 0.45); -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); }
.palette-dialog { width: min(560px, 100%); max-height: min(72vh, 520px); display: flex; flex-direction: column; border-radius: 16px; background: var(--t-bg-surface); border: 1px solid var(--t-border-control); box-shadow: var(--t-shadow-overlay); overflow: hidden; }
.palette-head { display: flex; align-items: center; gap: 8px; padding: 10px 14px; border-bottom: 1px solid var(--t-border-subtle); }
.palette-input { flex: 1; min-width: 0; border: 0; background: transparent; color: var(--t-text-primary); font: inherit; font-size: var(--t-fs-body); outline: none; }
.palette-input::placeholder { color: var(--t-text-muted); }
.palette-list { overflow-y: auto; overscroll-behavior: contain; padding: 6px; display: flex; flex-direction: column; gap: 2px; }
.palette-group { font-size: 12px; font-weight: 600; color: var(--t-text-muted); padding: 8px 10px 4px; text-transform: uppercase; letter-spacing: 0.04em; }
.palette-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; padding: 8px 10px; border-radius: var(--t-r-sm); text-align: start; color: var(--t-text-primary); }
.palette-item.active { background: var(--t-accent-soft); color: var(--t-accent); }
.palette-item-main { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
.palette-badge { display: inline-flex; align-items: center; height: 20px; padding: 0 6px; border-radius: var(--t-r-xs); background: var(--t-bg-subtle); color: var(--t-text-secondary); font-size: 12px; font-weight: 600; flex-shrink: 0; }
.palette-item-title { font-size: var(--t-fs-meta); font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.palette-item-sub { font-size: var(--t-fs-caption); color: var(--t-text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.palette-kbd { display: inline-flex; align-items: center; justify-content: center; min-width: 22px; height: 20px; padding: 0 6px; border-radius: var(--t-r-xs); border: 1px solid var(--t-border-control); background: var(--t-bg-canvas); color: var(--t-text-secondary); font-size: 12px; flex-shrink: 0; }
.palette-empty { padding: 28px 14px; text-align: center; font-size: var(--t-fs-meta); color: var(--t-text-muted); }
.shortcuts-dialog { width: min(640px, 100%); max-height: 82vh; overflow-y: auto; border-radius: 16px; background: var(--t-bg-surface); border: 1px solid var(--t-border-control); box-shadow: var(--t-shadow-overlay); padding: 16px 18px 20px; }
.shortcuts-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
.shortcuts-head h2 { margin: 0; font-size: var(--t-fs-section); font-weight: 600; }
.shortcuts-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 14px; }
.shortcuts-section { display: flex; flex-direction: column; gap: 6px; }
.shortcuts-section-title { font-size: var(--t-fs-caption); font-weight: 600; color: var(--t-text-muted); margin-bottom: 2px; }
.shortcuts-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: var(--t-fs-caption); color: var(--t-text-secondary); padding: 3px 0; }
.kbd-hint { font-size: 12px; color: var(--t-text-muted); }

/* Capsule secondary folding (desktop inline, mobile popover) */
.capsule-secondary { display: contents; }
.capsule-more-btn { display: none; }
.capsule-pos { font: 600 12px/1 var(--t-font-sans); padding: 0 6px; color: var(--t-text-primary); max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

body[data-view="demo"], body[data-view="spatial"][data-spatial-immersive="true"] { display: block !important; overflow: hidden; }
body[data-view="demo"] .topbar, body[data-view="demo"] .sidebar, body[data-view="demo"] .mobile-bar, body[data-view="demo"] .comments-drawer,
body[data-view="spatial"][data-spatial-immersive="true"] .topbar, body[data-view="spatial"][data-spatial-immersive="true"] .sidebar, body[data-view="spatial"][data-spatial-immersive="true"] .mobile-bar, body[data-view="spatial"][data-spatial-immersive="true"] .comments-drawer { display: none !important; }
body[data-view="demo"] .main, body[data-view="spatial"][data-spatial-immersive="true"] .main { position: fixed; inset: 0; width: 100%; height: 100%; overflow: hidden; background: var(--t-bg-canvas); }
#view-demo, #view-spatial { position: relative; width: 100%; height: 100%; overflow: hidden; }
.spatial-stage { position: relative; width: 100%; height: 100%; overflow: hidden; background-color: var(--t-bg-canvas); background-image: radial-gradient(color-mix(in srgb, var(--t-text-muted) 22%, transparent) 1px, transparent 1px); background-size: 24px 24px; cursor: grab; touch-action: none; }
.spatial-stage.is-dragging { cursor: grabbing; }
.spatial-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.spatial-world.is-dragging iframe { pointer-events: none; }
.spatial-edges { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: visible; pointer-events: none; z-index: 0; }
.spatial-edge, .dc-edge { pointer-events: auto; cursor: pointer; }
.spatial-edge-draw, .dc-edge-draw { animation: sp-edge-flow 460ms cubic-bezier(0.2, 0, 0, 1) forwards; }
@keyframes sp-edge-flow { from { stroke-dashoffset: var(--dc-edge-len, var(--sp-edge-len, 300)); } to { stroke-dashoffset: 0; } }
.spatial-node { position: absolute; border-radius: 12px; background: #fff; border: 1px solid var(--t-border-subtle); box-shadow: 0 10px 28px rgba(15, 23, 42, 0.1); transition: opacity 280ms cubic-bezier(0.2, 0, 0, 1), filter 280ms cubic-bezier(0.2, 0, 0, 1); }
.spatial-node.is-hidden { opacity: 0.14; filter: grayscale(65%); pointer-events: none; }
.spatial-node.is-active { outline: 3px solid var(--t-accent); outline-offset: 6px; }
.spatial-node-label { position: absolute; left: 0; bottom: calc(100% + 10px); transform-origin: left bottom; font: 600 13px/1.2 var(--t-font-sans); color: var(--t-text-primary); white-space: nowrap; display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: var(--t-bg-surface); border: 1px solid var(--t-border-subtle); box-shadow: 0 2px 8px rgba(15, 23, 42, 0.08); cursor: pointer; }
.spatial-node iframe, .spatial-node img.spatial-node-img { width: 100%; height: 100%; border: 0; display: block; border-radius: 11px; background: #fff; }
.spatial-node img.spatial-node-img { object-fit: contain; }
.spatial-bar-wrap { position: fixed; bottom: 14px; left: 0; right: 0; display: flex; justify-content: center; pointer-events: none; z-index: 62; padding: 0 12px; }
.ink-overlay { position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 55; touch-action: none; }
.ink-dot { width: 15px; height: 15px; border-radius: 999px; border: 2px solid transparent; padding: 0; cursor: pointer; }
.ink-dot.active { border-color: var(--t-text-primary); transform: scale(1.15); }
@media (prefers-reduced-motion: reduce) {
  .spatial-edge-draw, .dc-edge-draw { animation: none; stroke-dashoffset: 0; }
  .spatial-node { transition: none; }
}
.demo-stage { width: 100%; height: 100%; display: flex; align-items: stretch; justify-content: center; }
.demo-stage.is-phone { align-items: center; padding: 16px; background: var(--t-bg-canvas); }
.demo-frame-wrap { width: 100%; height: 100%; background: #fff; overflow: hidden; }
.demo-stage.is-phone .demo-frame-wrap { width: 390px; max-width: 100%; height: min(844px, 100%); border-radius: 24px; border: 1px solid var(--t-border-subtle); box-shadow: 0 20px 52px rgba(15, 23, 42, 0.24); }
#demo-frame { width: 100%; height: 100%; border: 0; display: block; background: #fff; }
#demo-image { width: 100%; height: 100%; object-fit: contain; display: block; background: #fff; }
.demo-capsule-wrap { position: fixed; bottom: 14px; left: 0; right: 0; display: flex; justify-content: center; pointer-events: none; z-index: 60; padding: 0 12px; }
.demo-capsule { pointer-events: auto; display: inline-flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 4px; padding: 5px 8px; border-radius: 14px; border: 1px solid var(--t-border-control); background: var(--t-bg-surface); box-shadow: var(--t-shadow-overlay); }
.demo-capsule[hidden] { display: none; }
.demo-btn { display: inline-flex; align-items: center; gap: 4px; height: 28px; padding: 0 8px; border-radius: 7px; border: 1px solid transparent; background: transparent; color: var(--t-text-primary); font: 500 12px/1 var(--t-font-sans); cursor: pointer; }
.demo-btn:hover { background: var(--t-bg-subtle); }
.demo-btn.active { border-color: var(--t-accent); background: var(--t-accent-soft); color: var(--t-accent); font-weight: 600; }
.demo-btn:disabled { opacity: 0.38; cursor: default; }
.demo-sep { width: 1px; height: 16px; background: var(--t-border-subtle); margin: 0 2px; }
.demo-select { height: 28px; max-width: 160px; border-radius: 7px; border: 1px solid var(--t-border-subtle); background: var(--t-bg-canvas); color: var(--t-text-primary); font: 600 12px/1 var(--t-font-sans); padding: 0 6px; }

@media (max-width: 899px), (pointer: coarse) {
  .spatial-node iframe { pointer-events: none; }
  .spatial-node.is-interactive iframe { pointer-events: auto; }
}

@media (max-width: 899px) {
  :root { --topbar-h: calc(50px + env(safe-area-inset-top, 0px)); }
  html.kw-embed { --topbar-h: 46px; }
  body { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
  .topbar {
    height: var(--topbar-h); min-height: 50px;
    padding: env(safe-area-inset-top, 0px) 10px 0;
    gap: 8px; flex-wrap: nowrap; flex-shrink: 0;
    overflow: hidden;
  }
  .top-left { flex: 1 1 auto; min-width: 0; gap: 6px; }
  .top-right { flex: 0 0 auto; gap: 6px; flex-wrap: nowrap; }
  .title-wrap { flex: 1 1 auto; min-width: 0; max-width: none; gap: 6px; }
  .title-wrap .badge { display: none; }
  .topbar .btn-sec { min-height: 38px; height: 38px; padding: 0 10px; font-size: var(--t-fs-caption); }
  .topbar .icon-btn { min-width: 38px; width: 38px; min-height: 38px; height: 38px; }
  html.kw-embed .topbar { min-height: 46px; padding: 0 10px; flex-wrap: nowrap; }
  html.kw-embed .top-left { flex: 1 1 auto; min-width: 0; }
  html.kw-embed .top-right { flex: 0 0 auto; }
  .sidebar { display: none !important; }
  .main { flex: 1; min-height: 0; height: auto; }
  .hide-mobile { display: none !important; }
  .overview-wrap, .report-wrap { padding: 14px 12px 124px; }
  .deck-wrap { padding: 10px 10px 124px; gap: 10px; }
  .deck-hero { padding: 12px; flex-direction: column; align-items: stretch; gap: 8px; }
  .deck-hero .btn-sec { align-self: flex-start; }
  .deck-card-sub { display: none; }
  .canvas-scroll { padding: 10px 10px 168px; }
  .board-bar { display: none; }
  .mobile-board-tools {
    display: inline-flex; align-items: center; gap: 3px; position: fixed; right: 14px;
    bottom: calc(114px + max(6px, env(safe-area-inset-bottom, 0px)));
    padding: 4px 6px; border-radius: 9999px; z-index: 28;
    background: var(--t-glass-bg); -webkit-backdrop-filter: saturate(180%) blur(20px); backdrop-filter: saturate(180%) blur(20px);
    border: 1px solid var(--t-glass-border); box-shadow: var(--t-glass-shadow);
  }
  body:not([data-view="board"]) .mobile-board-tools { display: none !important; }
  .mobile-bar {
    display: flex; flex-direction: column; position: fixed; left: 10px; right: 10px;
    bottom: max(10px, calc(env(safe-area-inset-bottom, 0px) - 2px));
    padding: 6px 8px; align-items: stretch; gap: 4px; border-radius: 18px;
    background: var(--t-glass-bg);
    -webkit-backdrop-filter: saturate(200%) blur(24px); backdrop-filter: saturate(200%) blur(24px);
    border: 1px solid var(--t-glass-border);
    box-shadow: var(--t-glass-shadow);
    z-index: 30;
  }
  .mobile-bar-pager { display: flex; width: 100%; align-items: center; justify-content: space-between; gap: 6px; }
  .mobile-bar-nav { display: flex; width: 100%; align-items: center; gap: 2px; padding: 2px; border-radius: 9999px; background: var(--t-bg-subtle); }
  .mobile-bar button { display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-height: 38px; padding: 0 12px; border: 0; border-radius: 9999px; background: transparent; font-size: var(--t-fs-meta); font-weight: 600; color: var(--t-text-primary); white-space: nowrap; }
  .mobile-bar button:active:not(:disabled) { background: var(--t-bg-subtle); color: var(--t-text-primary); }
  .mobile-bar button:disabled { opacity: 0.35; cursor: not-allowed; }
  .mobile-bar-nav .m-mode-btn { flex: 1; min-width: 0; min-height: 38px; padding: 0 6px; border-radius: 9999px; font-size: var(--t-fs-caption); font-weight: 500; color: var(--t-text-secondary); }
  .mobile-bar-nav .m-mode-btn.active { background: var(--t-bg-surface); color: var(--t-text-primary); font-weight: 600; box-shadow: var(--t-shadow-sm); }
  #m-dir { min-height: 38px; padding: 0 14px; border-radius: var(--t-r-pill); background: var(--t-bg-subtle); color: var(--t-text-primary); font-weight: 600; }
  body[data-view="spatial"] .mobile-bar { padding: 4px 6px; border-radius: 9999px; }
  body[data-view="spatial"] .mobile-bar-pager { display: none; }
  body[data-view="spatial"]:not([data-spatial-immersive="true"]) .spatial-bar-wrap { bottom: calc(64px + max(10px, env(safe-area-inset-bottom, 0px))); }
  .mobile-drawer { display: block; position: fixed; left: 0; right: 0; bottom: calc(110px + max(4px, calc(env(safe-area-inset-bottom, 0px) * 0.45))); max-height: 62vh; overflow-y: auto; overscroll-behavior: contain; background: var(--t-bg-surface); border-top: 1px solid var(--t-border-subtle); border-radius: 14px 14px 0 0; box-shadow: var(--t-shadow-overlay); z-index: 35; padding: 8px 10px 14px; }
  .mobile-drawer[hidden] { display: none; }
  .mobile-drawer-head { display: flex; align-items: center; justify-content: space-between; padding: 6px 8px 8px; font-size: var(--t-fs-meta); font-weight: 600; }
  .comments-drawer { top: var(--topbar-h); width: 100%; border-left: 0; }
  .deck-top-btn { right: 12px; bottom: calc(114px + max(4px, calc(env(safe-area-inset-bottom, 0px) * 0.45))); }

  /* Single-row liquid-glass capsules for spatial & demo on mobile */
  .spatial-bar-wrap, .demo-capsule-wrap { bottom: max(10px, env(safe-area-inset-bottom, 0px)); padding: 0 10px; }
  .demo-capsule {
    position: relative; flex-wrap: nowrap; max-width: calc(100vw - 20px);
    padding: 4px 6px; gap: 3px; border-radius: 9999px;
    background: var(--t-glass-bg); -webkit-backdrop-filter: saturate(190%) blur(22px); backdrop-filter: saturate(190%) blur(22px);
    border: 1px solid var(--t-glass-border); box-shadow: var(--t-glass-shadow);
  }
  .demo-capsule .demo-btn { height: 30px; padding: 0 8px; border-radius: 9999px; white-space: nowrap; flex-shrink: 0; }
  .demo-capsule .demo-select { max-width: 118px; height: 30px; border-radius: 9999px; }
  .capsule-pos { max-width: 124px; }
  .capsule-more-btn { display: inline-flex; font-weight: 700; min-width: 30px; justify-content: center; }
  .capsule-secondary { display: none; }
  .capsule-secondary.is-open {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 4px;
    position: absolute; bottom: calc(100% + 8px); right: 0;
    width: min(320px, calc(100vw - 24px)); padding: 8px; border-radius: 16px;
    background: var(--t-bg-surface); border: 1px solid var(--t-border-control); box-shadow: var(--t-shadow-overlay);
    z-index: 65;
  }
  .capsule-secondary .demo-sep { display: none; }
}
`;
