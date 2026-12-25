import type { DesignSummary } from "../../shared/canvas/rpc";
import {
  buildShortcutsModal,
  type CanvasApi,
  type CanvasDomHelpers,
  type DesignList,
  type Translate,
} from "./canvas-dom";
import { fileToBase64 } from "./files";
import { icon } from "./icons";

export interface CanvasMenuDeps {
  doc: Document;
  win: Window & typeof globalThis;
  root: HTMLElement;
  viewport: HTMLElement;
  picker: HTMLButtonElement;
  pickerLabel: HTMLSpanElement;
  dom: CanvasDomHelpers;
  t: Translate;
  api: CanvasApi;
  sendDisabledReason: string | null;
  isDestroyed(): boolean;
  getSlug(): string | null;
  getList(): DesignList | null;
  setList(next: DesignList | null): void;
  setExpectingNew(known: Set<string> | null): void;
  closeDeliver(restoreFocus?: boolean): void;
  renderDeliver(): void;
  clearDeliverAsking(): void;
  selectDesign(next: string | null): Promise<void>;
  loadList(): Promise<void>;
  toast(message: string): void;
  fail(error: unknown): void;
}

export interface CanvasMenuController {
  titleOf(summary: DesignSummary): string;
  renderPicker(): void;
  open(): void;
  close(): void;
  toggle(): void;
  isOpen(): boolean;
  contains(target: Node): boolean;
  exportFromMenu(summary: DesignSummary): Promise<void>;
  importFromFile(): Promise<void>;
  renameDesignTo(summary: DesignSummary, title: string): Promise<void>;
  deleteDesignAction(summary: DesignSummary, confirm: HTMLButtonElement): Promise<void>;
  showEmpty(): void;
  hideEmpty(): void;
  openNewDesign(): void;
  openShortcuts(): void;
  closeModal(): void;
  isModalOpen(): boolean;
}

