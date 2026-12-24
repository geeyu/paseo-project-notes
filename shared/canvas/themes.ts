import { z } from "zod";

/** Built-in, APCA + WCAG 2.1 AA + OKLCH verified UI token presets shipped with Project Notes. */
export const UI_TOKEN_THEMES = [
  "minimal-tool",
  "tactile-playful",
  "obsidian-dark",
  "editorial-paper",
  "glass-ios",
  "high-contrast-pro",
] as const;

export const uiTokenThemeSchema = z.enum(UI_TOKEN_THEMES);
export type UiTokenTheme = z.infer<typeof uiTokenThemeSchema>;

export interface UiTokenThemeMeta {
  id: UiTokenTheme;
  tone: "light" | "dark";
  canvas: string;
  surface: string;
  accent: string;
  ink: string;
}

export const UI_TOKEN_THEME_META: readonly UiTokenThemeMeta[] = [
  { id: "minimal-tool", tone: "light", canvas: "#f2f4f7", surface: "#ffffff", accent: "#1d4ed8", ink: "#111827" },
  { id: "tactile-playful", tone: "light", canvas: "#fffdf7", surface: "#ffffff", accent: "#15803d", ink: "#1f2937" },
  { id: "obsidian-dark", tone: "dark", canvas: "#0b0f17", surface: "#151c28", accent: "#38bdf8", ink: "#f3f4f6" },
  { id: "editorial-paper", tone: "light", canvas: "#f4eee4", surface: "#ffffff", accent: "#9f2d20", ink: "#1c1917" },
  { id: "glass-ios", tone: "light", canvas: "#e9eff7", surface: "#ffffff", accent: "#0369a1", ink: "#0f172a" },
  { id: "high-contrast-pro", tone: "light", canvas: "#e5e7eb", surface: "#ffffff", accent: "#1e3a8a", ink: "#09090b" },
];
