import { escapeHtml } from "./html-utils";
import type { ExportRecord } from "./report";

export interface ShareHubItem {
  record: ExportRecord;
  /** True when the export directory on disk is missing or lacks index.html. */
  broken?: boolean;
  /** Optional artboard count discovered from the export manifest/meta. */
  artboardCount?: number;
}

export interface ShareHubRenderOptions {
  baseUrl: string;
  generatedAt?: string;
}

const SCOPE_LABELS: Record<ExportRecord["scope"], string> = {
  design: "设计稿", // i18n-ignore
  board: "看板汇报", // i18n-ignore
  pool: "任务池", // i18n-ignore
  tasks: "任务汇报", // i18n-ignore
};

// Offline hub directory strings live in one table (same pattern as design-share-html.ts).
const L = {
  pageTitle: "分享中心 · Paseo Design Hub", // i18n-ignore
  heading: "分享中心", // i18n-ignore
  brokenBadge: "目录已失效", // i18n-ignore
  boardsSuffix: " 页画板", // i18n-ignore
  copyLinkTitle: "复制纯分享链接", // i18n-ignore
  copyLink: "复制链接", // i18n-ignore
  copied: "已复制", // i18n-ignore
  unavailable: "不可用", // i18n-ignore
  read: "阅读 ›", // i18n-ignore
  copyDirTitle: "复制目录地址", // i18n-ignore
  refreshTitle: "刷新列表", // i18n-ignore
  themeTitle: "切换浅色 / 深色模式", // i18n-ignore
  themeAria: "切换主题", // i18n-ignore
  searchPlaceholder: "搜索设计稿、报告或标识…", // i18n-ignore
  filterAll: "全部 ", // i18n-ignore
  filterDesign: "设计稿 ", // i18n-ignore
  filterReport: "汇报 / 报告 ", // i18n-ignore
  emptyState: "当前还没有运行中的局域网分享。在 Paseo 设计画布点击「外发分享」即可发布到这里。", // i18n-ignore
  noHit: "没有匹配的分享记录。", // i18n-ignore
  updatedPrefix: " · 更新于 ", // i18n-ignore
};

