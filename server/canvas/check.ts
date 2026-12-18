/**
 * Deterministic checks for a design's pages: the floor a prototype must clear before it is handed
 * over. Each rule maps to something the canvas sandbox or the review quality bar makes mandatory,
 * so every finding is actionable by editing the page. Nothing here judges taste.
 */

export type FindingLevel = "error" | "warn";

export interface Finding {
  file: string;
  line: number;
  rule: string;
  level: FindingLevel;
  message: string;
}

interface Rule {
  id: string;
  level: FindingLevel;
  message: string;
  /** HTML-only rules inspect markup; style rules also run over linked stylesheets. */
  htmlOnly?: boolean;
  /** Runs over the HTML or stylesheet source. Returns match indexes with the matched text. */
  scan: (source: string) => { index: number; text: string }[];
}

/** A page's HTML or an external stylesheet it links. */
export type CheckSource =
  | { file: string; html: string; css?: undefined; reflow?: boolean }
  | { file: string; css: string; html?: undefined; reflow?: boolean };

function allMatches(html: string, pattern: RegExp): { index: number; text: string }[] {
  const out: { index: number; text: string }[] = [];
  const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  for (let match = re.exec(html); match !== null; match = re.exec(html)) {
    out.push({ index: match.index, text: match[0] });
    if (match[0].length === 0) re.lastIndex += 1;
  }
  return out;
}

function lineAt(html: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < html.length; i += 1) if (html.charCodeAt(i) === 10) line += 1;
  return line;
}

/** Form controls and buttons that have no data-dc-id, so comments cannot anchor on them. */
function controlsWithoutDcId(html: string): { index: number; text: string }[] {
  const out: { index: number; text: string }[] = [];
  const re = /<(?:button|input|select|textarea)\b[^>]*>/gi;
  for (let match = re.exec(html); match !== null; match = re.exec(html)) {
    if (!/\bdata-dc-id\s*=/.test(match[0])) out.push({ index: match.index, text: (match[0] ?? "").slice(0, 80) });
  }
  return out;
}

