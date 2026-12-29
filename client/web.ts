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
