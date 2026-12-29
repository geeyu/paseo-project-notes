import { useEffect, useMemo, useRef, useState } from "react";
import type { BoardItem, BoardSnapshot } from "../shared/board";
import type { PromptItem } from "../shared/prompts";
import type { QuickEntry } from "../shared/quick";
import type { QuickStore } from "./quick-store";
import { isTemplate, quickChanges, quickCorrections, quickCorrectionsFromPrompts, useQuickList, useQuickSave } from "./quick-ui";
import { quickRef } from "../shared/quick";
import { errorText } from "./board-selectors";
import { itemKey } from "./ui";
import { t as sharedT } from "../shared/text";

type Translate = typeof sharedT;

const EMPTY_PROMPTS: readonly PromptItem[] = [];

export interface UseBoardQuickPromptsInput {
  services?: { quick: QuickStore };
  boards: readonly BoardSnapshot[];
  prompts?: readonly PromptItem[];
  params?: { view?: string };
  hasData: boolean;
  mounted: { readonly current: boolean };
  setFilters: (filters: { kind: "prompt" }) => void;
  setOperationError: (error: string | null) => void;
  t: Translate;
  toast: { show(message: string, options?: { variant?: "success" | "warning" | "error" | "info" }): void };
}

function computeQuickCorrections(
  entries: readonly QuickEntry[],
  boards: readonly BoardSnapshot[],
  prompts: readonly PromptItem[],
): QuickEntry[] | null {
  const fromPrompts = prompts.length ? quickCorrectionsFromPrompts(entries, prompts) : null;
  const fromBoards = boards.length ? quickCorrections(fromPrompts ?? entries, boards) : null;
  return fromBoards ?? fromPrompts;
}

/** 一键发送 prompt list: manager state, sync with the live PromptStore & notes, and per-item toggle state. */
export function useBoardQuickPrompts({ services, boards, prompts, params, hasData, mounted, setFilters, setOperationError, t, toast }: UseBoardQuickPromptsInput) {
  const quickList = useQuickList(services?.quick), saveQuick = useQuickSave(services?.quick);
  const quickRefs = useMemo(() => new Set(quickList.map(quickRef)), [quickList]);
  const [quickOpen, setQuickOpen] = useState(params?.view === "quick");
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);
  useEffect(() => { if (params?.view === "quick") { setFilters({ kind: "prompt" }); setQuickOpen(true); } }, [params?.view, setFilters]);

  /** Saves a change to the quick prompt list; a failure shows in the manager when it is open, else above the board. */
  const changeQuick = async (change: (entries: QuickEntry[]) => QuickEntry[] | null, done?: string) => {
    if (quickBusy) return;
    setQuickBusy(true); setQuickError(null);
    try { if (await saveQuick(change) && done && mounted.current) toast.show(done, { variant: "success" }); }
    catch (error) { if (mounted.current) (quickOpen ? setQuickError : setOperationError)(errorText(error)); }
    finally { if (mounted.current) setQuickBusy(false); }
  };
  /** Notes deleted for good leave the list (in the background: the deletion itself already succeeded). */
  const dropQuick = (refs: readonly string[]) => {
    if (!refs.some(ref => quickRefs.has(ref))) return;
    void saveQuick(quickChanges.remove(refs)).catch(error => {
      console.warn("[paseo-project-notes] Failed to remove purged prompt from quick list:", error);
    });
  };
  const quickFor = (item: BoardItem) => {
    if (!services || item.kind !== "prompt" || item.deletedAt !== null) return undefined;
    const on = quickRefs.has(itemKey(item)), template = isTemplate(item);
    return { on, template, toggle: () => void changeQuick(quickChanges.toggle(item, on), on ? t("board.quickRemoved") : template ? t("board.quickAddedTemplate") : t("board.quickAdded")) };
  };
  // Quick prompt titles, {{variables}} and trash follow the decoupled PromptStore first, then legacy board copies.
  const effectivePrompts = prompts && prompts.length > 0 ? prompts : (services?.quick.prompts?.() ?? EMPTY_PROMPTS);
  const latestBoards = useRef(boards);
  latestBoards.current = boards;
  const latestPrompts = useRef(effectivePrompts);
  latestPrompts.current = effectivePrompts;
  useEffect(() => {
    if ((!hasData && effectivePrompts.length === 0) || !services?.quick.ready()) return;
    if (!computeQuickCorrections(quickList, boards, effectivePrompts)) return;
    void saveQuick(entries => computeQuickCorrections(entries, latestBoards.current, latestPrompts.current)).catch(error => {
      console.warn("[paseo-project-notes] Failed to sync quick prompt metadata:", error);
    });
  }, [hasData, quickList, boards, effectivePrompts, services, saveQuick]);
  const quickNote = (entry: QuickEntry): BoardItem | null | undefined => {
    const snapshot = boards.find(candidate => candidate.projectId === entry.projectId);
    return snapshot ? snapshot.items.find(item => item.id === entry.itemId) ?? null : undefined;
  };
  return { quickList, quickOpen, setQuickOpen, quickBusy, quickError, setQuickError, changeQuick, dropQuick, quickFor, quickNote };
}
