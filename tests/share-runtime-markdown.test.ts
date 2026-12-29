import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { closeShareTopOverlay, dispatchShareOverlayKey } from "../client/canvas/share-runtime/index";
import {
  clampLightboxScale,
  computePinchStep,
  LIGHTBOX_MAX_SCALE,
  LIGHTBOX_MIN_SCALE,
  zoomAroundPoint,
} from "../client/canvas/share-runtime/lightbox";
import {
  escapeShareHtml,
  renderInlineMarkdown,
  renderMarkdownToHtml,
  sanitizeMarkdownUrl,
} from "../client/canvas/share-runtime/markdown";
import { filterPaletteItems, resolveShareTheme, type PaletteItem } from "../client/canvas/share-runtime/palette";
import { SHARE_RUNTIME_SOURCE } from "../shared/canvas/generated/share-runtime-source";
import {
  DESIGN_SHARE_BOOT_SCRIPT,
  DESIGN_SHARE_FRAME_SCRIPT,
  injectDesignShareFrameScript,
  renderDesignShareHtml,
} from "../shared/design-share-html";
import { renderShareHubHtml } from "../shared/share-hub-html";
import type { ExportSnapshot, ReportDesign } from "../shared/report";

describe("share-runtime offline Markdown renderer", () => {
  it("renders links, strikethrough, bold, italic, and inline code safely", () => {
    expect(renderInlineMarkdown("Check [Paseo](https://paseo.example/docs) and ~~old~~ **new** *v2*")).toBe(
      'Check <a href="https://paseo.example/docs" target="_blank" rel="noopener noreferrer">Paseo</a> and <del>old</del> <strong>new</strong> <em>v2</em>',
    );
    // Relative links and anchors stay in-page without target=_blank
    expect(renderInlineMarkdown("[Overview](#overview) and [Spec](./spec.md)")).toBe(
      '<a href="#overview">Overview</a> and <a href="./spec.md">Spec</a>',
    );
    // Wikipedia-style balanced parens inside URL
    expect(renderInlineMarkdown("[Wiki](https://en.wikipedia.org/wiki/Foo_(bar))")).toContain(
      'href="https://en.wikipedia.org/wiki/Foo_(bar)"',
    );
    // Inline code protects markdown markers and raw HTML
    expect(renderInlineMarkdown("Use `**raw** <script>x</script> [a](b)` here")).toBe(
      "Use <code>**raw** &lt;script&gt;x&lt;/script&gt; [a](b)</code> here",
    );
    // Code inside link label
    expect(renderInlineMarkdown("[`api_v2`](https://api.example.com)")).toBe(
      '<a href="https://api.example.com" target="_blank" rel="noopener noreferrer"><code>api_v2</code></a>',
    );
    // Snake_case identifiers stay unformatted
    expect(renderInlineMarkdown("use_snake_case_identifier")).toBe("use_snake_case_identifier");
  });

  it("blocks XSS payloads in raw HTML and dangerous URL schemes", () => {
    expect(sanitizeMarkdownUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeMarkdownUrl("JAVASCRIPT:void(0)")).toBeNull();
    expect(sanitizeMarkdownUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeMarkdownUrl("vbscript:msgbox(1)")).toBeNull();
    expect(sanitizeMarkdownUrl("//evil.example/x")).toBeNull();
    expect(sanitizeMarkdownUrl("/\\evil.example/phish")).toBeNull();
    expect(sanitizeMarkdownUrl("\\\\evil.example\\share")).toBeNull();
    expect(sanitizeMarkdownUrl("mailto:team@example.com")).toBe("mailto:team@example.com");

    const xss = renderInlineMarkdown('[click](javascript:alert(1)) [redir](/\\evil.example/x) <img src=x onerror=alert(1)>');
    expect(xss).not.toContain("<a ");
    expect(xss).not.toContain("javascript:");
    expect(xss).not.toContain("evil.example");
    expect(xss).not.toContain("<img");
    expect(xss).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(escapeShareHtml(`"'<>&`)).toBe("&quot;&#39;&lt;&gt;&amp;");

    // Deeply nested blockquotes do not overflow the call stack.
    const deepQuote = `${"> ".repeat(200)}leaf`;
    expect(() => renderMarkdownToHtml(deepQuote)).not.toThrow();
    expect(renderMarkdownToHtml(deepQuote)).toContain("leaf");
  });

  it("renders headings, tables with alignment, ordered/unordered/task lists, blockquotes, hr, and fenced code", () => {
    const md = [
      "# Title **One**",
      "",
      "> Quoted ~~deprecated~~ line",
      "> Second line",
      "",
      "---",
      "",
      "| Metric | Score | Status |",
      "| :--- | :---: | ---: |",
      "| Contrast | 7.2 | [OK](#ok) |",
      "| Escape \\| Pipe | 100% | **Pass** |",
      "",
      "- [x] Done item",
      "- [ ] Todo item",
      "",
      "3. Third step",
      "4. Fourth step",
      "",
      "```ts",
      "const x = '<tag>';",
      "```",
    ].join("\n");

    const html = renderMarkdownToHtml(md);
    expect(html).toContain("<h1>Title <strong>One</strong></h1>");
    expect(html).toContain("<blockquote><p>Quoted <del>deprecated</del> line<br>Second line</p></blockquote>");
    expect(html).toContain("<hr>");
    expect(html).toContain('<th style="text-align:left">Metric</th>');
    expect(html).toContain('<th style="text-align:center">Score</th>');
    expect(html).toContain('<th style="text-align:right">Status</th>');
    expect(html).toContain("Escape | Pipe");
    expect(html).toContain('<td style="text-align:right"><a href="#ok">OK</a></td>');
    expect(html).toContain('<li><input type="checkbox" disabled checked> Done item</li>');
    expect(html).toContain('<li><input type="checkbox" disabled> Todo item</li>');
    expect(html).toContain('<ol start="3"><li>Third step</li><li>Fourth step</li></ol>');
    expect(html).toContain('<pre><code class="language-ts">const x = &#39;&lt;tag&gt;&#39;;</code></pre>');
  });
});

