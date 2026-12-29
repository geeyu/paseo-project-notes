import type { MoveStyle, TextTarget } from "../../shared/canvas/design";
import type { RuntimeCommand } from "../../shared/canvas/runtime-protocol";
import type { Board, CanvasApi, Translate, UndoEntry } from "./canvas-dom";
import { describeError } from "./types";

export interface HistoryDeps {
  api: CanvasApi;
  t: Translate;
  boards: Map<string, Board>;
  getSlug(): string | null;
  post(board: Board, message: RuntimeCommand): void;
  toast(message: string): void;
  loadDesign(): Promise<void>;
  setBoardPosition(board: Board, position: { x: number; y: number } | null): void;
  isDestroyed?(): boolean;
}

export interface CanvasHistoryController {
  textEdited(board: Board, target: TextTarget, before: string, after: string): Promise<void>;
  queueMove(board: Board, dcId: string, before: MoveStyle, after: MoveStyle): void;
  recordArtboardMove(boardId: string, before: { x: number; y: number } | null, after: { x: number; y: number } | null): void;
  undo(): Promise<void>;
  redo(): Promise<void>;
  clear(): void;
  flushAll(): void;
}

/** Owns serialized page writes, debounced nudge coalescing, and undo/redo history for desktop canvas edits. */
export function createCanvasHistory(deps: HistoryDeps): CanvasHistoryController {
  const { api, t, boards } = deps;
  const undoStack: UndoEntry[] = [];
  const redoStack: UndoEntry[] = [];
  const pendingMoves = new Map<
    string,
    { board: Board; dcId: string; before: MoveStyle; after: MoveStyle; timer: ReturnType<typeof setTimeout> }
  >();

  function writePage(
    board: Board,
    write: (expected: string) => Promise<{ source: string; version: string }>,
    revert: () => void,
    errors: { conflict: string; failed: string },
  ): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      if (!deps.getSlug()) return false;
      try {
        const result = await write(board.view.source);
        board.view = { ...board.view, source: result.source };
        board.selfVersion = result.version;
        return true;
      } catch (error) {
        if (deps.isDestroyed?.()) return false;
        revert();
        const message = describeError(error);
        deps.toast(/changed on disk/.test(message) ? t(errors.conflict, { file: board.view.file }) : t(errors.failed, { error: message }));
        void deps.loadDesign();
        return false;
      }
    };
    const next = board.writing.then(run, run);
    board.writing = next.then(() => undefined);
    return next;
  }

  function writeElement(board: Board, dcId: string, style: MoveStyle, revert: MoveStyle): Promise<boolean> {
    return writePage(
      board,
      (expected) => api.moveElement(deps.getSlug()!, board.view.id, dcId, style, expected),
      () => deps.post(board, { type: "set-style", dcId, style: revert }),
      { conflict: "moveConflict", failed: "moveFailed" },
    );
  }

  function writeText(board: Board, target: TextTarget, from: string, to: string): Promise<boolean> {
    return writePage(
      board,
      (expected) => api.editText(deps.getSlug()!, board.view.id, target, from, to, expected),
      () => deps.post(board, { type: "set-text", target, text: from }),
      { conflict: "textConflict", failed: "textFailed" },
    );
  }

  async function flush(key: string): Promise<void> {
    const entry = pendingMoves.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    pendingMoves.delete(key);
    if (await writeElement(entry.board, entry.dcId, entry.after, entry.before)) {
      if (!deps.isDestroyed?.()) {
        undoStack.push({ kind: "element", boardId: entry.board.view.id, dcId: entry.dcId, before: entry.before, after: entry.after });
        redoStack.length = 0;
      }
    }
  }

  async function applyEntry(entry: UndoEntry, side: "before" | "after"): Promise<boolean> {
    const board = boards.get(entry.boardId);
    const slug = deps.getSlug();
    if (!board || !slug) return false;
    if (entry.kind === "element") {
      const style = entry[side];
      deps.post(board, { type: "set-style", dcId: entry.dcId, style: style as Record<string, string> });
      return writeElement(board, entry.dcId, style, side === "before" ? entry.after : entry.before);
    }
    if (entry.kind === "text") {
      const [from, to] = side === "before" ? [entry.after, entry.before] : [entry.before, entry.after];
      deps.post(board, { type: "set-text", target: entry.target, text: to });
      return writeText(board, entry.target, from, to);
    }
    const position = entry[side];
    try {
      await api.moveArtboard(slug, entry.boardId, position);
      deps.setBoardPosition(board, position);
      return true;
    } catch (error) {
      deps.toast(t("moveFailed", { error: describeError(error) }));
      return false;
    }
  }

  return {
    async textEdited(board, target, before, after) {
      if (await writeText(board, target, before, after)) {
        undoStack.push({ kind: "text", boardId: board.view.id, target, before, after });
        redoStack.length = 0;
      }
    },
    queueMove(board, dcId, before, after) {
      const key = `${board.view.id}\u0000${dcId}`;
      const existing = pendingMoves.get(key);
      if (existing) clearTimeout(existing.timer);
      const entry = { board, dcId, before: existing?.before ?? before, after, timer: setTimeout(() => void flush(key), 250) };
      pendingMoves.set(key, entry);
    },
    recordArtboardMove(boardId, before, after) {
      undoStack.push({ kind: "artboard", boardId, before, after });
      redoStack.length = 0;
    },
    async undo() {
      const entry = undoStack.pop();
      if (!entry) return;
      if (await applyEntry(entry, "before")) redoStack.push(entry);
    },
    async redo() {
      const entry = redoStack.pop();
      if (!entry) return;
      if (await applyEntry(entry, "after")) undoStack.push(entry);
    },
    clear() {
      for (const entry of pendingMoves.values()) clearTimeout(entry.timer);
      pendingMoves.clear();
      undoStack.length = 0;
      redoStack.length = 0;
    },
    flushAll() {
      for (const key of [...pendingMoves.keys()]) void flush(key);
    },
  };
}
