import { sanitizeDisplayTitle } from "./display-labels";
import { escapeHtml } from "./html-utils";
import { PRECISION_TOKENS_CSS } from "./precision-tokens";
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
  /** Relative prefix from the current hub document to `/s/<shareId>/` (`"s/"` at `/`, `""` at `/s/`). */
  sharePrefix?: string;
  /** UI shell language for the rendered share hub document (defaults to `"zh-CN"`). */
  lang?: "zh-CN" | "en";
}

type ShareHubLang = "zh-CN" | "en";

const SCOPE_LABELS: Record<ShareHubLang, Record<ExportRecord["scope"], string>> = {
  "zh-CN": {
    design: "设计稿", // i18n-ignore
    board: "看板汇报", // i18n-ignore
    pool: "任务池", // i18n-ignore
    tasks: "任务汇报", // i18n-ignore
  },
  en: {
    design: "Design",
    board: "Board report",
    pool: "Task pool",
    tasks: "Tasks report",
  },
};

const FALLBACK_TITLES: Record<ShareHubLang, Record<ExportRecord["scope"], string>> = {
  "zh-CN": {
    design: "设计分享", // i18n-ignore
    board: "看板报表", // i18n-ignore
    pool: "项目报表", // i18n-ignore
    tasks: "任务报表", // i18n-ignore
  },
  en: {
    design: "Design Share",
    board: "Board Report",
    pool: "Project Report",
    tasks: "Tasks Report",
  },
};

function cleanHubLabel(value: string | null | undefined): string | null {
  return sanitizeDisplayTitle(value, { allowPlaceholder: true });
}

const HUB_LABELS_ZH = {
  pageTitle: "分享中心 · Paseo Design Hub", // i18n-ignore
  heading: "分享中心", // i18n-ignore
  brokenBadge: "目录已失效", // i18n-ignore
  boardsSuffix: " 页画板", // i18n-ignore
  copyLinkTitle: "复制直达分享链接", // i18n-ignore
  copyLink: "复制链接", // i18n-ignore
  copied: "已复制", // i18n-ignore
  copyFailed: "复制失败", // i18n-ignore
  unavailable: "不可用", // i18n-ignore
  read: "阅读", // i18n-ignore
  copyDirTitle: "复制目录地址", // i18n-ignore
  refreshTitle: "刷新列表", // i18n-ignore
  themeTitle: "切换浅色 / 深色模式", // i18n-ignore
  themeAria: "切换主题", // i18n-ignore
  searchPlaceholder: "搜索设计稿名称、标识或时间…", // i18n-ignore
  clearSearch: "清除搜索", // i18n-ignore
  clearFilter: "清除筛选", // i18n-ignore
  filterAll: "全部", // i18n-ignore
  filterDesign: "设计稿", // i18n-ignore
  filterReport: "汇报", // i18n-ignore
  emptyTitle: "暂无运行中的设计稿分享", // i18n-ignore
  emptyState: "在 Paseo 设计画布点击「外发分享」即可发布到这里。", // i18n-ignore
  noHitPrefix: "没有匹配「", // i18n-ignore
  noHitSuffix: "」的记录", // i18n-ignore
  noHitFilter: "当前分类下暂无记录", // i18n-ignore
  updatedPrefix: "更新于 ", // i18n-ignore
  filterAria: "按类型筛选", // i18n-ignore
  itemUnit: " 项", // i18n-ignore
  langSwitch: "EN",
  langSwitchTitle: "Switch to English",
};

type ShareHubLabels = typeof HUB_LABELS_ZH;

