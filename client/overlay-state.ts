import type { BoardItem, NoteFields } from "../shared/board";
import type { DesignLibraryEntryView } from "../shared/report-schema";
import type { Editor } from "./editor";
import type { ArchiveTab } from "./ui";

export type DoneConfirmation =
  | { kind: "single"; item: BoardItem }
  | { kind: "bulk"; items: BoardItem[] }
  | { kind: "editor"; projectId: string; id: string; expectedRevision: number; fields: NoteFields; returnTo: string | null };

export interface DesignFocusRequest {
  design?: DesignLibraryEntryView;
  noteId?: string;
  designKey?: string | null;
  slug?: string | null;
  reportId?: string | null;
  artboardId?: string | null;
}

export interface DesignCreatePrefill {
  initialBrief?: string;
  defaultNoteId?: string | null;
  defaultPoolId?: string | null;
}

export interface ExportPreset {
  key: string;
  slug: string;
  title: string;
}

/**
 * Slot 1 (Primary): mutually exclusive top-level sheets, dialogs, and full-surface panels.
 * Opening a new primary overlay cleanly replaces the previous one (preserving optional `returnTo` where applicable).
 */
export type PrimaryOverlay =
  | null
  | { kind: "detail"; key: string }
  | { kind: "editor"; editor: Editor; returnTo: string | null }
  | { kind: "design"; focus: DesignFocusRequest; returnTo?: PrimaryOverlay }
  | { kind: "designCreate"; prefill: DesignCreatePrefill | null; returnTo?: PrimaryOverlay }
  | { kind: "poolManager" }
  | { kind: "archive"; tab: ArchiveTab }
  | { kind: "export"; preset: ExportPreset | null }
  | { kind: "quickPrompts" }
  | { kind: "launch"; item: BoardItem }
  | { kind: "onboarding" }
  | { kind: "entitySearch" }
  | { kind: "entityGraph"; focusUid: string | null }
  | { kind: "portfolioViews"; initialTab: "portfolio" | "views" };

/**
 * Slot 2 (Sub): transient menus, confirmations, and pickers that can stack above either the board
 * OR an active `PrimaryOverlay` without unmounting the underlying form/detail state.
 */
export type SubOverlay =
  | null
  | { kind: "confirm"; confirm: DoneConfirmation }
  | { kind: "purge"; item: BoardItem }
  | { kind: "actionMenu"; menu: "board" | "view" | "detail" }
  | { kind: "cardMenu"; item: BoardItem }
  | { kind: "designCardMenu"; design: DesignLibraryEntryView; step: "menu" | "status" }
  | { kind: "popover"; target: "move"; items: BoardItem[] }
  | { kind: "popover"; target: "reparent"; item: BoardItem }
  | { kind: "popover"; target: "bindWorkspace"; item: BoardItem }
  | { kind: "popover"; target: "poolManager" }
  | { kind: "design"; focus: DesignFocusRequest };

/** Two-slot modal state machine replacing 22 scattered overlay booleans/objects. */
export interface OverlayState {
  primary: PrimaryOverlay;
  sub: SubOverlay;
  /** Child-owned modal visibility flags (e.g., auto-opened OnboardingGuide, InboxView inline picker). */
  externalOverlays: readonly string[];
}

export const INITIAL_OVERLAY_STATE: Readonly<OverlayState> = {
  primary: null,
  sub: null,
  externalOverlays: [],
};

export type OverlayAction =
  | { type: "OPEN_PRIMARY"; overlay: Exclude<PrimaryOverlay, null>; preserveReturnTo?: boolean }
  | { type: "UPDATE_EDITOR_DRAFT"; fields: Partial<Editor["fields"]> }
  | { type: "REPLACE_EDITOR"; editor: Editor }
  | { type: "CLOSE_PRIMARY"; restoreReturnTo?: boolean }
  | { type: "CLOSE_DETAIL_IF_KEY"; key: string }
  | { type: "OPEN_SUB"; overlay: Exclude<SubOverlay, null> }
  | { type: "OPEN_DESIGN"; focus: DesignFocusRequest; stackOverDetail?: boolean }
  | { type: "CLOSE_DESIGN" }
  | { type: "OPEN_POOL_MANAGER" }
  | { type: "CLOSE_POOL_MANAGER" }
  | { type: "CLOSE_SUB" }
  | { type: "CLOSE_ALL" }
  | { type: "SET_EXTERNAL_OVERLAY"; id: string; open: boolean };

export function createInitialOverlayState(initialPrimary: PrimaryOverlay = null): OverlayState {
  return {
    primary: initialPrimary,
    sub: null,
    externalOverlays: [],
  };
}

