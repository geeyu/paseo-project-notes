/**
 * Perceptual contrast & UI token gate for Design Canvas.
 * Powered by `culori` (full CSS Color 4 parsing, WCAG 2.1 luminance/contrast, OKLCH lightness)
 * and `apca-w3` (official APCA-W3 0.0.98G-4g perceptual Lc).
 */

import {
  clampRgb,
  converter,
  parse as parseCssColor,
  wcagContrast as culoriWcagContrast,
  wcagLuminance as culoriWcagLuminance,
  type Rgb,
} from "culori";
// @ts-expect-error apca-w3 ships without TypeScript declarations.
import { APCAcontrast as rawApcaContrast, sRGBtoY as rawSrgbToY } from "apca-w3";
import { UI_TOKEN_PRESET_CSS, type UiTokenTheme } from "./generated-presets";
export { UI_TOKEN_PRESET_CSS, type UiTokenTheme };

const toRgb = converter("rgb");
const toOklch = converter("oklch");
const sRGBtoY = rawSrgbToY as (rgb: readonly [number, number, number]) => number;
const APCAcontrast = rawApcaContrast as (txtY: number, bgY: number, places?: number) => number | string;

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

function toCuloriRgb(rgb: RgbColor): Rgb {
  return {
    mode: "rgb",
    r: rgb.r / 255,
    g: rgb.g / 255,
    b: rgb.b / 255,
  };
}

/**
 * Parses opaque CSS Color 4 strings (hex, rgb/rgba, hsl/hsla, hwb, lab/lch, oklab/oklch, all 148 CSS named colors).
 * Returns null for translucent (alpha < 0.99), symbolic (`transparent`, `currentColor`, `var(...)`), or invalid values.
 */
export function parseOpaqueRgb(raw: string): RgbColor | null {
  const s = raw.trim();
  if (!s) return null;

  const parsed = parseCssColor(s);
  if (!parsed) return null;

  if (parsed.alpha !== undefined && (!Number.isFinite(parsed.alpha) || parsed.alpha < 0.99)) {
    return null;
  }

  const converted = toRgb(parsed);
  if (!converted || !Number.isFinite(converted.r) || !Number.isFinite(converted.g) || !Number.isFinite(converted.b)) {
    return null;
  }

  const clamped = clampRgb(converted);
  return {
    r: Math.round(clamped.r * 255),
    g: Math.round(clamped.g * 255),
    b: Math.round(clamped.b * 255),
  };
}

export function wcagLuminance(rgb: RgbColor): number {
  return culoriWcagLuminance(toCuloriRgb(rgb));
}

export function wcagContrast(fg: RgbColor, bg: RgbColor): number {
  return culoriWcagContrast(toCuloriRgb(fg), toCuloriRgb(bg));
}

/** APCA-W3 0.0.98G-4g absolute perceptual lightness contrast |Lc| (0..~108). */
export function apcaContrast(fg: RgbColor, bg: RgbColor): number {
  const yt = sRGBtoY([fg.r, fg.g, fg.b]);
  const yb = sRGBtoY([bg.r, bg.g, bg.b]);
  const lc = Number(APCAcontrast(yt, yb));
  return Number.isFinite(lc) ? Math.abs(lc) : 0;
}

/** OKLab / OKLCH perceptual lightness L in [0, 1] via `culori`. */
export function oklchLightness(rgb: RgbColor): number {
  const oklch = toOklch(toCuloriRgb(rgb));
  return Number.isFinite(oklch.l) ? oklch.l : 0;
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
