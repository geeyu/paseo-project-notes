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

const BLOCKING_KEY_TARGET_SELECTOR = '[role="dialog"], [role="menu"], [role="listbox"], [aria-modal="true"], .xterm, #overlay-root';
const OPEN_OVERLAY_SELECTOR = '[data-testid="confirm-backdrop"], #overlay-root [role="dialog"], #overlay-root [aria-modal="true"], #overlay-root [role="menu"], #overlay-root [role="listbox"]';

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

/** True when a global web overlay/dialog/menu is mounted in the document. */
export function hasOpenWebOverlay(): boolean {
  if (typeof document === "undefined" || typeof document.querySelector !== "function") return false;
  try {
    return Boolean(document.querySelector(OPEN_OVERLAY_SELECTOR));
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
