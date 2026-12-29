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
    "--dc-backdrop": "color-mix(in srgb, var(--dc-fg) 42%, transparent)",
  };
  for (const [name, value] of Object.entries(vars)) root.style.setProperty(name, value);
}

export const CANVAS_CSS = `
.dc-root { position: absolute; inset: 0; display: flex; flex-direction: column; background: var(--dc-bg); color: var(--dc-fg);
  font-family: system-ui, -apple-system, "Segoe UI", sans-serif; font-size: var(--dc-font-base, 13px); line-height: 1.45;
  overflow: hidden; outline: none; }
.dc-root * { box-sizing: border-box; }
.dc-root button { font: inherit; color: inherit; }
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
.dc-mode-seg { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: 8px;
  border: 1px solid var(--dc-border); background: var(--dc-bg); }
.dc-mode-btn { height: 24px; padding: 0 8px; gap: 5px; font-size: var(--dc-font-sm, 12px); font-weight: 500; border-radius: 6px; color: var(--dc-muted); }
.dc-mode-btn.dc-on { color: var(--dc-fg); font-weight: 600; background: var(--dc-surface); box-shadow: 0 1px 2px color-mix(in srgb, var(--dc-fg) 10%, transparent); }
.dc-btn[data-tip] { position: relative; }
.dc-btn[data-tip]::after { content: attr(data-tip); position: absolute; top: calc(100% + 6px); left: 50%; transform: translateX(-50%);
  padding: 4px 8px; border-radius: 8px; background: var(--dc-fg); color: var(--dc-bg); font-size: var(--dc-font-sm, 12px); font-weight: 500; line-height: 16px;
  white-space: nowrap; pointer-events: none; opacity: 0; transition: opacity 0.08s; z-index: 40;
  box-shadow: 0 4px 12px color-mix(in srgb, var(--dc-fg) 18%, transparent); }
.dc-btn[data-tip][data-key]::after { content: attr(data-tip) "\\00a0\\00a0\\00a0" attr(data-key); }
.dc-btn[data-tip]:hover::after, .dc-btn[data-tip]:focus-visible::after { opacity: 1; transition-delay: 0.4s; }
.dc-popover .dc-btn[data-tip]::after { left: auto; right: 0; transform: none; }
.dc-btn svg { width: 15px; height: 15px; flex: none; }
.dc-zoom { min-width: 48px; text-align: center; font-variant-numeric: tabular-nums; color: var(--dc-muted); }
.dc-status { display: inline-flex; align-items: center; gap: 6px; color: var(--dc-muted); white-space: nowrap; }
.dc-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--dc-accent); animation: dc-pulse 1.2s ease-in-out infinite; }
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
.dc-board { position: absolute; transition: opacity 280ms cubic-bezier(0.2, 0, 0, 1), filter 280ms cubic-bezier(0.2, 0, 0, 1); }
.dc-board-label { position: absolute; left: 0; bottom: 100%; white-space: nowrap; color: var(--dc-muted);
  transform-origin: 0 100%; padding-bottom: 6px; display: flex; gap: 8px; align-items: baseline; cursor: pointer; }
.dc-board-label b { color: var(--dc-fg); font-weight: 600; }
.dc-board-note { color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); }
.dc-board-compare-toggle { align-self: center; display: inline-flex; align-items: center; gap: 4px; height: 18px; padding: 0 6px;
  border-radius: 6px; border: 1px solid var(--dc-border); background: var(--dc-surface); color: var(--dc-muted);
  font-size: 12px; line-height: 1; cursor: pointer; transition: background .12s, color .12s, border-color .12s; }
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
.dc-card { width: min(520px, 100%); padding: 24px; border-radius: 12px; background: var(--dc-surface); border: 1px solid var(--dc-border);
  box-shadow: 0 12px 32px color-mix(in srgb, var(--dc-fg) 16%, transparent); }
.dc-card h2 { margin: 0 0 8px; font-size: var(--dc-font-lg, 16px); }
.dc-card p { margin: 0 0 16px; color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); }
.dc-textarea { width: 100%; min-height: 96px; resize: vertical; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--dc-border);
  background: var(--dc-bg); color: var(--dc-fg); font: inherit; outline: none; }
.dc-textarea:focus { border-color: var(--dc-accent); }
.dc-row { display: flex; gap: 8px; justify-content: flex-end; align-items: center; margin-top: 10px; }
.dc-hint { color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); margin-right: auto; }
.dc-modal { position: absolute; inset: 0; z-index: 20; display: grid; place-items: center; background: var(--dc-backdrop, color-mix(in srgb, var(--dc-fg) 42%, transparent)); padding: 24px; }
.dc-popover { position: absolute; z-index: 10; width: 320px; padding: 12px; border-radius: 12px; background: var(--dc-surface);
  border: 1px solid var(--dc-border); box-shadow: 0 10px 28px color-mix(in srgb, var(--dc-fg) 18%, transparent); }
.dc-popover .dc-textarea { min-height: 72px; }
.dc-popover-head { display: flex; gap: 6px; align-items: center; margin-bottom: 8px; color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); min-width: 0; }
.dc-popover-head b { color: var(--dc-fg); flex: none; }
.dc-popover-target { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-popover-size { flex: none; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; opacity: 0.75; }
.dc-popover-step { flex: none; display: inline-flex; gap: 2px; align-items: center; }
.dc-step-btn { width: 20px; height: 20px; padding: 0; border-radius: 6px; border: 1px solid var(--dc-border);
  background: var(--dc-bg); color: var(--dc-fg); font-size: 12px; line-height: 18px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.dc-step-btn:hover:not(:disabled) { border-color: var(--dc-accent); color: var(--dc-accent); }
.dc-step-btn:disabled { opacity: 0.35; cursor: default; }
.dc-popover-body { white-space: pre-wrap; margin: 4px 0 8px; }
.dc-popover-anchor { display: inline-block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  padding: 2px 7px; margin: 0 0 6px; border-radius: 6px; background: var(--dc-bg); border: 1px solid var(--dc-border);
  color: var(--dc-muted); font-size: 12px; }
.dc-resolution { margin: 0 0 8px; padding: 8px; border-radius: 8px; background: color-mix(in srgb, var(--dc-success) 12%, var(--dc-bg));
  font-size: var(--dc-font-sm, 12px); }
.dc-num { display: inline-grid; place-items: center; min-width: 20px; height: 20px; padding: 0 5px; border-radius: 10px 10px 10px 2px;
  color: var(--dc-accent-fg); font-weight: 600; font-size: 12px; }
.dc-num.pending { background: var(--dc-warning); } .dc-num.sent { background: var(--dc-accent); } .dc-num.resolved { background: var(--dc-success); }
.dc-toast { position: absolute; left: 50%; bottom: 62px; transform: translateX(-50%); z-index: 30; padding: 8px 12px; border-radius: 8px;
  background: var(--dc-fg); color: var(--dc-bg); box-shadow: 0 6px 18px color-mix(in srgb, var(--dc-fg) 22%, transparent); max-width: 80%;
  font-size: var(--dc-font-sm, 12px); }
.dc-preview-pill, .dc-interact-pill { position: absolute; left: 50%; bottom: 60px; transform: translateX(-50%); z-index: 5; display: none;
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
.dc-shortcuts-group h3 { margin: 0 0 4px; font-size: 12px; font-weight: 600; letter-spacing: .06em;
  text-transform: uppercase; color: var(--dc-muted); }
.dc-shortcut { display: flex; align-items: baseline; gap: 10px; padding: 5px 0; }
.dc-shortcut + .dc-shortcut { border-top: 1px solid color-mix(in srgb, var(--dc-border) 70%, transparent); }
.dc-keys { flex: none; min-width: 76px; display: flex; flex-wrap: wrap; gap: 4px; }
.dc-keys kbd { padding: 1px 6px; border-radius: 6px; border: 1px solid var(--dc-border); background: var(--dc-bg);
  color: var(--dc-fg); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 16px; }
.dc-shortcut > span:last-child { color: var(--dc-muted); font-size: var(--dc-font-sm, 12px); }
.dc-edges { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: visible; pointer-events: none; z-index: 0; }
.dc-edge { pointer-events: auto; }
.dc-edge-draw { animation: dc-edge-flow 460ms cubic-bezier(0.2, 0, 0, 1) forwards; }
@keyframes dc-edge-flow { from { stroke-dashoffset: var(--dc-edge-len, 300); } to { stroke-dashoffset: 0; } }
.dc-board.dc-story-hidden { opacity: 0.14; filter: grayscale(60%); pointer-events: none; }
.dc-board.dc-story-active { outline: 3px solid var(--dc-accent); outline-offset: 6px; border-radius: 12px; }
.dc-story-bar { position: absolute; left: 50%; bottom: 60px; transform: translateX(-50%); z-index: 48;
  display: flex; align-items: center; flex-wrap: wrap; justify-content: center; gap: 6px;
  padding: 6px 10px; border-radius: 12px; border: 1px solid var(--dc-border);
  background: var(--dc-surface); box-shadow: 0 12px 32px color-mix(in srgb, var(--dc-fg) 18%, transparent);
  max-width: calc(100% - 28px); }
.dc-story-bar[hidden] { display: none; }
.dc-story-pos { font-size: 12px; font-weight: 600; color: var(--dc-fg); padding: 0 6px; font-variant-numeric: tabular-nums; max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dc-story-branch { background: color-mix(in srgb, var(--dc-accent) 14%, transparent); color: var(--dc-accent); border-color: color-mix(in srgb, var(--dc-accent) 40%, transparent); font-weight: 600; }
.dc-ink-swatch { width: 18px; height: 18px; border-radius: 999px; border: 2px solid transparent; padding: 0; cursor: pointer; }
.dc-ink-swatch.dc-on { border-color: var(--dc-fg); transform: scale(1.12); }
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
.dc-minimap { position: absolute; right: 14px; bottom: 58px; z-index: 43; width: 178px; height: 114px;
  border-radius: 12px; border: 1px solid var(--dc-border);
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