export function createCanvasMenu(deps: CanvasMenuDeps): CanvasMenuController {
  const { doc, win, root, viewport, picker, pickerLabel, dom, t, api, sendDisabledReason } = deps;
  const { el, button } = dom;

  let menu: HTMLDivElement | null = null;
  let empty: HTMLDivElement | null = null;
  let modal: HTMLDivElement | null = null;
  let importing = false;

  function titleOf(summary: DesignSummary): string {
    return summary.error ? summary.slug : summary.title;
  }

  function close(): void {
    if (!menu) return;
    menu.remove();
    menu = null;
    picker.classList.remove("dc-on");
    picker.setAttribute("aria-expanded", "false");
  }

  function menuKey(event: KeyboardEvent): void {
    if (!menu) return;
    event.stopPropagation();
    const items = [...menu.querySelectorAll<HTMLElement>(".dc-menu-pick")];
    const at = items.indexOf(doc.activeElement as HTMLElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
      picker.focus();
    }
  }

  function menuRow(summary: DesignSummary): HTMLElement {
    const current = summary.slug === deps.getSlug();
    const item = el("div", "dc-menu-item");
    item.dataset.design = summary.slug;
    item.classList.toggle("dc-current", current);
    const mark = el("span", "dc-menu-icon");
    if (current) mark.innerHTML = icon("check");
    const pick = el("button", "dc-menu-pick");
    pick.type = "button";
    pick.setAttribute("role", "menuitemradio");
    pick.setAttribute("aria-checked", String(current));
    pick.append(mark, el("span", "dc-menu-title", titleOf(summary)));
    pick.addEventListener("click", () => {
      close();
      void deps.selectDesign(summary.slug);
    });
    item.append(pick);
    return item;
  }

  function renderMenu(): void {
    if (!menu) return;
    menu.innerHTML = "";
    for (const summary of deps.getList()?.designs ?? []) menu.append(menuRow(summary));
    menu.append(el("div", "dc-menu-sep"));
    const add = el("button", "dc-menu-pick dc-menu-new");
    add.type = "button";
    add.setAttribute("role", "menuitem");
    const plus = el("span", "dc-menu-icon");
    plus.innerHTML = icon("plus");
    add.append(plus, el("span", "dc-menu-title", t("newDesign")));
    add.addEventListener("click", () => {
      close();
      openNewDesign();
    });
    const row = el("div", "dc-menu-item");
    row.append(add);
    menu.append(row);
  }

  function renderPicker(): void {
    const designs = deps.getList()?.designs ?? [];
    const current = designs.find((summary) => summary.slug === deps.getSlug());
    pickerLabel.textContent = current ? (current.error ? `${current.slug} ⚠` : current.title) : "";
    picker.hidden = designs.length === 0;
    if (menu) renderMenu();
  }

  function open(): void {
    close();
    deps.closeDeliver(false);
    menu = el("div", "dc-menu");
    menu.setAttribute("role", "menu");
    menu.dataset.testid = "design-canvas-menu";
    menu.addEventListener("pointerdown", (event) => event.stopPropagation());
    menu.addEventListener("keydown", menuKey);
    root.append(menu);
    renderMenu();
    const at = picker.getBoundingClientRect();
    const box = root.getBoundingClientRect();
    menu.style.left = `${at.left - box.left}px`;
    menu.style.top = `${at.bottom - box.top + 4}px`;
    picker.classList.add("dc-on");
    picker.setAttribute("aria-expanded", "true");
    (
      menu.querySelector<HTMLElement>(".dc-current .dc-menu-pick") ??
      menu.querySelector<HTMLElement>(".dc-menu-pick")
    )?.focus();
  }

  async function exportFromMenu(summary: DesignSummary): Promise<void> {
    try {
      const { fileName, base64 } = await api.exportDesign(summary.slug);
      const binary = win.atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const url = win.URL.createObjectURL(new win.Blob([bytes], { type: "application/zip" }));
      const link = doc.createElement("a");
      link.href = url;
      link.download = fileName;
      link.style.display = "none";
      root.append(link);
      link.click();
      link.remove();
      setTimeout(() => win.URL.revokeObjectURL(url), 30_000);
      deps.toast(t("designExported", { file: fileName }));
    } catch (error) {
      deps.fail(error);
    }
  }

  async function importFromFile(): Promise<void> {
    if (importing) return;
    const file = await api.pickZip();
    if (!file) return;
    importing = true;
    try {
      const { slug: imported, title, kept } = await api.importDesign(await fileToBase64(file));
      deps.toast(
        kept.length ? t("designImportedKept", { title, files: kept.join(", ") }) : t("designImported", { title }),
      );
      await deps.loadList();
      hideEmpty();
      await deps.selectDesign(imported);
    } catch (error) {
      deps.fail(error);
    } finally {
      importing = false;
    }
  }

  async function renameDesignTo(summary: DesignSummary, title: string): Promise<void> {
    try {
      await api.renameDesign(summary.slug, title);
      const list = deps.getList();
      if (list) {
        deps.setList({
          ...list,
          designs: list.designs.map((d) => (d.slug === summary.slug ? { ...d, title } : d)),
        });
      }
      renderPicker();
      deps.renderDeliver();
      await deps.loadList();
    } catch (error) {
      deps.fail(error);
      deps.renderDeliver();
    }
  }

  async function deleteDesignAction(summary: DesignSummary, confirm: HTMLButtonElement): Promise<void> {
    if (confirm.disabled) return;
    confirm.disabled = true;
    try {
      const where = await api.deleteDesign(summary.slug);
      deps.clearDeliverAsking();
      deps.toast(t("designDeleted", { title: titleOf(summary), path: where }));
      if (deps.getSlug() === summary.slug) await deps.selectDesign(null);
      await deps.loadList();
      deps.renderDeliver();
    } catch (error) {
      confirm.disabled = false;
      deps.fail(error);
    }
  }

  function closeModal(): void {
    modal?.remove();
    modal = null;
    // The canvas holds the shortcuts again; a text field in the card is gone with it.
    if (!deps.isDestroyed()) root.focus({ preventScroll: true });
  }

  function newDesignCard(inModal: boolean): HTMLElement {
    const card = el("div", "dc-card");
    card.dataset.testid = "design-canvas-new";
    card.append(el("h2", "", t(inModal ? "newDesignTitle" : "emptyTitle")));
    if (sendDisabledReason) {
      card.append(el("p", "", sendDisabledReason));
      const row = el("div", "dc-row");
      if (inModal) row.append(button(t("cancel"), null, closeModal));
      else {
        row.append(
          el("span", "dc-hint", t("submitHint")),
          button(t("importDesign"), "upload", () => void importFromFile()),
        );
      }
      card.append(row);
      return card;
    }
    const area = el("textarea", "dc-textarea");
    const row = el("div", "dc-row");
    const submit = button(t("startDesign"), "sparkles", () => void go(), "dc-btn dc-primary");
    async function go(): Promise<void> {
      const brief = area.value.trim();
      if (!brief || submit.disabled) return;
      submit.disabled = true;
      try {
        await api.startDesign(brief);
        deps.setExpectingNew(new Set(deps.getList()?.designs.map((summary) => summary.slug) ?? []));
        closeModal();
        deps.toast(t("startedDesign"));
        area.value = "";
      } catch (error) {
        deps.fail(error);
      } finally {
        submit.disabled = false;
      }
    }
    area.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void go();
      } else if (event.key === "Escape" && inModal) closeModal();
    });
    if (inModal) {
      row.append(el("span", "dc-hint", t("submitHint")), button(t("cancel"), null, closeModal), submit);
    } else {
      row.append(
        el("span", "dc-hint", t("submitHint")),
        button(t("importDesign"), "upload", () => void importFromFile()),
        submit,
      );
    }
    card.append(area, row);
    setTimeout(() => area.focus(), 0);
    return card;
  }

  function showEmpty(): void {
    // The list is polled; keep the card that is up, or a half-typed brief would be lost.
    if (empty) return;
    empty = el("div", "dc-empty");
    empty.append(newDesignCard(false));
    viewport.append(empty);
  }

  function hideEmpty(): void {
    empty?.remove();
    empty = null;
  }

  function openNewDesign(): void {
    closeModal();
    modal = el("div", "dc-modal");
    modal.addEventListener("pointerdown", (event) => {
      if (event.target === modal) closeModal();
    });
    modal.append(newDesignCard(true));
    root.append(modal);
  }

  function openShortcuts(): void {
    closeModal();
    const built = buildShortcutsModal(dom, t, closeModal);
    modal = built.modal;
    root.append(modal);
    built.close.focus();
  }

  return {
    titleOf,
    renderPicker,
    open,
    close,
    toggle() {
      if (menu) close();
      else open();
    },
    isOpen: () => menu !== null,
    contains: (target) => Boolean(menu && menu.contains(target)),
    exportFromMenu,
    importFromFile,
    renameDesignTo,
    deleteDesignAction,
    showEmpty,
    hideEmpty,
    openNewDesign,
    openShortcuts,
    closeModal,
    isModalOpen: () => modal !== null,
  };
}
