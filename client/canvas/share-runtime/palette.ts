export type ShareTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "dc-share-theme";

export interface PaletteItem {
  id: string;
  group: "board" | "report" | "mode" | "action";
  title: string;
  subtitle?: string;
  badge?: string;
  shortcut?: string;
  keywords?: string;
  run: () => void;
}

export interface SharePaletteOptions {
  label: (key: string, fallback?: string) => string;
  getItems: () => PaletteItem[];
  onThemeChange?: (theme: ShareTheme) => void;
}

export interface SharePaletteController {
  openPalette(): void;
  closePalette(): void;
  isPaletteOpen(): boolean;
  openShortcuts(): void;
  closeShortcuts(): void;
  isShortcutsOpen(): boolean;
  closeOverlays(): boolean;
  handleKey(ev: KeyboardEvent): boolean;
  getTheme(): ShareTheme;
  setTheme(next: ShareTheme, persist?: boolean): void;
  toggleTheme(): void;
  syncLang(): void;
}

const SUN_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>';

const MOON_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';

export function resolveShareTheme(raw: string | null | undefined): ShareTheme {
  return String(raw ?? "").trim().toLowerCase() === "dark" ? "dark" : "light";
}

export function filterPaletteItems<T extends PaletteItem>(items: readonly T[], query: string): T[] {
  const cleaned = query.trim().toLowerCase();
  if (!cleaned) return [...items];
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  const scored: Array<{ item: T; score: number; index: number }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const title = item.title.toLowerCase();
    const haystack = `${title} ${(item.subtitle ?? "").toLowerCase()} ${(item.badge ?? "").toLowerCase()} ${(item.keywords ?? "").toLowerCase()}`;
    let matched = true;
    for (const token of tokens) {
      if (!haystack.includes(token)) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    let score = 0;
    if (title.startsWith(cleaned)) score = 3;
    else if (title.includes(cleaned)) score = 2;
    else score = 1;
    scored.push({ item, score, index: i });
  }
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((entry) => entry.item);
}

export function bindNavFilter(input: HTMLInputElement | null, navRoot: HTMLElement | null): void {
  if (!input || !navRoot) return;
  const applyFilter = () => {
    const q = input.value.trim().toLowerCase();
    const items = navRoot.querySelectorAll<HTMLElement>(".nav-item");
    for (let i = 0; i < items.length; i += 1) {
      const el = items[i]!;
      const text = `${el.textContent ?? ""} ${el.getAttribute("title") ?? ""} ${el.getAttribute("data-id") ?? ""}`.toLowerCase();
      el.hidden = Boolean(q && !text.includes(q));
    }
    const stages = navRoot.querySelectorAll<HTMLElement>(".nav-stage");
    for (let j = 0; j < stages.length; j += 1) {
      const stage = stages[j]!;
      if (!q) {
        stage.hidden = false;
        continue;
      }
      const visible = stage.querySelector(".nav-item:not([hidden])");
      stage.hidden = !visible;
    }
  };
  input.addEventListener("input", applyFilter);
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (input.value) {
        ev.preventDefault();
        ev.stopPropagation();
        input.value = "";
        applyFilter();
      }
      input.blur();
    }
  });
}

