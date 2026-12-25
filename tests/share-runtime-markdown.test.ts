import { describe, expect, it } from "vitest";
import {
  escapeShareHtml,
  renderInlineMarkdown,
  renderMarkdownToHtml,
  sanitizeMarkdownUrl,
} from "../client/canvas/share-runtime/markdown";
import { SHARE_RUNTIME_SOURCE } from "../shared/canvas/generated/share-runtime-source";
import { DESIGN_SHARE_BOOT_SCRIPT, DESIGN_SHARE_FRAME_SCRIPT, renderDesignShareHtml } from "../shared/design-share-html";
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
});
