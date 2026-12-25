/**
 * Zero-dependency perceptual contrast & UI token gate for Design Canvas.
 * Implements WCAG 2.1 contrast, APCA-W3 (0.0.98G-4g) perceptual Lc, and OKLCH Lightness ΔL
 * without external heavy packages so `paseo-project-notes` stays bundle-safe and lightweight.
 */

import { UI_TOKEN_PRESET_CSS, type UiTokenTheme } from "./generated-presets";
export { UI_TOKEN_PRESET_CSS, type UiTokenTheme };

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface CssVarEntry {
  value: string;
  file: string;
  line: number;
}

export interface ColorGateFinding {
  file: string;
  line: number;
  rule: "token-contrast" | "surface-separation";
  level: "error" | "warn";
  category: "color";
  message: string;
  hint?: string;
}

const NAMED_OPAQUE_COLORS: Record<string, RgbColor> = {
  white: { r: 255, g: 255, b: 255 },
  black: { r: 0, g: 0, b: 0 },
};

/** Parses opaque CSS hex / rgb() / rgba(..., 1) / basic named colors. Returns null for translucent or unsupported values. */
export function parseOpaqueRgb(raw: string): RgbColor | null {
  const s = raw.trim().toLowerCase();
  if (!s || s === "transparent" || s === "currentcolor" || s === "inherit" || s === "initial" || s === "unset") {
    return null;
  }
  const named = NAMED_OPAQUE_COLORS[s];
  if (named) return named;

  const hex = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(s);
  if (hex) {
    const h = hex[1]!;
    if (h.length === 3 || h.length === 4) {
      if (h.length === 4 && h[3] !== "f") return null;
      return {
        r: parseInt(h[0]! + h[0]!, 16),
        g: parseInt(h[1]! + h[1]!, 16),
        b: parseInt(h[2]! + h[2]!, 16),
      };
    }
    if (h.length === 8 && h.slice(6, 8) !== "ff") return null;
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
    };
  }

  const rgbMatch = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(s);
  if (rgbMatch) {
    if (rgbMatch[4] !== undefined) {
      const rawAlpha = rgbMatch[4];
      const alpha = rawAlpha.endsWith("%") ? parseFloat(rawAlpha) / 100 : parseFloat(rawAlpha);
      if (!Number.isFinite(alpha) || alpha < 0.99) return null;
    }
    const r = Math.min(255, Math.max(0, Number(rgbMatch[1])));
    const g = Math.min(255, Math.max(0, Number(rgbMatch[2])));
    const b = Math.min(255, Math.max(0, Number(rgbMatch[3])));
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null;
    return { r, g, b };
  }

  return null;
}

