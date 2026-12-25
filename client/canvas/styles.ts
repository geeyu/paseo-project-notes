import type { PluginHostProps } from "@getpaseo/plugin/client";
import { COMMENT_CURSOR } from "./cursors";

export type ThemeColors = PluginHostProps["theme"]["colors"];
/** Host text sizes; the canvas only needs the three it paints with. */
export type PluginFontSizes = { sm: number; base: number; lg: number };

/** Text sizes used when the host does not supply its own, e.g. a host older than the theme sizes. */
const DEFAULT_FONT_SIZES: Pick<PluginFontSizes, "sm" | "base" | "lg"> = { sm: 12, base: 13, lg: 16 };

/** Theme colors and text sizes as CSS variables on the canvas root, so a theme switch restyles without a rebuild. */
export function applyTheme(root: HTMLElement, colors: ThemeColors, fontSizes?: PluginFontSizes): void {
  const sizes = fontSizes ?? DEFAULT_FONT_SIZES;
  const vars: Record<string, string> = {
    "--dc-font-sm": `${sizes.sm}px`,
    "--dc-font-base": `${sizes.base}px`,
    "--dc-font-lg": `${sizes.lg}px`,
    "--dc-bg": colors.surface0,
    "--dc-surface": colors.surface1,
    "--dc-surface2": colors.surface2,
    "--dc-border": colors.border,
    "--dc-fg": colors.foreground,
    "--dc-muted": colors.foregroundMuted,
    "--dc-accent": colors.accent,
    "--dc-accent-fg": colors.accentForeground,
    "--dc-success": colors.statusSuccess,
    "--dc-warning": colors.statusWarning,
    "--dc-danger": colors.statusDanger,
  };
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
}

