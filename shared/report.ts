import {
  resolveSpaceDisplayTitle,
  sanitizeDisplayTitle,
  shortEntityTag,
} from "./display-labels";
import { escapeHtml, safeJsonForScript } from "./html-utils";
import { renderDesignShareHtml } from "./design-share-html";
import type { ExportSnapshot, ReportDesign, ReportLaunch, ReportNote, ReportScope, ReportSpacePage } from "./report-schema";

export { escapeHtml, safeJsonForScript };
export * from "./report-schema";

/**
 * Report HTML renderers and path sanitizers shared by the export builder, the static viewer and the CLI.
 * Client chunks import pure schemas and URL helpers from `./report-schema` to avoid bundling HTML renderers.
 * Nothing here may reference a remote resource: exported pages must open offline.
 */

/** Replacement written wherever a machine-local absolute path is found. */
export const LOCAL_PATH_PLACEHOLDER = "<local-path>";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const PATH_TAIL = `[^\\s"'<>\`()\\[\\]{}]*`;
const STRIP_ABSOLUTE = /(?<![\w.:/-])(?:\/(?:Users|home|private|var|tmp|opt|Volumes|mnt|srv)\/[^\s"'`<>()[\]{}]+|[A-Za-z]:\\[^\s"'`<>()[\]{}]+)/g;
const STRIP_FILE_URL = /file:\/\/\/[^\s"'`<>()[\]{}]+/gi;
const STRIP_HOME = /(?<![\w])~\/[^\s"'`<>()[\]{}]+/g;

/**
 * Replaces machine-local absolute paths with `<local-path>`. Known roots are matched whole (so a path under the
 * home folder becomes one placeholder); the generic pass covers other Unix/macOS and Windows paths.
 */
export function sanitizeLocalPaths<T>(value: T, roots: readonly string[] = []): T {
  const known = [...new Set(roots.map(root => root.trim()).filter(root => root.length > 1 && root !== "/"))]
    .sort((a, b) => b.length - a.length);
  const patterns = known.map(root => new RegExp(`${escapeRegExp(root)}(?![A-Za-z0-9._-])(?:[/\\\\]${PATH_TAIL})?`, "g"));
  const clean = (text: string): string => {
    let result = text;
    for (const pattern of patterns) result = result.replace(pattern, LOCAL_PATH_PLACEHOLDER);
    return result
      .replace(STRIP_FILE_URL, LOCAL_PATH_PLACEHOLDER)
      .replace(STRIP_HOME, LOCAL_PATH_PLACEHOLDER)
      .replace(STRIP_ABSOLUTE, LOCAL_PATH_PLACEHOLDER);
  };
  const walk = (input: unknown): unknown => {
    if (typeof input === "string") return clean(input);
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === "object") {
      const output: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(input as Record<string, unknown>)) output[key] = walk(item);
      return output;
    }
    return input;
  };
  return walk(value) as T;
}

/** An artboard file is a relative path inside its design folder; refuse anything that could climb out. */
export function isSafeRelativeFile(file: string): boolean {
  if (!file || file.startsWith("/") || file.includes("\\") || file.includes("\0")) return false;
  const segments = file.split("/");
  return segments.every(segment => segment.length > 0 && segment !== "." && segment !== "..");
}

function encodePath(file: string): string {
  return file.split("/").map(segment => encodeURIComponent(segment)).join("/");
}

// Labels inside the offline export pages are report data, always rendered in Chinese regardless of plugin language.
const L = {
  board: "看板", // i18n-ignore
  pool: "需求池", // i18n-ignore
  design: "设计稿", // i18n-ignore
  highPriority: "高优先级", // i18n-ignore
  poolPrefix: "池：", // i18n-ignore
  duePrefix: "截止：", // i18n-ignore
  openDirect: "直接打开", // i18n-ignore
  snapshot: "快照 ", // i18n-ignore
  noArtboards: "无画板", // i18n-ignore
  emptyNotes: "没有导出的记录。", // i18n-ignore
  emptyDesigns: "没有导出的设计稿。", // i18n-ignore
  spacePages: "Space 页面清单", // i18n-ignore
  launches: "启动记录", // i18n-ignore
  scope: "范围：", // i18n-ignore
  snapshotAt: "快照时间：", // i18n-ignore
  exportId: "导出 ID：", // i18n-ignore
  readonly: "只读", // i18n-ignore
  filterPlaceholder: "筛选记录标题、正文或标签", // i18n-ignore
  filterLabel: "筛选记录", // i18n-ignore
  designs: "设计稿", // i18n-ignore
  notes: "记录", // i18n-ignore
  footer: "由 Project Notes 导出；此页面离线可用，所有资源均为本地文件。分享链接中的页面只读，不能编辑看板或触发生成。", // i18n-ignore
  playerTitle: "设计稿播放器", // i18n-ignore
  designTitle: "设计稿", // i18n-ignore
  openInTab: "在新标签打开", // i18n-ignore
  backToIndex: "返回索引", // i18n-ignore
  playerEmpty: "导出包中没有可交互的设计文件。", // i18n-ignore
  comments: "评论", // i18n-ignore
  openParen: "（", // i18n-ignore
  closeParen: "）", // i18n-ignore
  stageTitle: "设计画板", // i18n-ignore
  docSuffix: " · 设计稿", // i18n-ignore
  tasks: "选定任务", // i18n-ignore
  inbox: "未分类", // i18n-ignore
  untitledSpace: "未命名会话", // i18n-ignore
  archivedSpace: "已归档会话", // i18n-ignore
  launchRecord: "启动记录", // i18n-ignore
  sessionFallback: "会话", // i18n-ignore
};

const LAUNCH_LIFECYCLE_STATUSES = new Set([
  "started",
  "starting",
  "launching",
  "running",
  "queued",
  "idle",
  "ended",
  "archived",
  "failed",
  "rejected",
  "done",
]);

function cleanProjectLabel(name: string | null | undefined, id: string | null | undefined): string {
  const cleanName = sanitizeDisplayTitle(name, { allowPlaceholder: true });
  if (cleanName) return cleanName;
  const rawId = typeof id === "string" ? id.trim() : "";
  if (rawId === "__inbox__") return L.inbox;
  return sanitizeDisplayTitle(rawId, { allowPlaceholder: true }) ?? "";
}

function cleanPoolLabel(poolName: string | null | undefined): string {
  return sanitizeDisplayTitle(poolName, { allowPlaceholder: true }) ?? "";
}

function renderSpacePageCard(page: ReportSpacePage): string {
  const pageTitle =
    sanitizeDisplayTitle(page.title, { allowPlaceholder: true })
    ?? (page.pageId ? `${L.sessionFallback} ${shortEntityTag(page.pageId)}` : L.sessionFallback);
  const spaceLabel = resolveSpaceDisplayTitle({
    wsTitle: page.spaceTitle,
    wsName: page.spaceId,
    archived: page.status === "archived",
    untitledFallback: L.untitledSpace,
    archivedFallback: L.archivedSpace,
  });
  const pills = [spaceLabel, page.stage ?? "", page.status ?? ""].filter(Boolean);
  return `<article class="card"><h3>${escapeHtml(pageTitle)}</h3><div class="sub">${pills.map(item => `<span class="pill">${escapeHtml(item)}</span>`).join("")}</div></article>`;
}

function renderLaunchCard(launch: ReportLaunch, noteTitleById: ReadonlyMap<string, string>): string {
  const linkedNoteTitle = launch.itemId
    ? sanitizeDisplayTitle(noteTitleById.get(launch.itemId), { allowPlaceholder: true })
    : null;
  const cleanStage = sanitizeDisplayTitle(launch.stage, { allowPlaceholder: true });
  const stageHeading = cleanStage && !LAUNCH_LIFECYCLE_STATUSES.has(cleanStage.toLowerCase()) ? cleanStage : null;
  const heading =
    linkedNoteTitle
    ?? stageHeading
    ?? (launch.launchId ? `${L.launchRecord} ${shortEntityTag(launch.launchId)}` : L.launchRecord);
  const pills: string[] = [];
  if (cleanStage && cleanStage !== heading) pills.push(cleanStage);
  if (launch.status && launch.status !== heading && launch.status !== cleanStage) pills.push(launch.status);
  const dateText = formatDate(launch.createdAt);
  if (dateText) pills.push(dateText);
  return `<article class="card"><h3>${escapeHtml(heading)}</h3><div class="sub">${pills.map(item => `<span class="pill">${escapeHtml(item)}</span>`).join("")}</div></article>`;
}

function scopeLabel(scope: ReportScope): string {
  return scope === "board" ? L.board : scope === "pool" ? L.pool : scope === "tasks" ? L.tasks : L.design;
}

function formatDate(value: string | undefined | null): string {
  if (!value) return "";
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString().replace("T", " ").slice(0, 16) + " UTC" : value;
}

const SHARED_STYLE = `
:root { color-scheme: light dark; --bg:#f6f7f9; --panel:#fff; --ink:#1c2430; --muted:#647083; --line:#dfe4ea; --accent:#2563eb; --pill:#eef2f7; --warn:#b45309; }
@media (prefers-color-scheme: dark) { :root { --bg:#11151c; --panel:#181e28; --ink:#e8edf4; --muted:#9aa7b8; --line:#2a3442; --accent:#7aa7ff; --pill:#232c3a; --warn:#f2b45c; } }
* { box-sizing: border-box; }
html, body { margin:0; padding:0; }
body { background:var(--bg); color:var(--ink); font: 14px/1.6 system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
a { color: var(--accent); }
header.page { padding:24px 28px 12px; }
header.page h1 { margin:0 0 6px; font-size:22px; }
header.page .meta { color:var(--muted); font-size:13px; display:flex; flex-wrap:wrap; gap:8px 16px; }
main { padding: 8px 28px 40px; max-width: 1200px; }
section { margin-top: 24px; }
section > h2 { font-size:16px; margin:0 0 12px; }
.cards { display:grid; gap:12px; }
.card { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px 16px; }
.card h3 { margin:0 0 6px; font-size:15px; }
.card .sub { color:var(--muted); font-size:12px; display:flex; flex-wrap:wrap; gap:6px 12px; margin-bottom:6px; }
.pill { display:inline-block; background:var(--pill); border-radius:999px; padding:1px 8px; font-size:12px; color:var(--muted); }
.body { white-space:pre-wrap; word-break:break-word; margin:8px 0 0; }
.tags { display:flex; flex-wrap:wrap; gap:6px; margin-top:8px; }
.comments { margin-top:10px; padding-top:8px; border-top:1px dashed var(--line); }
.comments h4 { margin:0 0 4px; font-size:13px; color:var(--muted); }
.comments ul { margin:0; padding-left:18px; }
.artboards { display:flex; flex-wrap:wrap; gap:8px; margin-top:10px; }
.artboards a, .artboards span { border:1px solid var(--line); border-radius:8px; padding:6px 10px; text-decoration:none; font-size:13px; background:var(--bg); }
.artboards span { color:var(--muted); }
.empty { color:var(--muted); }
.toolbar { display:flex; gap:10px; align-items:center; margin: 0 0 14px; flex-wrap:wrap; }
.toolbar input { flex:1 1 220px; min-width:180px; padding:8px 10px; border:1px solid var(--line); border-radius:8px; background:var(--panel); color:var(--ink); font:inherit; }
footer.page { color:var(--muted); font-size:12px; padding: 0 28px 28px; }
@media (max-width: 640px) { header.page, main, footer.page { padding-left:14px; padding-right:14px; } }
`.trim();

function renderNoteCard(note: ReportNote): string {
  const tags = note.tags.length ? `<div class="tags">${note.tags.map(tag => `<span class="pill">${escapeHtml(tag)}</span>`).join("")}</div>` : "";
  const comments = note.comments?.length
    ? `<div class="comments"><h4>${L.comments}${L.openParen}${note.comments.length}${L.closeParen}</h4><ul>${note.comments.map(comment => `<li>${escapeHtml(comment.body)}${comment.resolution ? ` <span class="pill">${escapeHtml(comment.resolution)}</span>` : ""}</li>`).join("")}</ul></div>`
    : "";
  const projectLabel = cleanProjectLabel(note.projectName, note.projectId);
  const poolLabel = cleanPoolLabel(note.poolName);
  const meta = [
    projectLabel,
    note.status,
    note.kind,
    note.priority === "high" ? L.highPriority : "",
    poolLabel ? `${L.poolPrefix}${poolLabel}` : "",
    note.workType ?? "",
    note.due ? `${L.duePrefix}${note.due}` : "",
    formatDate(note.updatedAt),
  ].filter(Boolean);
  return `<article class="card note-card" data-text="${escapeHtml(`${note.title} ${note.body} ${note.tags.join(" ")}`)}">
  <h3>${escapeHtml(note.title)}</h3>
  <div class="sub">${meta.map(item => `<span class="pill">${escapeHtml(item)}</span>`).join("")}</div>
  ${note.body ? `<div class="body">${escapeHtml(note.body)}</div>` : ""}
  ${tags}
  ${comments}
</article>`;
}

function renderDesignCard(design: ReportDesign): string {
  const rawExportPath = design.exportPath ?? null;
  const exportPath = rawExportPath && isSafeRelativeFile(rawExportPath) ? rawExportPath : null;
  const artboards = design.artboards.map(artboard => {
    const safeFile = isSafeRelativeFile(artboard.file);
    if (exportPath && safeFile) {
      const player = `player.html?design=${encodeURIComponent(`${design.key}/${design.slug}`)}&artboard=${encodeURIComponent(artboard.id)}`;
      const direct = `${encodePath(exportPath)}/${encodePath(artboard.file)}`;
      return `<a href="${escapeHtml(player)}">${escapeHtml(artboard.title)}</a><a href="${escapeHtml(direct)}" target="_blank" rel="noopener">${L.openDirect}</a>`;
    }
    return `<span>${escapeHtml(artboard.title)}</span>`;
  }).join("");
  const comments = design.comments?.length
    ? `<div class="comments"><h4>${L.comments}${L.openParen}${design.comments.length}${L.closeParen}</h4><ul>${design.comments.map(comment => `<li>${escapeHtml(comment.body)}${comment.resolution ? ` <span class="pill">${escapeHtml(comment.resolution)}</span>` : ""}</li>`).join("")}</ul></div>`
    : "";
  const designMeta = [
    sanitizeDisplayTitle(design.slug, { allowPlaceholder: true }) ?? "",
    design.kind ?? "",
    design.lastCommit ? `${L.snapshot}${design.lastCommit.slice(0, 8)}` : "",
  ].filter(Boolean);
  return `<article class="card design-card">
  <h3>${escapeHtml(design.title)}</h3>
  <div class="sub">${designMeta.map(item => `<span class="pill">${escapeHtml(item)}</span>`).join("")}</div>
  ${design.description ? `<div class="body">${escapeHtml(design.description)}</div>` : ""}
  <div class="artboards">${artboards || `<span class="empty">${L.noArtboards}</span>`}</div>
  ${comments}
</article>`;
}

/** Offline, read-only index page. Inline style and script only; no remote font, script or image. */
export function renderReportIndexHtml(snapshot: ExportSnapshot): string {
  const singleDesign = snapshot.scope === "design" && snapshot.designs.length === 1 ? snapshot.designs[0] : null;
  if (singleDesign?.exportPath && isSafeRelativeFile(singleDesign.exportPath)) {
    return renderDesignShareHtml(snapshot, singleDesign);
  }
  const notesMarkup = snapshot.notes.length
    ? snapshot.notes.map(renderNoteCard).join("\n")
    : `<p class="empty">${L.emptyNotes}</p>`;
  const designsMarkup = snapshot.designs.length
    ? snapshot.designs.map(renderDesignCard).join("\n")
    : `<p class="empty">${L.emptyDesigns}</p>`;
  const noteTitleById = new Map(snapshot.notes.map(note => [note.id, note.title]));
  const pagesMarkup = snapshot.spacePages?.length
    ? `<section><h2>${L.spacePages}${L.openParen}${snapshot.spacePages.length}${L.closeParen}</h2><div class="cards">${snapshot.spacePages.map(renderSpacePageCard).join("")}</div></section>`
    : "";
  const launchesMarkup = snapshot.launches?.length
    ? `<section><h2>${L.launches}${L.openParen}${snapshot.launches.length}${L.closeParen}</h2><div class="cards">${snapshot.launches.map(launch => renderLaunchCard(launch, noteTitleById)).join("")}</div></section>`
    : "";
  const playerData = snapshot.designs.map(design => ({
    id: `${design.key}/${design.slug}`,
    slug: design.slug,
    title: design.title,
    exportPath: design.exportPath && isSafeRelativeFile(design.exportPath) ? design.exportPath : null,
    artboards: design.artboards,
  }));
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(snapshot.title)}</title>
<style>${SHARED_STYLE}</style>
</head>
<body>
<header class="page">
  <h1>${escapeHtml(snapshot.title)}</h1>
  <div class="meta"><span>${L.scope}${escapeHtml(scopeLabel(snapshot.scope))}</span><span>${L.snapshotAt}${escapeHtml(formatDate(snapshot.snapshotAt))}</span><span>${L.exportId}${escapeHtml(shortEntityTag(snapshot.id))}</span><span>${L.readonly}</span></div>
</header>
<main>
  <div class="toolbar"><input id="filter" type="search" placeholder="${L.filterPlaceholder}" aria-label="${L.filterLabel}"></div>
  <section id="designs">
    <h2>${L.designs}${L.openParen}${snapshot.designs.length}${L.closeParen}</h2>
    <div class="cards">${designsMarkup}</div>
  </section>
  <section id="notes">
    <h2>${L.notes}${L.openParen}${snapshot.notes.length}${L.closeParen}</h2>
    <div class="cards" id="note-list">${notesMarkup}</div>
  </section>
  ${pagesMarkup}
  ${launchesMarkup}
</main>
<footer class="page">${L.footer}</footer>
<script>
window.__REPORT__ = ${safeJsonForScript({ id: snapshot.id, designs: playerData })};
(function () {
  var input = document.getElementById("filter");
  if (!input) return;
  var cards = Array.prototype.slice.call(document.querySelectorAll(".note-card"));
  input.addEventListener("input", function () {
    var query = input.value.trim().toLowerCase();
    cards.forEach(function (card) {
      var text = (card.getAttribute("data-text") || "").toLowerCase();
      card.style.display = !query || text.indexOf(query) !== -1 ? "" : "none";
    });
  });
})();
</script>
</body>
</html>
`;
}

/** Interactive, offline artboard player: picks a design and an artboard, shows it in an iframe. */
export function renderDesignPlayerHtml(snapshot: ExportSnapshot): string {
  const data = snapshot.designs
    .filter(design => Boolean(design.exportPath && isSafeRelativeFile(design.exportPath)))
    .map(design => ({
      id: `${design.key}/${design.slug}`,
      title: design.title,
      exportPath: design.exportPath!,
      artboards: design.artboards.map(artboard => ({
        id: artboard.id,
        title: artboard.title,
        file: artboard.file,
        safe: isSafeRelativeFile(artboard.file),
      })),
    }));
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${L.playerTitle} · ${escapeHtml(snapshot.title)}</title>
<style>
${SHARED_STYLE}
body { display:flex; flex-direction:column; height:100vh; overflow:hidden; }
.bar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:10px 14px; background:var(--panel); border-bottom:1px solid var(--line); }
.bar h1 { font-size:15px; margin:0 auto 0 0; }
.bar a { font-size:13px; }
#boards { display:flex; gap:6px; flex-wrap:wrap; padding:10px 14px; border-bottom:1px solid var(--line); background:var(--bg); }
#boards button { border:1px solid var(--line); background:var(--panel); color:var(--ink); border-radius:8px; padding:6px 10px; font:inherit; cursor:pointer; }
#boards button[aria-pressed="true"] { border-color:var(--accent); color:var(--accent); }
#stage { flex:1; width:100%; border:0; background:#fff; }
.empty-state { padding:40px; color:var(--muted); }
</style>
</head>
<body>
<div class="bar"><h1 id="design-title">${L.designTitle}</h1><a id="open-direct" target="_blank" rel="noopener" hidden>${L.openInTab}</a><a href="index.html">${L.backToIndex}</a></div>
<div id="boards"></div>
<iframe id="stage" title="${L.stageTitle}" sandbox="allow-scripts"></iframe>
<div id="empty" class="empty-state" hidden>${L.playerEmpty}</div>
<script>
window.__REPORT__ = ${safeJsonForScript({ title: snapshot.title, designs: data })};
(function () {
  var designs = (window.__REPORT__ && window.__REPORT__.designs) || [];
  var params = new URLSearchParams(location.search);
  var wanted = params.get("design") || "";
  var wantedBoard = params.get("artboard") || "";
  var boards = document.getElementById("boards");
  var stage = document.getElementById("stage");
  var title = document.getElementById("design-title");
  var openDirect = document.getElementById("open-direct");
  if (!designs.length) {
    boards.hidden = true; stage.hidden = true;
    document.getElementById("empty").hidden = false;
    return;
  }
  var design = designs.filter(function (item) { return item.id === wanted || item.slug === wanted; })[0] || designs[0];
  title.textContent = design.title;
  document.title = design.title + "${L.docSuffix}";
  function srcOf(artboard) {
    return String(design.exportPath).replace(/\\/+$/, "").split("/").map(encodeURIComponent).join("/") + "/" + artboard.file.split("/").map(encodeURIComponent).join("/");
  }
  function select(artboard) {
    stage.src = srcOf(artboard);
    openDirect.href = stage.src;
    openDirect.hidden = false;
    Array.prototype.forEach.call(boards.querySelectorAll("button"), function (button) {
      button.setAttribute("aria-pressed", button.getAttribute("data-id") === artboard.id ? "true" : "false");
    });
  }
  var available = design.artboards.filter(function (artboard) { return artboard.safe; });
  if (!available.length) {
    boards.hidden = true; stage.hidden = true;
    document.getElementById("empty").hidden = false;
    return;
  }
  var chosen = available.filter(function (artboard) { return artboard.id === wantedBoard; })[0] || available[0];
  available.forEach(function (artboard) {
    var button = document.createElement("button");
    button.type = "button";
    button.setAttribute("data-id", artboard.id);
    button.textContent = artboard.title;
    button.addEventListener("click", function () { select(artboard); });
    boards.appendChild(button);
  });
  select(chosen);
})();
</script>
</body>
</html>
`;
}