const HUB_LABELS_EN: ShareHubLabels = {
  pageTitle: "Share Hub · Paseo Design Hub",
  heading: "Share Hub",
  brokenBadge: "Missing bundle",
  boardsSuffix: " pages",
  copyLinkTitle: "Copy direct share link",
  copyLink: "Copy link",
  copied: "Copied",
  copyFailed: "Copy failed",
  unavailable: "Unavailable",
  read: "Open",
  copyDirTitle: "Copy hub URL",
  refreshTitle: "Refresh list",
  themeTitle: "Toggle light / dark mode",
  themeAria: "Toggle theme",
  searchPlaceholder: "Search designs by title, slug, or date…",
  clearSearch: "Clear search",
  clearFilter: "Clear filter",
  filterAll: "All",
  filterDesign: "Designs",
  filterReport: "Reports",
  emptyTitle: "No active shared designs yet",
  emptyState: "Click “Share read-only” in Paseo Design Canvas to publish here.",
  noHitPrefix: "No items matching “",
  noHitSuffix: "”",
  noHitFilter: "No items in this category",
  updatedPrefix: "Updated ",
  filterAria: "Filter by type",
  itemUnit: " items",
  langSwitch: "中文", // i18n-ignore
  langSwitchTitle: "切换到中文", // i18n-ignore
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
 * Renders the root share directory (`/`, `/s/`) of the built-in LAN report hub
 * using the unified Obsidian & Porcelain precision tooling design system.
 * Offline, self-contained HTML+CSS+JS; zero remote assets, zero blur/orb effects.
 */
export function renderShareHubHtml(items: readonly ShareHubItem[], options: ShareHubRenderOptions): string {
  const lang: ShareHubLang = options.lang === "en" ? "en" : "zh-CN";
  const nextLang: ShareHubLang = lang === "en" ? "zh-CN" : "en";
  const L = lang === "en" ? HUB_LABELS_EN : HUB_LABELS_ZH;
  const scopeLabels = SCOPE_LABELS[lang];
  const sorted = [...items].sort((a, b) => {
    const ta = Date.parse(a.record.snapshotAt || a.record.createdAt || "") || 0;
    const tb = Date.parse(b.record.snapshotAt || b.record.createdAt || "") || 0;
    return tb - ta;
  });

  const validCount = sorted.filter(item => !item.broken).length;
  const designCount = sorted.filter(item => !item.broken && item.record.scope === "design").length;
  const reportCount = sorted.filter(item => !item.broken && item.record.scope !== "design").length;

  const sharePrefix = options.sharePrefix ?? "s/";
  const rowsHtml = sorted.map(({ record, broken, artboardCount }) => {
    const shareHref = `${sharePrefix}${encodeURIComponent(record.shareId)}/`;
    const openHref = lang === "en" ? `${shareHref}?from=hub&lang=en` : `${shareHref}?from=hub`;
    const scopeLabel = scopeLabels[record.scope] ?? record.scope;
    const scopeTone = record.scope === "design" ? "accent" : "ok";
    const kind = broken ? "broken" : record.scope === "design" ? "design" : "report";
    const timeStr = formatLocalTime(record.snapshotAt || record.createdAt);
    const slugTag = cleanHubLabel(record.designSlug) ?? cleanHubLabel(record.poolName) ?? "";
    const rowTitle =
      cleanHubLabel(record.title)
      ?? cleanHubLabel(slugTag)
      ?? FALLBACK_TITLES[lang][record.scope]
      ?? scopeLabel;
    const shortId = record.shareId.slice(0, 8);
    const search = [rowTitle, scopeLabel, record.scope, slugTag, shortId, timeStr]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

    return `<div class="row${broken ? " broken" : ""}" data-kind="${escapeHtml(kind)}" data-search="${escapeHtml(search)}">
      <a class="row-main" href="${escapeHtml(openHref)}"${broken ? ' aria-disabled="true" tabindex="-1"' : ""}>
        <div class="row-title">${escapeHtml(rowTitle)}</div>
        <div class="row-meta">
          <span class="tag ${broken ? "danger" : scopeTone}">${broken ? L.brokenBadge : escapeHtml(scopeLabel)}</span>
          ${slugTag && slugTag !== rowTitle ? `<span class="mono slug">${escapeHtml(slugTag)}</span>` : ""}
          ${typeof artboardCount === "number" && artboardCount > 0 ? `<span class="mono">${artboardCount}${L.boardsSuffix}</span>` : ""}
          ${timeStr ? `<span class="mono">${escapeHtml(timeStr)}</span>` : ""}
          <span class="mono id-hash">#${escapeHtml(shortId)}</span>
        </div>
      </a>
      <div class="row-actions">
        ${broken ? "" : `<button type="button" class="btn-ghost copy-share" data-share-path="${escapeHtml(shareHref)}" title="${L.copyLinkTitle}">${L.copyLink}</button>`}
        ${broken ? `<span class="btn-disabled">${L.unavailable}</span>` : `<a class="btn-open" href="${escapeHtml(openHref)}">${L.read}</a>`}
      </div>
    </div>`;
  }).join("\n");

  const baseDisplay = options.baseUrl.replace(/\/+$/, "");

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light">
<meta name="theme-color" content="#ffffff">
<script>(function(){try{if(window.self!==window.top)document.documentElement.classList.add('kw-embed');}catch{document.documentElement.classList.add('kw-embed');}})();</script>
<title>${L.pageTitle}</title>
<style>
${PRECISION_TOKENS_CSS}

* { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
[hidden] { display: none !important; }

html {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background: var(--t-bg-canvas);
}
body {
  margin: 0;
  padding: 0;
  min-height: 100%;
  background: var(--t-bg-canvas);
  color: var(--t-text-primary);
  font-family: var(--t-font-sans);
  font-size: var(--t-fs-body);
  line-height: 1.5;
}
button, input { font: inherit; color: inherit; }
button { cursor: pointer; border: 0; background: none; }
.mono { font-family: var(--t-font-mono); font-variant-numeric: tabular-nums; }

/* Standalone header (auto-hidden when embedded in Keyway shell) */
.topbar {
  position: sticky;
  top: 0;
  z-index: 20;
  height: 48px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--t-sp-3);
  padding: 0 var(--t-sp-6);
  background: var(--t-bg-surface);
  border-bottom: 1px solid var(--t-border-subtle);
}
html.kw-embed .topbar { display: none !important; }
html.kw-embed .wrap { padding-top: var(--t-sp-4); }

.brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
.brand-mark {
  width: 26px;
  height: 26px;
  border-radius: var(--t-r-sm);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--t-ink-bg);
  color: var(--t-ink-fg);
  flex-shrink: 0;
}
.topbar h1 {
  margin: 0;
  font-size: var(--t-fs-section);
  font-weight: 600;
  letter-spacing: -0.015em;
  line-height: 1.25;
  white-space: nowrap;
}
.count-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 22px;
  height: 20px;
  padding: 0 7px;
  border-radius: var(--t-r-pill);
  background: var(--t-bg-subtle);
  color: var(--t-text-secondary);
  font-size: var(--t-fs-caption);
  font-weight: 500;
}
.top-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }

