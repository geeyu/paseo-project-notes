import { artboardKind, type Comment, type DesignKind, type DesignWorkflowFile, type Manifest } from "./design";
import { cssValue, effectiveValue, prune, TWEAKS_CSS, type TweakValues } from "./tweaks";

/** The agent label that gives an agent the design tools even before its workspace uses the canvas. */
export const ENABLED_LABEL = "design-canvas/enabled";

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** One comment as the agent reads it: where it points, then what the user asked. */
export function formatComment(comment: Comment, manifest: Manifest | null): string {
  const { anchor } = comment;
  const artboard = manifest?.artboards.find((candidate) => candidate.id === anchor.artboardId);
  const where = artboard ? `${artboard.title} (${artboard.file})` : anchor.artboardId;
  const element = anchor.dcId ? `[data-dc-id="${anchor.dcId}"]` : anchor.path;
  const lines = [
    `#${comment.number} on ${where}`,
    `  Element: <${anchor.tag}> ${element}`,
  ];
  if (anchor.text) lines.push(`  Text: "${oneLine(anchor.text, 120)}"`);
  lines.push(`  Comment: ${comment.body.replace(/\n/g, "\n    ")}`);
  if (comment.status === "resolved" && comment.resolution) lines.push(`  Resolved: ${oneLine(comment.resolution, 200)}`);
  return lines.join("\n");
}

/** The message the canvas sends when the user hands over a batch of comments. */
export function commentsPrompt(slug: string, manifest: Manifest | null, comments: readonly Comment[], directory: string): string {
  const title = manifest ? `"${manifest.title}" ` : "";
  return [
    `Please revise the design ${title}in ${directory}/${slug}/ for these ${comments.length === 1 ? "comment" : `${comments.length} comments`} from the Design canvas:`,
    "",
    comments.map((comment) => formatComment(comment, manifest)).join("\n\n"),
    "",
    `Keep existing data-dc-id attributes, keep every clickable element's data-dc-id, and keep every interaction path working in Run mode; the sandbox blocks localStorage and network calls, so keep state in memory. Artboards without a fixed height reflow to ~390px on a phone — keep them responsive with no horizontal overflow (run design_check: it flags a reflowing page without a narrow-screen media query). When done, call design_mutate (op="resolve_comments") for "${slug}" with each comment you handled and one line on what you changed for it. Without that tool, mark them resolved in ${directory}/${slug}/comments.json as ${directory}/README.md describes. Run design_check before replying and fix any error it reports.`,
  ].join("\n");
}

const KIND_NAMES: Record<DesignKind, string> = {
  prototype: "high-fidelity prototype",
  wireframe: "low-fidelity wireframe",
  "one-pager": "one-pager",
  slides: "slide deck, one artboard per slide",
  other: "design",
  report: "report",
};

/** The message that starts a new design; `directory` is the workspace's absolute design folder. */
export function newDesignPrompt(brief: string, directory: string, kind?: DesignKind): string {
  return [
    "Create a new design on the Design canvas:",
    "",
    brief.trim(),
    ...(kind ? ["", `Make it a ${KIND_NAMES[kind]} (kind "${kind}" in design_create).`] : []),
    "",
    `Use design_create to set it up (read ${directory}/README.md for the canvas conventions), then write each artboard as a complete, self-contained HTML page with local CSS and assets only, under ${directory}/<slug>/. Give every clickable or reviewable element a stable data-dc-id. Produce 1 recommended direction by default; only add 2–3 variant artboards in one group when the user explicitly asks to compare options.`,
    "",
    `The user also opens designs on a phone. The phone viewer defaults to the 电脑 view (each page at its designed width, panned and zoomed) and has a 手机 view where an artboard without a fixed height (leave height out of design.json) reflows to ~390px wide; so every page without a height needs responsive CSS (a narrow-screen media query around 820px: grids stack to one column, sidebars become a top bar, tables scroll inside their card, no horizontal body overflow) and the viewport meta tag. Use a fixed height only for phone frames (390x844) or slides.`,
    "",
    `Make it an interactive prototype, not a picture: link the pages to each other with <a href="<file>.html"> (or data-dc-link="<artboard id>" to jump to an artboard by id), write what happens inside a page as inline scripts, and give every clickable element a data-dc-id. It must hold up in the canvas's Run mode (P), where pages are clicked through: the sandbox has an opaque origin, so no localStorage, sessionStorage or network calls — keep state in memory.`,
    "",
    `Choose design mode and depth by task scope (never force heavy boilerplate onto a small request, and never mix UI prototype rules with backend tech-spec rules): for UI/UX screens use kind "prototype"/"wireframe" (1–2 artboards for light tweaks, or staged flow/screens with full visual states for full features); for technical architecture / DB / API specs use kind "one-pager"/"report" without a "screens" stage, read the target repo's AGENTS.md and existing sibling implementations first (no invented parallel concepts), and split orthogonally across flowchart/sequence, system architecture/isolation, ER+interactive DDL, and interactive API Explorer. Record blocking open questions via design_mutate (op="add_decision") and attach structured reviews or reports via design_mutate (op="add_report") so the user can decide on "00 总览与决策".`,
    "",
    `Follow the canvas quality floor: real fields and values (use — instead of a fake 0), text ≥12px and body ≥14px, contrast, focus-visible rings, reduced-motion fallback, no transition: all, 44px touch targets on phone artboards, data-dc-id on every clickable element, phone readability at 390px (no horizontal overflow), and all required states designed. Run design_check before calling design_transition (action="submit_review"), fix every error, and list the interaction paths you built.`,
  ].join("\n");
}

