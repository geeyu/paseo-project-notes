import { applyTweaksPrompt, tweaksPrompt } from "../../shared/canvas/prompts";
import type { DesignView } from "../../shared/canvas/rpc";
import type { RuntimeCommand } from "../../shared/canvas/runtime-protocol";
import {
  checkValue,
  effectiveValue,
  formatValue,
  overrides,
  prune,
  type Tweak,
  type TweakValue,
  type TweakValues,
  usesVariable,
} from "../../shared/canvas/tweaks";
import { colorHex, type AgentStatus, type Board, type CanvasApi, type CanvasDomHelpers, type Translate } from "./canvas-dom";
import { describeError } from "./types";

export interface TweaksDeps {
  doc: Document;
  dom: CanvasDomHelpers;
  t: Translate;
  api: CanvasApi;
  boards: Map<string, Board>;
  side: HTMLDivElement;
  tweaksTitle: HTMLDivElement;
  tweakList: HTMLDivElement;
  tweakActions: HTMLDivElement;
  resetButton: HTMLButtonElement;
  applyButton: HTMLButtonElement;
  suggestButton: HTMLButtonElement;
  tweakHint: HTMLSpanElement;
  getSlug(): string | null;
  getDesign(): DesignView | null;
  getAgentStatus(): AgentStatus;
  post(board: Board, message: RuntimeCommand): void;
  broadcast(message: RuntimeCommand): void;
  toast(message: string): void;
  fail(error: unknown): void;
}

export interface TweaksController {
  getShown(): string | null;
  sendTweaks(board?: Board): void;
  sendTweakScan(board?: Board): void;
  render(force?: boolean): void;
  renderButtons(): void;
  renderUses(): void;
  refreshBadges(): void;
  reset(): Promise<void>;
  apply(): Promise<void>;
  suggest(): Promise<void>;
  onDesignLoaded(nextValues: TweakValues): void;
  onDesignSwitched(): void;
  onHoverNames(names: string[]): void;
  onPointerUp(event: PointerEvent): void;
  destroy(): void;
}