/* Ghost icon buttons */
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--t-r-sm);
  color: var(--t-text-secondary);
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) {
  .icon-btn:hover { background: var(--t-bg-subtle); color: var(--t-text-primary); }
}
.icon-btn:active { transform: scale(0.96); }
.icon-btn.copied { color: var(--t-ok); background: var(--t-ok-soft); }
.lang-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 30px;
  padding: 0 9px;
  border-radius: var(--t-r-sm);
  border: 1px solid var(--t-border-control);
  background: var(--t-bg-surface);
  color: var(--t-text-secondary);
  font-size: var(--t-fs-caption);
  font-weight: 600;
  text-decoration: none;
  white-space: nowrap;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), border-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) {
  .lang-btn:hover { background: var(--t-bg-subtle); border-color: var(--t-border-strong); color: var(--t-text-primary); }
}
.lang-btn:active { transform: scale(0.96); }

.wrap {
  max-width: 1040px;
  margin: 0 auto;
  padding: var(--t-sp-6) var(--t-sp-6) var(--t-sp-8);
}

/* Toolbar: search + segmented filter */
.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--t-sp-3);
  flex-wrap: wrap;
  margin-bottom: var(--t-sp-4);
}
.search-wrap {
  position: relative;
  flex: 1 1 280px;
  max-width: 420px;
}
.search-icon {
  position: absolute;
  left: 11px;
  top: 50%;
  transform: translateY(-50%);
  width: 15px;
  height: 15px;
  color: var(--t-text-muted);
  pointer-events: none;
}
.search-wrap input {
  width: 100%;
  height: 38px;
  padding: 0 54px 0 36px;
  border-radius: var(--t-r-pill);
  background: rgba(118, 118, 128, 0.11);
  border: 0;
  color: var(--t-text-primary);
  font-size: 16px;
  outline: none;
  transition: background-color var(--t-dur-fast) var(--t-ease-out);
}
.search-wrap input::placeholder { color: var(--t-text-muted); }
.search-wrap input:focus {
  background: rgba(118, 118, 128, 0.16);
}
.search-kbd {
  position: absolute;
  right: 9px;
  top: 50%;
  transform: translateY(-50%);
  padding: 1px 6px;
  border-radius: var(--t-r-xs);
  border: 1px solid var(--t-border-subtle);
  background: var(--t-bg-subtle);
  color: var(--t-text-muted);
  font-size: var(--t-fs-caption);
  line-height: 1.4;
  pointer-events: none;
}
.search-clear {
  position: absolute;
  right: 6px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: var(--t-r-xs);
  color: var(--t-text-muted);
}
@media (hover: hover) {
  .search-clear:hover { background: var(--t-bg-subtle); color: var(--t-text-primary); }
}