function srgbToLinear(channel255: number): number {
  const c = channel255 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function wcagLuminance(rgb: RgbColor): number {
  return 0.2126 * srgbToLinear(rgb.r) + 0.7152 * srgbToLinear(rgb.g) + 0.0722 * srgbToLinear(rgb.b);
}

export function wcagContrast(fg: RgbColor, bg: RgbColor): number {
  const l1 = wcagLuminance(fg);
  const l2 = wcagLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

/** APCA-W3 0.0.98G-4g absolute perceptual lightness contrast |Lc| (0..~108). */
export function apcaContrast(fg: RgbColor, bg: RgbColor): number {
  let yt = 0.2126729 * Math.pow(fg.r / 255, 2.4) + 0.7151522 * Math.pow(fg.g / 255, 2.4) + 0.072175 * Math.pow(fg.b / 255, 2.4);
  let yb = 0.2126729 * Math.pow(bg.r / 255, 2.4) + 0.7151522 * Math.pow(bg.g / 255, 2.4) + 0.072175 * Math.pow(bg.b / 255, 2.4);
  if (yt < 0.022) yt += Math.pow(0.022 - yt, 1.414);
  if (yb < 0.022) yb += Math.pow(0.022 - yb, 1.414);
  if (Math.abs(yb - yt) < 0.0005) return 0;
  if (yb > yt) {
    const sapc = (Math.pow(yb, 0.56) - Math.pow(yt, 0.57)) * 1.14;
    return sapc < 0.1 ? 0 : Math.abs((sapc - 0.027) * 100);
  }
  const sapc = (Math.pow(yb, 0.65) - Math.pow(yt, 0.62)) * 1.14;
  return sapc > -0.1 ? 0 : Math.abs((sapc + 0.027) * 100);
}

/** Björn Ottosson OKLab / OKLCH perceptual lightness L in [0, 1]. */
export function oklchLightness(rgb: RgbColor): number {
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
}

export function resolveCssVarValue(raw: string, vars: ReadonlyMap<string, CssVarEntry>, depth = 0): string {
  if (depth > 8) return raw.trim();
  const trimmed = raw.trim();
  const m = /^var\(\s*(--[a-zA-Z0-9_-]+)(?:\s*,\s*([^)]+))?\s*\)$/.exec(trimmed);
  if (!m) return trimmed;
  const target = vars.get(m[1]!);
  if (target) return resolveCssVarValue(target.value, vars, depth + 1);
  if (m[2]) return resolveCssVarValue(m[2], vars, depth + 1);
  return trimmed;
}

interface SemanticContrastPair {
  name: string;
  fgVar: string;
  bgVar: string;
  minLc: number;
  minWcag: number;
}

const SEMANTIC_PAIRS: readonly SemanticContrastPair[] = [
  { name: "primary text on surface", fgVar: "--color-text-primary", bgVar: "--color-bg-surface", minLc: 75, minWcag: 4.5 },
  { name: "primary text on canvas", fgVar: "--color-text-primary", bgVar: "--color-bg-canvas", minLc: 75, minWcag: 4.5 },
  { name: "secondary text on surface", fgVar: "--color-text-secondary", bgVar: "--color-bg-surface", minLc: 60, minWcag: 4.5 },
  { name: "secondary text on canvas", fgVar: "--color-text-secondary", bgVar: "--color-bg-canvas", minLc: 60, minWcag: 4.5 },
  { name: "muted text on surface", fgVar: "--color-text-muted", bgVar: "--color-bg-surface", minLc: 55, minWcag: 4.5 },
  { name: "muted text on canvas", fgVar: "--color-text-muted", bgVar: "--color-bg-canvas", minLc: 55, minWcag: 4.5 },
  { name: "text on primary accent", fgVar: "--color-text-on-accent", bgVar: "--color-accent-primary", minLc: 60, minWcag: 4.5 },
  { name: "text on primary hover", fgVar: "--color-text-on-accent", bgVar: "--color-accent-primary-hover", minLc: 60, minWcag: 4.5 },
  { name: "text on danger accent", fgVar: "--color-text-on-accent", bgVar: "--color-accent-danger", minLc: 60, minWcag: 4.5 },
  { name: "text on secondary accent", fgVar: "--color-text-on-accent", bgVar: "--color-accent-secondary", minLc: 60, minWcag: 4.5 },
  { name: "strong border on surface (non-text 3:1)", fgVar: "--color-border-strong", bgVar: "--color-bg-surface", minLc: 0, minWcag: 3.0 },
  { name: "strong border on canvas (non-text 3:1)", fgVar: "--color-border-strong", bgVar: "--color-bg-canvas", minLc: 0, minWcag: 3.0 },
];

function lookupVar(vars: ReadonlyMap<string, CssVarEntry>, cssVar: string): CssVarEntry | undefined {
  const direct = vars.get(cssVar);
  if (direct) return direct;
  const camel = cssVar.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase()).replace(/^--/, "--");
  return vars.get(camel);
}

