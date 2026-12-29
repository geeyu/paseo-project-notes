import {
  buildShortcutsModal,
  type CanvasDomHelpers,
  type Translate,
} from "./canvas-dom";

export interface CanvasMenuDeps {
  root: HTMLElement;
  dom: CanvasDomHelpers;
  t: Translate;
  isDestroyed(): boolean;
}

export interface CanvasMenuController {
  openShortcuts(): void;
  closeModal(): void;
  isModalOpen(): boolean;
}

export function createCanvasMenu(deps: CanvasMenuDeps): CanvasMenuController {
  const { root, dom, t } = deps;
  let modal: HTMLDivElement | null = null;

  function closeModal(): void {
    modal?.remove();
    modal = null;
    if (!deps.isDestroyed()) root.focus({ preventScroll: true });
  }

  function openShortcuts(): void {
    closeModal();
    const built = buildShortcutsModal(dom, t, closeModal);
    modal = built.modal;
    root.append(modal);
    built.close.focus();
  }

  return {
    openShortcuts,
    closeModal,
    isModalOpen: () => modal !== null,
  };
}