export function createSharePalette(options: SharePaletteOptions): SharePaletteController {
  const { label, getItems, onThemeChange } = options;

  let currentTheme: ShareTheme = "light";
  try {
    const attrTheme = document.documentElement.getAttribute("data-theme");
    const saved = attrTheme ?? window.localStorage?.getItem(THEME_STORAGE_KEY);
    currentTheme = resolveShareTheme(saved);
  } catch {
    currentTheme = "light";
  }

  let paletteBackdrop: HTMLDivElement | null = null;
  let paletteInput: HTMLInputElement | null = null;
  let paletteList: HTMLDivElement | null = null;
  let paletteOpen = false;
  let paletteResults: PaletteItem[] = [];
  let paletteSelected = 0;

  let shortcutsBackdrop: HTMLDivElement | null = null;
  let shortcutsBody: HTMLDivElement | null = null;
  let shortcutsTitle: HTMLHeadingElement | null = null;
  let shortcutsOpen = false;

  let previousFocus: HTMLElement | null = null;

  function syncThemeButton(): void {
    const btn = document.getElementById("theme-toggle") as HTMLButtonElement | null;
    if (!btn) return;
    btn.innerHTML = currentTheme === "dark" ? SUN_SVG : MOON_SVG;
    btn.setAttribute("aria-pressed", currentTheme === "dark" ? "true" : "false");
    const title = label("themeToggle", "Toggle light / dark theme");
    btn.title = `${title} (T)`;
    btn.setAttribute("aria-label", title);
  }

  function applyTheme(next: ShareTheme, persist: boolean): void {
    currentTheme = next === "dark" ? "dark" : "light";
    if (currentTheme === "dark") {
      document.documentElement.setAttribute("data-theme", "dark");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    const schemeMeta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
    if (schemeMeta) schemeMeta.content = currentTheme;
    const themeMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (themeMeta) themeMeta.content = currentTheme === "dark" ? "#0f1117" : "#ffffff";
    syncThemeButton();
    if (persist) {
      try {
        window.localStorage?.setItem(THEME_STORAGE_KEY, currentTheme);
      } catch {
        // Ignore storage failures.
      }
    }
    onThemeChange?.(currentTheme);
  }

  function toggleTheme(): void {
    applyTheme(currentTheme === "dark" ? "light" : "dark", true);
  }

  // Bind theme toggle & nav filters present in initial DOM.
  applyTheme(currentTheme, false);
  const themeBtn = document.getElementById("theme-toggle");
  themeBtn?.addEventListener("click", toggleTheme);

  const paletteBtn = document.getElementById("palette-toggle");
  paletteBtn?.addEventListener("click", () => {
    if (paletteOpen) closePalette();
    else openPalette();
  });

  const shortcutsBtn = document.getElementById("shortcuts-toggle");
  shortcutsBtn?.addEventListener("click", () => {
    if (shortcutsOpen) closeShortcuts();
    else openShortcuts();
  });

  bindNavFilter(
    document.getElementById("sidebar-filter") as HTMLInputElement | null,
    document.querySelector<HTMLElement>("#sidebar nav"),
  );
  bindNavFilter(
    document.getElementById("mobile-filter") as HTMLInputElement | null,
    document.querySelector<HTMLElement>("#mobile-drawer nav"),
  );

  // ---- Command Palette UI -----------------------------------------------------------------------
  function groupLabel(group: PaletteItem["group"]): string {
    if (group === "board") return label("paletteGroupBoards", "Artboards");
    if (group === "report") return label("attachedReports", "Attached reports");
    if (group === "mode") return label("paletteGroupModes", "View modes");
    return label("paletteGroupActions", "Actions");
  }

  function renderPaletteList(): void {
    if (!paletteList) return;
    while (paletteList.firstChild) paletteList.removeChild(paletteList.firstChild);
    const query = paletteInput?.value ?? "";
    paletteResults = filterPaletteItems(getItems(), query);
    if (paletteSelected >= paletteResults.length) paletteSelected = Math.max(0, paletteResults.length - 1);
    if (!paletteResults.length) {
      const empty = document.createElement("div");
      empty.className = "palette-empty";
      empty.textContent = label("paletteEmpty", "No matching items");
      paletteList.appendChild(empty);
      return;
    }
    let lastGroup: PaletteItem["group"] | null = null;
    for (let i = 0; i < paletteResults.length; i += 1) {
      const item = paletteResults[i]!;
      if (!query.trim() && item.group !== lastGroup) {
        lastGroup = item.group;
        const head = document.createElement("div");
        head.className = "palette-group";
        head.textContent = groupLabel(item.group);
        paletteList.appendChild(head);
      }
      const row = document.createElement("button");
      row.type = "button";
      row.className = `palette-item${i === paletteSelected ? " active" : ""}`;
      row.setAttribute("data-palette-idx", String(i));
      const left = document.createElement("div");
      left.className = "palette-item-main";
      if (item.badge) {
        const badge = document.createElement("span");
        badge.className = "palette-badge mono";
        badge.textContent = item.badge;
        left.appendChild(badge);
      }
      const title = document.createElement("span");
      title.className = "palette-item-title";
      title.textContent = item.title;
      left.appendChild(title);
      if (item.subtitle) {
        const sub = document.createElement("span");
        sub.className = "palette-item-sub";
        sub.textContent = item.subtitle;
        left.appendChild(sub);
      }
      row.appendChild(left);
      if (item.shortcut) {
        const kbd = document.createElement("kbd");
        kbd.className = "palette-kbd mono";
        kbd.textContent = item.shortcut;
        row.appendChild(kbd);
      }
      row.addEventListener("mouseenter", () => {
        if (paletteSelected === i) return;
        paletteSelected = i;
        syncPaletteSelection();
      });
      row.addEventListener("click", () => {
        executePaletteIndex(i);
      });
      paletteList.appendChild(row);
    }
  }

  function syncPaletteSelection(): void {
    if (!paletteList) return;
    const rows = paletteList.querySelectorAll<HTMLElement>(".palette-item");
    for (let i = 0; i < rows.length; i += 1) {
      const active = i === paletteSelected;
      rows[i]!.classList.toggle("active", active);
      if (active && typeof rows[i]!.scrollIntoView === "function") {
        rows[i]!.scrollIntoView({ block: "nearest" });
      }
    }
  }

  function executePaletteIndex(idx: number): void {
    const item = paletteResults[idx];
    if (!item) return;
    closePalette();
    item.run();
  }

  function mountPaletteOnce(): void {
    if (paletteBackdrop) return;
    paletteBackdrop = document.createElement("div");
    paletteBackdrop.className = "overlay-backdrop";
    paletteBackdrop.id = "share-palette";
    paletteBackdrop.setAttribute("role", "dialog");
    paletteBackdrop.setAttribute("aria-modal", "true");
    paletteBackdrop.hidden = true;
    paletteBackdrop.addEventListener("click", (ev) => {
      if (ev.target === paletteBackdrop) closePalette();
    });

    const dialog = document.createElement("div");
    dialog.className = "palette-dialog";

    const head = document.createElement("div");
    head.className = "palette-head";
    paletteInput = document.createElement("input");
    paletteInput.type = "search";
    paletteInput.className = "palette-input";
    paletteInput.autocomplete = "off";
    paletteInput.spellcheck = false;
    paletteInput.placeholder = label("palettePlaceholder", "Jump to artboard, report, or action...");
    paletteInput.addEventListener("input", () => {
      paletteSelected = 0;
      renderPaletteList();
    });
    const escHint = document.createElement("kbd");
    escHint.className = "palette-kbd mono";
    escHint.textContent = "Esc";
    head.append(paletteInput, escHint);

    paletteList = document.createElement("div");
    paletteList.className = "palette-list";

    dialog.append(head, paletteList);
    paletteBackdrop.appendChild(dialog);
    document.body.appendChild(paletteBackdrop);
  }

  function openPalette(): void {
    if (shortcutsOpen) closeShortcuts();
    mountPaletteOnce();
    if (!paletteOpen) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    paletteOpen = true;
    paletteSelected = 0;
    if (paletteInput) {
      paletteInput.placeholder = label("palettePlaceholder", "Jump to artboard, report, or action...");
      paletteInput.value = "";
    }
    if (paletteBackdrop) paletteBackdrop.hidden = false;
    renderPaletteList();
    paletteInput?.focus();
  }

  function closePalette(): void {
    if (!paletteOpen) return;
    paletteOpen = false;
    if (paletteBackdrop) paletteBackdrop.hidden = true;
    previousFocus?.focus?.();
    previousFocus = null;
  }

  // ---- Keyboard Shortcuts Cheat Sheet Modal -----------------------------------------------------
  function renderShortcutsContent(): void {
    if (!shortcutsBody || !shortcutsTitle) return;
    shortcutsTitle.textContent = label("shortcutsTitle", "Keyboard shortcuts");
    while (shortcutsBody.firstChild) shortcutsBody.removeChild(shortcutsBody.firstChild);

    const groups: Array<{ title: string; rows: Array<[string, string]> }> = [
      {
        title: label("shortcutsGroupViews", "Views"),
        rows: [
          ["1", label("modeOverview", "Overview")],
          ["2", label("modeDeck", "Deck")],
          ["3", label("modeSingle", "Single")],
          ["4", label("modeDemo", "Demo")],
          ["5", label("modeSpatial", "Board")],
          ["S", label("spatialStoryStart", "Story (S)")],
        ],
      },
      {
        title: label("shortcutsGroupBrowse", "Navigation & Zoom"),
        rows: [
          ["← / →", `${label("prevPage", "Prev")} / ${label("nextPage", "Next")}`],
          ["Z", label("lightboxOpen", "Inspect zoom")],
          ["F", `${label("zoomFit", "Fit")} / ${label("zoomActual", "1:1")}`],
          ["0", label("lightboxReset", "Reset zoom (0)")],
          ["[", label("navToggleLabel", "Toggle directory ([)")],
        ],
      },
      {
        title: label("shortcutsGroupTools", "Tools"),
        rows: [
          ["⌘K / Ctrl+K", label("paletteOpen", "Quick jump")],
          ["C", label("comments", "Comments")],
          ["L / D", `${label("inkLaser", "Laser")} / ${label("inkPen", "Pen")}`],
          ["T", label("themeToggle", "Toggle light / dark theme")],
          ["?", label("shortcutsTitle", "Keyboard shortcuts")],
          ["Esc", label("shortcutsEsc", "Close overlay / exit mode")],
        ],
      },
    ];

    for (const group of groups) {
      const section = document.createElement("div");
      section.className = "shortcuts-section";
      const h = document.createElement("div");
      h.className = "shortcuts-section-title";
      h.textContent = group.title;
      section.appendChild(h);
      for (const [key, desc] of group.rows) {
        const row = document.createElement("div");
        row.className = "shortcuts-row";
        const d = document.createElement("span");
        d.textContent = desc;
        const k = document.createElement("kbd");
        k.className = "palette-kbd mono";
        k.textContent = key;
        row.append(d, k);
        section.appendChild(row);
      }
      shortcutsBody.appendChild(section);
    }
  }

  function mountShortcutsOnce(): void {
    if (shortcutsBackdrop) return;
    shortcutsBackdrop = document.createElement("div");
    shortcutsBackdrop.className = "overlay-backdrop";
    shortcutsBackdrop.id = "share-shortcuts";
    shortcutsBackdrop.setAttribute("role", "dialog");
    shortcutsBackdrop.setAttribute("aria-modal", "true");
    shortcutsBackdrop.hidden = true;
    shortcutsBackdrop.addEventListener("click", (ev) => {
      if (ev.target === shortcutsBackdrop) closeShortcuts();
    });

    const dialog = document.createElement("div");
    dialog.className = "shortcuts-dialog";

    const head = document.createElement("div");
    head.className = "shortcuts-head";
    shortcutsTitle = document.createElement("h2");
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-btn";
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", closeShortcuts);
    head.append(shortcutsTitle, closeBtn);

    shortcutsBody = document.createElement("div");
    shortcutsBody.className = "shortcuts-grid";

    dialog.append(head, shortcutsBody);
    shortcutsBackdrop.appendChild(dialog);
    document.body.appendChild(shortcutsBackdrop);
  }

  function openShortcuts(): void {
    if (paletteOpen) closePalette();
    mountShortcutsOnce();
    if (!shortcutsOpen) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    shortcutsOpen = true;
    renderShortcutsContent();
    if (shortcutsBackdrop) shortcutsBackdrop.hidden = false;
  }

  function closeShortcuts(): void {
    if (!shortcutsOpen) return;
    shortcutsOpen = false;
    if (shortcutsBackdrop) shortcutsBackdrop.hidden = true;
    previousFocus?.focus?.();
    previousFocus = null;
  }

  function closeOverlays(): boolean {
    if (shortcutsOpen) {
      closeShortcuts();
      return true;
    }
    if (paletteOpen) {
      closePalette();
      return true;
    }
    return false;
  }

  function handleKey(ev: KeyboardEvent): boolean {
    if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && (ev.key === "k" || ev.key === "K")) {
      ev.preventDefault();
      if (paletteOpen) closePalette();
      else openPalette();
      return true;
    }
    if (paletteOpen) {
      if (ev.key === "Escape") {
        ev.preventDefault();
        closePalette();
        return true;
      }
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        if (paletteResults.length) {
          paletteSelected = (paletteSelected + 1) % paletteResults.length;
          syncPaletteSelection();
        }
        return true;
      }
      if (ev.key === "ArrowUp") {
        ev.preventDefault();
        if (paletteResults.length) {
          paletteSelected = (paletteSelected - 1 + paletteResults.length) % paletteResults.length;
          syncPaletteSelection();
        }
        return true;
      }
      if (ev.key === "Enter") {
        ev.preventDefault();
        executePaletteIndex(paletteSelected);
        return true;
      }
      // Keep normal typing in the search input working while blocking background single-key shortcuts.
      return true;
    }
    if (shortcutsOpen) {
      if (ev.key === "Escape" || ev.key === "?") {
        ev.preventDefault();
        closeShortcuts();
        return true;
      }
      return true;
    }
    const target = ev.target as { tagName?: string; isContentEditable?: boolean } | null;
    const tag = String(target?.tagName ?? "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) return false;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return false;
    if (ev.key === "?") {
      ev.preventDefault();
      openShortcuts();
      return true;
    }
    if (ev.key === "t" || ev.key === "T") {
      ev.preventDefault();
      toggleTheme();
      return true;
    }
    return false;
  }

  function syncLang(): void {
    syncThemeButton();
    const filterPlaceholder = label("navFilterPlaceholder", "Filter boards...");
    const sf = document.getElementById("sidebar-filter") as HTMLInputElement | null;
    if (sf) sf.placeholder = filterPlaceholder;
    const mf = document.getElementById("mobile-filter") as HTMLInputElement | null;
    if (mf) mf.placeholder = filterPlaceholder;
    if (paletteOpen) {
      if (paletteInput) paletteInput.placeholder = label("palettePlaceholder", "Jump to artboard, report, or action...");
      renderPaletteList();
    }
    if (shortcutsOpen) renderShortcutsContent();
  }

  return {
    openPalette,
    closePalette,
    isPaletteOpen: () => paletteOpen,
    openShortcuts,
    closeShortcuts,
    isShortcutsOpen: () => shortcutsOpen,
    closeOverlays,
    handleKey,
    getTheme: () => currentTheme,
    setTheme: (next, persist = true) => applyTheme(next, persist),
    toggleTheme,
    syncLang,
  };
}