/** Audits semantic `:root` color tokens when present; skips gracefully for custom schemas without these names. */
export function auditSemanticTokens(vars: ReadonlyMap<string, CssVarEntry>): ColorGateFinding[] {
  const findings: ColorGateFinding[] = [];

  for (const pair of SEMANTIC_PAIRS) {
    const fgEntry = lookupVar(vars, pair.fgVar);
    const bgEntry = lookupVar(vars, pair.bgVar);
    if (!fgEntry || !bgEntry) continue;

    const fgVal = resolveCssVarValue(fgEntry.value, vars);
    const bgVal = resolveCssVarValue(bgEntry.value, vars);
    const fgRgb = parseOpaqueRgb(fgVal);
    const bgRgb = parseOpaqueRgb(bgVal);
    if (!fgRgb || !bgRgb) continue;

    const lc = apcaContrast(fgRgb, bgRgb);
    const wcag = wcagContrast(fgRgb, bgRgb);
    if (lc < pair.minLc || wcag < pair.minWcag) {
      findings.push({
        file: fgEntry.file,
        line: fgEntry.line,
        rule: "token-contrast",
        level: "error",
        category: "color",
        message: `${pair.name} (${pair.fgVar}=${fgVal} on ${pair.bgVar}=${bgVal}) fails contrast floor: APCA Lc ${lc.toFixed(1)} (min ${pair.minLc}), WCAG ${wcag.toFixed(2)}:1 (min ${pair.minWcag}:1)`,
        hint: `Adjust ${pair.fgVar} or ${pair.bgVar} in :root/tokens.css until APCA Lc >= ${pair.minLc} and WCAG >= ${pair.minWcag}:1.`,
      });
    }
  }

  const surfaceEntry = lookupVar(vars, "--color-bg-surface");
  const canvasEntry = lookupVar(vars, "--color-bg-canvas");
  if (surfaceEntry && canvasEntry) {
    const surfaceRgb = parseOpaqueRgb(resolveCssVarValue(surfaceEntry.value, vars));
    const canvasRgb = parseOpaqueRgb(resolveCssVarValue(canvasEntry.value, vars));
    if (surfaceRgb && canvasRgb) {
      const deltaL = Math.abs(oklchLightness(surfaceRgb) - oklchLightness(canvasRgb));
      const borderWidthEntry = lookupVar(vars, "--border-width-default");
      const borderPx = borderWidthEntry ? Number.parseFloat(resolveCssVarValue(borderWidthEntry.value, vars)) || 1 : 1;
      if (deltaL < 0.025 && borderPx < 2) {
        findings.push({
          file: surfaceEntry.file,
          line: surfaceEntry.line,
          rule: "surface-separation",
          level: "error",
          category: "color",
          message: `surface/canvas separation too weak for ordinary displays (OKLCH ΔL=${deltaL.toFixed(3)} < 0.025 and border=${borderPx}px < 2px); increase contrast between --color-bg-surface and --color-bg-canvas`,
          hint: `Increase the lightness difference between --color-bg-surface and --color-bg-canvas (OKLCH ΔL >= 0.025) or use a >= 2px card border.`,
        });
      }
    }
  }

  return findings;
}

/** Audits an explicit opaque `color` + `background-color` pair declared on the same CSS rule. */
export function auditRuleContrast(
  fgRaw: string,
  bgRaw: string,
  vars: ReadonlyMap<string, CssVarEntry>,
  file: string,
  line: number,
): ColorGateFinding | null {
  const fgVal = resolveCssVarValue(fgRaw, vars);
  const bgVal = resolveCssVarValue(bgRaw, vars);
  const fgRgb = parseOpaqueRgb(fgVal);
  const bgRgb = parseOpaqueRgb(bgVal);
  if (!fgRgb || !bgRgb) return null;

  const wcag = wcagContrast(fgRgb, bgRgb);
  const lc = apcaContrast(fgRgb, bgRgb);
  // Allow large-text 3:1 pairs when APCA is strong (>= 60), reject clearly unreadable pairs.
  if (wcag < 3.0 || (wcag < 4.5 && lc < 60)) {
    return {
      file,
      line,
      rule: "token-contrast",
      level: "error",
      category: "color",
      message: `low contrast color pair (${fgVal} on ${bgVal}): WCAG ${wcag.toFixed(2)}:1, APCA Lc ${lc.toFixed(1)}; raise contrast to meet WCAG AA (>= 4.5:1) / APCA Lc >= 60`,
      hint: `Darken the foreground text color or lighten the background color to achieve WCAG >= 4.5:1 and APCA Lc >= 60.`,
    };
  }
  return null;
}