describe("compiled share runtime & language toggles", () => {
  it("exports compiled IIFE SHARE_RUNTIME_SOURCE, boot/frame scripts, and language switchers in share pages and hub", () => {
    expect(SHARE_RUNTIME_SOURCE.length).toBeGreaterThan(5000);
    expect(SHARE_RUNTIME_SOURCE).not.toContain("setInterval");
    expect(DESIGN_SHARE_BOOT_SCRIPT).toContain("/*design-share-boot/1*/");
    expect(DESIGN_SHARE_BOOT_SCRIPT).toContain("window.__dcState=");
    expect(DESIGN_SHARE_FRAME_SCRIPT).toContain("/*design-share-frame/1*/");

    const design: ReportDesign = {
      key: "dsn-1",
      slug: "demo",
      title: "Demo",
      snapshotPath: "designs/demo",
      exportPath: "designs/demo",
      artboards: [{ id: "a1", title: "Home", file: "a1.html", relPath: "designs/demo/a1.html", width: 1280 }],
    };
    const snapshot: ExportSnapshot = {
      version: 1,
      id: "exp-1",
      scope: "design",
      title: "Demo",
      generatedAt: "2026-12-25T00:00:00.000Z",
      snapshotAt: "2026-12-25T00:00:00.000Z",
      include: { notes: false, designs: true, comments: false, spacePages: false, launches: false },
      notes: [],
      designs: [design],
    };

    const shareZh = renderDesignShareHtml(snapshot, design);
    expect(shareZh).toContain('id="lang-toggle"');
    expect(shareZh).toContain(">EN<");

    const shareEn = renderDesignShareHtml(snapshot, design, { lang: "en" });
    expect(shareEn).toContain('id="lang-toggle"');
    expect(shareEn).toContain(">中文<");

    const hubZh = renderShareHubHtml([], { baseUrl: "http://127.0.0.1:18788" });
    expect(hubZh).toContain('id="lang-toggle"');
    expect(hubZh).toContain('href="?lang=en"');

    const hubSample = [{
      record: {
        id: "exp-1",
        shareId: "abc1234567",
        scope: "design" as const,
        title: "Demo",
        dir: "/tmp/exp-1",
        host: "127.0.0.1",
        port: 18788,
        status: "serving" as const,
        createdAt: "2026-12-25T00:00:00.000Z",
        snapshotAt: "2026-12-25T00:00:00.000Z",
        counts: { notes: 0, designs: 1, comments: 0 },
      },
      broken: false,
      artboardCount: 1,
    }];
    const hubEn = renderShareHubHtml(hubSample, { baseUrl: "http://127.0.0.1:18788", lang: "en" });
    expect(hubEn).toContain('id="lang-toggle"');
    expect(hubEn).toContain("?from=hub&amp;lang=en");
    expect(shareEn).toContain('if (rt.isInkActive()) { setShareInk("off"); return; }');
    expect(shareEn).toContain("rt.stepSpatialStory(payload.delta)");
    expect(hubEn).toContain('href="?lang=zh-CN"');
  });

  it("keeps every share-runtime TypeScript source file free of setInterval", async () => {
    const dir = path.resolve(import.meta.dirname, "../client/canvas/share-runtime");
    for (const file of [
      "index.ts",
      "router.ts",
      "deck-stage.ts",
      "demo-controller.ts",
      "spatial-controller.ts",
      "markdown.ts",
      "lightbox.ts",
      "palette.ts",
    ]) {
      const src = await readFile(path.join(dir, file), "utf8");
      expect(src, `${file} must not use setInterval`).not.toContain("setInterval");
    }
  });
});

