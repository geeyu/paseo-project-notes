import { useMemo, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { BoardItem, TaskStatus } from "../shared/board";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { buildWorkTree, flattenWorkTree } from "../shared/tree";
import type { BoardView } from "./board-selectors";
import { designMatchesSearch } from "./design-search";
import { getPluginCommandRegistry, useCommandRegistration, type CommandDescriptor } from "./platform/command-registry";
import { KEY_SCOPE_PRIORITY, useKeyScope } from "./platform/key-scope";
import { itemKey } from "./ui";

export type KeyboardNavTarget =
  | { key: string; kind: "item"; item: BoardItem }
  | { key: string; kind: "design"; design: DesignLibraryEntryView };

export interface UseBoardKeyboardInput {
  compact: boolean;
  anyModalOpen: boolean;
  view: BoardView;
  boardView: boolean;
  byStatus: Record<TaskStatus, BoardItem[]>;
  listItems: readonly BoardItem[];
  visibleItems: readonly BoardItem[];
  activeGalleryDesigns: readonly DesignLibraryEntryView[];
  poolId: string | null;
  needle: string;
  designPoolName: (design: DesignLibraryEntryView) => string;
  keyboardFocusKey: string | null;
  setKeyboardFocusKey: Dispatch<SetStateAction<string | null>>;
  searchInputRef: MutableRefObject<{ focus?: () => void } | null>;
  focusInboxCaptureRef: MutableRefObject<(() => void) | null>;
  openCreate: (status?: TaskStatus) => void;
  openDesignCreate: () => void;
  instantStartSpace: () => Promise<void> | void;
  openDetail: (item: BoardItem) => void;
  openDesignEntry: (entry: DesignLibraryEntryView) => void;
  openEntitySearch?: () => void;
  setFilterBarOpen: (value: boolean | ((prev: boolean) => boolean)) => void;
  resetViewFilters: () => void;
}

/**
 * Desktop Linear-grade keyboard flow (`/` search, `n` new, `j`/`k`/`ArrowDown`/`ArrowUp` move,
 * `Enter` open, `f` filter toggle, `Escape` clear) backed by the unified LIFO `useKeyScope`
 * and typed `CommandRegistry` (zero bare DOM listeners or `[data-testid=...]` sniffing).
 */
export function useBoardKeyboard({
  compact,
  anyModalOpen,
  view,
  boardView,
  byStatus,
  listItems,
  visibleItems,
  activeGalleryDesigns,
  poolId,
  needle,
  designPoolName,
  keyboardFocusKey,
  setKeyboardFocusKey,
  searchInputRef,
  focusInboxCaptureRef,
  openCreate,
  openDesignCreate,
  instantStartSpace,
  openDetail,
  openDesignEntry,
  openEntitySearch,
  setFilterBarOpen,
  resetViewFilters,
}: UseBoardKeyboardInput): void {
  const keyboardNavItems = useMemo<KeyboardNavTarget[]>(() => {
    if (view === "board") {
      const items = boardView ? [...byStatus.todo, ...byStatus.doing, ...byStatus.done] : listItems;
      return items.map(item => ({ key: itemKey(item), kind: "item", item }));
    }
    if (view === "tree") {
      return flattenWorkTree(buildWorkTree(visibleItems)).map(node => ({ key: itemKey(node.item), kind: "item", item: node.item }));
    }
    if (view === "inbox") {
      return visibleItems.map(item => ({ key: itemKey(item), kind: "item", item }));
    }
    if (view === "designs") {
      return activeGalleryDesigns
        .filter(design => (poolId === null || design.poolId === poolId) && designMatchesSearch(design, needle, designPoolName(design)))
        .map(design => ({ key: `design:${design.key}/${design.slug}`, kind: "design", design }));
    }
    return [];
  }, [view, boardView, byStatus, listItems, visibleItems, activeGalleryDesigns, poolId, needle, designPoolName]);

  const ctxRef = useRef({
    view,
    navItems: keyboardNavItems,
    focusKey: keyboardFocusKey,
    openCreate,
    openDesignCreate,
    instantStartSpace,
    openDetail,
    openDesignEntry,
    openEntitySearch,
    setFilterBarOpen,
    resetViewFilters,
    focusInboxCaptureRef,
    searchInputRef,
    setKeyboardFocusKey,
  });
  ctxRef.current = {
    view,
    navItems: keyboardNavItems,
    focusKey: keyboardFocusKey,
    openCreate,
    openDesignCreate,
    instantStartSpace,
    openDetail,
    openDesignEntry,
    openEntitySearch,
    setFilterBarOpen,
    resetViewFilters,
    focusInboxCaptureRef,
    searchInputRef,
    setKeyboardFocusKey,
  };

  const boardCommands = useMemo<readonly CommandDescriptor[]>(() => [
    {
      id: "board.focusSearch",
      title: "Focus search",
      scope: "board",
      shortcut: { key: "/" },
      when: () => typeof ctxRef.current.searchInputRef.current?.focus === "function",
      execute: () => {
        ctxRef.current.searchInputRef.current?.focus?.();
      },
    },
    {
      id: "board.createPrimary",
      title: "Create item",
      scope: "board",
      shortcut: { key: "n" },
      execute: () => {
        const ctx = ctxRef.current;
        if (ctx.view === "designs") {
          ctx.openDesignCreate();
        } else if (ctx.view === "inbox") {
          if (ctx.focusInboxCaptureRef.current) ctx.focusInboxCaptureRef.current();
          else ctx.openCreate("inbox");
        } else if (ctx.view === "spaces") {
          void ctx.instantStartSpace();
        } else {
          ctx.openCreate("todo");
        }
      },
    },
    {
      id: "board.toggleFilterBar",
      title: "Toggle filter bar",
      scope: "board",
      shortcut: { key: "f" },
      execute: () => {
        ctxRef.current.setFilterBarOpen(value => !value);
      },
    },
  ], []);

  useCommandRegistration(boardCommands);

  useKeyScope(
    KEY_SCOPE_PRIORITY.BASE,
    event => {
      if (event.targetIsEditable) return false;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && (event.key === "k" || event.key === "K")) {
        if (!event.repeat && ctxRef.current.openEntitySearch) {
          event.preventDefault();
          ctxRef.current.openEntitySearch();
          return true;
        }
        return false;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return false;

      const ctx = ctxRef.current;
      const key = event.key;

      if (!event.repeat) {
        const matched = getPluginCommandRegistry().matchShortcut(event, "board");
        if (matched) {
          event.preventDefault();
          void matched.execute();
          return true;
        }
      }

      if (key === "j" || key === "ArrowDown") {
        if (!ctx.navItems.length) return false;
        event.preventDefault();
        const idx = ctx.focusKey ? ctx.navItems.findIndex(entry => entry.key === ctx.focusKey) : -1;
        const nextIdx = idx < 0 ? 0 : Math.min(idx + 1, ctx.navItems.length - 1);
        ctx.setKeyboardFocusKey(ctx.navItems[nextIdx]!.key);
        return true;
      }

      if (key === "k" || key === "ArrowUp") {
        if (!ctx.navItems.length) return false;
        event.preventDefault();
        const idx = ctx.focusKey ? ctx.navItems.findIndex(entry => entry.key === ctx.focusKey) : -1;
        const nextIdx = idx < 0 ? ctx.navItems.length - 1 : Math.max(idx - 1, 0);
        ctx.setKeyboardFocusKey(ctx.navItems[nextIdx]!.key);
        return true;
      }

      if (key === "Enter") {
        if (event.repeat || !ctx.focusKey) return false;
        if (event.targetIsInteractive) return false;
        const target = ctx.navItems.find(entry => entry.key === ctx.focusKey);
        if (!target) return false;
        event.preventDefault();
        if (target.kind === "item") ctx.openDetail(target.item);
        else ctx.openDesignEntry(target.design);
        return true;
      }

      if (key === "Escape") {
        if (event.repeat) return false;
        if (ctx.focusKey !== null) {
          event.preventDefault();
          ctx.setKeyboardFocusKey(null);
          return true;
        }
        ctx.resetViewFilters();
        return true;
      }

      return false;
    },
    !compact && !anyModalOpen,
  );
}