/** Elements whose visible text is empty, so an icon-only control needs an accessible name. */
function unnamedButtons(html: string): { index: number; text: string }[] {
  const out: { index: number; text: string }[] = [];
  const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  for (let match = re.exec(html); match !== null; match = re.exec(html)) {
    const attrs = match[1] ?? "";
    if (/\b(?:aria-label|aria-labelledby|title)\s*=/.test(attrs)) continue;
    const text = (match[2] ?? "").replace(/<[^>]*>/g, "").replace(/&[a-z#0-9]+;/gi, "").trim();
    if (text === "") out.push({ index: match.index, text: (match[0] ?? "").slice(0, 80) });
  }
  return out;
}

const RULES: Rule[] = [
  {
    id: "network-resource",
    htmlOnly: true,
    level: "error",
    message: "loads a resource from the network; the canvas strips remote scripts, styles, fonts and images, so bundle it locally",
    scan: (html) => allMatches(html, /<(?:script|link|img|source|video|audio)\b[^>]*\b(?:src|href)\s*=\s*["'](?:https?:)?\/\//i),
  },
  {
    id: "network-css",
    level: "error",
    message: "references a remote URL from CSS; the canvas blocks it, so use a local asset",
    scan: (html) => allMatches(html, /url\(\s*["']?(?:https?:)?\/\//i),
  },
  {
    id: "network-fetch",
    htmlOnly: true,
    level: "error",
    message: "calls fetch/XHR; the canvas blocks network requests, so prototype the result in memory",
    scan: (html) => allMatches(html, /\b(?:fetch|XMLHttpRequest)\s*\(/),
  },
  {
    id: "web-storage",
    htmlOnly: true,
    level: "error",
    message: "uses localStorage/sessionStorage; a sandboxed artboard has an opaque origin and throws SecurityError — keep state in memory or hand it to the canvas",
    scan: (html) => allMatches(html, /\b(?:localStorage|sessionStorage)\b/),
  },
  {
    id: "unnamed-button",
    htmlOnly: true,
    level: "warn",
    message: "icon-only button has no aria-label or title; give it an accessible name",
    scan: unnamedButtons,
  },
  {
    id: "image-alt",
    htmlOnly: true,
    level: "warn",
    message: "<img> has no alt attribute; use alt=\"\" for decoration or write the description",
    scan: (html) => allMatches(html, /<img\b(?![^>]*\balt\s*=)[^>]*>/i),
  },
  {
    id: "missing-dc-id",
    htmlOnly: true,
    level: "warn",
    message: "page has no data-dc-id; name the sections and controls the user will comment on",
    scan: (html) => (/\bdata-dc-id\s*=/.test(html) ? [] : [{ index: 0, text: "" }]),
  },
  {
    id: "missing-control-dc-id",
    htmlOnly: true,
    level: "warn",
    message: "button/form control has no data-dc-id; every clickable element needs one so the user's comments can anchor on it",
    scan: controlsWithoutDcId,
  },
  {
    id: "transition-all",
    level: "warn",
    message: "transition: all animates every property; name transform or opacity instead",
    scan: (html) => allMatches(html, /transition\s*:[^;{}]*\ball\b/i),
  },
  {
    id: "reduced-motion",
    level: "warn",
    message: "page animates but has no @media (prefers-reduced-motion: reduce) rule; add a fallback",
    scan: (html) =>
      (/(?:@keyframes|\banimation\s*:|\btransition\s*:)/i.test(html) && !/prefers-reduced-motion/i.test(html)
        ? [{ index: 0, text: "" }]
        : []),
  },
  {
    id: "outline-none",
    level: "warn",
    message: "removes focus outline without a :focus-visible replacement; keyboard users lose the focus ring",
    scan: (html) =>
      /outline\s*:\s*(?:none|0)\b/i.test(html) && !/:focus-visible/i.test(html)
        ? allMatches(html, /outline\s*:\s*(?:none|0)\b/i)
        : [],
  },
  {
    id: "tiny-text",
    level: "warn",
    message: "font-size is below 12px; labels and captions should stay at 12px or more",
    scan: (html) =>
      allMatches(html, /font-size\s*:\s*(\d+(?:\.\d+)?)px/i).filter((match) => {
        const size = /font-size\s*:\s*(\d+(?:\.\d+)?)px/i.exec(match.text);
        return size !== null && Number(size[1]) < 12;
      }),
  },
];

const NARROW_MEDIA = /@media[^{]*(?:max-width|max-inline-size)/i;
const VIEWPORT_META = /<meta\b[^>]*\bname\s*=\s*["']viewport["'][^>]*>/i;

/** Checks every page and stylesheet of a design; a clean source yields no findings. */
export function checkPages(sources: readonly CheckSource[]): Finding[] {
  const findings: Finding[] = [];
  // An artboard without a fixed height reflows to the phone viewer's width (~390px); a narrow-screen
  // media query in any page or linked stylesheet of the design is what makes it readable there.
  const hasNarrowLayout = sources.some((source) => NARROW_MEDIA.test(source.css ?? source.html ?? ""));
  for (const source of sources) {
    const isCss = source.css !== undefined;
    const body = isCss ? source.css! : source.html!;
    for (const rule of RULES) {
      if (isCss && rule.htmlOnly) continue;
      for (const match of rule.scan(body)) {
        findings.push({
          file: source.file,
          line: lineAt(body, match.index),
          rule: rule.id,
          level: rule.level,
          message: rule.message,
        });
      }
    }
    if (isCss || source.reflow !== true) continue;
    if (!VIEWPORT_META.test(body)) {
      findings.push({
        file: source.file,
        line: 1,
        rule: "viewport-meta",
        level: "warn",
        message: "page reflows to the phone's width, so it needs <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
      });
    }
    if (!hasNarrowLayout) {
      findings.push({
        file: source.file,
        line: 1,
        rule: "phone-layout",
        level: "error",
        message: // i18n-ignore
          "artboard has no fixed height, so the phone viewer's 手机 view reflows it to ~390px wide, but the design has no narrow-screen media query; add responsive CSS (e.g. @media (max-width: 820px): grids stack to one column, sidebars become a top bar, tables scroll inside their card, no horizontal body overflow) or give the artboard a height if it must stay at its designed size",
      });
    }
  }
  return findings;
}