// Lightweight DOM harness to execute DESIGN_SHARE_FRAME_SCRIPT directly in Node without external browser deps.
interface MiniEl {
  nodeType: 1;
  tagName: string;
  className: string;
  attrs: Record<string, string>;
  children: MiniEl[];
  parentElement: MiniEl | null;
  text: string;
  rect: { top: number; bottom: number; left: number; right: number; width: number; height: number };
  styleMap: Record<string, string>;
  style: {
    setProperty: (k: string, v: string) => void;
    getPropertyValue: (k: string) => string;
    minHeight: string;
    height: string;
  };
  textContent: string;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, val: string) => void;
  hasAttribute: (name: string) => boolean;
  removeAttribute: (name: string) => void;
  getBoundingClientRect: () => MiniEl["rect"];
  querySelectorAll: (sel: string) => MiniEl[];
  querySelector: (sel: string) => MiniEl | null;
  closest: (sel: string) => MiniEl | null;
  cloneNode: (deep?: boolean) => MiniEl;
  remove: () => void;
  appendChild: (child: MiniEl) => MiniEl;
}

function matchesSimple(el: MiniEl, rawSel: string): boolean {
  const parts = rawSel.split(",").map(s => s.trim()).filter(Boolean);
  for (const part of parts) {
    if (part === "*") return true;
    const tagMatch = /^([a-z0-9]+)/i.exec(part);
    if (tagMatch && el.tagName !== tagMatch[1]!.toUpperCase()) continue;
    const classMatches = [...part.matchAll(/\.([a-z0-9_-]+)/gi)];
    if (classMatches.some(m => !el.className.split(/\s+/).includes(m[1]!))) continue;
    const attrMatches = [...part.matchAll(/\[([^\]=~*]+)(?:(\*?=)"([^"]*)")?\]/g)];
    let attrOk = true;
    for (const am of attrMatches) {
      const attrName = am[1]!;
      const op = am[2];
      const expected = am[3] ?? "";
      const actual = attrName === "class" ? el.className : el.attrs[attrName];
      if (!op) {
        if (actual === undefined) { attrOk = false; break; }
      } else if (op === "=") {
        if (actual !== expected) { attrOk = false; break; }
      } else if (op === "*=") {
        if (!actual || !actual.includes(expected)) { attrOk = false; break; }
      }
    }
    if (!attrOk) continue;
    return true;
  }
  return false;
}

function h(
  tag: string,
  opts: { cls?: string; attrs?: Record<string, string>; text?: string; rect?: Partial<MiniEl["rect"]> } = {},
  children: MiniEl[] = [],
): MiniEl {
  const styleMap: Record<string, string> = {};
  const attrs: Record<string, string> = { ...(opts.attrs ?? {}) };
  const el: MiniEl = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    className: opts.cls ?? "",
    attrs,
    children: [],
    parentElement: null,
    text: opts.text ?? "",
    rect: { top: 0, bottom: 56, left: 0, right: 1200, width: 1200, height: 56, ...(opts.rect ?? {}) },
    styleMap,
    style: {
      setProperty(k, v) { styleMap[k] = v; },
      getPropertyValue(k) { return styleMap[k] ?? ""; },
      minHeight: "",
      height: "",
    },
    get textContent() {
      return el.text + el.children.map(c => c.textContent).join(" ");
    },
    set textContent(v: string) { el.text = v; },
    getAttribute(name) {
      if (name === "class") return el.className || null;
      return attrs[name] ?? null;
    },
    setAttribute(name, val) {
      if (name === "class") el.className = val;
      else attrs[name] = val;
    },
    hasAttribute(name) { return name === "class" ? Boolean(el.className) : name in attrs; },
    removeAttribute(name) { delete attrs[name]; },
    getBoundingClientRect() { return el.rect; },
    querySelectorAll(sel) {
      const found: MiniEl[] = [];
      const walk = (node: MiniEl) => {
        for (const child of node.children) {
          if (matchesSimple(child, sel)) found.push(child);
          walk(child);
        }
      };
      walk(el);
      return found;
    },
    querySelector(sel) { return el.querySelectorAll(sel)[0] ?? null; },
    closest(sel) {
      let cur: MiniEl | null = el;
      while (cur) {
        if (matchesSimple(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    cloneNode(deep = false) {
      const clonedChildren = deep ? el.children.map(c => c.cloneNode(true)) : [];
      const copy = h(el.tagName, { cls: el.className, attrs: { ...attrs }, text: el.text, rect: { ...el.rect } }, clonedChildren);
      return copy;
    },
    remove() {
      if (!el.parentElement) return;
      const idx = el.parentElement.children.indexOf(el);
      if (idx >= 0) el.parentElement.children.splice(idx, 1);
      el.parentElement = null;
    },
    appendChild(child) {
      child.parentElement = el;
      el.children.push(child);
      return child;
    },
  };
  for (const child of children) el.appendChild(child);
  return el;
}

function runFrameScript(body: MiniEl, mode: "review" | "demo" = "review", archetype?: string) {
  const head = h("head");
  const docEl = h("html", {}, [head, body]);
  const doc = {
    readyState: "complete",
    documentElement: docEl,
    head,
    body,
    styleSheets: [],
    getElementById: () => null,
    createElement: (tag: string) => h(tag),
    querySelectorAll: (sel: string) => docEl.querySelectorAll(sel),
    addEventListener: () => undefined,
  };
  const win = {
    parent: { postMessage: () => undefined },
    __DC_SHARE_MODE__: mode,
    ...(archetype ? { __DC_SHARE_ARCHETYPE__: archetype } : {}),
    __DC_SHARE_MOTION__: { speed: 1, reduced: false },
    scrollY: 0,
    innerHeight: 900,
    addEventListener: () => undefined,
    dispatchEvent: () => true,
  };
  const getComputedStyle = (el: MiniEl) => ({
    display: el.styleMap.display ?? "block",
    position: "static",
    marginBottom: "0px",
    paddingTop: "0px",
    paddingBottom: "0px",
    borderTopWidth: "0px",
    borderBottomWidth: "0px",
    backgroundImage: "none",
  });
  const runner = new Function(
    "window",
    "document",
    "getComputedStyle",
    "ResizeObserver",
    "MutationObserver",
    "Element",
    DESIGN_SHARE_FRAME_SCRIPT,
  );
  runner(win, doc, getComputedStyle, undefined, undefined, undefined);
}

describe("upgraded hideProtoRibbon red-box-1 cleanup", () => {
  it("penetrates 3-level shell wrappers and hides 01~06 tabs, empty swatch buttons, isolated replay buttons, and redundant headers", () => {
    const numNav = h("nav", { attrs: { role: "tablist" }, rect: { top: 8, height: 36 } }, [
      h("button", { attrs: { role: "tab" }, text: "01 总览" }),
      h("button", { attrs: { role: "tab" }, text: "02 架构" }),
      h("button", { attrs: { role: "tab" }, text: "03 流程" }),
      h("button", { attrs: { role: "tab" }, text: "04 页面" }),
      h("button", { attrs: { role: "tab" }, text: "05 交互" }),
      h("button", { attrs: { role: "tab" }, text: "06 交付" }),
    ]);
    const emptySwatch = h("button", { cls: "mystery-swatch", text: "   " });
    const isolatedReplay = h("button", { text: "↻ 重播动效" });
    const header = h("header", { rect: { top: 0, height: 64 } }, [
      h("h1", { text: "收银台原型" }),
      numNav,
      emptySwatch,
      isolatedReplay,
    ]);
    const mainContent = h("section", { rect: { top: 80, height: 600 } }, [h("p", { text: "正文内容" })]);
    const body = h("body", {}, [
      h("div", { cls: "page" }, [
        h("div", { cls: "shell" }, [
          h("div", { cls: "app" }, [header, mainContent]),
        ]),
      ]),
    ]);

    runFrameScript(body, "review");

    expect(numNav.getAttribute("data-share-hidden-nav")).toBe("1");
    expect(emptySwatch.getAttribute("data-share-hidden-empty-btn")).toBe("1");
    expect(isolatedReplay.getAttribute("data-share-hidden-replay")).toBe("1");
    expect(header.getAttribute("data-share-hidden-nav")).toBe("1");
    expect(mainContent.getAttribute("data-share-hidden-nav")).toBeNull();
  });

  it("keeps real app headers with inputs or substantive actions, keeps icon buttons with SVG paths, keeps motion-lab replay controls, and skips cleanup in demo mode", () => {
    const subTabs = h("div", { attrs: { role: "navigation" }, rect: { top: 10, height: 32 } }, [
      h("a", { attrs: { href: "01.html" }, text: "01 首页" }),
      h("a", { attrs: { href: "02.html" }, text: "02 列表" }),
      h("a", { attrs: { href: "03.html" }, text: "03 详情" }),
    ]);
    const realIconBtn = h("button", {}, [h("svg", {}, [h("path", { attrs: { d: "M0 0 L10 10" } })])]);
    const searchInput = h("input", { attrs: { type: "search" } });
    const createBtn = h("button", { text: "新建订单" });
    const emptyBtn = h("button", { text: "" });
    const appHeader = h("header", { rect: { top: 0, height: 64 } }, [
      h("h1", { text: "门店工作台" }),
      subTabs,
      searchInput,
      createBtn,
      realIconBtn,
      emptyBtn,
    ]);
    const motionLabBar = h("div", { cls: "topbar", rect: { top: 70, height: 48 } }, [
      h("button", { text: "1x" }),
      h("button", { text: "0.25x" }),
      h("button", { text: "Replay motion" }),
    ]);
    const body = h("body", {}, [h("main", {}, [appHeader, motionLabBar])]);

    runFrameScript(body, "review");

    // 01~03 sub-strip & empty swatch button removed, but real header, icon button, and motion-lab replay preserved.
    expect(subTabs.getAttribute("data-share-hidden-nav")).toBe("1");
    expect(emptyBtn.getAttribute("data-share-hidden-empty-btn")).toBe("1");
    expect(appHeader.getAttribute("data-share-hidden-nav")).toBeNull();
    expect(realIconBtn.getAttribute("data-share-hidden-empty-btn")).toBeNull();
    expect(motionLabBar.children[2]!.getAttribute("data-share-hidden-replay")).toBeNull();

    // Demo mode leaves prototype ribbon untouched.
    const demoNav = h("nav", { cls: "proto-ribbon" }, [
      h("a", { attrs: { href: "a.html" }, text: "01 A" }),
      h("a", { attrs: { href: "b.html" }, text: "02 B" }),
    ]);
    const demoBody = h("body", {}, [demoNav]);
    runFrameScript(demoBody, "demo");
    expect(demoNav.getAttribute("data-share-hidden-nav")).toBeNull();
  });

  it("preserves business headers for archetype='ui' (only hiding explicit ribbons) and never hides 0x0 hidden views or non-explicit main/section/article blocks", () => {
    // 1. injectDesignShareFrameScript embeds archetype cleanly and stays parseable.
    const injectedUi = injectDesignShareFrameScript("<!doctype html><head></head><body><h1>App</h1></body>", { archetype: "ui" });
    expect(injectedUi).toContain('window.__DC_SHARE_ARCHETYPE__="ui";');
    const scripts = [...injectedUi.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m => m[1]!);
    for (const s of scripts) expect(() => new Function(s)).not.toThrow();

    // 2. archetype === "ui": business <header> with links/tabs stays visible, only explicit proto-ribbon is hidden.
    const uiExplicitRibbon = h("nav", { cls: "proto-ribbon", rect: { top: 0, height: 36 } }, [
      h("a", { attrs: { href: "a.html" }, text: "01 A" }),
      h("a", { attrs: { href: "b.html" }, text: "02 B" }),
    ]);
    const uiBusinessHeader = h("header", { rect: { top: 36, height: 60 } }, [
      h("h1", { text: "Store Console" }),
      h("nav", { rect: { top: 40, height: 36 } }, [
        h("a", { attrs: { href: "orders.html" }, text: "01 Orders" }),
        h("a", { attrs: { href: "items.html" }, text: "02 Items" }),
        h("a", { attrs: { href: "users.html" }, text: "03 Users" }),
      ]),
    ]);
    const uiBody = h("body", {}, [uiExplicitRibbon, uiBusinessHeader]);
    runFrameScript(uiBody, "review", "ui");
    expect(uiExplicitRibbon.getAttribute("data-share-hidden-nav")).toBe("1");
    expect(uiBusinessHeader.getAttribute("data-share-hidden-nav")).toBeNull();
    expect(uiBusinessHeader.children[1]!.getAttribute("data-share-hidden-nav")).toBeNull();

    // 3. Hidden view (0x0 rects, e.g. background #view-deck while starting on #overview): never hides <section>/<main>/<header>.
    const zeroRect = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };
    const hiddenSection = h("section", { rect: zeroRect }, [
      h("a", { attrs: { href: "s1.html" }, text: "01 Step 1", rect: zeroRect }),
      h("a", { attrs: { href: "s2.html" }, text: "02 Step 2", rect: zeroRect }),
      h("a", { attrs: { href: "s3.html" }, text: "03 Step 3", rect: zeroRect }),
    ]);
    const hiddenHeader = h("header", { rect: zeroRect }, [
      h("nav", { rect: zeroRect }, [
        h("a", { attrs: { href: "p1.html" }, text: "01 One", rect: zeroRect }),
        h("a", { attrs: { href: "p2.html" }, text: "02 Two", rect: zeroRect }),
      ]),
    ]);
    const hiddenBody = h("body", {}, [hiddenSection, hiddenHeader]);
    runFrameScript(hiddenBody, "review");
    expect(hiddenSection.getAttribute("data-share-hidden-nav")).toBeNull();
    expect(hiddenHeader.getAttribute("data-share-hidden-nav")).toBeNull();

    // 4. Even when visible (>0 rect), non-explicit <main>/<section>/<article> portal/step cards are never hidden.
    const visibleSection = h("section", { rect: { top: 10, height: 90, width: 1200 } }, [
      h("a", { attrs: { href: "step1.html" }, text: "01 Discover" }),
      h("a", { attrs: { href: "step2.html" }, text: "02 Design" }),
      h("a", { attrs: { href: "step3.html" }, text: "03 Deliver" }),
    ]);
    const visibleMain = h("main", { rect: { top: 100, height: 90, width: 1200 } }, [
      h("a", { attrs: { href: "a.html" }, text: "01 Entry A" }),
      h("a", { attrs: { href: "b.html" }, text: "02 Entry B" }),
      h("a", { attrs: { href: "c.html" }, text: "03 Entry C" }),
    ]);
    const structuralBody = h("body", {}, [visibleSection, visibleMain]);
    runFrameScript(structuralBody, "review");
    expect(visibleSection.getAttribute("data-share-hidden-nav")).toBeNull();
    expect(visibleMain.getAttribute("data-share-hidden-nav")).toBeNull();
  });
});

describe("overlay z-index layering (palette/shortcuts above lightbox)", () => {
  it("routes Escape, search typing, and single-key shortcuts to top-layer palette before lightbox", () => {
    let paletteOpen = true;
    let lightboxOpen = true;
    const events: string[] = [];

    const paletteStub = {
      isPaletteOpen: () => paletteOpen,
      isShortcutsOpen: () => false,
      handleKey(ev: KeyboardEvent) {
        if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
          paletteOpen = !paletteOpen;
          events.push("palette:toggle");
          return true;
        }
        if (paletteOpen) {
          if (ev.key === "Escape") {
            paletteOpen = false;
            events.push("palette:esc");
            return true;
          }
          events.push(`palette:consume:${ev.key}`);
          return true;
        }
        return false;
      },
      closeOverlays() {
        if (!paletteOpen) return false;
        paletteOpen = false;
        events.push("palette:close");
        return true;
      },
    };
    const lightboxStub = {
      isOpen: () => lightboxOpen,
      close() {
        lightboxOpen = false;
        events.push("lightbox:close");
      },
      handleKey(ev: KeyboardEvent) {
        if (!lightboxOpen) return false;
        if (ev.key === "Escape") {
          lightboxOpen = false;
          events.push("lightbox:esc");
          return true;
        }
        events.push(`lightbox:key:${ev.key}`);
        return true;
      },
    };
    const fakeKey = (key: string, opts: { metaKey?: boolean; ctrlKey?: boolean } = {}) =>
      ({
        key,
        metaKey: Boolean(opts.metaKey),
        ctrlKey: Boolean(opts.ctrlKey),
        altKey: false,
        preventDefault: () => undefined,
      }) as unknown as KeyboardEvent;

    // While palette is open above lightbox, typing 0 / + / ArrowLeft must NOT reach lightbox.
    expect(dispatchShareOverlayKey(fakeKey("0"), paletteStub, lightboxStub)).toBe(true);
    expect(dispatchShareOverlayKey(fakeKey("+"), paletteStub, lightboxStub)).toBe(true);
    expect(dispatchShareOverlayKey(fakeKey("ArrowLeft"), paletteStub, lightboxStub)).toBe(true);
    expect(events).toEqual(["palette:consume:0", "palette:consume:+", "palette:consume:ArrowLeft"]);

    // First Escape closes palette, keeping lightbox open.
    expect(dispatchShareOverlayKey(fakeKey("Escape"), paletteStub, lightboxStub)).toBe(true);
    expect(paletteOpen).toBe(false);
    expect(lightboxOpen).toBe(true);

    // Cmd+K while lightbox is open re-opens palette on top.
    expect(dispatchShareOverlayKey(fakeKey("k", { metaKey: true }), paletteStub, lightboxStub)).toBe(true);
    expect(paletteOpen).toBe(true);
    expect(lightboxOpen).toBe(true);

    // closeShareTopOverlay also closes palette first, then lightbox on second invocation.
    expect(closeShareTopOverlay(paletteStub, lightboxStub)).toBe(true);
    expect(paletteOpen).toBe(false);
    expect(lightboxOpen).toBe(true);
    expect(closeShareTopOverlay(paletteStub, lightboxStub)).toBe(true);
    expect(lightboxOpen).toBe(false);
  });
});

describe("lightbox zoom math, quick palette filtering, theme, and mobile/embed share shell", () => {
  it("clamps lightbox scale to [0.5, 4.0] and preserves focal anchor under wheel and two-finger pinch", () => {
    expect(clampLightboxScale(0.1)).toBe(LIGHTBOX_MIN_SCALE);
    expect(clampLightboxScale(9.5)).toBe(LIGHTBOX_MAX_SCALE);
    expect(clampLightboxScale(Number.NaN)).toBe(1);

    const start = { x: 100, y: 50, scale: 1 };
    const zoomed = zoomAroundPoint(start, 2, 300, 150);
    expect(zoomed.scale).toBe(2);
    // World point at anchor (300, 150) before zoom was (200, 100); after 2x zoom it maps back to (300, 150).
    expect(zoomed.x + 200 * zoomed.scale).toBeCloseTo(300, 6);
    expect(zoomed.y + 100 * zoomed.scale).toBeCloseTo(150, 6);

    const pinched = computePinchStep({ x: 20, y: 10, scale: 1 }, 120, 110, 100, 140, 130, 200, 0.08, 3.0);
    expect(pinched.scale).toBeCloseTo(2, 6);
    // Previous world midpoint (100, 100) now lands at next midpoint (140, 130).
    expect(pinched.x + 100 * pinched.scale).toBeCloseTo(140, 6);
    expect(pinched.y + 100 * pinched.scale).toBeCloseTo(130, 6);
  });

  it("filters quick palette items with multi-token matching and resolves light/dark themes", () => {
    const noop = () => undefined;
    const items: PaletteItem[] = [
      { id: "b1", group: "board", title: "Checkout Home", badge: "01", subtitle: "Mobile pay", run: noop },
      { id: "b2", group: "board", title: "Home Summary", badge: "02", subtitle: "Desktop overview", run: noop },
      { id: "r1", group: "report", title: "Usability Review", badge: "Review", run: noop },
    ];
    expect(filterPaletteItems(items, "")).toHaveLength(3);
    // Title prefix match ("Home Summary") ranks ahead of substring match ("Checkout Home").
    expect(filterPaletteItems(items, "home").map(i => i.id)).toEqual(["b2", "b1"]);
    expect(filterPaletteItems(items, "01 pay").map(i => i.id)).toEqual(["b1"]);
    expect(filterPaletteItems(items, "review").map(i => i.id)).toEqual(["r1"]);
    expect(filterPaletteItems(items, "nonexistent")).toEqual([]);

    expect(resolveShareTheme("dark")).toBe("dark");
    expect(resolveShareTheme("DARK")).toBe("dark");
    expect(resolveShareTheme("light")).toBe("light");
    expect(resolveShareTheme(null)).toBe("light");
  });

  it("renders kw-embed header compression, lightbox/palette/theme controls, comment filters, mobile single-row bar, spatial mobile fixes, and bilingual delivery/evidence blocks", () => {
    const design: ReportDesign = {
      key: "dsn-2",
      slug: "shop",
      title: "Shop Redesign",
      snapshotPath: "designs/shop",
      exportPath: "designs/shop",
      workflow: {
        state: "delivered",
        activeBaseline: "v2.0",
        lastActor: "user",
        delivery: {
          deliveredAt: "2026-12-25T06:00:00.000Z",
          commit: "deadbeef123456",
          branch: "main",
          taskId: "t-42",
          summary: "Shipped checkout & mobile pinch",
          actor: "user",
        },
        decisions: [{
          id: "d-1",
          title: "Card Zoom Control",
          status: "resolved",
          chosenOptionId: "opt-a",
          actor: "agent",
          options: [{ id: "opt-a", label: "Per-card 1:1 toggle" }],
          evidence: {
            note: "Verified at 390x844",
            quote: "Allow horizontal 1:1 inspection on mobile",
            commit: "cafebabe998877",
          },
        }],
      },
      artboards: [
        { id: "desktop", title: "01 Desktop Dashboard", file: "desktop.html", relPath: "designs/shop/desktop.html", width: 1440 },
        { id: "mobile", title: "02 Mobile Home", file: "mobile.html", relPath: "designs/shop/mobile.html", width: 390 },
      ],
      comments: [
        { id: "c-1", number: 1, body: "Open issue", status: "pending", artboardId: "desktop" },
        { id: "c-2", number: 2, body: "Fixed spacing", status: "resolved", artboardId: "mobile" },
      ],
    };
    const snapshot: ExportSnapshot = {
      version: 1,
      id: "exp-2",
      scope: "design",
      title: "Shop Redesign",
      generatedAt: "2026-12-25T06:00:00.000Z",
      snapshotAt: "2026-12-25T06:00:00.000Z",
      include: { notes: false, designs: true, comments: true, spacePages: false, launches: false },
      notes: [],
      designs: [design],
    };

    const htmlZh = renderDesignShareHtml(snapshot, design, { lang: "zh-CN" });
    const htmlEn = renderDesignShareHtml(snapshot, design, { lang: "en" });

    // Delivery & decision evidence bilingual blocks + chip spacing between label and commit hash
    expect(htmlZh).toContain("交付记录");
    expect(htmlZh).toContain("决策证据");
    expect(htmlZh).toContain('<span data-i18n="evidenceCommit">提交</span> <span>cafebabe9988</span>');
    expect(htmlEn).toContain("Delivery Record");
    expect(htmlEn).toContain("Evidence");
    expect(htmlEn).toContain('<span data-i18n="evidenceCommit">Commit</span> <span>cafebabe9988</span>');
    expect(htmlEn).toContain("deadbeef1234");
    expect(htmlEn).toContain("cafebabe9988");

    // Red-box-1 shell compression & kw-embed cleanup
    expect(htmlZh).toContain("html.kw-embed .deck-hero { display: none !important; }");
    expect(htmlZh).toContain("html.kw-embed .deck-card-head { position: static; height: 32px;");

    // Red-box-2 lightbox, wide card 1:1 toggle, palette, theme, shortcuts, nav filter, comment filter
    expect(htmlZh).toContain('data-card-zoom="desktop"');
    expect(htmlZh).not.toContain('data-card-zoom="mobile"');
    expect(htmlZh).toContain('data-lightbox-board="desktop"');
    expect(htmlZh).toContain('id="board-lightbox-btn"');
    expect(htmlZh).toContain('id="palette-toggle"');
    expect(htmlZh).toContain('id="theme-toggle"');
    expect(htmlZh).toContain('id="shortcuts-toggle"');
    expect(htmlZh).toContain('id="sidebar-filter"');
    expect(htmlZh).toContain('id="mobile-filter"');
    expect(htmlZh).toContain('data-comment-filter="all"');
    expect(htmlZh).toContain('data-comment-filter="pending"');
    expect(htmlZh).toContain('data-comment-filter="resolved"');
    expect(htmlZh).toContain('html[data-theme="dark"]');

    // Mobile single-row topbar, board-bar collapse, mobile zoom tools, spatial 4-breakpoint fixes
    expect(htmlZh).toContain("--topbar-h: calc(50px + env(safe-area-inset-top, 0px));");
    expect(htmlZh).toContain("html.kw-embed { --topbar-h: 46px; }");
    expect(htmlZh).toContain(".board-bar { display: none; }");
    expect(htmlZh).toContain('id="mobile-board-tools"');
    expect(htmlZh).not.toContain('body[data-view="spatial"] .mobile-bar { display: none !important; }');
    expect(htmlZh).toContain('body[data-view="spatial"] .mobile-bar { padding: 4px 6px; border-radius: 9999px; }');
    expect(htmlZh).toContain('body[data-view="spatial"] .mobile-bar-pager { display: none; }');
    expect(htmlZh).toContain('body[data-view="spatial"]:not([data-spatial-immersive="true"]) .spatial-bar-wrap { bottom: calc(64px + max(10px, env(safe-area-inset-bottom, 0px))); }');
    expect(htmlZh).toContain(".spatial-node iframe { pointer-events: none; }");
    expect(htmlZh).toContain('id="demo-more-btn"');
    expect(htmlZh).toContain('id="demo-secondary"');

    // Security & script parse guarantees
    expect(htmlZh).not.toContain("allow-same-origin");
    expect(htmlZh).not.toMatch(/<link\b/i);
    expect(htmlZh).not.toMatch(/<script[^>]+src=/i);
    const scripts = [...htmlZh.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(m => m[1]!);
    expect(scripts.length).toBeGreaterThan(0);
    for (const body of scripts) {
      expect(() => new Function(body)).not.toThrow();
    }
  });
});