/** The block appended to a launch prompt when 新建设计 supplied a requirement; empty for a blank brief. */
export function designBriefBlock(brief: string): string {
  const text = brief.trim();
  return text ? `\n\n【设计要求】\n${text}` : "";
}

/** The message that asks a task's conversation to create a fresh design from a requirement typed in the detail. */
export function taskDesignPrompt(brief: string): string {
  return [
    "请为本任务在 Design canvas 上新建一份独立设计稿并绘制，完成后提交评审。",
    "",
    `设计要求：\n${brief.trim()}`,
    "",
    "调用 pm_query(entity=\"designs\") / design_create 等设计画布工具创建并编写画板，给可批注元素加 data-dc-id；关键未决项用 design_mutate(op=\"add_decision\") 登记，完成后跑通 design_check 再调用 design_transition(action=\"submit_review\") 提交评审。",
  ].join("\n");
}

/** How one of a design's pages links onward: the pages or artboards it leads to. */
export interface HandoffLink {
  file: string;
  targets: string[];
}

export interface HandoffDesign {
  slug: string;
  /** The absolute folder holding this workspace's designs. */
  directory: string;
  manifest: Manifest | null;
  /** Why design.json could not be read; null when it is fine. */
  manifestError: string | null;
  links: readonly HandoffLink[];
  comments: readonly Comment[];
  /** The report the design was published to, when it was. */
  reportUrl?: string;
  /** The design's lifecycle file, for the confirmed baseline and settled decisions. */
  workflow?: DesignWorkflowFile | null;
  /** Optional formatted implementation-stage skill guidance resolved from workflows.json. */
  skillGuidance?: string;
}

function isTechnicalSpecDesign(manifest: Manifest | null): boolean {
  if (!manifest) return false;
  if (manifest.stages && manifest.stages.length > 0) {
    const hasScreens = manifest.stages.some((stage) => stage.kind === "screens");
    const hasTech = manifest.stages.some(
      (stage) => stage.kind === "structure" || stage.kind === "concept" || stage.kind === "flow",
    );
    if (!hasScreens && hasTech) return true;
  }
  return manifest.kind === "one-pager" || manifest.kind === "report";
}

