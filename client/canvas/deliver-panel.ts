import type { DesignSummary, DesignView, PublishedReport } from "../../shared/canvas/rpc";
import type { CanvasApi, CanvasDomHelpers, DesignList, Translate } from "./canvas-dom";
import { icon } from "./icons";
import { describeError } from "./types";

export interface DeliverDeps {
  doc: Document;
  root: HTMLDivElement;
  deliverButton: HTMLButtonElement;
  dom: CanvasDomHelpers;
  t: Translate;
  api: CanvasApi;
  isDestroyed(): boolean;
  getSlug(): string | null;
  getDesign(): DesignView | null;
  getList(): DesignList | null;
  pendingCount(): number;
  titleOf(summary: DesignSummary): string;
  toast(message: string): void;
  closeMenu(): void;
  exportFromMenu(summary: DesignSummary): Promise<void>;
  importFromFile(): Promise<void>;
  renameDesignTo(summary: DesignSummary, title: string): Promise<void>;
  deleteDesignAction(summary: DesignSummary, confirm: HTMLButtonElement): Promise<void>;
}

export interface DeliverController {
  isOpen(): boolean;
  contains(target: Node): boolean;
  updateButton(): void;
  toggle(): void;
  close(returnFocus?: boolean): void;
  render(focusTestId?: string): void;
  clearAsking(): void;
  resetForDesignSwitch(): void;
}

