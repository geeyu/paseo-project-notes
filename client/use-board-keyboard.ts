import { useEffect, useMemo, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { Platform } from "react-native";
import type { BoardItem, TaskStatus } from "../shared/board";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import { buildWorkTree, flattenWorkTree } from "../shared/tree";
import type { BoardView } from "./board-selectors";
import { designMatchesSearch } from "./design-gallery";
import { itemKey } from "./ui";
import { hasOpenWebOverlay, isEditableKeyTarget, listenWebKeydown } from "./web";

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
  setFilterBarOpen: (value: boolean | ((prev: boolean) => boolean)) => void;
  resetViewFilters: () => void;
}

const INTERACTIVE_TAG_RE = /^(BUTTON|A|SELECT)$/i;
const INTERACTIVE_ROLE_RE = /^(button|link|menuitem|tab|checkbox|switch)$/i;
const INTERACTIVE_SELECTOR = 'button, a, select, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="switch"]';

function isEditableElement(target: unknown): boolean {
  if (typeof isEditableKeyTarget === "function" && isEditableKeyTarget(target)) return true;
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown; getAttribute?: unknown; closest?: unknown };
  if (typeof el.tagName === "string" && /^(INPUT|TEXTAREA|SELECT)$/i.test(el.tagName)) return true;
  if (el.isContentEditable === true) return true;
  if (typeof el.getAttribute === "function") {
    const attr = el.getAttribute("contenteditable");
    if (attr === "" || attr === "true" || attr === "plaintext-only") return true;
  }
  if (typeof el.closest === "function") {
    try {
      if (el.closest('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]')) return true;
    } catch {
      // Ignore malformed host shims.
    }
  }
  return false;
}

function isInteractiveControl(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: unknown; role?: unknown; getAttribute?: unknown; closest?: unknown };
  if (typeof el.tagName === "string" && INTERACTIVE_TAG_RE.test(el.tagName)) return true;
  if (typeof el.role === "string" && INTERACTIVE_ROLE_RE.test(el.role)) return true;
  if (typeof el.getAttribute === "function") {
    const role = el.getAttribute("role");
    if (typeof role === "string" && INTERACTIVE_ROLE_RE.test(role)) return true;
  }
  if (typeof el.closest === "function") {
    try {
      if (el.closest(INTERACTIVE_SELECTOR)) return true;
    } catch {
      // Ignore malformed host shims.
    }
  }
  return false;
}

/**
 * Desktop Linear-grade keyboard flow (`/` search, `n` new, `j`/`k`/`ArrowDown`/`ArrowUp` move,
 * `Enter` open, `f` filter toggle, `Escape` clear) with strict editable/interactive/portal guards.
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
    setFilterBarOpen,
    resetViewFilters,
    focusInboxCaptureRef,
    searchInputRef,
    setKeyboardFocusKey,
  };

  useEffect(() => {
    if (Platform?.OS !== "web" || compact || anyModalOpen || typeof window === "undefined" || typeof listenWebKeydown !== "function") return;
    return listenWebKeydown(event => {
      if (event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableElement(event.target)) return;
      if (typeof document !== "undefined" && document.activeElement && document.activeElement !== event.target && isEditableElement(document.activeElement)) return;
      if (typeof hasOpenWebOverlay === "function" && hasOpenWebOverlay()) return;

      const ctx = ctxRef.current;
      const key = event.key;

      if (key === "/") {
        if (event.repeat) return;
        const input = ctx.searchInputRef.current;
        if (input && typeof input.focus === "function") {
          event.preventDefault();
          input.focus();
        }
        return;
      }
      if (key === "n") {
        if (event.repeat) return;
        event.preventDefault();
        if (ctx.view === "designs") {
          ctx.openDesignCreate();
          return;
        }
        if (ctx.view === "inbox") {
          if (ctx.focusInboxCaptureRef.current) {
            ctx.focusInboxCaptureRef.current();
            return;
          }
          ctx.openCreate("inbox");
          return;
        }
        if (ctx.view === "spaces") {
          void ctx.instantStartSpace();
          return;
        }
        ctx.openCreate("todo");
        return;
      }
      if (key === "j" || key === "ArrowDown") {
        if (!ctx.navItems.length) return;
        event.preventDefault();
        const idx = ctx.focusKey ? ctx.navItems.findIndex(entry => entry.key === ctx.focusKey) : -1;
        const nextIdx = idx < 0 ? 0 : Math.min(idx + 1, ctx.navItems.length - 1);
        ctx.setKeyboardFocusKey(ctx.navItems[nextIdx]!.key);
        return;
      }
      if (key === "k" || key === "ArrowUp") {
        if (!ctx.navItems.length) return;
        event.preventDefault();
        const idx = ctx.focusKey ? ctx.navItems.findIndex(entry => entry.key === ctx.focusKey) : -1;
        const nextIdx = idx < 0 ? ctx.navItems.length - 1 : Math.max(idx - 1, 0);
        ctx.setKeyboardFocusKey(ctx.navItems[nextIdx]!.key);
        return;
      }
      if (key === "Enter") {
        if (event.repeat || !ctx.focusKey) return;
        const activeEl = typeof document !== "undefined" ? document.activeElement : null;
        if (isInteractiveControl(event.target) || isInteractiveControl(activeEl)) return;
        const target = ctx.navItems.find(entry => entry.key === ctx.focusKey);
        if (!target) return;
        event.preventDefault();
        if (target.kind === "item") ctx.openDetail(target.item);
        else ctx.openDesignEntry(target.design);
        return;
      }
      if (key === "f") {
        if (event.repeat) return;
        event.preventDefault();
        ctx.setFilterBarOpen(value => !value);
        return;
      }
      if (key === "Escape") {
        if (event.repeat) return;
        if (ctx.focusKey !== null) {
          event.preventDefault();
          ctx.setKeyboardFocusKey(null);
          return;
        }
        ctx.resetViewFilters();
      }
    }, { platform: Platform?.OS });
  }, [compact, anyModalOpen]);
}
