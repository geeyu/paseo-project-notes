import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BoardItem, BoardSnapshot } from "../shared/board";
import type { PromptItem } from "../shared/prompts";
import type { QuickEntry } from "../shared/quick";
import type { QuickStore } from "./quick-store";
import { isTemplate, quickChanges, quickCorrections, quickCorrectionsFromPrompts, useQuickList, useQuickSave } from "./quick-changes";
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
  quickOpen: boolean;
  onQuickOpenChange: (open: boolean) => void;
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

/** 一键发送 prompt list: manager state (backed by OverlayState), sync with the live PromptStore & notes, and per-item toggle state. */
export function useBoardQuickPrompts({
  services,
  boards,
  prompts,
  params,
  hasData,
  mounted,
  quickOpen,
  onQuickOpenChange,
  setFilters,
  setOperationError,
  t,
  toast,
}: UseBoardQuickPromptsInput) {
  const quickList = useQuickList(services?.quick);
  const saveQuick = useQuickSave(services?.quick);
  const quickRefs = useMemo(() => new Set(quickList.map(quickRef)), [quickList]);
  const [quickBusy, setQuickBusy] = useState(false);
  const [quickError, setQuickError] = useState<string | null>(null);
  useEffect(() => {
    if (params?.view === "quick") {
      setFilters({ kind: "prompt" });
      onQuickOpenChange(true);
    }
  }, [params?.view, setFilters, onQuickOpenChange]);

  const quickBusyRef = useRef(quickBusy);
  quickBusyRef.current = quickBusy;
  const quickOpenRef = useRef(quickOpen);
  quickOpenRef.current = quickOpen;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const setOperationErrorRef = useRef(setOperationError);
  setOperationErrorRef.current = setOperationError;
  const tRef = useRef(t);
  tRef.current = t;

  /** Saves a change to the quick prompt list; a failure shows in the manager when it is open, else above the board. */
  const changeQuick = useCallback(async (change: (entries: QuickEntry[]) => QuickEntry[] | null, done?: string) => {
    if (quickBusyRef.current) return;
    setQuickBusy(true); setQuickError(null);
    try { if (await saveQuick(change) && done && mounted.current) toastRef.current.show(done, { variant: "success" }); }
    catch (error) { if (mounted.current) (quickOpenRef.current ? setQuickError : setOperationErrorRef.current)(errorText(error)); }
    finally { if (mounted.current) setQuickBusy(false); }
  }, [saveQuick, mounted]);
  /** Notes deleted for good leave the list (in the background: the deletion itself already succeeded). */
  const dropQuick = useCallback((refs: readonly string[]) => {
    if (!refs.some(ref => quickRefs.has(ref))) return;
    void saveQuick(quickChanges.remove(refs)).catch(error => {
      console.warn("[paseo-project-notes] Failed to remove purged prompt from quick list:", error);
    });
  }, [quickRefs, saveQuick]);
  const quickFor = useCallback((item: BoardItem) => {
    if (!services || item.kind !== "prompt" || item.deletedAt !== null) return undefined;
    const on = quickRefs.has(itemKey(item)), template = isTemplate(item);
    return { on, template, toggle: () => void changeQuick(quickChanges.toggle(item, on), on ? tRef.current("board.quickRemoved") : template ? tRef.current("board.quickAddedTemplate") : tRef.current("board.quickAdded")) };
  }, [services, quickRefs, changeQuick]);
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
  const quickNote = useCallback((entry: QuickEntry): BoardItem | null | undefined => {
    const snapshot = latestBoards.current.find(candidate => candidate.projectId === entry.projectId);
    return snapshot ? snapshot.items.find(item => item.id === entry.itemId) ?? null : undefined;
  }, []);
  return { quickList, quickBusy, quickError, setQuickError, changeQuick, dropQuick, quickFor, quickNote };
}
