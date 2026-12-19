import { describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import type { PluginTheme } from "@getpaseo/plugin";

vi.mock("react-native", () => ({
  View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput", ActivityIndicator: "ActivityIndicator",
  Platform: { OS: "web" }, StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
}));
vi.mock("@getpaseo/plugin/client/react-native", () => {
  const Modal = Object.assign(() => null, { Content: () => null });
  return { Icon: "Icon", Modal, ScrollView: "ScrollView", TextInput: "TextInput" };
});

const { Badge, contrast, toneColor } = await import("../client/kit");

const darkTheme: PluginTheme = { colors: {
  surface0: "#181B1A", surface1: "#1D211F", surface2: "#202423", border: "#30363A",
  foreground: "#E6E8E7", foregroundMuted: "#9AA3A0", accent: "#20744A", accentForeground: "#FFFFFF",
  statusSuccess: "#34D399", statusWarning: "#FBBF24", statusDanger: "#FB7185",
} };
const lightTheme: PluginTheme = { colors: {
  surface0: "#FFFFFF", surface1: "#F7F8F8", surface2: "#F1F3F2", border: "#D9DEDC",
  foreground: "#1A1D1C", foregroundMuted: "#5E6663", accent: "#3B82F6", accentForeground: "#FFFFFF",
  statusSuccess: "#047857", statusWarning: "#B45309", statusDanger: "#BE123C",
} };

const is = (node: ReactTestInstance, type: string) => (node.type as unknown) === type;

describe("WCAG contrast for the UI kit", () => {
  it("switches an unreadable dark accent to the bright adaptive emerald for text and marks", () => {
    const text = toneColor(darkTheme, "accent", "text");
    const mark = toneColor(darkTheme, "accent", "mark");
    expect(text).toBe("#34D399");
    expect(mark).toBe("#34D399");
    expect(contrast(text, darkTheme.colors.surface2)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(mark, darkTheme.colors.surface0)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(text, darkTheme.colors.surface0)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps a readable accent; a weak light-theme accent falls back to a high-contrast dark green", () => {
    const readable: PluginTheme = { colors: { ...lightTheme.colors, accent: "#047857" } };
    expect(toneColor(readable, "accent", "text")).toBe("#047857");
    const fallback = toneColor(lightTheme, "accent", "text");
    expect(fallback).toBe("#047857");
    expect(contrast(fallback, lightTheme.colors.surface2)).toBeGreaterThanOrEqual(4.5);
  });

  it("picks a readable foreground for solid badges on bright dark-theme marks", async () => {
    for (const tone of ["amber", "lime", "cyan"] as const) {
      let renderer!: ReactTestRenderer;
      await act(async () => { renderer = create(createElement(Badge, { theme: darkTheme, label: tone, tone, solid: true })); });
      const view = renderer.root.findAll(node => is(node, "View"))[0]!;
      const text = renderer.root.findAll(node => is(node, "Text"))[0]!;
      const background = (view.props.style as { backgroundColor: string }).backgroundColor;
      const foreground = (text.props.style as { color: string }).color;
      expect(contrast(foreground, background)).toBeGreaterThanOrEqual(4.5);
      await act(async () => renderer.unmount());
    }
  });
});
