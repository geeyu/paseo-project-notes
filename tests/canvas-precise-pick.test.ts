import { afterEach, describe, expect, it } from "vitest";
import { PROTOCOL_MARK } from "../shared/canvas/runtime-constants";
import { fromRuntimeSchema } from "../shared/canvas/runtime-protocol";
import {
  buildSelectionChain,
  cssPath,
  extractElementText,
  extractRegionText,
  resolveCommentTarget,
} from "../client/canvas/iframe-runtime/shared";
import { RUNTIME_SOURCE } from "../client/canvas/generated/runtime-source";
import { PREVIEW_SOURCE } from "../client/canvas/generated/preview-source";

const SVG_NS = "http://www.w3.org/2000/svg";

class FakeEl {
  nodeType = 1;
  isConnected = true;
  parentElement: FakeEl | null = null;
  children: FakeEl[] = [];
  private attrs: Record<string, string>;
  private rect: DOMRect;
  textContent: string;

  constructor(
    readonly tagName: string,
    opts: {
      ns?: string;
      attrs?: Record<string, string>;
      rect?: [number, number, number, number];
      text?: string;
    } = {},
  ) {
    this.namespaceURI = opts.ns ?? "http://www.w3.org/1999/xhtml";
    this.attrs = { ...(opts.attrs ?? {}) };
    const [x, y, width, height] = opts.rect ?? [0, 0, 100, 30];
    this.rect = { x, y, left: x, top: y, right: x + width, bottom: y + height, width, height, toJSON: () => ({ x, y, width, height }) };
    this.textContent = opts.text ?? "";
  }

  readonly namespaceURI: string;

  get id(): string {
    return this.attrs.id ?? "";
  }

  get innerText(): string {
    return this.textContent;
  }