.toolbar-right {
  display: flex;
  align-items: center;
  gap: var(--t-sp-2);
  flex-shrink: 0;
}
.shown-stat {
  font-size: var(--t-fs-caption);
  color: var(--t-text-muted);
  padding: 0 var(--t-sp-1);
}

/* Segmented control (iOS 26 Pill Track) */
.segmented {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: var(--t-r-pill);
  background: rgba(118, 118, 128, 0.11);
  border: 0;
}
.seg-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 32px;
  padding: 0 13px;
  border-radius: var(--t-r-pill);
  font-size: var(--t-fs-meta);
  font-weight: 500;
  color: var(--t-text-secondary);
  white-space: nowrap;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) {
  .seg-btn:hover { color: var(--t-text-primary); }
}
.seg-btn.active {
  background: var(--t-bg-surface);
  color: var(--t-text-primary);
  font-weight: 600;
  box-shadow: var(--t-shadow-sm);
}
.seg-num {
  font-size: var(--t-fs-caption);
  color: var(--t-text-muted);
}
.seg-btn.active .seg-num { color: var(--t-text-secondary); }

/* Elevated iOS 26 Grouped Surface */
.list-surface {
  background: var(--t-bg-surface);
  border: 0.5px solid rgba(15, 23, 42, 0.05);
  border-radius: var(--t-r-lg);
  box-shadow: var(--t-shadow-card);
  overflow: hidden;
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--t-sp-4);
  padding: 13px var(--t-sp-4);
  border-bottom: 1px solid var(--t-border-subtle);
  transition: background-color var(--t-dur-fast) var(--t-ease-out);
}
.row:last-child { border-bottom: 0; }
@media (hover: hover) {
  .row:hover { background: var(--t-bg-canvas); }
}
.row-main {
  flex: 1;
  min-width: 0;
  text-decoration: none;
  color: inherit;
  display: block;
}
.row-title {
  font-size: var(--t-fs-body);
  font-weight: 600;
  color: var(--t-text-primary);
  line-height: 1.4;
  overflow-wrap: break-word;
}
@media (hover: hover) {
  .row:not(.broken):hover .row-title { color: var(--t-accent); }
}
.row.broken .row-title { color: var(--t-text-muted); text-decoration: line-through; }

.row-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  margin-top: 4px;
  font-size: var(--t-fs-caption);
  color: var(--t-text-muted);
}
.tag {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 7px;
  border-radius: var(--t-r-pill);
  font-size: var(--t-fs-caption);
  font-weight: 500;
  background: var(--t-bg-subtle);
  color: var(--t-text-secondary);
}
.tag.accent { background: var(--t-accent-soft); color: var(--t-accent); }
.tag.ok { background: var(--t-ok-soft); color: var(--t-ok); }
.tag.danger { background: var(--t-danger-soft); color: var(--t-danger); }
.slug {
  color: var(--t-text-secondary);
  background: var(--t-bg-subtle);
  padding: 1px 6px;
  border-radius: var(--t-r-xs);
}
.id-hash { color: var(--t-text-muted); }