/** Owns the CSS variable tweaks panel, live artboard outlines, usage badges, and debounced saves. */
export function createTweaksController(deps: TweaksDeps): TweaksController {
  const { doc, dom, t, api, boards } = deps;
  const { el, button } = dom;

  const sentVars = new Set<string>();
  const tweakRows = new Map<string, { row: HTMLElement; uses: HTMLElement; tweak: Tweak }>();
  let tweakValues: TweakValues = {};
  let tweakSave: ReturnType<typeof setTimeout> | null = null;
  let tweakSaving: Promise<void> = Promise.resolve();
  let tweaksInFlight = 0;
  let tweaksRendered = "";
  let tweakShown: string | null = null;
  let tweakDragging = false;
  let tweakHoverNames: string[] = [];
  let destroyed = false;

  function declaredTweaks(): Tweak[] {
    return deps.getDesign()?.manifest?.tweaks ?? [];
  }

  function countText(kind: "elements" | "artboards" | "openComments", n: number): string {
    return t(`${kind}_${n === 1 ? "one" : "other"}`, { count: String(n) });
  }

  function sendTweaks(board?: Board): void {
    const vars: Record<string, string> = Object.fromEntries([...sentVars].map((name) => [name, ""]));
    Object.assign(vars, overrides(declaredTweaks(), tweakValues));
    for (const name of Object.keys(vars)) sentVars.add(name);
    if (board) deps.post(board, { type: "tweaks", vars });
    else deps.broadcast({ type: "tweaks", vars });
  }

  function refreshBadges(): void {
    for (const board of boards.values()) {
      if (!board.badge) continue;
      const n = tweakShown && board.tweakCounts ? board.tweakCounts[tweakShown] ?? 0 : 0;
      board.badge.textContent = String(n);
      board.badge.classList.toggle("dc-on", n > 0);
    }
  }

  function showTweak(name: string | null): void {
    if (tweakShown === name) return;
    tweakShown = name;
    deps.broadcast({ type: "tweak-show", name });
    refreshBadges();
  }

  function renderButtons(): void {
    const tweaks = declaredTweaks();
    const changed = Object.keys(prune(tweaks, tweakValues)).length > 0;
    const status = deps.getAgentStatus();
    const running = status === "running" || status === "initializing";
    deps.resetButton.disabled = !changed;
    deps.applyButton.disabled = !changed || running;
    deps.tweakActions.hidden = tweaks.length === 0;
    deps.suggestButton.disabled = !deps.getSlug() || !deps.getDesign()?.manifest || running;
    deps.tweakHint.textContent = running ? t("agentBusy") : tweaks.length ? t("tweaksHint") : "";
  }

  function persistTweaks(): Promise<boolean> {
    if (tweakSave) {
      clearTimeout(tweakSave);
      tweakSave = null;
    }
    if (destroyed) return Promise.resolve(false);
    const wanted = deps.getSlug();
    if (!wanted) return Promise.resolve(false);
    const values = prune(declaredTweaks(), tweakValues);
    tweaksInFlight++;
    const run = async (): Promise<boolean> => {
      try {
        if (destroyed) return false;
        const result = await api.saveTweaks(wanted, values);
        if (!destroyed && deps.getSlug() === wanted) {
          for (const [id, version] of Object.entries(result.versions)) {
            const board = boards.get(id);
            if (board) board.selfVersion = version;
          }
        }
        return !destroyed;
      } catch (error) {
        if (!destroyed) deps.toast(t("tweaksSaveFailed", { error: describeError(error) }));
        return false;
      } finally {
        tweaksInFlight--;
      }
    };
    const next = tweakSaving.then(run, run);
    tweakSaving = next.then(() => undefined);
    return next;
  }

  function setTweak(tweak: Tweak, value: TweakValue): TweakValue | null {
    if (destroyed) return null;
    const checked = checkValue(tweak, value);
    if (checked === null) return null;
    tweakValues = { ...tweakValues, [tweak.id]: checked };
    tweaksRendered = JSON.stringify([declaredTweaks(), tweakValues, deps.getDesign()?.artboards.map((artboard) => artboard.version)]);
    sendTweaks();
    renderButtons();
    if (tweakSave) clearTimeout(tweakSave);
    tweakSave = setTimeout(() => {
      tweakSave = null;
      if (destroyed) return;
      void persistTweaks();
    }, 400);
    return checked;
  }

  function tweakRow(tweak: Tweak): HTMLElement {
    const row = el("div", "dc-tweak");
    row.dataset.tweak = tweak.id;
    const head = el("div", "dc-tweak-head");
    const valueLabel = el("span", "dc-tweak-value");
    head.append(el("span", "dc-tweak-name", tweak.label), valueLabel);
    row.append(head);
    const show = (value: TweakValue) => {
      valueLabel.textContent = tweak.type === "toggle" ? "" : formatValue(tweak, value);
      row.classList.toggle("dc-changed", value !== tweak.default);
    };
    const value = effectiveValue(tweak, tweakValues);
    show(value);
    const change = (next: TweakValue) => {
      const checked = setTweak(tweak, next);
      if (checked !== null) show(checked);
      return checked;
    };
    if (tweak.type === "color") {
      const wrap = el("div", "dc-tweak-color");
      const swatch = el("input");
      swatch.type = "color";
      swatch.value = colorHex(String(value)) ?? "#000000";
      const field = el("input", "dc-input");
      field.value = String(value);
      field.spellcheck = false;
      swatch.addEventListener("input", () => { field.value = swatch.value; change(swatch.value); });
      field.addEventListener("change", () => {
        const checked = change(field.value.trim());
        if (checked === null) field.value = String(effectiveValue(tweak, tweakValues));
        else swatch.value = colorHex(String(checked)) ?? swatch.value;
      });
      wrap.append(swatch, field);
      row.append(wrap);
    } else if (tweak.type === "range") {
      const range = el("input", "dc-range");
      range.type = "range";
      range.min = String(tweak.min);
      range.max = String(tweak.max);
      range.step = String(tweak.step ?? "any");
      range.value = String(value);
      range.addEventListener("input", () => change(Number(range.value)));
      row.append(range);
    } else if (tweak.type === "toggle") {
      const label = el("label", "dc-switch");
      const box = el("input");
      box.type = "checkbox";
      box.checked = value === true;
      box.addEventListener("change", () => change(box.checked));
      label.append(box, el("span"));
      head.append(label);
    } else if (tweak.options.length <= 4) {
      const group = el("div", "dc-segments");
      const buttons = tweak.options.map((option) => {
        const node = button(option.label, null, () => {
          if (change(option.value) === null) return;
          for (const other of buttons) other.classList.toggle("dc-on", other === node);
        }, "dc-segment");
        node.classList.toggle("dc-on", option.value === value);
        return node;
      });
      group.append(...buttons);
      row.append(group);
    } else {
      const select = el("select", "dc-select");
      for (const option of tweak.options) {
        const node = el("option", "", option.label);
        node.value = option.value;
        select.append(node);
      }
      select.value = String(value);
      select.addEventListener("change", () => change(select.value));
      row.append(select);
    }
    const uses = el("div", "dc-tweak-uses");
    row.append(uses);
    tweakRows.set(tweak.var, { row, uses, tweak });
    row.addEventListener("mouseenter", () => showTweak(tweak.var));
    row.addEventListener("mouseleave", () => { if (!tweakDragging) showTweak(null); });
    row.addEventListener("pointerdown", (event) => {
      if ((event.target as HTMLElement).closest("input")) tweakDragging = true;
    });
    return row;
  }

  function renderUses(): void {
    const design = deps.getDesign();
    for (const { row, uses, tweak } of tweakRows.values()) {
      const reported = [...boards.values()].filter((board) => board.tweakCounts && tweak.var in board.tweakCounts);
      let total = 0;
      let onBoards = 0;
      for (const board of reported) {
        const n = board.tweakCounts![tweak.var]!;
        total += n;
        if (n > 0) onBoards++;
      }
      const unused = reported.length
        ? total === 0
        : !design?.artboards.some((artboard) => artboard.html !== null && usesVariable(artboard.html, tweak.var));
      uses.className = unused ? "dc-tweak-warn" : "dc-tweak-uses";
      uses.textContent = unused
        ? t("tweakUnused", { var: tweak.var })
        : reported.length
          ? `${countText("elements", total)} · ${countText("artboards", onBoards)}`
          : "";
      row.classList.toggle("dc-linked", tweakHoverNames.includes(tweak.var));
    }
  }

  function render(force = false): void {
    const tweaks = declaredTweaks();
    deps.tweaksTitle.textContent = `${t("sectionTweaks")} · ${tweaks.length}`;
    const signature = JSON.stringify([tweaks, tweakValues, deps.getDesign()?.artboards.map((artboard) => artboard.version)]);
    if (force || signature !== tweaksRendered) {
      tweaksRendered = signature;
      deps.tweakList.innerHTML = "";
      tweakRows.clear();
      if (tweaks.length === 0) deps.tweakList.append(el("div", "dc-side-empty", t("tweaksEmpty")));
      for (const tweak of tweaks) deps.tweakList.append(tweakRow(tweak));
      renderUses();
    }
    renderButtons();
  }

  function sendTweakScan(board?: Board): void {
    const visible = !deps.side.hidden && declaredTweaks().length > 0;
    const names = visible ? declaredTweaks().map((tweak) => tweak.var) : [];
    if (!names.length) {
      tweakHoverNames = [];
      showTweak(null);
    }
    if (board) deps.post(board, { type: "tweak-scan", names });
    else deps.broadcast({ type: "tweak-scan", names });
  }

  return {
    getShown: () => tweakShown,
    sendTweaks,
    sendTweakScan,
    render,
    renderButtons,
    renderUses,
    refreshBadges,
    async reset() {
      tweakValues = {};
      sendTweaks();
      render(true);
      await persistTweaks();
    },
    async apply() {
      const slug = deps.getSlug();
      const design = deps.getDesign();
      if (!slug || !design?.manifest) return;
      deps.applyButton.disabled = true;
      try {
        await persistTweaks();
        await api.sendToAgent(applyTweaksPrompt(slug, design.manifest, tweakValues, design.directory));
        deps.toast(t("tweaksApplying"));
      } catch (error) {
        deps.fail(error);
      } finally {
        renderButtons();
      }
    },
    async suggest() {
      const slug = deps.getSlug();
      const design = deps.getDesign();
      if (!slug || !design) return;
      deps.suggestButton.disabled = true;
      try {
        await api.sendToAgent(tweaksPrompt(slug, design.manifest, design.directory));
        deps.toast(t("tweaksAsked"));
      } catch (error) {
        deps.fail(error);
      } finally {
        renderButtons();
      }
    },
    onDesignLoaded(nextValues) {
      if (!tweakSave && tweaksInFlight === 0) tweakValues = nextValues;
    },
    onDesignSwitched() {
      if (tweakSave) {
        clearTimeout(tweakSave);
        tweakSave = null;
      }
      tweakValues = {};
      sentVars.clear();
      tweaksRendered = "";
      tweakShown = null;
      tweakHoverNames = [];
    },
    onHoverNames(names) {
      tweakHoverNames = names;
      renderUses();
    },
    onPointerUp(event) {
      if (!tweakDragging) return;
      tweakDragging = false;
      const row = (doc.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null)?.closest?.(".dc-tweak");
      const over = [...tweakRows.values()].find((entry) => entry.row === row);
      showTweak(over ? over.tweak.var : null);
    },
    destroy() {
      destroyed = true;
      if (tweakSave) {
        clearTimeout(tweakSave);
        tweakSave = null;
      }
      tweakRows.clear();
    },
  };
}