function formatLocalTime(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatNow(input?: string): string {
  if (input) return input;
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * Renders the root share directory (`/`, `/s/`) of the built-in LAN report hub,
 * adopting the Liquid Glass aesthetic and zero-friction browse/search/filter UX of report-hub.
 * Offline, self-contained HTML+CSS+JS; zero remote assets.
 */
export function renderShareHubHtml(items: readonly ShareHubItem[], options: ShareHubRenderOptions): string {
  const sorted = [...items].sort((a, b) => {
    const ta = Date.parse(a.record.snapshotAt || a.record.createdAt || "") || 0;
    const tb = Date.parse(b.record.snapshotAt || b.record.createdAt || "") || 0;
    return tb - ta;
  });

  const validCount = sorted.filter(item => !item.broken).length;
  const designCount = sorted.filter(item => !item.broken && item.record.scope === "design").length;
  const reportCount = sorted.filter(item => !item.broken && item.record.scope !== "design").length;

  const rowsHtml = sorted.map(({ record, broken, artboardCount }) => {
    const shareHref = `/s/${encodeURIComponent(record.shareId)}/`;
    const openHref = `${shareHref}?from=hub`;
    const scopeLabel = SCOPE_LABELS[record.scope] ?? record.scope;
    const scopeClass = record.scope === "design" ? "live" : "ok";
    const kind = broken ? "broken" : record.scope === "design" ? "design" : "report";
    const timeStr = formatLocalTime(record.snapshotAt || record.createdAt);
    const slugTag = record.designSlug || record.poolId || "";
    const shortId = record.shareId.slice(0, 8);
    const search = [record.title, scopeLabel, record.scope, slugTag, record.shareId, record.id, timeStr]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    return `<div class="row${broken ? " broken" : ""}" data-kind="${escapeHtml(kind)}" data-search="${escapeHtml(search)}">
      <a class="row-main" href="${escapeHtml(openHref)}"${broken ? ' aria-disabled="true"' : ""}>
        <div class="title">${escapeHtml(record.title || slugTag || record.id)}</div>
        <div class="meta">
          <span class="badge ${broken ? "bad" : scopeClass}">${broken ? L.brokenBadge : escapeHtml(scopeLabel)}</span>
          ${slugTag ? `<span class="slug mono">${escapeHtml(slugTag)}</span>` : ""}
          ${typeof artboardCount === "number" && artboardCount > 0 ? `<span class="stages">${artboardCount}${L.boardsSuffix}</span>` : ""}
          ${timeStr ? `<span class="mono">${escapeHtml(timeStr)}</span>` : ""}
          <span class="src mono">#${escapeHtml(shortId)}</span>
        </div>
      </a>
      <div class="row-actions">
        ${broken ? "" : `<button type="button" class="mini-pill copy-share" data-share-path="${escapeHtml(shareHref)}" title="${L.copyLinkTitle}">${L.copyLink}</button>`}
        ${broken ? `<span class="open disabled">${L.unavailable}</span>` : `<a class="open" href="${escapeHtml(openHref)}">${L.read}</a>`}
      </div>
    </div>`;
  }).join("\n");

  const baseDisplay = options.baseUrl.replace(/\/+$/, "");

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${L.pageTitle}</title>
<style>
  :root {
    --kw-bg-base: #eef3fb;
    --kw-bg-grad: linear-gradient(160deg, #e5effd 0%, #f1f6fd 46%, #e4ecfa 100%);
    --kw-orb-a: radial-gradient(circle, rgba(59, 130, 246, 0.30) 0%, rgba(59, 130, 246, 0) 68%);
    --kw-orb-b: radial-gradient(circle, rgba(14, 165, 233, 0.25) 0%, rgba(14, 165, 233, 0) 70%);
    --kw-orb-c: radial-gradient(circle, rgba(99, 102, 241, 0.20) 0%, rgba(99, 102, 241, 0) 68%);

    --kw-text: #0f172a;
    --kw-text-2: #334155;
    --kw-text-3: #64748b;
    --kw-accent: #2563eb;
    --kw-accent-soft: rgba(37, 99, 235, 0.11);
    --kw-ok: #15803d;
    --kw-ok-soft: rgba(22, 163, 74, 0.11);
    --kw-warn: #b45309;
    --kw-warn-soft: rgba(217, 119, 6, 0.12);
    --kw-danger: #dc2626;
    --kw-danger-soft: rgba(220, 38, 38, 0.10);

    --kw-glass-bg: rgba(255, 255, 255, 0.68);
    --kw-glass-bg-hover: rgba(255, 255, 255, 0.90);
    --kw-glass-strong: rgba(255, 255, 255, 0.88);
    --kw-glass-border: rgba(15, 23, 42, 0.08);
    --kw-glass-highlight: rgba(255, 255, 255, 0.94);
    --kw-glass-shadow: 0 8px 26px -10px rgba(15, 23, 42, 0.09), 0 2px 6px -1px rgba(15, 23, 42, 0.04);
    --kw-hairline: rgba(15, 23, 42, 0.08);
    --kw-well: rgba(15, 23, 42, 0.055);

    --font-sans: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;
    --font-mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }

  .dark {
    --kw-bg-base: #070b14;
    --kw-bg-grad: linear-gradient(160deg, #070d1a 0%, #091224 48%, #060a14 100%);
    --kw-orb-a: radial-gradient(circle, rgba(37, 99, 235, 0.34) 0%, rgba(37, 99, 235, 0) 68%);
    --kw-orb-b: radial-gradient(circle, rgba(14, 165, 233, 0.22) 0%, rgba(14, 165, 233, 0) 70%);
    --kw-orb-c: radial-gradient(circle, rgba(79, 70, 229, 0.22) 0%, rgba(79, 70, 229, 0) 68%);

    --kw-text: #f8fafc;
    --kw-text-2: #cbd5e1;
    --kw-text-3: #94a3b8;
    --kw-accent: #60a5fa;
    --kw-accent-soft: rgba(96, 165, 250, 0.18);
    --kw-ok: #4ade80;
    --kw-ok-soft: rgba(74, 222, 128, 0.16);
    --kw-warn: #fbbf24;
    --kw-warn-soft: rgba(251, 191, 36, 0.16);
    --kw-danger: #f87171;
    --kw-danger-soft: rgba(248, 113, 113, 0.16);

    --kw-glass-bg: rgba(22, 29, 44, 0.64);
    --kw-glass-bg-hover: rgba(30, 40, 60, 0.86);
    --kw-glass-strong: rgba(16, 22, 35, 0.90);
    --kw-glass-border: rgba(255, 255, 255, 0.10);
    --kw-glass-highlight: rgba(255, 255, 255, 0.16);
    --kw-glass-shadow: 0 14px 36px -10px rgba(0, 0, 0, 0.58), 0 2px 8px rgba(0, 0, 0, 0.30);
    --kw-hairline: rgba(255, 255, 255, 0.10);
    --kw-well: rgba(255, 255, 255, 0.08);
  }

  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
  [hidden] { display: none !important; }
  html, body {
    margin: 0; padding: 0; min-height: 100%;
    background: var(--kw-bg-base); color: var(--kw-text);
    font-family: var(--font-sans); -webkit-font-smoothing: antialiased;
  }
  button, input { font: inherit; color: inherit; }
  button { cursor: pointer; border: 0; background: none; }
  .mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }

  .kw-backdrop {
    position: fixed; inset: 0; z-index: 0; overflow: hidden; pointer-events: none;
    background: var(--kw-bg-grad);
  }
  .kw-orb { position: absolute; border-radius: 9999px; filter: blur(64px); }
  .kw-orb-a { top: -110px; left: -96px; width: 520px; height: 520px; background: var(--kw-orb-a); }
  .kw-orb-b { top: 26%; right: -110px; width: 500px; height: 500px; background: var(--kw-orb-b); }
  .kw-orb-c { bottom: -130px; left: 20%; width: 460px; height: 460px; background: var(--kw-orb-c); }

  .kw-glass {
    background: var(--kw-glass-bg);
    backdrop-filter: blur(26px) saturate(185%);
    -webkit-backdrop-filter: blur(26px) saturate(185%);
    border: 1px solid var(--kw-glass-border);
    box-shadow: inset 0 1px 0.5px var(--kw-glass-highlight), var(--kw-glass-shadow);
    border-radius: 22px;
  }
  .kw-squircle {
    width: 34px; height: 34px; border-radius: 10px; flex-shrink: 0;
    display: flex; align-items: center; justify-content: center; color: #fff;
    background: linear-gradient(145deg, #06b6d4 0%, #2563eb 56%, #4f46e5 100%);
    box-shadow: inset 0 1px 0.5px rgba(255,255,255,0.35), 0 4px 10px -3px rgba(15, 23, 42, 0.22);
  }
  .kw-pill {
    display: inline-flex; align-items: center; justify-content: center; gap: 5px;
    height: 34px; padding: 0 12px; border-radius: 9999px;
    background: var(--kw-glass-bg);
    backdrop-filter: blur(18px) saturate(175%);
    -webkit-backdrop-filter: blur(18px) saturate(175%);
    border: 1px solid var(--kw-glass-border);
    box-shadow: inset 0 1px 0 var(--kw-glass-highlight), 0 3px 10px -4px rgba(15,23,42,0.08);
    font-size: 13px; font-weight: 550; color: var(--kw-text); white-space: nowrap; text-decoration: none;
    transition: transform 0.13s ease, background 0.16s ease;
  }
  .kw-pill:hover { background: var(--kw-glass-bg-hover); }
  .kw-pill:active { transform: scale(0.96); }
  .kw-pill.icon-only { width: 34px; padding: 0; }
  .kw-pill.copied { color: var(--kw-ok); border-color: rgba(34, 197, 94, 0.35); }

  .wrap { position: relative; z-index: 1; max-width: 1080px; margin: 0 auto; padding: 18px 18px 64px; }

  header.topbar {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    margin-bottom: 14px;
  }
  .brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
  h1 { font-size: 19px; margin: 0; letter-spacing: -0.02em; font-weight: 700; line-height: 1.2; white-space: nowrap; }
  .count-chip {
    font-size: 12.5px; font-weight: 600; color: var(--kw-text-2);
    background: var(--kw-well); padding: 2px 9px; border-radius: 9999px;
  }
  .actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }

  .toolbar {
    position: sticky; top: 8px; z-index: 10;
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
    margin-bottom: 12px;
  }
  .search-wrap { position: relative; flex: 1 1 240px; }
  .search-wrap svg {
    position: absolute; left: 13px; top: 50%; transform: translateY(-50%); z-index: 2;
    width: 16px; height: 16px; color: var(--kw-text-3); pointer-events: none;
  }
  .search-wrap input {
    width: 100%; height: 40px; padding: 0 64px 0 38px; border-radius: 9999px;
    background: var(--kw-glass-strong);
    backdrop-filter: blur(22px) saturate(180%);
    -webkit-backdrop-filter: blur(22px) saturate(180%);
    border: 1px solid var(--kw-glass-border);
    box-shadow: inset 0 1px 0 var(--kw-glass-highlight), var(--kw-glass-shadow);
    color: var(--kw-text); font-size: 14px; outline: none;
    transition: border-color 0.16s, box-shadow 0.16s, background 0.16s;
  }
  .search-wrap input::placeholder { color: var(--kw-text-3); }
  .search-wrap input:focus {
    background: var(--kw-glass-bg-hover);
    border-color: var(--kw-accent);
    box-shadow: 0 0 0 3px var(--kw-accent-soft);
  }
  .search-count {
    position: absolute; right: 12px; top: 50%; transform: translateY(-50%);
    font-size: 12px; font-weight: 600; color: var(--kw-text-3); background: var(--kw-well);
    padding: 2px 8px; border-radius: 9999px; pointer-events: none;
  }
  .filters {
    display: flex; gap: 6px; flex-wrap: nowrap; overflow-x: auto;
    scrollbar-width: none; -ms-overflow-style: none; padding: 1px 0;
  }
  .filters::-webkit-scrollbar { display: none; }
  .fpill {
    height: 34px; padding: 0 13px; border-radius: 9999px; flex-shrink: 0;
    background: var(--kw-glass-bg); border: 1px solid var(--kw-glass-border);
    color: var(--kw-text-2); font-size: 13px; font-weight: 550; white-space: nowrap;
    transition: all 0.15s;
  }
  .fpill:hover { background: var(--kw-glass-bg-hover); color: var(--kw-text); }
  .fpill.active {
    background: linear-gradient(180deg, #3b82f6 0%, #2563eb 100%);
    color: #fff; border-color: transparent;
    box-shadow: inset 0 1px 0 rgba(255,255,255,0.34), 0 4px 12px -4px rgba(37,99,235,0.5);
  }

  .list-card { overflow: hidden; padding: 5px; }
  .row {
    display: flex; align-items: center; gap: 12px;
    padding: 13px 14px; border-radius: 16px;
    transition: background 0.15s ease;
  }
  .row + .row { border-top: 1px solid var(--kw-hairline); }
  .row:hover { background: var(--kw-glass-bg-hover); }
  .row-main { flex: 1; min-width: 0; text-decoration: none; color: inherit; display: block; }
  .row .title { font-size: 15.5px; font-weight: 600; color: var(--kw-text); line-height: 1.4; }
  .row:hover .title { color: var(--kw-accent); }
  .row .meta { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; font-size: 12.5px; color: var(--kw-text-3); margin-top: 4px; }
  .row .meta .slug { font-size: 12px; color: var(--kw-text-2); background: var(--kw-well); padding: 1px 7px; border-radius: 6px; }
  .row .meta .stages { font-size: 12.5px; color: var(--kw-text-2); }
  .row .meta .src { font-size: 12px; color: var(--kw-text-3); opacity: 0.85; }
  .badge {
    display: inline-flex; align-items: center; padding: 2px 9px; border-radius: 9999px;
    font-size: 12px; font-weight: 600; background: var(--kw-well); color: var(--kw-text-2);
  }
  .badge.bad { color: var(--kw-danger); background: var(--kw-danger-soft); }
  .badge.live { color: var(--kw-accent); background: var(--kw-accent-soft); }
  .badge.ok { color: var(--kw-ok); background: var(--kw-ok-soft); }
  .row-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
  .mini-pill {
    display: inline-flex; align-items: center; justify-content: center;
    padding: 5px 10px; border-radius: 9999px; font-size: 12px; font-weight: 550;
    background: transparent; border: 1px solid var(--kw-glass-border); color: var(--kw-text-2);
    transition: background 0.15s, color 0.15s, border-color 0.15s;
  }
  .mini-pill:hover { background: var(--kw-well); color: var(--kw-text); }
  .mini-pill.copied { color: var(--kw-ok); border-color: rgba(34, 197, 94, 0.35); background: var(--kw-ok-soft); }
  .open {
    display: inline-flex; align-items: center; gap: 4px; text-decoration: none;
    padding: 5px 12px; border-radius: 9999px; font-size: 12.5px; font-weight: 550;
    background: var(--kw-well); color: var(--kw-text-2);
    transition: background 0.15s, color 0.15s;
  }
  .row:hover .open:not(.disabled) { background: var(--kw-accent-soft); color: var(--kw-accent); }
  .open.disabled { opacity: 0.5; cursor: not-allowed; }
  .row.broken .title { color: var(--kw-danger); }

  .empty { padding: 48px 16px; text-align: center; color: var(--kw-text-2); font-size: 15px; }
  .empty code, footer code { font-family: var(--font-mono); font-size: 12.5px; background: var(--kw-well); padding: 2px 7px; border-radius: 6px; }
  footer { margin-top: 20px; text-align: center; font-size: 12.5px; color: var(--kw-text-3); line-height: 1.8; }

  @media (max-width: 680px) {
    .wrap { padding: 12px 12px 56px; }
    .toolbar { top: 6px; gap: 8px; margin-bottom: 10px; }
    .search-wrap { flex-basis: 100%; }
    .search-wrap input { height: 42px; font-size: 16px; }
    .filters { width: 100%; }
    .fpill { height: 35px; padding: 0 14px; font-size: 13.5px; }
    .list-card { border-radius: 18px; padding: 4px; }
    .row { flex-direction: column; align-items: stretch; padding: 13px 12px; gap: 8px; }
    .row .title { font-size: 16px; line-height: 1.42; }
    .row .meta { font-size: 13px; gap: 7px 9px; }
    .row-actions { justify-content: flex-end; }
    .row .meta .src { display: none; }
    .badge { font-size: 12.5px; padding: 3px 9px; }
  }
</style>
</head>
<body>
<div class="kw-backdrop" aria-hidden="true">
  <div class="kw-orb kw-orb-a"></div>
  <div class="kw-orb kw-orb-b"></div>
  <div class="kw-orb kw-orb-c"></div>
</div>

<div class="wrap">
  <header class="topbar">
    <div class="brand">
      <div class="kw-squircle" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
          <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>
        </svg>
      </div>
      <h1>${L.heading}</h1>
      <span class="count-chip mono" id="shown-count">${validCount}</span>
    </div>

    <div class="actions">
      <button class="kw-pill icon-only" id="copy-url" data-url="${escapeHtml(`${baseDisplay}/s/`)}" title="${L.copyDirTitle}" aria-label="${L.copyDirTitle}">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
      </button>
      <button class="kw-pill icon-only" id="refresh" type="button" title="${L.refreshTitle}" aria-label="${L.refreshTitle}">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>
      </button>
      <button class="kw-pill icon-only" id="btn-theme" type="button" title="${L.themeTitle}" aria-label="${L.themeAria}">
        <svg id="theme-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>
      </button>
    </div>
  </header>

  <div class="toolbar">
    <div class="search-wrap">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
      <input id="q" type="search" placeholder="${L.searchPlaceholder}" autocomplete="off" spellcheck="false">
      <span class="search-count mono" id="search-count">${validCount}</span>
    </div>
    <div class="filters" id="filters">
      <button type="button" class="fpill active" data-kind="all">${L.filterAll}${validCount}</button>
      <button type="button" class="fpill" data-kind="design">${L.filterDesign}${designCount}</button>
      ${reportCount > 0 ? `<button type="button" class="fpill" data-kind="report">${L.filterReport}${reportCount}</button>` : ""}
    </div>
  </div>

  <div class="kw-glass list-card" id="list">
    ${sorted.length > 0 ? rowsHtml : `<div class="empty">${L.emptyState}</div>`}
  </div>

  <footer>
    paseo-project-notes · <code>${escapeHtml(`${baseDisplay}/s/`)}</code>${L.updatedPrefix}${escapeHtml(formatNow(options.generatedAt))}
  </footer>
</div>

<script>
(function () {
  function safeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
  function safeSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

  function readDarkPref() {
    var saved = safeGet('pn_hub_theme') || safeGet('kw_theme');
    if (saved === 'dark') return true;
    if (saved === 'light') return false;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }
  function applyTheme(dark) {
    document.documentElement.classList.toggle('dark', dark);
    var ic = document.getElementById('theme-icon');
    if (ic) {
      ic.innerHTML = dark
        ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>'
        : '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>';
    }
  }
  applyTheme(readDarkPref());
  var themeBtn = document.getElementById('btn-theme');
  if (themeBtn) themeBtn.addEventListener('click', function () {
    var next = !document.documentElement.classList.contains('dark');
    safeSet('pn_hub_theme', next ? 'dark' : 'light');
    applyTheme(next);
  });

  var q = document.getElementById('q');
  var rows = Array.prototype.slice.call(document.querySelectorAll('.row'));
  var list = document.getElementById('list');
  var shownEl = document.getElementById('shown-count');
  var searchCountEl = document.getElementById('search-count');
  var activeKind = 'all';
  var validTotal = rows.filter(function (r) { return r.dataset.kind !== 'broken'; }).length;

  function filter() {
    var key = (q ? q.value : '').trim().toLowerCase();
    var shown = 0;
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var isBroken = row.dataset.kind === 'broken';
      var kindOk = activeKind === 'all' ? (!isBroken || Boolean(key)) : row.dataset.kind === activeKind;
      var textOk = !key || (row.dataset.search || '').indexOf(key) >= 0;
      var hit = kindOk && textOk;
      row.style.display = hit ? '' : 'none';
      if (hit) shown += 1;
    }
    var base = validTotal || rows.length;
    var label = (activeKind === 'all' && !key) ? String(shown) : shown + '/' + base;
    if (shownEl) shownEl.textContent = label;
    if (searchCountEl) searchCountEl.textContent = label;
    var hint = document.getElementById('no-hit');
    if (shown === 0 && (key || activeKind !== 'all')) {
      if (!hint && list) {
        hint = document.createElement('div');
        hint.id = 'no-hit';
        hint.className = 'empty';
        hint.textContent = "${L.noHit}";
        list.appendChild(hint);
      }
    } else if (hint) {
      hint.remove();
    }
  }
  filter();

  if (q) q.addEventListener('input', filter);
  var filters = document.getElementById('filters');
  if (filters) filters.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-kind]') : null;
    if (!btn) return;
    activeKind = btn.dataset.kind || 'all';
    var all = filters.querySelectorAll('[data-kind]');
    for (var i = 0; i < all.length; i += 1) all[i].classList.toggle('active', all[i] === btn);
    filter();
  });

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallbackCopy(text); });
    }
    return Promise.resolve(fallbackCopy(text));
  }
  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch { return false; }
  }

  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('.copy-share') : null;
    if (!btn) return;
    e.preventDefault();
    var url = new URL(btn.getAttribute('data-share-path') || '/', location.origin).href;
    copyText(url).then(function () {
      var old = btn.textContent;
      btn.textContent = "${L.copied}";
      btn.classList.add('copied');
      setTimeout(function () { btn.textContent = old; btn.classList.remove('copied'); }, 1300);
    });
  });

  var copyUrlBtn = document.getElementById('copy-url');
  if (copyUrlBtn) copyUrlBtn.addEventListener('click', function () {
    var url = location.origin + '/s/';
    copyText(url).then(function () {
      copyUrlBtn.classList.add('copied');
      setTimeout(function () { copyUrlBtn.classList.remove('copied'); }, 1300);
    });
  });
  var refreshBtn = document.getElementById('refresh');
  if (refreshBtn) refreshBtn.addEventListener('click', function () { location.reload(); });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && q && document.activeElement === q) {
      q.value = '';
      filter();
      q.blur();
    } else if (e.key === '/' && q && document.activeElement !== q) {
      e.preventDefault();
      q.focus();
    }
  });
})();
</script>
</body>
</html>
`;
}