.row-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.btn-ghost {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 30px;
  padding: 0 9px;
  border-radius: var(--t-r-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--t-text-secondary);
  font-size: var(--t-fs-caption);
  font-weight: 500;
  white-space: nowrap;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), color var(--t-dur-fast) var(--t-ease-out), border-color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) {
  .btn-ghost:hover { background: var(--t-bg-subtle); color: var(--t-text-primary); }
}
.btn-ghost:active { transform: scale(0.97); }
.btn-ghost.copied { border-color: var(--t-ok); color: var(--t-ok); background: var(--t-ok-soft); }

.btn-open {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 30px;
  padding: 0 12px;
  border-radius: var(--t-r-sm);
  border: 1px solid var(--t-border-control);
  background: var(--t-bg-surface);
  color: var(--t-text-primary);
  font-size: var(--t-fs-caption);
  font-weight: 500;
  text-decoration: none;
  white-space: nowrap;
  transition: background-color var(--t-dur-fast) var(--t-ease-out), border-color var(--t-dur-fast) var(--t-ease-out);
}
@media (hover: hover) {
  .btn-open:hover { background: var(--t-bg-subtle); border-color: var(--t-border-strong); }
}
.btn-open:active { transform: scale(0.97); }

.btn-disabled {
  display: inline-flex;
  align-items: center;
  height: 30px;
  padding: 0 10px;
  border-radius: var(--t-r-sm);
  background: var(--t-bg-subtle);
  color: var(--t-text-muted);
  font-size: var(--t-fs-caption);
  opacity: 0.55;
  cursor: not-allowed;
}

/* Empty & no-hit states */
.empty {
  padding: 48px var(--t-sp-4);
  text-align: center;
}
.empty-title {
  font-size: var(--t-fs-section);
  font-weight: 600;
  color: var(--t-text-primary);
  margin: 0 0 6px;
}
.empty-desc {
  margin: 0;
  font-size: var(--t-fs-meta);
  color: var(--t-text-secondary);
}
.empty-btn {
  margin-top: var(--t-sp-4);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 34px;
  padding: 0 14px;
  border-radius: var(--t-r-sm);
  background: var(--t-ink-bg);
  color: var(--t-ink-fg);
  font-size: var(--t-fs-meta);
  font-weight: 500;
}

footer {
  margin-top: var(--t-sp-4);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--t-sp-2);
  padding: 0 2px;
  font-size: var(--t-fs-caption);
  color: var(--t-text-muted);
}
footer code {
  font-family: var(--t-font-mono);
  font-size: var(--t-fs-caption);
  color: var(--t-text-secondary);
}

@media (max-width: 680px) {
  .topbar { padding: 0 var(--t-sp-3); }
  .wrap { padding: var(--t-sp-3) var(--t-sp-3) var(--t-sp-6); }
  .toolbar { gap: var(--t-sp-2); margin-bottom: var(--t-sp-3); }
  .search-wrap { flex-basis: 100%; max-width: none; }
  .search-wrap input { height: 40px; font-size: 1rem; }
  .search-kbd { display: none; }
  .toolbar-right { width: 100%; justify-content: space-between; }
  .row { flex-direction: column; align-items: stretch; gap: 10px; padding: var(--t-sp-3); }
  .row-actions { justify-content: flex-end; }
  .btn-sec, .btn-open { height: 34px; padding: 0 12px; font-size: var(--t-fs-meta); }
  .id-hash { display: none; }
  footer { flex-direction: column; align-items: flex-start; gap: 2px; }
}
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <span class="brand-mark" aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/>
      </svg>
    </span>
    <h1>${L.heading}</h1>
    <span class="count-chip mono" id="shown-count">${validCount}</span>
  </div>

  <div class="top-actions">
    <a class="lang-btn" id="lang-toggle" href="?lang=${nextLang}" data-next-lang="${nextLang}" title="${L.langSwitchTitle}" aria-label="${L.langSwitchTitle}">${L.langSwitch}</a>
    <button class="icon-btn" id="copy-url" type="button" data-url="${escapeHtml(`${baseDisplay}/s/`)}" title="${L.copyDirTitle}" aria-label="${L.copyDirTitle}">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
    </button>
    <button class="icon-btn" id="refresh" type="button" title="${L.refreshTitle}" aria-label="${L.refreshTitle}">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>
    </button>
  </div>
