import type { PluginTheme } from "@getpaseo/plugin";

/**
 * Pure color and semantic-tone helpers extracted from `client/kit.tsx` with zero runtime
 * dependencies on React, React Native, or `@getpaseo/plugin/client/ui`.
 */

/**
 * Vivid palette. Paseo's status colors are deliberately muted; plugin content uses these so states and
 * categories read at a glance on phones and desktops. Per theme lightness:
 * `solid` marks, fills, bars and icons · `text` colored text (≥ 4.5:1 on the theme surfaces) ·
 * `soft` tinted grounds (badges, selected chips, banners) · `line` tinted borders.
 */
export type Hue = "blue" | "sky" | "cyan" | "teal" | "green" | "lime" | "amber" | "orange" | "red" | "pink" | "fuchsia" | "violet" | "indigo" | "gray";

/** Semantic tones, or any palette hue for categories (e.g. `tone="violet"` for prompts). */
export type Tone = "neutral" | "accent" | "info" | "success" | "warning" | "danger" | Hue;

const LUMINANCE_CACHE_LIMIT = 512;
const luminanceCache = new Map<string, number | null>();

function luminance(color: string): number | null {
  const cached = luminanceCache.get(color);
  if (cached !== undefined) return cached;
  const short = /^#([a-f\d])([a-f\d])([a-f\d])$/i.exec(color);
  const hex = short ? short.slice(1).map(part => part + part).join("") : /^#([a-f\d]{6})(?:[a-f\d]{2})?$/i.exec(color)?.[1];
  let result: number | null = null;
  if (hex) {
    const [r, g, b] = [0, 2, 4].map(offset => {
      const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    result = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  }
  if (luminanceCache.size >= LUMINANCE_CACHE_LIMIT) {
    const oldest = luminanceCache.keys().next().value;
    if (oldest !== undefined) luminanceCache.delete(oldest);
  }
  luminanceCache.set(color, result);
  return result;
}

/** WCAG contrast ratio; unknown color formats count as readable. */
export function contrast(a: string, b: string): number {
  const x = luminance(a), y = luminance(b);
  return x === null || y === null ? 21 : (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const darkThemeCache = new WeakMap<object, { surface0: string; dark: boolean }>();

export const isDarkTheme = (theme: PluginTheme): boolean => {
  const surface0 = theme.colors.surface0;
  const cached = darkThemeCache.get(theme);
  if (cached && cached.surface0 === surface0) return cached.dark;
  const dark = contrast(surface0, "#ffffff") > contrast(surface0, "#000000");
  darkThemeCache.set(theme, { surface0, dark });
  return dark;
};

/** Picks the higher-contrast foreground (`#ffffff` vs `#0B1210`) against a filled color swatch or badge. */
export function contrastForeground(background: string): string {
  return contrast("#ffffff", background) >= contrast("#0B1210", background) ? "#ffffff" : "#0B1210";
}

/** `#rrggbb` + alpha → `#rrggbbaa`; other formats are returned unchanged. */
export function withAlpha(color: string, alpha: number): string {
  return /^#[0-9a-f]{6}$/i.test(color) ? `${color}${Math.round(Math.min(1, Math.max(0, alpha)) * 255).toString(16).padStart(2, "0")}` : color;
}

/** Semantic dark/light modal scrim color. */
export function backdropColor(theme: PluginTheme): string {
  return isDarkTheme(theme) ? "rgba(0, 0, 0, 0.62)" : "rgba(15, 23, 42, 0.42)";
}

// Bright on dark (400 shades, neon-like), saturated on light (500/600 marks, 600/700 text); text keeps ≥ 4.5:1 on surface0/2.
const palette: Record<Hue, readonly [lightSolid: string, lightText: string, darkSolid: string, darkText: string]> = {
  blue: ["#3B82F6", "#2563EB", "#60A5FA", "#60A5FA"], sky: ["#0284C7", "#0369A1", "#38BDF8", "#38BDF8"],
  cyan: ["#0891B2", "#0E7490", "#22D3EE", "#22D3EE"], teal: ["#0D9488", "#0F766E", "#2DD4BF", "#2DD4BF"],
  green: ["#059669", "#047857", "#34D399", "#34D399"], lime: ["#65A30D", "#4D7C0F", "#A3E635", "#A3E635"],
  amber: ["#D97706", "#B45309", "#FBBF24", "#FBBF24"], orange: ["#EA580C", "#C2410C", "#FB923C", "#FB923C"],
  red: ["#F43F5E", "#BE123C", "#FB7185", "#FB7185"], pink: ["#EC4899", "#BE185D", "#F472B6", "#F472B6"],
  fuchsia: ["#D946EF", "#A21CAF", "#E879F9", "#E879F9"], violet: ["#8B5CF6", "#7C3AED", "#A78BFA", "#A78BFA"],
  indigo: ["#6366F1", "#4F46E5", "#818CF8", "#818CF8"], gray: ["#71717A", "#52525B", "#A1A1AA", "#D4D4D8"],
};

export function isPaletteHue(value: string): value is Hue {
  return Object.prototype.hasOwnProperty.call(palette, value);
}

export function hue(theme: PluginTheme, name: Hue, use: "solid" | "text" | "soft" | "line" = "solid"): string {
  const [lightSolid, lightText, darkSolid, darkText] = palette[name], dark = isDarkTheme(theme), solid = dark ? darkSolid : lightSolid;
  return use === "text" ? dark ? darkText : lightText : use === "soft" ? withAlpha(solid, dark ? 0.22 : 0.13) : use === "line" ? withAlpha(solid, dark ? 0.55 : 0.4) : solid;
}

// Red and amber stay reserved for failures and warnings, so a project never looks like an alarm.
const nameHues: readonly Hue[] = ["blue", "violet", "pink", "teal", "indigo", "orange", "cyan", "green"];

/** A stable hue per name (project, repository, workspace), so the same project has the same color in every plugin. */
export function hueFor(key: string): Hue {
  let hash = 2166136261;
  for (let index = 0; index < key.length; index++) { hash ^= key.charCodeAt(index); hash = Math.imul(hash, 16777619); }
  // Final avalanche so similar names spread over the hues.
  hash ^= hash >>> 16; hash = Math.imul(hash, 0x85ebca6b); hash ^= hash >>> 13; hash = Math.imul(hash, 0xc2b2ae35); hash ^= hash >>> 16;
  return nameHues[(hash >>> 0) % nameHues.length]!;
}

export const toneHues: Record<"info" | "success" | "warning" | "danger", Hue> = { info: "blue", success: "green", warning: "amber", danger: "red" };

/**
 * Tone → color: info blue, success green, warning amber, danger red from the vivid palette; neutral is muted text.
 * Themes may ship a dark accent (Paseo dark uses #20744A on #181B1A), so accent-toned text and marks switch to
 * the theme-adaptive emerald from the vivid palette whenever the host accent is not readable (WCAG AA ≥ 4.5:1 text).
 */
export function toneColor(theme: PluginTheme, tone: Tone, use: "text" | "mark" | "soft" | "line" = "text"): string {
  const { colors } = theme;
  if (tone === "accent") {
    if (use === "soft" || use === "line") return withAlpha(colors.accent, use === "soft" ? 0.16 : 0.45);
    const needed = use === "text" ? 4.5 : 3.2;
    if (contrast(colors.accent, use === "text" ? colors.surface2 : colors.surface0) >= needed) return colors.accent;
    return hue(theme, "green", use === "mark" ? "solid" : "text");
  }
  if (tone === "neutral") return use === "soft" ? colors.surface2 : use === "line" ? colors.border : colors.foregroundMuted;
  return hue(theme, tone in toneHues ? toneHues[tone as keyof typeof toneHues] : tone as Hue, use === "mark" ? "solid" : use);
}