/** The message that hands a confirmed design to the conversation implementing it in the app. */
export function handoffPrompt(input: HandoffDesign): string {
  const { slug, manifest, directory, workflow } = input;
  const title = manifest ? `"${manifest.title}"` : `"${slug}"`;
  const lines = [`设计稿 ${title} 已确认，请按确认稿进入开发实施。`, "", `设计目录：${directory}/${slug}/`];
  if (workflow?.activeBaseline) lines.push(`确认基线：${workflow.activeBaseline}`);
  const resolved = (workflow?.decisions ?? []).filter((decision) => decision.status === "resolved");
  if (resolved.length > 0) {
    lines.push("", "已拍板决策：");
    for (const decision of resolved) {
      const option = decision.options.find((candidate) => candidate.id === decision.chosenOptionId);
      const note = decision.resolutionNote ? `（${oneLine(decision.resolutionNote, 160)}）` : "";
      lines.push(`- ${decision.title}：${option?.label ?? decision.chosenOptionId ?? "已确认"}${note}`);
    }
  }
  lines.push("", "画板：");
  if (manifest) {
    for (const artboard of manifest.artboards) {
      if (artboardKind(artboard) !== "html") continue;
      const size = artboard.height ? `${artboard.width}x${artboard.height}` : `${artboard.width} 宽，页高自适应`;
      lines.push(`- ${artboard.title}（${artboard.file}，画板 "${artboard.id}"）：${size}`);
    }
  } else lines.push(`- design.json 读取失败：${input.manifestError ?? "unknown error"}`);
  const linked = input.links.filter((link) => link.targets.length > 0);
  if (linked.length > 0) {
    lines.push("", "交互路径：");
    for (const link of linked) lines.push(`- ${link.file} → ${link.targets.join(", ")}`);
  }
  const open = input.comments.filter((comment) => comment.status !== "resolved");
  if (open.length > 0) {
    lines.push("", `待处理评论（${open.length}）：`, "", open.map((comment) => formatComment(comment, manifest)).join("\n\n"));
  }
  if (input.reportUrl) lines.push("", `设计报告（含截图）：${input.reportUrl}`);
  if (isTechnicalSpecDesign(manifest)) {
    lines.push(
      "",
      "要求（技术方案设计稿）：",
      "- 以上确认基线、已拍板决策与画板即为已签字的技术设计事实源（不再重复追问已拍板项）；按变更规模进入实施。",
      "- 严格逐字对齐画板中的接口路径、入参/出参结构、错误码、签名分隔符、时间戳单位、DDL/索引与隔离边界；不自造平行概念或未约定字段。",
      "- 落齐鉴权兜底、并发/事务不变量与跨仓真实源码边界；完成独立只读复核并跑通真实请求回归（技术方案稿无需 UI 像素还原与画板截图回贴）。",
    );
  } else {
    lines.push(
      "",
      "要求：",
      "- 以上确认基线、已拍板决策与画板即为已签字的设计事实源（不再重复追问已拍板项）；按变更规模补齐必要技术契约后进入实施。",
      "- 用代码库自己的组件、样式和数据流实现，按设计的布局、间距、字体和颜色还原。",
      "- 保留每个 data-dc-id 作为元素稳定标识，并接通交互路径；覆盖默认、悬停、聚焦、禁用、空、加载、错误、部分失败、无权限和极端内容等状态。",
      `- 每个画板实现后在对应视口截图，并调用 design_mutate（op="add_reference"，兼容旧名 design_add_reference；designId "${slug}"，source 为截图绝对路径，pairWith 为画板 id）；完成后回复改动文件、各画板实现说明和待处理评论处理说明。`,
    );
  }
  const guidance = input.skillGuidance?.trim();
  if (guidance) lines.push("", guidance);
  return lines.join("\n");
}

/** The tweaks with their current values, one per line, for the agent. */
export function formatTweaks(manifest: Manifest, values: TweakValues): string {
  const tweaks = manifest.tweaks ?? [];
  if (tweaks.length === 0) return "No tweaks declared.";
  return tweaks
    .map((tweak) => {
      const value = effectiveValue(tweak, values);
      const changed = tweak.id in values ? ` (default ${cssValue(tweak, tweak.default)})` : "";
      return `- ${tweak.id} "${tweak.label}": ${tweak.var} = ${cssValue(tweak, value)}${changed}`;
    })
    .join("\n");
}

/** Asks the agent to make the values set on the canvas the design's own, so it keeps its look without them. */
export function applyTweaksPrompt(slug: string, manifest: Manifest, values: TweakValues, directory: string): string {
  const tweaks = manifest.tweaks ?? [];
  const changed = prune(tweaks, values);
  const lines = tweaks
    .filter((tweak) => tweak.id in changed)
    .map((tweak) => `- ${tweak.id} "${tweak.label}": ${tweak.var} = ${cssValue(tweak, changed[tweak.id]!)} (now ${cssValue(tweak, tweak.default)})`);
  return [
    `Please make these tweak values from the Design canvas part of the design "${manifest.title}" in ${directory}/${slug}/:`,
    "",
    lines.join("\n"),
    "",
    `Set each variable to its new value in the pages' CSS and make it that tweak's default with design_mutate (op="set_tweaks", or in design.json), so the design looks the same without ${TWEAKS_CSS}. Change nothing else.`,
  ].join("\n");
}

/** Asks the agent to pick what is worth tuning in a design and expose it as tweaks. */
export function tweaksPrompt(slug: string, manifest: Manifest | null, directory: string): string {
  const title = manifest ? `"${manifest.title}" ` : "";
  const existing = manifest?.tweaks?.length ? ` It already has ${manifest.tweaks.map((tweak) => tweak.id).join(", ")}; keep those and add what is missing.` : "";
  return [
    `Please add tweaks to the design ${title}in ${directory}/${slug}/: the 3 to 6 values most worth tuning by hand, such as the accent color, spacing, corner radius, type scale or a layout switch.${existing}`,
    "",
    `Make the pages read each one from a CSS custom property on :root, declare them with design_mutate (op="set_tweaks", or in the "tweaks" list of design.json, as ${directory}/README.md describes), keep each default equal to the value in the CSS, and link ${TWEAKS_CSS} last in each page's <head>. Don't change how the design looks at the defaults.`,
  ].join("\n");
}
