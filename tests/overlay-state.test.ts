import { describe, expect, it } from "vitest";
import type { BoardItem } from "../shared/board";
import type { Editor } from "../client/editor";
import {
  INITIAL_OVERLAY_STATE,
  createInitialOverlayState,
  isAnyOverlayOpen,
  isPoolManagerOpen,
  isPrimaryOverlayBlocked,
  overlayReducer,
} from "../client/overlay-state";

function makeItem(id: string): BoardItem {
  return {
    id,
    projectId: "prj_1",
    kind: "task",
    title: `Task ${id}`,
    body: "",
    status: "todo",
    priority: "normal",
    pinned: false,
    tags: [],
    due: null,
    source: null,
    parentId: null,
    poolId: null,
    repoId: null,
    workType: "requirement",
    completedAt: null,
    revision: 1,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    deletedAt: null,
  };
}

function makeEditor(title = "Draft"): Editor {
  return {
    original: null,
    projectId: "prj_1",
    fields: {
      kind: "task",
      title,
      body: "",
      status: "todo",
      priority: "normal",
      pinned: false,
      workType: "requirement",
      poolId: null,
      repoId: null,
      parentId: null,
    },
  };
}

describe("overlay-state two-slot modal state machine", () => {
  it("starts completely closed with 1-line derivations false", () => {
    const state = createInitialOverlayState();
    expect(state).toEqual(INITIAL_OVERLAY_STATE);
    expect(isAnyOverlayOpen(state)).toBe(false);
    expect(isPrimaryOverlayBlocked(state)).toBe(false);
    expect(isPoolManagerOpen(state)).toBe(false);
  });

  it("opens mutually exclusive primary overlays and clears any stale sub-overlay", () => {
    let state = createInitialOverlayState();
    state = overlayReducer(state, { type: "OPEN_SUB", overlay: { kind: "actionMenu", menu: "board" } });
    expect(isAnyOverlayOpen(state)).toBe(true);
    expect(state.sub).toEqual({ kind: "actionMenu", menu: "board" });

    state = overlayReducer(state, { type: "OPEN_PRIMARY", overlay: { kind: "detail", key: "prj_1:t1" } });
    expect(state.primary).toEqual({ kind: "detail", key: "prj_1:t1" });
    expect(state.sub).toBeNull();
    expect(isPrimaryOverlayBlocked(state)).toBe(false);
  });

  it("stacks sub-overlays over primary overlays and derives primaryBlocked = true", () => {
    const item = makeItem("t1");
    let state = createInitialOverlayState({ kind: "detail", key: "prj_1:t1" });
    state = overlayReducer(state, { type: "OPEN_SUB", overlay: { kind: "actionMenu", menu: "detail" } });
    expect(isPrimaryOverlayBlocked(state)).toBe(true);
    expect(isAnyOverlayOpen(state)).toBe(true);

    // Switching sub to confirm purge keeps primary detail alive underneath.
    state = overlayReducer(state, { type: "OPEN_SUB", overlay: { kind: "purge", item } });
    expect(state.primary).toEqual({ kind: "detail", key: "prj_1:t1" });
    expect(state.sub).toEqual({ kind: "purge", item });

    // Closing sub restores primary focus cleanly.
    state = overlayReducer(state, { type: "CLOSE_SUB" });
    expect(state.primary).toEqual({ kind: "detail", key: "prj_1:t1" });
    expect(state.sub).toBeNull();
    expect(isPrimaryOverlayBlocked(state)).toBe(false);
  });

  it("stacks poolManager in the Sub slot when opened from Editor/Detail so unsaved form edits survive", () => {
    let state = createInitialOverlayState();
    // Top-level open places poolManager in primary slot.
    state = overlayReducer(state, { type: "OPEN_POOL_MANAGER" });
    expect(state.primary).toEqual({ kind: "poolManager" });
    expect(state.sub).toBeNull();
    expect(isPoolManagerOpen(state)).toBe(true);

    state = overlayReducer(state, { type: "CLOSE_POOL_MANAGER" });
    expect(state.primary).toBeNull();
    expect(isPoolManagerOpen(state)).toBe(false);

    // Opened from Editor -> stacks in sub slot without unmounting Editor!
    const editor = makeEditor("Unsaved title");
    state = overlayReducer(state, { type: "OPEN_PRIMARY", overlay: { kind: "editor", editor, returnTo: "prj_1:t1" } });
    state = overlayReducer(state, { type: "UPDATE_EDITOR_DRAFT", fields: { title: "Edited title" } });
    state = overlayReducer(state, { type: "OPEN_POOL_MANAGER" });
    expect(state.primary?.kind).toBe("editor");
    expect(state.sub).toEqual({ kind: "popover", target: "poolManager" });
    expect(isPoolManagerOpen(state)).toBe(true);
    expect(isPrimaryOverlayBlocked(state)).toBe(true);

    // Closing poolManager restores the exact edited draft.
    state = overlayReducer(state, { type: "CLOSE_POOL_MANAGER" });
    expect(state.sub).toBeNull();
    expect(state.primary?.kind).toBe("editor");
    if (state.primary?.kind === "editor") {
      expect(state.primary.editor.fields.title).toBe("Edited title");
    }
  });

  it("restores returnTo when cancelling Editor or closing Design opened from Detail", () => {
    let state = createInitialOverlayState({ kind: "detail", key: "prj_1:t1" });
    state = overlayReducer(state, {
      type: "OPEN_PRIMARY",
      overlay: { kind: "editor", editor: makeEditor(), returnTo: "prj_1:t1" },
    });
    state = overlayReducer(state, { type: "CLOSE_PRIMARY", restoreReturnTo: true });
    expect(state.primary).toEqual({ kind: "detail", key: "prj_1:t1" });

    // Opening design with preserveReturnTo returns back to Detail on close.
    state = overlayReducer(state, {
      type: "OPEN_PRIMARY",
      overlay: { kind: "design", focus: { noteId: "t1", slug: "home" } },
      preserveReturnTo: true,
    });
    expect(state.primary?.kind).toBe("design");
    state = overlayReducer(state, { type: "CLOSE_PRIMARY", restoreReturnTo: true });
    expect(state.primary).toEqual({ kind: "detail", key: "prj_1:t1" });
  });

  it("handles CLOSE_DETAIL_IF_KEY, external overlays, and CLOSE_ALL cleanly", () => {
    let state = createInitialOverlayState({ kind: "detail", key: "prj_1:t1" });
    expect(overlayReducer(state, { type: "CLOSE_DETAIL_IF_KEY", key: "prj_1:other" })).toBe(state);

    state = overlayReducer(state, { type: "CLOSE_DETAIL_IF_KEY", key: "prj_1:t1" });
    expect(state.primary).toBeNull();

    state = overlayReducer(state, { type: "SET_EXTERNAL_OVERLAY", id: "onboarding", open: true });
    expect(isAnyOverlayOpen(state)).toBe(true);
    state = overlayReducer(state, { type: "SET_EXTERNAL_OVERLAY", id: "onboarding", open: false });
    expect(isAnyOverlayOpen(state)).toBe(false);

    state = overlayReducer(state, { type: "OPEN_PRIMARY", overlay: { kind: "export", preset: null } });
    state = overlayReducer(state, { type: "OPEN_SUB", overlay: { kind: "actionMenu", menu: "board" } });
    state = overlayReducer(state, { type: "CLOSE_ALL" });
    expect(state.primary).toBeNull();
    expect(state.sub).toBeNull();
  });
});