</header>

<main class="wrap">
  <div class="toolbar">
    <div class="search-wrap">
      <svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
      <input id="q" type="search" placeholder="${L.searchPlaceholder}" aria-label="${L.searchPlaceholder}" autocomplete="off" spellcheck="false">
      <kbd class="search-kbd mono" id="search-kbd" aria-hidden="true">/</kbd>
      <button type="button" class="search-clear" id="search-clear" aria-label="${L.clearSearch}" hidden>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>
      </button>
    </div>

    <div class="toolbar-right">
      <div class="segmented" id="filters" role="tablist" aria-label="${L.filterAria}">
        <button type="button" class="seg-btn active" role="tab" aria-selected="true" data-kind="all">${L.filterAll}<span class="seg-num mono">${validCount}</span></button>
        <button type="button" class="seg-btn" role="tab" aria-selected="false" data-kind="design">${L.filterDesign}<span class="seg-num mono">${designCount}</span></button>
        ${reportCount > 0 ? `<button type="button" class="seg-btn" role="tab" aria-selected="false" data-kind="report">${L.filterReport}<span class="seg-num mono">${reportCount}</span></button>` : ""}
      </div>
      <span class="shown-stat mono" id="search-count" hidden>${validCount}${L.itemUnit}</span>
    </div>
  </div>

  <div class="list-surface" id="list">
    ${sorted.length > 0 ? rowsHtml : `<div class="empty"><p class="empty-title">${L.emptyTitle}</p><p class="empty-desc">${L.emptyState}</p></div>`}
  </div>

  <footer>
    <span>Paseo Design Hub · <code>${escapeHtml(`${baseDisplay}/s/`)}</code></span>
    <span class="mono">${L.updatedPrefix}${escapeHtml(formatNow(options.generatedAt))}</span>
  </footer>
</main>

