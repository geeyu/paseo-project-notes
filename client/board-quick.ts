import { useEffect, useMemo, useRef, useState } from "react";
import type { BoardItem, BoardSnapshot } from "../shared/board";
import type { QuickEntry } from "../shared/quick";
import type { QuickStore } from "./quick-store";
import { isTemplate, quickChanges, quickCorrections, useQuickList, useQuickSave } from "./quick-ui";
import { quickRef } from "../shared/quick";
import { errorText } from "./board-selectors";
import { itemKey } from "./ui";
import { t as sharedT } from "../shared/text";

type Translate = typeof sharedT;

export interface UseBoardQuickPromptsInput {
  services?: { quick: QuickStore };
  boards: readonly BoardSnapshot[];
  params?: { view?: string };
  hasData: boolean;
  mounted: { readonly current: boolean };
  setFilters: (filters: { kind: "prompt" }) => void;
  setOperationError: (error: string | null) => void;
  t: Translate;
  toast: { show(message: string, options?: { variant?: "success" | "warning" | "error" | "info" }): void };
}

/** 一键发送 prompt list: manager state, sync with the live notes, and per-item toggle state. */
export function useBoardQuickPrompts({ services, boards, params, hasData, mounted, setFilters, setOperationError, t, toast }: UseBoardQuickPromptsInput) {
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
  const dropQuick = (refs: readonly string[]) => { if (refs.some(ref => quickRefs.has(ref))) void saveQuick(quickChanges.remove(refs)).catch(() => undefined); };
  const quickFor = (item: BoardItem) => {
    if (!services || item.kind !== "prompt" || item.deletedAt !== null) return undefined;
    const on = quickRefs.has(itemKey(item)), template = isTemplate(item);
    return { on, template, toggle: () => void changeQuick(quickChanges.toggle(item, on), on ? t("board.quickRemoved") : template ? t("board.quickAddedTemplate") : t("board.quickAdded")) };
  };
  // Quick prompt titles, {{variables}} and trash follow the notes; each entry only from a copy of its note newer than it.
  const latestBoards = useRef(boards);
  latestBoards.current = boards;
  useEffect(() => {
    if (!hasData || !services?.quick.ready() || !quickCorrections(quickList, boards)) return;
    void saveQuick(entries => quickCorrections(entries, latestBoards.current)).catch(() => undefined);
  }, [hasData, quickList, boards, services, saveQuick]);
  const quickNote = (entry: QuickEntry): BoardItem | null | undefined => {
    const snapshot = boards.find(candidate => candidate.projectId === entry.projectId);
    return snapshot ? snapshot.items.find(item => item.id === entry.itemId) ?? null : undefined;
  };
  return { quickList, quickOpen, setQuickOpen, quickBusy, quickError, setQuickError, changeQuick, dropQuick, quickFor, quickNote };
}