  get previousElementSibling(): FakeEl | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx > 0 ? this.parentElement.children[idx - 1]! : null;
  }

  append(...kids: FakeEl[]): this {
    for (const kid of kids) {
      kid.parentElement = this;
      this.children.push(kid);
    }
    return this;
  }

  hasAttribute(name: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.attrs, name);
  }

  getAttribute(name: string): string | null {
    return this.hasAttribute(name) ? this.attrs[name]! : null;
  }

  getBoundingClientRect(): DOMRect {
    return this.rect;
  }

  contains(other: FakeEl | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  matchesOne(selector: string): boolean {
    const s = selector.trim();
    if (s === "[data-dc-id]") return this.hasAttribute("data-dc-id");
    const dcMatch = /^\[data-dc-id="([^"]+)"\]$/.exec(s);
    if (dcMatch) return this.getAttribute("data-dc-id") === dcMatch[1]!.replace(/\\/g, "");
    if (s === "g[data-dc-id]") return this.tagName.toLowerCase() === "g" && this.hasAttribute("data-dc-id");
    if (s.startsWith("#")) return this.id === s.slice(1).replace(/\\/g, "");
    const roleMatch = /^\[role="([^"]+)"\]$/.exec(s);
    if (roleMatch) return this.getAttribute("role") === roleMatch[1];
    return this.tagName.toLowerCase() === s.toLowerCase();
  }

  closest(selector: string): FakeEl | null {
    const parts = selector.split(",").map((p) => p.trim());
    let cur: FakeEl | null = this;
    while (cur) {
      if (parts.some((p) => cur!.matchesOne(p))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeEl[] {
    const out: FakeEl[] = [];
    const parts = selector.split(",").map((p) => p.trim());
    const walk = (node: FakeEl) => {
      for (const child of node.children) {
        const matched = parts.some((p) => {
          if (p === "svg text") return child.tagName.toLowerCase() === "text" && Boolean(child.closest("svg"));
          return child.matchesOne(p);
        });
        if (matched) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

const origElement = (globalThis as { Element?: unknown }).Element;
const origDocument = (globalThis as { document?: unknown }).document;
const origCSS = (globalThis as { CSS?: unknown }).CSS;

function installFakeDom(rootChildren: FakeEl[]) {
  const html = new FakeEl("html", { rect: [0, 0, 1440, 1200] });
  const body = new FakeEl("body", { rect: [0, 0, 1440, 1200] });
  html.append(body);
  body.append(...rootChildren);
  (globalThis as { Element?: unknown }).Element = FakeEl;
  (globalThis as { CSS?: unknown }).CSS = {
    escape: (s: string) => s.replace(/([^a-zA-Z0-9_-])/g, "\\$1"),
  };
  (globalThis as { document?: unknown }).document = {
    documentElement: html,
    body,
    querySelectorAll: (sel: string) => html.querySelectorAll(sel),
  };
  return { html, body };
}

afterEach(() => {
  (globalThis as { Element?: unknown }).Element = origElement;
  (globalThis as { document?: unknown }).document = origDocument;
  (globalThis as { CSS?: unknown }).CSS = origCSS;
});

const neverOurs = () => false;

describe("precise comment picking, SVG text extraction, selection chain & region text", () => {
  it("picks exact SVG node <rect> and <text> inside a large diagram instead of escalating to outer [data-dc-id]", () => {
    const lane1 = new FakeEl("rect", { ns: SVG_NS, rect: [8, 8, 1184, 148] });
    const node2 = new FakeEl("rect", { ns: SVG_NS, rect: [278, 38, 186, 84] });
    const tspan = new FakeEl("tspan", { ns: SVG_NS, rect: [290, 50, 160, 16], text: "2. 建题目节点 & 挂 9 路径" });
    const titleText = new FakeEl("text", { ns: SVG_NS, rect: [290, 50, 160, 16], text: "2. 建题目节点 & 挂 9 路径" }).append(tspan);
    const subText = new FakeEl("text", { ns: SVG_NS, rect: [290, 70, 155, 14], text: "直查教研云题目列表选题号" });
    const otherText = new FakeEl("text", { ns: SVG_NS, rect: [900, 50, 120, 16], text: "3. 发布冻结上线" });
    const svg = new FakeEl("svg", { ns: SVG_NS, rect: [0, 0, 1200, 720] }).append(lane1, node2, titleText, subText, otherText);
    const frame = new FakeEl("div", { attrs: { "data-dc-id": "diagram-master-flowchart" }, rect: [0, 0, 1200, 720] }).append(svg);
    const section = new FakeEl("section", { attrs: { "data-dc-id": "sec-swimlane" }, rect: [0, 0, 1240, 820] }).append(frame);
    installFakeDom([section]);

    // Exact picking on <rect>, <text>, and <tspan> -> <text>
    expect(resolveCommentTarget(node2 as unknown as Element, neverOurs, false)).toBe(node2);
    expect(resolveCommentTarget(titleText as unknown as Element, neverOurs, false)).toBe(titleText);
    expect(resolveCommentTarget(tspan as unknown as Element, neverOurs, false)).toBe(titleText);

    // Alt-click (preferNamed=true) intentionally snaps to outer [data-dc-id] block
    expect(resolveCommentTarget(node2 as unknown as Element, neverOurs, true)).toBe(frame);

    // Sibling <text> labels visually inside node-2 <rect> are extracted in reading order
    const extracted = extractElementText(node2 as unknown as Element, 200);
    expect(extracted).toContain("2. 建题目节点 & 挂 9 路径");
    expect(extracted).toContain("直查教研云题目列表选题号");
    expect(extracted).not.toContain("发布冻结上线");

    // Selection expansion chain from <text> climbs geometrically: <text> -> node <rect> -> swimlane <rect> -> diagram frame
    const chain = buildSelectionChain(titleText as unknown as Element, neverOurs);
    expect(chain[0]).toBe(titleText);
    expect(chain[1]).toBe(node2);
    expect(chain[2]).toBe(lane1);
    expect(chain).toContain(frame as unknown as Element);

    // cssPath anchors at unique [data-dc-id] ancestor
    expect(cssPath(node2 as unknown as Element)).toBe('[data-dc-id="diagram-master-flowchart"] > svg:nth-of-type(1) > rect:nth-of-type(2)');
  });

  it("keeps compact interactive controls and small badges unified while staying precise inside tables and sections", () => {
    const icoPath = new FakeEl("path", { ns: SVG_NS, rect: [18, 20, 16, 16] });
    const ico = new FakeEl("svg", { ns: SVG_NS, rect: [18, 20, 16, 16] }).append(icoPath);
    const btnLabel = new FakeEl("span", { rect: [40, 20, 40, 16], text: "保存" });
    const btn = new FakeEl("button", { attrs: { "data-dc-id": "btn-save" }, rect: [10, 10, 88, 36] }).append(ico, btnLabel);

    const pillText = new FakeEl("span", { rect: [128, 14, 56, 16], text: "待确认" });
    const pill = new FakeEl("div", { attrs: { "data-dc-id": "status-pill" }, rect: [120, 10, 72, 24] }).append(pillText);

    const cell1 = new FakeEl("td", { rect: [10, 80, 240, 40], text: "/v1/camps/open" });
    const tr = new FakeEl("tr", { rect: [10, 80, 960, 40] }).append(cell1);
    const tbody = new FakeEl("tbody", { rect: [10, 80, 960, 400] }).append(tr);
    const table = new FakeEl("table", { attrs: { "data-dc-id": "api-table" }, rect: [10, 80, 960, 400] }).append(tbody);

    const section = new FakeEl("section", { attrs: { "data-dc-id": "sec-actions" }, rect: [0, 0, 1000, 600] }).append(btn, pill, table);
    installFakeDom([section]);

    expect(resolveCommentTarget(icoPath as unknown as Element, neverOurs, false)).toBe(btn);
    expect(resolveCommentTarget(btnLabel as unknown as Element, neverOurs, false)).toBe(btn);
    expect(resolveCommentTarget(pillText as unknown as Element, neverOurs, false)).toBe(pill);
    expect(resolveCommentTarget(cell1 as unknown as Element, neverOurs, false)).toBe(cell1);
    expect(cssPath(cell1 as unknown as Element)).toBe('[data-dc-id="api-table"] > tbody:nth-of-type(1) > tr:nth-of-type(1) > td:nth-of-type(1)');
  });

  it("extracts SVG text intersecting a marquee region and validates pick protocol fields", () => {
    const t1 = new FakeEl("text", { ns: SVG_NS, rect: [100, 50, 60, 16], text: "节点 A" });
    const t2 = new FakeEl("text", { ns: SVG_NS, rect: [180, 52, 60, 16], text: "节点 B" });
    const t3 = new FakeEl("text", { ns: SVG_NS, rect: [600, 300, 80, 16], text: "远离区域 C" });
    const svg = new FakeEl("svg", { ns: SVG_NS, rect: [0, 0, 800, 400] }).append(t1, t2, t3);
    installFakeDom([svg]);

    expect(extractRegionText({ x: 90, y: 40, width: 170, height: 40 }, neverOurs, 200)).toBe("节点 A · 节点 B");

    const parsed = fromRuntimeSchema.safeParse({
      mark: PROTOCOL_MARK,
      type: "pick",
      picked: {
        path: 'region@[data-dc-id="diagram-master-flowchart"] (270,32 210x100)',
        tag: "region",
        text: "节点 A · 节点 B",
        html: "<!-- region -->",
        rect: { x: 270, y: 32, width: 210, height: 100 },
      },
      viewport: { x: 270, y: 32, width: 210, height: 100 },
      canExpand: false,
      canShrink: false,
    });
    expect(parsed.success).toBe(true);
  });

  it("bundles precise picking, pick-step and marquee support into compiled desktop/mobile runtimes", () => {
    expect(RUNTIME_SOURCE).toContain("pick-step");
    expect(RUNTIME_SOURCE).toContain("region@");
    expect(RUNTIME_SOURCE).toContain("marquee");
    expect(PREVIEW_SOURCE).toContain("data-dc-id");
  });
});