/** Pure state machine reducer for the two-slot modal model (`primary` + `sub`). */
export function overlayReducer(state: OverlayState, action: OverlayAction): OverlayState {
  switch (action.type) {
    case "OPEN_PRIMARY": {
      const nextOverlay = action.preserveReturnTo && state.primary && (action.overlay.kind === "design" || action.overlay.kind === "designCreate")
        ? { ...action.overlay, returnTo: state.primary }
        : action.overlay;
      return {
        ...state,
        primary: nextOverlay,
        sub: null,
      };
    }

    case "UPDATE_EDITOR_DRAFT": {
      if (state.primary?.kind !== "editor") return state;
      return {
        ...state,
        primary: {
          ...state.primary,
          editor: {
            ...state.primary.editor,
            fields: { ...state.primary.editor.fields, ...action.fields },
          },
        },
      };
    }

    case "REPLACE_EDITOR": {
      if (state.primary?.kind !== "editor") return state;
      return {
        ...state,
        primary: {
          ...state.primary,
          editor: action.editor,
        },
      };
    }

    case "CLOSE_PRIMARY": {
      if (!state.primary) return state;
      if (action.restoreReturnTo) {
        if (state.primary.kind === "editor" && state.primary.returnTo) {
          return {
            ...state,
            primary: { kind: "detail", key: state.primary.returnTo },
            sub: null,
          };
        }
        if ((state.primary.kind === "design" || state.primary.kind === "designCreate") && state.primary.returnTo) {
          return {
            ...state,
            primary: state.primary.returnTo,
            sub: null,
          };
        }
      }
      return {
        ...state,
        primary: null,
        sub: null,
      };
    }

    case "CLOSE_DETAIL_IF_KEY": {
      if (state.primary?.kind !== "detail" || state.primary.key !== action.key) return state;
      return {
        ...state,
        primary: null,
        sub: null,
      };
    }

    case "OPEN_SUB": {
      return {
        ...state,
        sub: action.overlay,
      };
    }

    case "OPEN_DESIGN": {
      if (action.stackOverDetail && state.primary?.kind === "detail") {
        return {
          ...state,
          sub: { kind: "design", focus: action.focus },
        };
      }
      return {
        ...state,
        primary: { kind: "design", focus: action.focus },
        sub: null,
      };
    }

    case "CLOSE_DESIGN": {
      if (state.sub?.kind === "design") {
        return { ...state, sub: null };
      }
      if (state.primary?.kind === "design") {
        return { ...state, primary: state.primary.returnTo ?? null, sub: null };
      }
      return state;
    }

    case "OPEN_POOL_MANAGER": {
      // If an editor/detail sheet is open, stack pool manager in the Sub slot so form state is never lost.
      if (state.primary !== null && state.primary.kind !== "poolManager") {
        return {
          ...state,
          sub: { kind: "popover", target: "poolManager" },
        };
      }
      return {
        ...state,
        primary: { kind: "poolManager" },
        sub: null,
      };
    }

    case "CLOSE_POOL_MANAGER": {
      if (state.sub?.kind === "popover" && state.sub.target === "poolManager") {
        return { ...state, sub: null };
      }
      if (state.primary?.kind === "poolManager") {
        return { ...state, primary: null, sub: null };
      }
      return state;
    }

    case "CLOSE_SUB": {
      if (state.sub === null) return state;
      return { ...state, sub: null };
    }

    case "CLOSE_ALL": {
      if (state.primary === null && state.sub === null) return state;
      return { ...state, primary: null, sub: null };
    }

    case "SET_EXTERNAL_OVERLAY": {
      const exists = state.externalOverlays.includes(action.id);
      if (action.open && exists) return state;
      if (!action.open && !exists) return state;
      const externalOverlays = action.open
        ? [...state.externalOverlays, action.id]
        : state.externalOverlays.filter(entry => entry !== action.id);
      return { ...state, externalOverlays };
    }
  }
}

/** 1-line derivation for `anyModalOpen` / `shortcutsBlocked`. */
export function isAnyOverlayOpen(state: OverlayState): boolean {
  return state.primary !== null || state.sub !== null || state.externalOverlays.length > 0;
}

/** 1-line derivation for `OverlayModalShell.disabled` (sub-overlay stacked over primary modal). */
export function isPrimaryOverlayBlocked(state: OverlayState): boolean {
  return state.sub !== null;
}

/** Active design focus from either the primary slot or stacked detail sub-slot. */
export function activeDesignFocus(state: OverlayState): DesignFocusRequest | null {
  if (state.sub?.kind === "design") return state.sub.focus;
  if (state.primary?.kind === "design") return state.primary.focus;
  return null;
}

/** True when the pool manager is open in either the primary slot or stacked sub slot. */
export function isPoolManagerOpen(state: OverlayState): boolean {
  return state.primary?.kind === "poolManager"
    || (state.sub?.kind === "popover" && state.sub.target === "poolManager");
}