<script>
(function () {
  var isEmbedded = false;
  try { isEmbedded = window.self !== window.top; } catch { isEmbedded = true; }
  if (isEmbedded) document.documentElement.classList.add('kw-embed');

  if (isEmbedded) {
    try {
      window.parent.postMessage({ type: 'keyway:ready' }, location.origin);
      window.parent.postMessage({ type: 'keyway:nav', title: '${L.heading}', subTitle: '', canBack: false, path: '' }, location.origin);
    } catch {}
  }

  var q = document.getElementById('q');
  var searchKbd = document.getElementById('search-kbd');
  var searchClear = document.getElementById('search-clear');
  var rows = Array.prototype.slice.call(document.querySelectorAll('.row'));
  var list = document.getElementById('list');
  var shownEl = document.getElementById('shown-count');
  var searchCountEl = document.getElementById('search-count');
  var activeKind = 'all';
  var validTotal = rows.filter(function (r) { return r.dataset.kind !== 'broken'; }).length;

  function syncClearBtn() {
    var hasText = Boolean(q && q.value.trim());
    if (searchClear) searchClear.hidden = !hasText;
    if (searchKbd) searchKbd.hidden = hasText;
  }

  function resetFilters() {
    if (q) q.value = '';
    activeKind = 'all';
    var allBtns = document.querySelectorAll('#filters [data-kind]');
    for (var i = 0; i < allBtns.length; i += 1) {
      var isAll = allBtns[i].dataset.kind === 'all';
      allBtns[i].classList.toggle('active', isAll);
      allBtns[i].setAttribute('aria-selected', isAll ? 'true' : 'false');
    }
    syncClearBtn();
    filter();
  }

  function filter() {
    var rawKey = q ? q.value.trim() : '';
    var key = rawKey.toLowerCase();
    syncClearBtn();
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
    var isFiltered = Boolean(key) || activeKind !== 'all';
    var label = isFiltered ? shown + '/' + base : String(shown);
    if (shownEl) shownEl.textContent = label;
    if (searchCountEl) {
      searchCountEl.hidden = !isFiltered;
      searchCountEl.textContent = label + '${L.itemUnit}';
    }

    var hint = document.getElementById('no-hit');
    if (shown === 0 && (key || activeKind !== 'all')) {
      if (!hint && list) {
        hint = document.createElement('div');
        hint.id = 'no-hit';
        hint.className = 'empty';
        list.appendChild(hint);
      }
      if (hint) {
        hint.textContent = '';
        var p = document.createElement('p');
        p.className = 'empty-desc';
        p.textContent = rawKey ? '${L.noHitPrefix}' + rawKey + '${L.noHitSuffix}' : '${L.noHitFilter}';
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'empty-btn';
        btn.textContent = '${L.clearFilter}';
        btn.addEventListener('click', resetFilters);
        hint.appendChild(p);
        hint.appendChild(btn);
      }
    } else if (hint) {
      hint.remove();
    }
  }
  filter();

  if (q) q.addEventListener('input', filter);
  if (searchClear) searchClear.addEventListener('click', function () {
    if (q) { q.value = ''; q.focus(); }
    filter();
  });

  var filters = document.getElementById('filters');
  if (filters) filters.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-kind]') : null;
    if (!btn) return;
    activeKind = btn.dataset.kind || 'all';
    var all = filters.querySelectorAll('[data-kind]');
    for (var i = 0; i < all.length; i += 1) {
      var on = all[i] === btn;
      all[i].classList.toggle('active', on);
      all[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }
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
    if (isEmbedded && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      var openLink = e.target && e.target.closest ? e.target.closest('a.row-main, a.btn-open') : null;
      if (openLink && openLink.getAttribute('aria-disabled') !== 'true' && openLink.href) {
        e.preventDefault();
        location.replace(openLink.href);
        return;
      }
    }
    var btn = e.target && e.target.closest ? e.target.closest('.copy-share') : null;
    if (!btn) return;
    e.preventDefault();
    var url = new URL(btn.getAttribute('data-share-path') || './', location.href).href;
    copyText(url).then(function (ok) {
      var old = btn.textContent;
      btn.textContent = ok ? '${L.copied}' : '${L.copyFailed}';
      if (ok) btn.classList.add('copied');
      setTimeout(function () { btn.textContent = old; btn.classList.remove('copied'); }, 1300);
    });
  });

  var copyUrlBtn = document.getElementById('copy-url');
  if (copyUrlBtn) copyUrlBtn.addEventListener('click', function () {
    var url = new URL('./', location.href).href;
    copyText(url).then(function (ok) {
      if (!ok) {
        var prevTitle = copyUrlBtn.getAttribute('title') || '';
        copyUrlBtn.setAttribute('title', '${L.copyFailed}');
        setTimeout(function () { copyUrlBtn.setAttribute('title', prevTitle); }, 1300);
        return;
      }
      copyUrlBtn.classList.add('copied');
      setTimeout(function () { copyUrlBtn.classList.remove('copied'); }, 1300);
    });
  });
  var refreshBtn = document.getElementById('refresh');
  if (refreshBtn) refreshBtn.addEventListener('click', function () { location.reload(); });
  var langToggleBtn = document.getElementById('lang-toggle');
  if (langToggleBtn) langToggleBtn.addEventListener('click', function (e) {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var nextLang = langToggleBtn.getAttribute('data-next-lang');
    if (!nextLang) return;
    e.preventDefault();
    try {
      var target = new URL(location.href);
      target.searchParams.set('lang', nextLang);
      var dest = target.pathname + target.search + target.hash;
      if (isEmbedded) location.replace(dest);
      else location.assign(dest);
    } catch {
      location.search = '?lang=' + encodeURIComponent(nextLang);
    }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && q && document.activeElement === q) {
      q.value = '';
      filter();
      q.blur();
    } else if (e.key === '/' && q && document.activeElement !== q && !e.metaKey && !e.ctrlKey) {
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