/** Owns the delivery/publish/handoff/manage popover panel on the desktop canvas toolbar. */
export function createDeliverController(deps: DeliverDeps): DeliverController {
  const { doc, root, deliverButton, dom, t, api } = deps;
  const { el, button, deliverActionButton, panelLink } = dom;

  let panel: { node: HTMLDivElement; anchor: HTMLElement } | null = null;
  let report: PublishedReport | null = null;
  let publishing = false;
  let publishingError: string | null = null;
  let handingOff = false;
  let renaming = false;
  let asking = false;
  let publishToken = 0;
  let handoffToken = 0;

  function stateText(): string {
    if (publishing) return t("deliverStatePublishing");
    if (report) {
      return report.versions === undefined
        ? t("deliverStatePublishedPlain")
        : t("deliverStatePublished", { version: String(report.versions) });
    }
    return t("deliverStateUnpublished");
  }

  function updateButton(): void {
    const label = `${t("deliver")} · ${stateText()}`;
    deliverButton.dataset.tip = label;
    deliverButton.setAttribute("aria-label", label);
    deliverButton.title = label;
    deliverButton.disabled = deps.getSlug() === null;
  }

  function currentSummary(): DesignSummary | null {
    const wanted = deps.getSlug();
    if (!wanted) return null;
    const known = deps.getList()?.designs.find((summary) => summary.slug === wanted);
    if (known) return known;
    const design = deps.getDesign();
    return {
      slug: wanted,
      title: design?.manifest?.title ?? wanted,
      kind: design?.manifest?.kind ?? null,
      artboards: design?.artboards.length ?? 0,
      openComments: deps.pendingCount(),
      error: design?.error ?? null,
    };
  }

  function close(returnFocus = true): void {
    if (!panel) return;
    panel.node.remove();
    panel = null;
    renaming = false;
    asking = false;
    if (returnFocus) deliverButton.focus();
  }

  function open(): void {
    if (deps.getSlug() === null) return;
    deps.closeMenu();
    close(false);
    renaming = false;
    asking = false;
    const node = el("div", "dc-deliver");
    node.setAttribute("role", "dialog");
    node.setAttribute("aria-label", t("deliver"));
    node.tabIndex = -1;
    node.dataset.testid = "design-canvas-deliver-panel";
    node.addEventListener("pointerdown", (event) => event.stopPropagation());
    node.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        close();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [...node.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], input:not(:disabled)")];
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      const active = doc.activeElement;
      if (event.shiftKey && (active === first || active === node)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    });
    root.append(node);
    panel = { node, anchor: deliverButton };
    render();
    const box = root.getBoundingClientRect();
    const at = deliverButton.getBoundingClientRect();
    const width = node.offsetWidth;
    const height = node.offsetHeight;
    node.style.left = `${Math.max(8, Math.min(at.right - box.left - width, box.width - width - 8))}px`;
    node.style.top = `${Math.max(8, Math.min(at.bottom - box.top + 6, box.height - height - 8))}px`;
    node.focus({ preventScroll: true });
  }

  function toggle(): void {
    if (panel) close();
    else open();
  }

  async function publishFromPanel(): Promise<void> {
    const slug = deps.getSlug();
    if (!slug || publishing) return;
    const wanted = slug;
    const title = deps.getDesign()?.manifest?.title;
    const token = ++publishToken;
    publishing = true;
    publishingError = null;
    updateButton();
    render("design-canvas-publish");
    try {
      const next = await api.publishDesign(wanted, title);
      if (deps.isDestroyed() || deps.getSlug() !== wanted || token !== publishToken) return;
      report = next;
      let copied = false;
      try {
        const clipboard = doc.defaultView?.navigator.clipboard;
        if (clipboard?.writeText) {
          await clipboard.writeText(next.url);
          copied = true;
        }
      } catch { /* URL stays visible in the panel */ }
      deps.toast(t(copied ? "publishedCopied" : "published", { url: next.url }));
    } catch (error) {
      if (deps.isDestroyed() || deps.getSlug() !== wanted || token !== publishToken) return;
      const message = describeError(error);
      publishingError = t(/not found|unavailable/i.test(message) ? "hubUnavailable" : "publishFailed", { error: message });
    } finally {
      if (token === publishToken) {
        publishing = false;
        updateButton();
        render("design-canvas-publish");
      }
    }
  }

  async function handOffToAgent(reportUrl?: string): Promise<void> {
    const slug = deps.getSlug();
    if (!slug || handingOff) return;
    const wanted = slug;
    const title = deps.getDesign()?.manifest?.title ?? wanted;
    const token = ++handoffToken;
    handingOff = true;
    render("design-canvas-handoff");
    try {
      const prompt = reportUrl === undefined ? await api.handoffDesign(wanted) : await api.handoffDesign(wanted, reportUrl);
      if (deps.isDestroyed() || deps.getSlug() !== wanted || token !== handoffToken) return;
      const via = await api.startImplementation({ slug: wanted, title, prompt });
      if (deps.isDestroyed() || deps.getSlug() !== wanted || token !== handoffToken) return;
      deps.toast(t(via === "agent" ? "implementationStarted" : "implementationSent"));
    } catch (error) {
      if (deps.isDestroyed() || deps.getSlug() !== wanted || token !== handoffToken) return;
      deps.toast(t("handoffFailed", { error: describeError(error) }));
    } finally {
      if (token === handoffToken) {
        handingOff = false;
        render("design-canvas-handoff");
      }
    }
  }

  async function copyLink(url: string): Promise<void> {
    try {
      const clipboard = doc.defaultView?.navigator.clipboard;
      if (!clipboard) throw new Error("No clipboard");
      await clipboard.writeText(url);
      deps.toast(t("linkCopied"));
    } catch {
      deps.toast(t("linkCopyFailed"));
    }
  }

  function render(focusTestId?: string): void {
    if (!panel) return;
    const node = panel.node;
    const active = doc.activeElement as HTMLElement | null;
    const keepFocus = focusTestId ?? (active && node.contains(active) ? active.dataset.testid ?? null : null);
    node.innerHTML = "";

    const summary = currentSummary();
    const headingTitle = summary ? deps.titleOf(summary) : deps.getDesign()?.manifest?.title ?? deps.getSlug() ?? "";

    const head = el("div", "dc-deliver-head");
    head.append(el("span", "dc-deliver-title", t("deliver")));
    head.append(el("span", `dc-deliver-status${publishing ? " dc-publishing" : report ? " dc-published" : ""}`, stateText()));
    head.append(el("span", "dc-spacer"));
    const closeBtn = button(t("close"), "close", () => close(), "dc-btn dc-icon");
    closeBtn.dataset.testid = "design-canvas-deliver-close";
    head.append(closeBtn);
    node.append(head);

    const drafts = deps.pendingCount();
    if (drafts > 0) {
      const note = el("div", "dc-deliver-drafts", t("deliverPendingDrafts", { count: String(drafts) }));
      note.dataset.testid = "design-canvas-deliver-drafts";
      node.append(note);
    }

    const body = el("div", "dc-deliver-body");

    const handBlock = el("section", "dc-deliver-block dc-deliver-handoff");
    handBlock.dataset.testid = "design-canvas-handoff-block";
    handBlock.append(el("div", "dc-deliver-block-title", t("deliverHandoffTitle")));
    handBlock.append(el("p", "dc-deliver-desc", t("deliverHandoffDesc")));
    const handRow = el("div", "dc-deliver-actions");
    handRow.append(
      deliverActionButton(
        t("deliverHandoffAction"),
        "sparkles",
        () => void handOffToAgent(report?.url),
        "dc-btn dc-primary",
        "design-canvas-handoff",
        handingOff ? t("deliverHandingOff") : undefined,
      ),
    );
    handBlock.append(handRow);
    body.append(handBlock);

    const publishBlock = el("section", "dc-deliver-block dc-deliver-publish");
    publishBlock.dataset.testid = "design-canvas-publish-block";
    publishBlock.append(el("div", "dc-deliver-block-title", t("deliverPublishTitle")));
    publishBlock.append(el("p", "dc-deliver-desc", t("deliverPublishDesc")));
    const publishRow = el("div", "dc-deliver-actions");
    publishRow.append(
      deliverActionButton(
        report ? t("deliverRepublish") : t("deliverPublish"),
        report ? "reopen" : "upload",
        () => void publishFromPanel(),
        "dc-btn dc-deliver-publish",
        "design-canvas-publish",
        publishing ? t("deliverPublishing") : undefined,
      ),
    );
    publishBlock.append(publishRow);
    if (publishingError) {
      const error = el("div", "dc-deliver-error", publishingError);
      error.setAttribute("role", "alert");
      error.dataset.testid = "design-canvas-publish-error";
      publishBlock.append(error);
    }
    const published = report;
    if (published) {
      const url = el("a", "dc-deliver-link");
      url.href = published.url;
      url.target = "_blank";
      url.rel = "noreferrer";
      url.dataset.testid = "design-canvas-report-link";
      const mark = el("span", "dc-deliver-link-icon");
      mark.innerHTML = icon("download");
      url.append(mark, el("span", "dc-deliver-link-url", published.url));
      publishBlock.append(url);
      const links = el("div", "dc-deliver-links");
      links.append(deliverActionButton(t("copyReportLink"), "reopen", () => void copyLink(published.url), "dc-deliver-pill-link", "design-canvas-copy-link"));
      if (published.versions !== undefined) links.append(panelLink(t("versionHistory"), "reopen", published.url, "design-canvas-versions-link"));
      if (published.compareUrl) links.append(panelLink(t("implementationCompare"), "layers", published.compareUrl, "design-canvas-compare-link"));
      if (published.pdfUrl) links.append(panelLink(t("exportPdf"), "download", published.pdfUrl, "design-canvas-pdf-link"));
      publishBlock.append(links);
    }
    body.append(publishBlock);

    const secondary = el("div", "dc-deliver-secondary");
    secondary.dataset.testid = "design-canvas-deliver-secondary";
    secondary.append(el("div", "dc-deliver-secondary-head", t("deliverManage")));
    if (renaming && summary) {
      const row = el("div", "dc-deliver-rename");
      const field = el("input", "dc-deliver-field");
      field.value = headingTitle;
      field.dataset.testid = "design-canvas-rename-field";
      field.setAttribute("aria-label", t("renameDesign"));
      let finished = false;
      const finish = (keep: boolean) => {
        if (finished) return;
        finished = true;
        const title = field.value.trim();
        renaming = false;
        if (keep && title && title !== headingTitle) {
          render();
          void deps.renameDesignTo(summary, title);
        } else render("design-canvas-rename");
      };
      field.addEventListener("keydown", (event) => {
        event.stopPropagation();
        if (event.key === "Enter") { event.preventDefault(); finish(true); }
        else if (event.key === "Escape") { event.preventDefault(); finish(false); }
      });
      field.addEventListener("blur", () => finish(true));
      row.append(field);
      secondary.append(row);
    } else if (asking && summary) {
      const row = el("div", "dc-deliver-confirm");
      const mark = el("span", "dc-deliver-confirm-icon");
      mark.innerHTML = icon("alert");
      row.append(mark, el("span", "dc-deliver-confirm-text", t("deleteDesignTitle", { title: headingTitle })));
      const no = button(t("cancel"), null, () => {
        asking = false;
        render("design-canvas-delete");
      }, "dc-btn dc-mini");
      no.dataset.testid = "design-canvas-delete-cancel";
      const yes = button(t("deleteConfirm"), null, () => void deps.deleteDesignAction(summary, yes), "dc-btn dc-mini dc-mini-danger");
      yes.dataset.testid = "design-canvas-delete-confirm";
      row.append(no, yes);
      secondary.append(row);
      setTimeout(() => yes.focus(), 0);
    } else {
      const tools = el("div", "dc-deliver-tools");
      tools.append(
        deliverActionButton(t("deliverExportZip"), "download", () => {
          if (summary) void deps.exportFromMenu(summary);
        }, "dc-btn dc-deliver-tool", "design-canvas-export"),
        deliverActionButton(t("importDesign"), "upload", () => {
          close(false);
          void deps.importFromFile();
        }, "dc-btn dc-deliver-tool", "design-canvas-import"),
        deliverActionButton(t("renameDesign"), "edit", () => {
          renaming = true;
          asking = false;
          render("design-canvas-rename-field");
        }, "dc-btn dc-deliver-tool", "design-canvas-rename"),
        deliverActionButton(t("deleteDesign"), "trash", () => {
          asking = true;
          renaming = false;
          render("design-canvas-delete-confirm");
        }, "dc-btn dc-deliver-tool dc-deliver-tool-danger", "design-canvas-delete"),
      );
      secondary.append(tools);
    }
    body.append(secondary);
    node.append(body);

    if (keepFocus) {
      const next = node.querySelector<HTMLElement>(`[data-testid="${keepFocus}"]`);
      if (next) {
        next.focus({ preventScroll: true });
        if (next.tagName === "INPUT") (next as HTMLInputElement).select();
      }
    }
  }

  updateButton();

  return {
    isOpen: () => panel !== null,
    contains: (target) => Boolean(panel && (panel.node.contains(target) || panel.anchor.contains(target))),
    updateButton,
    toggle,
    close,
    render,
    clearAsking() { asking = false; },
    resetForDesignSwitch() {
      report = null;
      publishing = false;
      publishingError = null;
      handingOff = false;
      publishToken++;
      handoffToken++;
      close(false);
      updateButton();
    },
  };
}