export const CANVAS_CSS = `
.dc-root { position: absolute; inset: 0; display: flex; flex-direction: column; background: var(--dc-bg); color: var(--dc-fg);
  font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: var(--dc-font-base, 13px); line-height: 1.45;
  overflow: hidden; outline: none; }
.dc-root * { box-sizing: border-box; }
.dc-root button { font: inherit; color: inherit; }
.dc-toolbar { display: flex; align-items: center; gap: 4px; padding: 6px 10px; border-bottom: 1px solid var(--dc-border);
  background: var(--dc-surface); flex: none; min-height: 44px; flex-wrap: wrap; }
.dc-toolbar[hidden] { display: none; }
.dc-sep { width: 1px; align-self: stretch; margin: 6px 6px; background: var(--dc-border); }
.dc-spacer { flex: 1; }
.dc-btn { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; border-radius: 8px;
  border: 1px solid transparent; background: transparent; cursor: pointer; white-space: nowrap; transition: background .12s, color .12s; }
.dc-btn:hover:not(:disabled) { background: color-mix(in srgb, var(--dc-fg) 6%, transparent); }
.dc-btn:focus-visible { outline: 2px solid var(--dc-accent); outline-offset: 1px; }
.dc-btn:disabled { opacity: .5; cursor: default; }
.dc-btn.dc-on { background: color-mix(in srgb, var(--dc-accent) 14%, transparent); border-color: transparent;
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dc-accent) 32%, transparent); }
.dc-btn.dc-primary { background: var(--dc-accent); color: var(--dc-accent-fg); }
.dc-btn.dc-primary:hover:not(:disabled) { background: var(--dc-accent); filter: brightness(1.08); }
.dc-btn.dc-icon { width: 28px; padding: 0; justify-content: center; }
.dc-mode-seg { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: 9px;
  border: 1px solid var(--dc-border); background: var(--dc-bg); }
.dc-mode-btn { height: 24px; padding: 0 8px; gap: 5px; font-size: var(--dc-font-sm, 12px); font-weight: 500; border-radius: 6px; color: var(--dc-muted); }
.dc-mode-btn.dc-on { color: var(--dc-fg); font-weight: 600; background: var(--dc-surface); box-shadow: 0 1px 2px color-mix(in srgb, var(--dc-fg) 10%, transparent); }
.dc-gesture-hint { font-size: 11.5px; color: var(--dc-muted); opacity: 0.78; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 280px; margin-right: 4px; }
@media (max-width: 980px) { .dc-gesture-hint { display: none; } }
.dc-btn[data-tip] { position: relative; }
.dc-btn[data-tip]::after { content: attr(data-tip); position: absolute; top: calc(100% + 6px); left: 50%; transform: translateX(-50%);
  padding: 4px 8px; border-radius: 8px; background: var(--dc-fg); color: var(--dc-bg); font-size: var(--dc-font-sm, 12px); font-weight: 500; line-height: 16px;
  white-space: nowrap; pointer-events: none; opacity: 0; transition: opacity 0.08s; z-index: 40;
  box-shadow: 0 4px 12px color-mix(in srgb, var(--dc-fg) 18%, transparent); }
.dc-btn[data-tip][data-key]::after { content: attr(data-tip) "\\00a0\\00a0\\00a0" attr(data-key); }
.dc-btn[data-tip]:hover::after, .dc-btn[data-tip]:focus-visible::after { opacity: 1; transition-delay: 0.4s; }
.dc-popover .dc-btn[data-tip]::after { left: auto; right: 0; transform: none; }
.dc-btn svg { width: 15px; height: 15px; flex: none; }
.dc-picker { display: inline-flex; align-items: center; gap: 6px; height: 28px; max-width: 280px; padding: 0 8px 0 10px; border-radius: 8px;
  border: 1px solid var(--dc-border); background: var(--dc-bg); color: var(--dc-fg); font: inherit; cursor: pointer; transition: background .12s; }
.dc-picker:hover { background: color-mix(in srgb, var(--dc-fg) 5%, transparent); }
.dc-picker.dc-on { background: var(--dc-surface2); border-color: color-mix(in srgb, var(--dc-accent) 40%, var(--dc-border)); }
.dc-picker[hidden] { display: none; }
.dc-picker-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.dc-picker svg { width: 14px; height: 14px; flex: none; color: var(--dc-muted); }
.dc-menu { position: absolute; z-index: 25; min-width: 260px; max-width: 380px; max-height: 60%; overflow: auto; padding: 4px; border-radius: 8px;
  background: var(--dc-surface); border: 1px solid var(--dc-border);
  box-shadow: 0 12px 32px color-mix(in srgb, var(--dc-fg) 16%, transparent); }
/* One grid for every row: 4px menu padding, 8px row inset, a 16px icon column, 8px gap, then the name. */
.dc-menu-item { position: relative; display: flex; align-items: center; height: 32px; border-radius: 6px; }
.dc-menu-item:hover, .dc-menu-item:focus-within { background: color-mix(in srgb, var(--dc-fg) 5%, transparent); }
.dc-menu-pick { flex: 1; min-width: 0; height: 32px; display: flex; align-items: center; gap: 8px; padding: 0 8px; border: 0; border-radius: 6px;
  background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; outline: none; }
.dc-menu-pick:focus-visible { box-shadow: inset 0 0 0 1.5px var(--dc-accent); }
.dc-menu-icon { width: 16px; height: 16px; flex: none; display: grid; place-items: center; color: var(--dc-muted); }
.dc-current .dc-menu-icon { color: var(--dc-accent); }
.dc-menu-icon svg { width: 16px; height: 16px; display: block; }
.dc-menu-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-current .dc-menu-title { font-weight: 600; }
.dc-btn.dc-act-danger:hover:not(:disabled) { color: var(--dc-danger); }
.dc-btn.dc-mini { height: 24px; padding: 0 8px; font-size: var(--dc-font-sm, 12px); color: var(--dc-muted); }
.dc-btn.dc-mini:hover:not(:disabled) { background: color-mix(in srgb, var(--dc-fg) 8%, transparent); color: var(--dc-fg); }
.dc-btn.dc-mini-danger { background: var(--dc-danger); color: var(--dc-accent-fg); font-weight: 600; }
.dc-btn.dc-mini-danger:hover:not(:disabled) { background: var(--dc-danger); color: var(--dc-accent-fg); filter: brightness(1.08); }
.dc-menu-sep { height: 1px; margin: 4px 8px; background: var(--dc-border); }
.dc-menu-new { color: var(--dc-fg); }
/* Delivery: handoff and publishing side by side, with the design's own actions below. */
.dc-deliver { position: absolute; z-index: 27; width: min(420px, calc(100% - 16px)); max-height: calc(100% - 16px); overflow: auto;
  border-radius: 12px; background: var(--dc-surface); border: 1px solid var(--dc-border);
  box-shadow: 0 16px 40px color-mix(in srgb, var(--dc-fg) 20%, transparent); outline: none; }
.dc-deliver:focus-visible { outline: 2px solid var(--dc-accent); outline-offset: 1px; }
.dc-deliver-head { display: flex; align-items: center; gap: 8px; padding: 10px 10px 10px 14px; border-bottom: 1px solid var(--dc-border); }
.dc-deliver-title { font-size: 14px; font-weight: 600; }
.dc-deliver-status { display: inline-flex; align-items: center; height: 20px; padding: 0 8px; border-radius: 999px; white-space: nowrap;
  border: 1px solid var(--dc-border); background: var(--dc-bg); color: var(--dc-muted); font-size: 11px; font-weight: 600; }
.dc-deliver-status.dc-published { color: var(--dc-success); border-color: color-mix(in srgb, var(--dc-success) 45%, var(--dc-border));
  background: color-mix(in srgb, var(--dc-success) 12%, var(--dc-surface)); }
.dc-deliver-status.dc-publishing { color: var(--dc-accent); border-color: color-mix(in srgb, var(--dc-accent) 45%, var(--dc-border));
  background: color-mix(in srgb, var(--dc-accent) 10%, var(--dc-surface)); }
.dc-deliver-status.dc-publishing::before { content: ""; width: 9px; height: 9px; margin-right: 5px; flex: none; border-radius: 50%;
  border: 1.5px solid currentColor; border-top-color: transparent; animation: dc-spin .8s linear infinite; }
@keyframes dc-spin { to { transform: rotate(360deg); } }
.dc-deliver-drafts { padding: 7px 14px; font-size: var(--dc-font-sm, 12px); color: var(--dc-warning);
  background: color-mix(in srgb, var(--dc-warning) 10%, var(--dc-surface)); border-bottom: 1px solid var(--dc-border); }
.dc-deliver-body { display: flex; flex-direction: column; gap: 12px; padding: 12px 14px 14px; }
.dc-deliver-block { display: flex; flex-direction: column; align-items: stretch; padding: 12px; border-radius: 10px;
  border: 1px solid var(--dc-border); background: var(--dc-bg); }
.dc-deliver-handoff { border-color: color-mix(in srgb, var(--dc-accent) 32%, var(--dc-border)); }
.dc-deliver-block-title { margin-bottom: 4px; font-size: 13px; font-weight: 600; }
.dc-deliver-desc { margin: 0 0 10px; color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); line-height: 1.5; }
.dc-deliver-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.dc-deliver-actions .dc-btn { height: 30px; padding: 0 12px; justify-content: center; }
.dc-deliver-actions .dc-btn.dc-deliver-publish { border-color: var(--dc-border); background: var(--dc-surface); }
.dc-deliver-actions .dc-btn.dc-deliver-publish:hover:not(:disabled) { background: color-mix(in srgb, var(--dc-fg) 6%, transparent); }
.dc-deliver-link { display: flex; align-items: center; gap: 8px; margin-top: 10px; padding: 8px 10px; border-radius: 8px;
  border: 1px solid var(--dc-border); background: var(--dc-surface); color: var(--dc-accent); text-decoration: none;
  font-size: var(--dc-font-sm, 12px); }
.dc-deliver-link:hover { text-decoration: underline; }
.dc-deliver-link:focus-visible { outline: 2px solid var(--dc-accent); outline-offset: 1px; }
.dc-deliver-link-icon { flex: none; width: 14px; height: 14px; display: grid; place-items: center; }
.dc-deliver-link-icon svg { width: 14px; height: 14px; display: block; }
.dc-deliver-link-url { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.dc-deliver-links { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; }
.dc-deliver-pill-link { display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 9px; border-radius: 999px;
  border: 1px solid var(--dc-border); background: var(--dc-surface); color: var(--dc-fg); font: inherit;
  font-size: var(--dc-font-sm, 12px); text-decoration: none; cursor: pointer; white-space: nowrap; }
.dc-deliver-pill-link:hover { background: color-mix(in srgb, var(--dc-fg) 6%, transparent); }
.dc-deliver-pill-link:focus-visible { outline: 2px solid var(--dc-accent); outline-offset: 1px; }
.dc-deliver-pill-link svg { width: 13px; height: 13px; flex: none; }
.dc-deliver-pill-icon { flex: none; width: 13px; height: 13px; display: grid; place-items: center; }
.dc-deliver-pill-icon svg { display: block; }
.dc-deliver-error { margin-top: 8px; padding: 8px 10px; border-radius: 8px; font-size: var(--dc-font-sm, 12px);
  color: var(--dc-danger); background: color-mix(in srgb, var(--dc-danger) 10%, var(--dc-surface));
  border: 1px solid color-mix(in srgb, var(--dc-danger) 35%, transparent); overflow-wrap: anywhere; }
.dc-deliver-secondary { display: flex; flex-direction: column; gap: 6px; padding-top: 10px; border-top: 1px solid var(--dc-border); }
.dc-deliver-secondary-head { font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--dc-muted); }
.dc-deliver-tools { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.dc-deliver-tools .dc-btn.dc-deliver-tool { justify-content: flex-start; height: 30px; padding: 0 8px; border-color: var(--dc-border);
  background: var(--dc-surface); font-size: var(--dc-font-sm, 12px); }
.dc-deliver-tools .dc-btn.dc-deliver-tool svg { width: 14px; height: 14px; }
.dc-btn.dc-deliver-tool-danger { color: var(--dc-danger); }
.dc-deliver-rename { display: flex; align-items: center; gap: 6px; }
.dc-deliver-field { flex: 1; min-width: 0; height: 30px; padding: 0 8px; border: 1px solid var(--dc-accent); border-radius: 6px;
  background: var(--dc-bg); color: var(--dc-fg); font: inherit; font-weight: 600; outline: none;
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dc-accent) 18%, transparent); }
.dc-deliver-field:focus-visible { outline: 2px solid var(--dc-accent); outline-offset: 1px; }
.dc-deliver-confirm { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-radius: 8px;
  background: color-mix(in srgb, var(--dc-danger) 10%, var(--dc-surface)); border: 1px solid color-mix(in srgb, var(--dc-danger) 35%, transparent); }
.dc-deliver-confirm-icon { flex: none; width: 16px; height: 16px; display: grid; place-items: center; color: var(--dc-danger); }
.dc-deliver-confirm-icon svg { width: 16px; height: 16px; display: block; }
.dc-deliver-confirm-text { flex: 1; min-width: 0; font-size: var(--dc-font-sm, 12px); color: var(--dc-danger); overflow-wrap: anywhere; }
.dc-spinner { width: 12px; height: 12px; flex: none; border-radius: 50%; border: 1.5px solid currentColor;
  border-top-color: transparent; animation: dc-spin .8s linear infinite; }
@media (prefers-reduced-motion: reduce) {
  .dc-spinner, .dc-deliver-status.dc-publishing::before { animation: none; }
}
.dc-board-label .dc-count { display: inline-grid; place-items: center; min-width: 17px; height: 17px; padding: 0 5px; border-radius: 9px;
  background: var(--dc-accent); color: var(--dc-accent-fg); font-size: 10.5px; font-weight: 700; line-height: 1; opacity: 0; transform: scale(.6); transition: opacity .14s, transform .14s; }
.dc-board-label .dc-count.dc-on { opacity: 1; transform: none; }
.dc-select { height: 28px; max-width: 260px; padding: 0 8px; border-radius: 8px; border: 1px solid var(--dc-border);
  background: var(--dc-bg); color: var(--dc-fg); font: inherit; }
.dc-zoom { min-width: 48px; text-align: center; font-variant-numeric: tabular-nums; color: var(--dc-muted); }
.dc-status { display: inline-flex; align-items: center; gap: 6px; color: var(--dc-muted); white-space: nowrap; }
.dc-dot { width: 8px; height: 8px; border-radius: 4px; background: var(--dc-accent); animation: dc-pulse 1.2s ease-in-out infinite; }
@keyframes dc-pulse { 50% { opacity: .3; } }
.dc-body { position: relative; flex: 1; display: flex; min-height: 0; }
.dc-viewport { position: relative; flex: 1; overflow: hidden; cursor: default; touch-action: none;
  background-color: var(--dc-bg);
  background-image: radial-gradient(circle, color-mix(in srgb, var(--dc-muted) 28%, transparent) 1px, transparent 1px);
  background-size: 20px 20px; }
.dc-root[data-mode="comment"] .dc-viewport { cursor: ${COMMENT_CURSOR}; }
.dc-viewport.dc-grab { cursor: grab; }
.dc-viewport.dc-grabbing { cursor: grabbing; }
.dc-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.dc-world.dc-panning iframe { pointer-events: none; }
.dc-board { position: absolute; }
.dc-board-label { position: absolute; left: 0; bottom: 100%; white-space: nowrap; color: var(--dc-muted);
  transform-origin: 0 100%; padding-bottom: 6px; display: flex; gap: 8px; align-items: baseline; cursor: pointer; }
.dc-board-label b { color: var(--dc-fg); font-weight: 600; }
.dc-board-note { color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); }
.dc-board-compare-toggle { align-self: center; display: inline-flex; align-items: center; gap: 4px; height: 18px; padding: 0 6px;
  border-radius: 6px; border: 1px solid var(--dc-border); background: var(--dc-surface); color: var(--dc-muted);
  font-size: 11px; line-height: 1; cursor: pointer; transition: background .12s, color .12s, border-color .12s; }
.dc-board-compare-toggle:hover { color: var(--dc-fg); border-color: color-mix(in srgb, var(--dc-fg) 24%, var(--dc-border)); }
.dc-board-compare-toggle.dc-on { color: var(--dc-fg); border-color: transparent;
  background: color-mix(in srgb, var(--dc-accent) 16%, var(--dc-surface)); }
.dc-board-compare-toggle svg { width: 11px; height: 11px; }
.dc-board-compare-layer { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain;
  pointer-events: none; user-select: none; }
.dc-board-frame { display: block; border: 0; background: #fff;
  box-shadow: 0 1px 2px color-mix(in srgb, var(--dc-fg) 10%, transparent), 0 8px 24px color-mix(in srgb, var(--dc-fg) 8%, transparent);
  border-radius: 2px; }
.dc-board-image { display: block; object-fit: contain; background: #fff; user-select: none;
  box-shadow: 0 1px 2px color-mix(in srgb, var(--dc-fg) 10%, transparent), 0 8px 24px color-mix(in srgb, var(--dc-fg) 8%, transparent);
  border-radius: 2px; }
.dc-root[data-mode="move"] .dc-board-label { cursor: move; }
.dc-root[data-mode="hand"] .dc-board-label { cursor: grab; }
.dc-board.dc-focus .dc-board-frame, .dc-board.dc-focus .dc-board-image { outline: 2px solid var(--dc-accent); outline-offset: 2px; }
.dc-root.dc-grayscale .dc-board-frame, .dc-root.dc-grayscale .dc-board-image { filter: grayscale(100%); }
.dc-board-error { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px;
  padding: 24px; text-align: center; background: var(--dc-surface); border: 1px dashed var(--dc-border); }
.dc-board-error-title { color: var(--dc-danger); font-size: var(--dc-font-base, 13px); font-weight: 600; }
.dc-board-error-detail { color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); overflow-wrap: anywhere; }
.dc-banner { margin: 8px; padding: 8px 12px; border-radius: 8px; background: color-mix(in srgb, var(--dc-danger) 12%, var(--dc-surface));
  color: var(--dc-fg); border: 1px solid color-mix(in srgb, var(--dc-danger) 40%, transparent); position: absolute; left: 0; right: 0; top: 0; z-index: 3;
  font-size: var(--dc-font-sm, 12px); box-shadow: 0 4px 12px color-mix(in srgb, var(--dc-fg) 10%, transparent); }
.dc-banner.dc-warn { background: color-mix(in srgb, var(--dc-warning) 12%, var(--dc-surface));
  border-color: color-mix(in srgb, var(--dc-warning) 40%, transparent); }
.dc-empty { position: absolute; inset: 0; display: grid; place-items: center; padding: 24px; z-index: 2; }
.dc-card { width: min(520px, 100%); padding: 24px; border-radius: 8px; background: var(--dc-surface); border: 1px solid var(--dc-border);
  box-shadow: 0 12px 32px color-mix(in srgb, var(--dc-fg) 16%, transparent); }
.dc-card h2 { margin: 0 0 8px; font-size: var(--dc-font-lg, 16px); }
.dc-card p { margin: 0 0 16px; color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); }
.dc-textarea { width: 100%; min-height: 96px; resize: vertical; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--dc-border);
  background: var(--dc-bg); color: var(--dc-fg); font: inherit; outline: none; }
.dc-textarea:focus { border-color: var(--dc-accent); }
.dc-row { display: flex; gap: 8px; justify-content: flex-end; align-items: center; margin-top: 10px; }
.dc-hint { color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); margin-right: auto; }
.dc-modal { position: absolute; inset: 0; z-index: 20; display: grid; place-items: center; background: rgba(0,0,0,.35); padding: 24px; }
.dc-popover { position: absolute; z-index: 10; width: 320px; padding: 12px; border-radius: 8px; background: var(--dc-surface);
  border: 1px solid var(--dc-border); box-shadow: 0 10px 28px color-mix(in srgb, var(--dc-fg) 18%, transparent); }
.dc-popover .dc-textarea { min-height: 72px; }
.dc-popover-head { display: flex; gap: 6px; align-items: center; margin-bottom: 8px; color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); min-width: 0; }
.dc-popover-head b { color: var(--dc-fg); flex: none; }
.dc-popover-target { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-popover-size { flex: none; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; opacity: 0.75; }
.dc-popover-step { flex: none; display: inline-flex; gap: 2px; align-items: center; }
.dc-step-btn { width: 20px; height: 20px; padding: 0; border-radius: 4px; border: 1px solid var(--dc-border);
  background: var(--dc-bg); color: var(--dc-fg); font-size: 11px; line-height: 18px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.dc-step-btn:hover:not(:disabled) { border-color: var(--dc-accent); color: var(--dc-accent); }
.dc-step-btn:disabled { opacity: 0.35; cursor: default; }
.dc-popover-body { white-space: pre-wrap; margin: 4px 0 8px; }
.dc-popover-anchor { display: inline-block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  padding: 2px 7px; margin: 0 0 6px; border-radius: 5px; background: var(--dc-bg); border: 1px solid var(--dc-border);
  color: var(--dc-muted); font-size: 11.5px; }
.dc-resolution { margin: 0 0 8px; padding: 8px; border-radius: 8px; background: color-mix(in srgb, var(--dc-success) 12%, var(--dc-bg));
  font-size: var(--dc-font-sm, 12px); }
.dc-side { width: 320px; flex: none; border-left: 1px solid var(--dc-border); background: var(--dc-surface); display: flex; flex-direction: column; min-height: 0; }
.dc-side[hidden] { display: none; }
.dc-side-head { display: flex; align-items: center; gap: 4px; height: 44px; padding: 0 8px; border-bottom: 1px solid var(--dc-border); }
.dc-side-head-title { font-size: 14px; font-weight: 600; white-space: nowrap; }
.dc-side-head .dc-check { white-space: nowrap; }
.dc-side-head .dc-icon { color: var(--dc-muted); }
.dc-side-head .dc-icon:hover { color: var(--dc-fg); }
.dc-badge { min-width: 18px; height: 18px; padding: 0 5px; border-radius: 9px; background: var(--dc-accent); color: var(--dc-accent-fg);
  font-size: 11px; font-weight: 600; line-height: 18px; text-align: center; }
.dc-badge[hidden] { display: none; }
.dc-stream { flex: 1; overflow: auto; min-height: 0; padding: 4px 8px 8px; }
.dc-stream[hidden] { display: none; }
.dc-stream-section + .dc-stream-section { border-top: 1px solid var(--dc-border); margin-top: 6px; }
.dc-stream-section[hidden] { display: none; }
.dc-tweaks { padding: 4px 12px; }
.dc-tweak-foot { padding: 4px 12px 8px; display: flex; flex-direction: column; gap: 6px; }
.dc-tweak-foot .dc-btn { justify-content: center; }
.dc-tweak-foot .dc-hint { margin-right: 0; }
.dc-update { margin: 4px 0 10px; padding: 8px 10px; border-radius: 8px;
  background: color-mix(in srgb, var(--dc-accent) 10%, var(--dc-surface));
  border: 1px solid color-mix(in srgb, var(--dc-accent) 30%, var(--dc-border)); font-size: var(--dc-font-sm, 12px); }
.dc-update-head { display: flex; align-items: center; gap: 6px; }
.dc-update-title { flex: 1; font-weight: 600; }
.dc-update-list { margin: 4px 0 0; padding-left: 16px; color: var(--dc-muted); display: grid; gap: 2px; }
.dc-update-item { overflow-wrap: anywhere; }
.dc-section-note { text-transform: none; letter-spacing: 0; font-weight: 400; }
.dc-item-actions { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.dc-tree { padding: 4px; }
.dc-tree-row { display: flex; align-items: center; gap: 4px; height: 26px; padding-right: 8px; border-radius: 6px; white-space: nowrap; cursor: default; }
.dc-tree-row:hover { background: color-mix(in srgb, var(--dc-fg) 5%, transparent); }
.dc-tree-row.dc-on { background: color-mix(in srgb, var(--dc-accent) 18%, transparent);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dc-accent) 32%, transparent); }
.dc-tree-board { font-weight: 600; }
.dc-tree-fold { flex: none; width: 16px; height: 16px; padding: 0; border: 0; background: transparent; color: var(--dc-muted);
  display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
.dc-tree-fold:disabled { cursor: default; }
.dc-tree-fold svg { width: 12px; height: 12px; transition: transform .1s; }
.dc-tree-fold.dc-folded svg { transform: rotate(-90deg); }
.dc-tree-name { overflow: hidden; text-overflow: ellipsis; }
.dc-tree-tag { color: var(--dc-muted); font-size: 11px; font-weight: 400; }
.dc-props { flex: none; max-height: 45%; overflow: auto; padding: 12px 14px; border-top: 1px solid var(--dc-border); }
.dc-props[hidden] { display: none; }
.dc-props-head { display: flex; align-items: baseline; gap: 6px; margin-bottom: 8px; font-weight: 600; }
.dc-props-grid { display: grid; grid-template-columns: 76px 1fr; gap: 8px; font-size: var(--dc-font-sm, 12px); }
.dc-props-label { color: var(--dc-muted); }
.dc-props-value { display: flex; align-items: center; gap: 6px; min-width: 0; overflow-wrap: anywhere; user-select: text;
  font-variant-numeric: tabular-nums; }
.dc-swatch { flex: none; width: 12px; height: 12px; border-radius: 3px; border: 1px solid var(--dc-border); }
.dc-tweak { position: relative; margin: 0 -8px; padding: 10px 8px; border-radius: 8px; transition: background .12s, box-shadow .12s; }
.dc-tweak + .dc-tweak::before { content: ""; position: absolute; left: 8px; right: 8px; top: 0; border-top: 1px solid var(--dc-border); }
.dc-tweak:hover { background: var(--dc-bg); box-shadow: 0 0 0 1px var(--dc-border); }
.dc-tweak.dc-linked { background: color-mix(in srgb, var(--dc-accent) 8%, var(--dc-bg));
  box-shadow: 0 0 0 1.5px var(--dc-accent); }
.dc-tweak:hover::before, .dc-tweak:hover + .dc-tweak::before, .dc-tweak.dc-linked::before, .dc-tweak.dc-linked + .dc-tweak::before { opacity: 0; }
.dc-tweak-uses { display: flex; align-items: center; gap: 6px; margin-top: 7px; font-size: var(--dc-font-sm, 12px); color: var(--dc-muted); }
.dc-tweak-uses:empty { display: none; }
.dc-tweak-uses::before { content: ""; width: 7px; height: 7px; flex: none; border-radius: 2px; border: 1.5px solid var(--dc-accent);
  background: color-mix(in srgb, var(--dc-accent) 12%, transparent); }
.dc-tweak-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; min-height: 18px; }
.dc-tweak-name { flex: 1; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-tweak.dc-changed .dc-tweak-name::after { content: ""; display: inline-block; width: 6px; height: 6px; margin-left: 6px;
  border-radius: 3px; background: var(--dc-accent); vertical-align: middle; }
.dc-tweak-value { color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); font-variant-numeric: tabular-nums; }
.dc-range { display: block; width: 100%; margin: 0; accent-color: var(--dc-accent); cursor: pointer; }
.dc-tweak-color { display: flex; gap: 8px; align-items: center; }
.dc-tweak-color input[type="color"] { width: 32px; height: 28px; padding: 2px; flex: none; border: 1px solid var(--dc-border);
  border-radius: 6px; background: var(--dc-bg); cursor: pointer; }
.dc-input { flex: 1; min-width: 0; height: 28px; padding: 0 8px; border-radius: 8px; border: 1px solid var(--dc-border);
  background: var(--dc-bg); color: var(--dc-fg); font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: var(--dc-font-sm, 12px); outline: none; }
.dc-input:focus { border-color: var(--dc-accent); }
.dc-tweak .dc-select { width: 100%; max-width: none; }
.dc-segments { display: flex; gap: 2px; padding: 2px; border-radius: 7px; border: 1px solid var(--dc-border); background: var(--dc-bg); }
.dc-segment { flex: 1; min-width: 0; height: 24px; padding: 0 6px; border: 0; border-radius: 5px; background: transparent;
  color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dc-segment:hover { color: var(--dc-fg); }
.dc-segment.dc-on { background: var(--dc-surface2); color: var(--dc-fg); box-shadow: 0 1px 2px color-mix(in srgb, var(--dc-fg) 12%, transparent); }
.dc-switch { position: relative; flex: none; width: 30px; height: 18px; cursor: pointer; }
.dc-switch input { position: absolute; inset: 0; margin: 0; opacity: 0; cursor: pointer; }
.dc-switch span { position: absolute; inset: 0; border-radius: 9px; background: var(--dc-border); transition: background .12s; pointer-events: none; }
.dc-switch span::after { content: ""; position: absolute; left: 2px; top: 2px; width: 14px; height: 14px; border-radius: 7px;
  background: var(--dc-bg); box-shadow: 0 1px 2px color-mix(in srgb, var(--dc-fg) 25%, transparent); transition: transform .12s; }
.dc-switch input:checked + span { background: var(--dc-accent); }
.dc-switch input:checked + span::after { transform: translateX(12px); }
.dc-switch input:focus-visible + span { outline: 2px solid var(--dc-accent); outline-offset: 2px; }
.dc-tweak-warn { margin-top: 6px; font-size: var(--dc-font-sm, 12px); color: var(--dc-warning); }
.dc-row.dc-tweak-actions { margin-top: 0; }
.dc-tweak-actions[hidden] { display: none; }
.dc-tweak-actions .dc-btn { flex: 1; justify-content: center; border-color: var(--dc-border); }
.dc-side-section { margin: 10px 6px 4px; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--dc-muted); }
.dc-item { padding: 8px; border-radius: 8px; cursor: pointer; border: 1px solid transparent; transition: background .12s, border-color .12s; }
.dc-item:hover { background: color-mix(in srgb, var(--dc-fg) 5%, transparent); }
.dc-item.dc-on { border-color: color-mix(in srgb, var(--dc-accent) 55%, transparent);
  background: color-mix(in srgb, var(--dc-accent) 8%, transparent); }
.dc-item-head { display: flex; gap: 6px; align-items: center; font-size: var(--dc-font-sm, 12px); color: var(--dc-muted); }
.dc-num { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 5px; border-radius: 10px 10px 10px 2px;
  color: var(--dc-accent-fg); font-weight: 600; font-size: 11px; }
.dc-num.pending { background: var(--dc-warning); } .dc-num.sent { background: var(--dc-accent); } .dc-num.resolved { background: var(--dc-success); }
.dc-item-body { margin-top: 4px; white-space: pre-wrap; overflow-wrap: anywhere; }
.dc-item-meta { margin-top: 4px; font-size: var(--dc-font-sm, 12px); color: var(--dc-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-side-foot { padding: 10px; border-top: 1px solid var(--dc-border); display: flex; flex-direction: column; gap: 6px; }
.dc-side-foot .dc-btn { justify-content: center; }
.dc-side-foot .dc-hint { margin-right: 0; text-align: center; }
.dc-side-foot .dc-btn.dc-on { background: color-mix(in srgb, var(--dc-accent) 14%, transparent); color: var(--dc-fg); }
.dc-check { display: flex; gap: 6px; align-items: center; color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); cursor: pointer; }
.dc-toast { position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 30; padding: 8px 12px; border-radius: 8px;
  background: var(--dc-fg); color: var(--dc-bg); box-shadow: 0 6px 18px color-mix(in srgb, var(--dc-fg) 22%, transparent); max-width: 80%;
  font-size: var(--dc-font-sm, 12px); }
.dc-muted { color: var(--dc-muted); }
.dc-side-empty { padding: 12px; color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); }
.dc-preview-pill, .dc-interact-pill { position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%); z-index: 5; display: none;
  padding: 5px 12px; border-radius: 999px; background: color-mix(in srgb, var(--dc-fg) 84%, transparent); color: var(--dc-bg);
  font-size: var(--dc-font-sm, 12px); white-space: nowrap; pointer-events: none;
  box-shadow: 0 4px 14px color-mix(in srgb, var(--dc-fg) 18%, transparent); }
.dc-root[data-mode="preview"] .dc-preview-pill { display: block; }
.dc-root.dc-interact-hold .dc-interact-pill { display: block; }
.dc-card.dc-shortcuts { width: min(760px, 100%); max-height: 100%; overflow: auto; }
.dc-shortcuts-head { display: flex; align-items: center; gap: 8px; margin-bottom: 14px; }
.dc-shortcuts-head h2 { margin: 0; font-size: var(--dc-font-lg, 16px); }
.dc-shortcuts-head .dc-btn { margin-left: auto; color: var(--dc-muted); }
.dc-shortcuts-head .dc-btn:hover { color: var(--dc-fg); }
.dc-shortcuts-groups { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 18px 28px; }
.dc-shortcuts-group h3 { margin: 0 0 4px; font-size: 11px; font-weight: 600; letter-spacing: .06em;
  text-transform: uppercase; color: var(--dc-muted); }
.dc-shortcut { display: flex; align-items: baseline; gap: 10px; padding: 5px 0; }
.dc-shortcut + .dc-shortcut { border-top: 1px solid color-mix(in srgb, var(--dc-border) 70%, transparent); }
.dc-keys { flex: none; min-width: 76px; display: flex; flex-wrap: wrap; gap: 4px; }
.dc-keys kbd { padding: 1px 6px; border-radius: 5px; border: 1px solid var(--dc-border); background: var(--dc-bg);
  color: var(--dc-fg); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; line-height: 16px; }
.dc-shortcut > span:last-child { color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); }
.dc-edges { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: visible; pointer-events: none; z-index: 0; }
.dc-edge { pointer-events: auto; }
.dc-edge-draw { animation: dc-edge-flow 460ms cubic-bezier(0.2, 0, 0, 1) forwards; }
@keyframes dc-edge-flow { from { stroke-dashoffset: var(--dc-edge-len, 300); } to { stroke-dashoffset: 0; } }
.dc-board { transition: opacity 280ms cubic-bezier(0.2, 0, 0, 1), filter 280ms cubic-bezier(0.2, 0, 0, 1); }
.dc-board.dc-story-hidden { opacity: 0.14; filter: grayscale(60%); pointer-events: none; }
.dc-board.dc-story-active { outline: 3px solid var(--dc-accent); outline-offset: 6px; border-radius: 10px; }
.dc-story-bar { position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 48;
  display: flex; align-items: center; flex-wrap: wrap; justify-content: center; gap: 6px;
  padding: 6px 10px; border-radius: 14px; border: 1px solid var(--dc-border);
  background: var(--dc-surface); box-shadow: 0 12px 32px color-mix(in srgb, var(--dc-fg) 18%, transparent);
  max-width: calc(100% - 28px); }
.dc-story-bar[hidden] { display: none; }
.dc-story-pos { font-size: 12px; font-weight: 600; color: var(--dc-fg); padding: 0 6px; font-variant-numeric: tabular-nums; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-story-branch { background: color-mix(in srgb, var(--dc-accent) 14%, transparent); color: var(--dc-accent); border-color: color-mix(in srgb, var(--dc-accent) 40%, transparent); font-weight: 600; }
.dc-ink-bar { position: absolute; left: 50%; top: 12px; transform: translateX(-50%); z-index: 48;
  display: flex; align-items: center; gap: 6px; padding: 5px 10px; border-radius: 999px;
  border: 1px solid var(--dc-border); background: var(--dc-surface);
  box-shadow: 0 8px 24px color-mix(in srgb, var(--dc-fg) 16%, transparent); }
.dc-ink-bar[hidden] { display: none; }
.dc-ink-swatch { width: 18px; height: 18px; border-radius: 999px; border: 2px solid transparent; padding: 0; cursor: pointer; }
.dc-ink-swatch.dc-on { border-color: var(--dc-fg); transform: scale(1.12); }
.dc-root.dc-embedded-workspace .dc-toolbar { display: none; }
.dc-float-capsule { position: absolute; z-index: 44; display: inline-flex; align-items: center; gap: 3px;
  padding: 4px 6px; border-radius: 12px; border: 1px solid var(--dc-border); background: var(--dc-surface);
  box-shadow: 0 8px 24px color-mix(in srgb, var(--dc-fg) 14%, transparent); }
.dc-float-capsule .dc-sep { width: 1px; height: 16px; align-self: center; margin: 0 4px; background: var(--dc-border); }
.dc-float-dock { left: 14px; bottom: 14px; max-width: calc(100% - 28px); }
.dc-dock-ink { display: inline-flex; align-items: center; gap: 4px; }
.dc-dock-ink[hidden] { display: none; }
.dc-float-camera { right: 14px; bottom: 14px; }
.dc-float-camera .dc-zoom { min-width: 42px; font-size: var(--dc-font-sm, 12px); }
.dc-float-inspect { top: 12px; right: 14px; }
.dc-float-dock .dc-btn[data-tip]::after, .dc-float-camera .dc-btn[data-tip]::after { top: auto; bottom: calc(100% + 6px); }
.dc-float-dock .dc-btn[data-tip]:first-child::after { left: 0; transform: none; }
.dc-float-camera .dc-btn[data-tip]:last-child::after, .dc-float-inspect .dc-btn[data-tip]::after { left: auto; right: 0; transform: none; }
.dc-root.dc-embedded-workspace .dc-preview-pill, .dc-root.dc-embedded-workspace .dc-interact-pill { bottom: 60px; }
.dc-root.dc-embedded-workspace .dc-story-bar { bottom: 60px; }
.dc-root.dc-embedded-workspace .dc-toast { bottom: 62px; }
.dc-minimap { position: absolute; right: 14px; bottom: 58px; z-index: 43; width: 178px; height: 114px;
  border-radius: 10px; border: 1px solid var(--dc-border);
  background: color-mix(in srgb, var(--dc-surface) 95%, transparent);
  box-shadow: 0 10px 28px color-mix(in srgb, var(--dc-fg) 16%, transparent); overflow: hidden; user-select: none; }
.dc-minimap[hidden] { display: none; }
.dc-minimap-svg { display: block; width: 176px; height: 112px; cursor: crosshair; touch-action: none; }
.dc-minimap-board { fill: color-mix(in srgb, var(--dc-fg) 12%, var(--dc-bg));
  stroke: color-mix(in srgb, var(--dc-fg) 30%, var(--dc-border)); stroke-width: 1; }
.dc-minimap-board.dc-active { fill: color-mix(in srgb, var(--dc-accent) 22%, var(--dc-bg));
  stroke: var(--dc-accent); stroke-width: 1.4; }
.dc-minimap-viewport { fill: color-mix(in srgb, var(--dc-accent) 16%, transparent);
  stroke: var(--dc-accent); stroke-width: 1.5; pointer-events: none; }
@media (prefers-reduced-motion: reduce) {
  .dc-edge-draw { animation: none; stroke-dashoffset: 0; }
  .dc-board { transition: none; }
}
`;
