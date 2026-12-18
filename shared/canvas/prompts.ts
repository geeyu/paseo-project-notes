import { artboardKind, type Comment, type DesignKind, type Manifest } from "./design";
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
    `Keep existing data-dc-id attributes, keep every clickable element's data-dc-id, and keep every interaction path working in Run mode; the sandbox blocks localStorage and network calls, so keep state in memory. Artboards without a fixed height reflow to ~390px on a phone — keep them responsive with no horizontal overflow (run design_check: it flags a reflowing page without a narrow-screen media query). When done, call design_resolve_comments for "${slug}" with each comment you handled and one line on what you changed for it. Without that tool, mark them resolved in ${directory}/${slug}/comments.json as ${directory}/README.md describes. Run design_check before replying and fix any error it reports.`,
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
    `Use design_create to set it up (read ${directory}/README.md for the conventions), then write each artboard as a complete, self-contained HTML page with local CSS and assets only, under ${directory}/<slug>/. Give the elements I might comment on a data-dc-id. When the request leaves room for interpretation, show 2 or 3 variants as artboards in one group.`,
    "",
    `The user also opens designs on a phone. The phone viewer defaults to the 电脑 view (each page at its designed width, panned and zoomed) and has a 手机 view where an artboard without a fixed height (leave height out of design.json) reflows to ~390px wide; so every page without a height needs responsive CSS (a narrow-screen media query around 820px: grids stack to one column, sidebars become a top bar, tables scroll inside their card, no horizontal body overflow) and the viewport meta tag. Use a fixed height only for phone frames (390x844) or slides.`,
    "",
    `Make it an interactive prototype, not a picture: link the pages to each other with <a href="<file>.html"> (or data-dc-link="<artboard id>" to jump to an artboard by id), write what happens inside a page as inline scripts, and give every clickable element a data-dc-id. It must hold up in the canvas's Run mode (P), where pages are clicked through: the sandbox has an opaque origin, so no localStorage, sessionStorage or network calls — keep state in memory.`,
    "",
    `This is a staged design document in ONE slug, not disconnected screens. Follow the design folder README section "Design document stages": group artboards as 00 总览 / 01 概念 / 02 方案 / 03 流程 / 04 页面 / 05 交付, progress V0 概念 → V1 方案与契约 → V2 完整流程 → V3 页面与状态 → V4 交付与验收, and put a version list with per-version checklists (☑/☐ with IDs), change list and open decisions on the 00-overview artboard. Do not jump to pages before V1/V2 exist; if the brief asks for one stage, stop at that version and leave later versions as pending.`,
    "",
    `Follow the design folder's quality floor: real fields and values (use — instead of a fake 0), text ≥12px and body ≥14px, contrast, focus-visible rings, reduced-motion fallback, no transition: all, 44px touch targets on phone artboards, data-dc-id on every clickable element, phone readability at 390px (no horizontal overflow), and every state designed — default, hover, focus-visible, disabled, empty, loading, error, partial, forbidden and extreme content. Call design_check before replying that it is done, fix every error, and list the interaction paths you built.`,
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
}

/** The message that hands a design to an agent implementing it in the app. */
export function handoffPrompt(input: HandoffDesign): string {
  const { slug, manifest, directory } = input;
  const title = manifest ? `"${manifest.title}"` : `"${slug}"`;
  const lines = [`Implement the design ${title} in ${directory}/${slug}/ as working product code.`, ""];
  if (manifest?.description) lines.push(oneLine(manifest.description, 400), "");
  lines.push("Artboards:");
  if (manifest) {
    for (const artboard of manifest.artboards) {
      if (artboardKind(artboard) !== "html") continue;
      const size = artboard.height ? `${artboard.width}x${artboard.height}` : `${artboard.width} wide, page height`;
      lines.push(`- ${artboard.title} (${artboard.file}, artboard "${artboard.id}"): ${size}`);
    }
  } else lines.push(`- design.json could not be read: ${input.manifestError ?? "unknown error"}`);
  lines.push("", "Interaction paths in the design:");
  const linked = input.links.filter((link) => link.targets.length > 0);
  if (linked.length === 0) lines.push("- The pages do not link to each other.");
  else for (const link of linked) lines.push(`- ${link.file} → ${link.targets.join(", ")}`);
  const open = input.comments.filter((comment) => comment.status !== "resolved");
  lines.push("", `Open comments: ${open.length === 0 ? "none" : open.length}`);
  if (open.length > 0) lines.push("", open.map((comment) => formatComment(comment, manifest)).join("\n\n"));
  if (input.reportUrl) lines.push("", `Design report, with screenshots: ${input.reportUrl}`);
  lines.push(
    "",
    "Requirements:",
    "- Build these screens with the codebase's own components, styles and data flow, and match the design's layout, spacing, type and color rather than only its structure.",
    "- Keep every data-dc-id as that element's stable name while you implement it, and say in your reply which element each one became, so later comments from the design still land on the right place.",
    "- Make the interaction paths work: each link or data-dc-link in the design becomes a real route, tab or transition.",
    "- Cover the states the design shows and the ones the code needs (default, hover, focus-visible, disabled with a reason, empty with its one action, loading, error with retry and kept input, partial failure, forbidden, extreme content), with real data rather than fake zeros, colour never alone, focus-visible rings, reduced-motion fallbacks and 44px touch targets on phone.",
    `- After implementing each artboard, take a screenshot of the result in the same viewport as that artboard (its width, and its height when fixed), then call design_add_reference with slug "${slug}", source set to the screenshot's absolute path, pairWith set to "<artboardId>", and a title saying what was captured. This is required: the canvas shows the implementation beside the design.`,
    "- When you are done, reply with the files you changed, one line per artboard on what you built, and one line per open comment on how you handled it.",
  );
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
    `Set each variable to its new value in the pages' CSS and make it that tweak's default with design_set_tweaks (or in design.json), so the design looks the same without ${TWEAKS_CSS}. Change nothing else.`,
  ].join("\n");
}

/** Asks the agent to pick what is worth tuning in a design and expose it as tweaks. */
export function tweaksPrompt(slug: string, manifest: Manifest | null, directory: string): string {
  const title = manifest ? `"${manifest.title}" ` : "";
  const existing = manifest?.tweaks?.length ? ` It already has ${manifest.tweaks.map((tweak) => tweak.id).join(", ")}; keep those and add what is missing.` : "";
  return [
    `Please add tweaks to the design ${title}in ${directory}/${slug}/: the 3 to 6 values most worth tuning by hand, such as the accent color, spacing, corner radius, type scale or a layout switch.${existing}`,
    "",
    `Make the pages read each one from a CSS custom property on :root, declare them with design_set_tweaks (or in the "tweaks" list of design.json, as ${directory}/README.md describes), keep each default equal to the value in the CSS, and link ${TWEAKS_CSS} last in each page's <head>. Don't change how the design looks at the defaults.`,
  ].join("\n");
}
