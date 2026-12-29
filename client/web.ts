import { useMemo, useRef } from "react";
import { useComposers, type PluginComposer, type PluginComposerSelector } from "@getpaseo/plugin/client";

export type ComposerDraft = {
  read(): string | null;
  fill(text: string, previous: string, mode: "replace" | "append"): ComposerUndo | null;
};
export type ComposerUndo = { undo(): boolean };

/**
 * Adapts Paseo 0.22's native cross-platform `PluginComposer` to our optimistic fill-with-undo draft contract.
 * Accepts a live getter so immutable snapshots from `useComposers` always reflect the latest prompt state.
 */
export function draftFromComposer(getComposer: () => PluginComposer | null): ComposerDraft {
  return {
    read: () => getComposer()?.prompt ?? null,
    fill(text, previous, mode) {
      const current = getComposer();
      if (!current || current.prompt !== previous) return null;
      const next = mode === "append" && previous ? `${previous}\n\n${text}` : text;
      try {
        current.setPrompt(next);
      } catch {
        return null;
      }
      let undone = false;
      return {
        undo() {
          // Never replace a newer user edit, a sent draft, or a disconnected composer.
          const live = getComposer();
          if (undone || !live || live.prompt !== next) return false;
          try {
            live.setPrompt(previous);
            undone = true;
            return true;
          } catch {
            return false;
          }
        },
      };
    },
  };
}

/** Resolves a live composer draft handle via Paseo 0.22's native `useComposers` (works across desktop, web, mobile, and split panes). */
export function useComposerDraft(agentId?: string): ComposerDraft | null {
  const selector = useMemo<PluginComposerSelector>(
    () => (agentId ? { agentId } : { focused: true }),
    [agentId],
  );
  const composers = useComposers(selector);
  const target = composers.length === 1 ? composers[0]! : null;
  const targetRef = useRef<PluginComposer | null>(target);
  targetRef.current = target;
  const hasTarget = target !== null;
  return useMemo(() => (hasTarget ? draftFromComposer(() => targetRef.current) : null), [hasTarget, agentId]);
}

const BLOCKING_KEY_TARGET_SELECTOR = '[role="dialog"], [role="menu"], [role="listbox"], [aria-modal="true"], [data-paseo-plugin-portal="true"], .xterm, #overlay-root';
const OPEN_OVERLAY_SELECTOR = [
  '[data-testid="confirm-backdrop"]',
  '[data-paseo-plugin-portal="true"]',
  '[role="dialog"]',
  '[aria-modal="true"]',
  '#overlay-root [role="menu"]',
  '#overlay-root [role="listbox"]',
].join(", ");

function isVisibleOverlayElement(el: unknown): boolean {
  if (!el || typeof el !== "object") return false;
  const node = el as {
    hidden?: unknown;
    getAttribute?: (name: string) => string | null;
    style?: { display?: unknown; visibility?: unknown };
  };
  if (node.hidden === true) return false;
  if (typeof node.getAttribute === "function") {
    if (node.getAttribute("aria-hidden") === "true") return false;
    if (node.getAttribute("hidden") !== null) return false;
  }
  if (node.style) {
    if (node.style.display === "none" || node.style.visibility === "hidden") return false;
  }
  if (
    typeof window !== "undefined"
    && typeof window.getComputedStyle === "function"
    && typeof Element !== "undefined"
    && el instanceof Element
  ) {
    try {
      const computed = window.getComputedStyle(el);
      if (computed.display === "none" || computed.visibility === "hidden") return false;
    } catch {
      // Ignore synthetic DOM elements in tests.
    }
  }
  return true;
}

/** True when a keyboard event originates from an editable control, terminal, or modal/menu overlay. */
export function isEditableKeyTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as { tagName?: unknown; isContentEditable?: unknown; closest?: unknown };
  if (typeof element.tagName === "string" && /^(INPUT|TEXTAREA|SELECT)$/i.test(element.tagName)) return true;
  if (element.isContentEditable === true) return true;
  if (typeof element.closest === "function") {
    try {
      if ((element.closest as (selector: string) => unknown)(BLOCKING_KEY_TARGET_SELECTOR)) return true;
    } catch {
      // Ignore malformed host shims.
    }
  }
  return false;
}

/** True when a global web overlay/dialog/menu is mounted and visible in the document. */
export function hasOpenWebOverlay(): boolean {
  if (typeof document === "undefined") return false;
  try {
    if (typeof document.querySelectorAll === "function") {
      const matches = document.querySelectorAll(OPEN_OVERLAY_SELECTOR);
      for (const el of Array.from(matches)) {
        if (isVisibleOverlayElement(el)) return true;
      }
      return false;
    }
    if (typeof document.querySelector === "function") {
      const match = document.querySelector(OPEN_OVERLAY_SELECTOR);
      return Boolean(match && isVisibleOverlayElement(match));
    }
    const body = document.body as { querySelectorAll?: (s: string) => Iterable<unknown>; querySelector?: (s: string) => unknown } | null | undefined;
    if (body && typeof body.querySelectorAll === "function") {
      for (const el of Array.from(body.querySelectorAll(OPEN_OVERLAY_SELECTOR))) {
        if (isVisibleOverlayElement(el)) return true;
      }
      return false;
    }
    if (body && typeof body.querySelector === "function") {
      const match = body.querySelector(OPEN_OVERLAY_SELECTOR);
      return Boolean(match && isVisibleOverlayElement(match));
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Safely subscribes to web `keydown` events with cross-platform guards (`Platform.OS === "web"`,
 * non-ReactNative runtime, and `typeof window !== "undefined"`). Returns a cleanup callback.
 */
export function listenWebKeydown(
  handler: (event: KeyboardEvent) => void,
  options?: { platform?: string },
): () => void {
  if (options?.platform !== undefined && options.platform !== "web") return () => {};
  if (typeof navigator !== "undefined" && (navigator as { product?: string }).product === "ReactNative") return () => {};
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return () => {};
  window.addEventListener("keydown", handler);
  return () => {
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("keydown", handler);
    }
  };
}
