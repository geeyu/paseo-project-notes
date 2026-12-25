import { SIZE_PRESETS } from "../../shared/canvas/design";
import { TWEAKS_CSS, TWEAKS_FILE } from "../../shared/canvas/tweaks";

const sizes = Object.entries(SIZE_PRESETS)
  .map(([name, size]) => `${name} ${size.width}x${size.height}`)
  .join(", ");

/**
 * Written as the design folder's README.md and returned by design_create, so agents without the
 * tools follow it too. Paths are relative to this folder, which is the working directory the tools
 * use; an absolute path would put this machine's home into the repository.
 */
export function designGuide(): string {
  // i18n-ignore
  return `# Designs

This folder holds designs shown on the Design canvas in Paseo. The user looks at them there,
tests them in Demo mode, points at elements to leave comments, and asks you to revise. Designs live
in the plugin's own data library (\`$PASEO_HOME/plugin-data/paseo-project-notes/designs/<key>/<slug>/\`);
never create a \`design/\` folder or \`canvas.json\` inside a business repository. Always use the
unified 12 plugin tools (\`pm_overview\`, \`pm_query\`, \`pm_get\`, \`design_create\`, \`design_mutate\`,
\`design_check\`, \`design_transition\`, \`design_share\`) to resolve the actual absolute directory —
never scan the disk (\`find ~\`, \`ls ~\`) for \`design.json\`.

## Layout

- \`<slug>/design.json\`: the design's manifest.
- \`<slug>/<artboard>.html\`: one self-contained HTML page per artboard (or \`app.html\` for a cohesive interactive demo).
- \`<slug>/references/<id>.webp\`: reference images, such as an implementation screenshot, shown as image artboards.
- \`<slug>/comments.json\`: the user's comments, written by the canvas. Only mark comments resolved via \`design_mutate(op="resolve_comments")\`.
- \`<slug>/${TWEAKS_FILE}\` and \`${TWEAKS_CSS}\`: the tweak values the user set, written by the canvas. Don't edit them.
- \`canvas.json\`: marks this workspace as using the canvas.

\`design.json\`:

\`\`\`json
{
  "version": 1,
  "title": "Order Console",
  "kind": "prototype",
  "archetype": "ui",
  "description": "What this design is for, in a sentence or two.",
  "artboards": [
    { "id": "app", "title": "Interactive Demo", "file": "app.html", "width": 1440 }
  ]
}
\`\`\`

- \`archetype\` is one of \`diagram\` (flowchart/architecture/ER SVG), \`spec\` (API/DB/architecture spec), or \`ui\` (interactive UI / Demo / Motion Lab).
- \`kind\` is one of \`prototype\`, \`wireframe\`, \`one-pager\`, \`slides\`, \`other\`.
- \`id\` uses lowercase letters, digits and dashes; \`file\` is an \`.html\` file in the same folder.
- \`width\` is the artboard width in CSS pixels. Presets: ${sizes}.
- \`height\` fixes a screen height (e.g. a 390x844 phone frame, a set of slides); leave it out for a
  page whose height follows its content. On the phone the viewer has a 电脑/手机 view switch: 电脑
  (default) lays the page out at its designed \`width\` (the user pans and zooms to read it), while
  手机 reflows a page without a height to the viewer's width (~390px). A fixed-height artboard keeps
  its designed size in both views and is scaled to fit on a phone.
- Artboards with the same \`group\` are variants of one screen and sit side by side.
- An image artboard has \`"kind": "image"\` and \`"file": "references/<id>.webp"\`, and no page; it shows
  the image itself. \`pairWith\` names the artboard it belongs beside, and \`note\` is a line the canvas shows.

## Reference images

- \`design_mutate(op="add_reference", pairWith="<artboardId>", ...)\` adds a PNG, JPEG, WebP or HEIC image
  as an image artboard: it compresses the image to WebP (at most 2048 px wide, normally under 500 KB),
  writes \`references/<id>.webp\` and puts it on the canvas beside the artboard named by \`pairWith\`.
- After implementing a design in the app, screenshot the result at the same viewport as the artboard
  (plus grayscale hierarchy check), then attach it with \`design_mutate(op="add_reference")\` and
  \`pairWith\` set to that artboard's id so the canvas shows the implementation next to the design.
- Give the reference a \`title\` the user can read, such as "Built desktop", and a \`note\` on how it
  was captured when that matters.

## Intent-driven design types & scope trimming

Match the archetype and board count strictly to the user's request — never dump 4 empty chapters for a focused task:

- **Diagram / Flowchart / ER** (\`archetype: "diagram"\`, \`kind: "one-pager"\`, **1–2 artboards**): self-contained interactive inline \`<svg viewBox>\` with clickable \`<g data-dc-id>\` nodes and a linked detail panel.
- **Focused API or DB Spec** (\`archetype: "spec"\`, \`kind: "one-pager"\`, **1 artboard**): when asked to design an API or schema alone, build a single rich interactive API Explorer (real request/response JSON, error codes, idempotency/concurrency boundaries) or interactive ER + DDL artboard.
- **Full Technical / Architecture Spec** (\`archetype: "spec"\`, \`kind: "one-pager"\` or \`"report"\`, **up to 4 orthogonal artboards**, stages \`flow\` / \`concept\` / \`structure\` / \`delivery\`, no \`screens\`):
  1. Read the target repo's \`AGENTS.md\` and existing sibling implementations FIRST; reuse existing route families, session/action flows, pagination shells and naming.
  2. Split orthogonally without duplicating tables: **01 Flowchart & Role Sequence** / **02 System Architecture & Isolation Boundaries** / **03 Database ER & Interactive DDL** / **04 Interactive API Explorer & Error/State Matrix**.
  3. Pin exact literal contracts (sign delimiters, timestamp units, casing, optional-param auth rules, concurrency/lock invariants) and verify cross-repo call sites in source code.
- **Cohesive UI Demo / Admin Console** (\`archetype: "ui"\`, \`kind: "prototype"\`):
  - Prefer a **single-entry cohesive App Shell (\`app.html\`)** sharing one real sidebar/topbar, in-memory router, real mock business records, modals/drawers and full states (default/empty/loading/error/forbidden/extreme), so the canvas **Demo** button and exported \`demo.html\` feel like a real running product with zero page flicker.
  - When splitting across multiple \`.html\` artboards, connect flows with \`<a href>\` / \`data-dc-link\` AND persist shared state via \`window.__dcState\` (below) so form edits and filters survive cross-board jumps.
- **Motion Lab** (\`archetype: "ui"\`, \`kind: "prototype"\`, **1–2 artboards**): interactive playground covering entrance choreography, micro-interactions, modal/page transitions and state transitions. Animate only \`transform\` and \`opacity\`, honor \`var(--dc-motion-scale, 1)\` and \`prefers-reduced-motion\`, and listen for \`window.addEventListener("dc:replay", ...)\` so the canvas Motion Debug bar (1× / 0.25× / 0.1× / Replay / Reduced Motion) drives it live.

Rules shared across all modes:

- **Content-only artboards (canvas owns the chrome)**: for \`diagram\` and \`spec\` designs, the Design Canvas host already renders artboard tabs, chapter navigation, theme chrome, and motion controls. **NEVER** duplicate a \`01~06\` cross-page navigation bar (\`.html\` / \`data-dc-link\` tabs) or redundant replay-motion / theme-toggle buttons at the top of \`diagram\`/\`spec\` artboards (\`duplicate-page-shell\`; in-page \`#anchor\` links remain allowed, and \`ui\` prototypes still build their own real product shell).
- **Never pack unrelated stages into one giant document.** Declare \`stages\` with \`kind\` one of \`concept\` / \`structure\` / \`flow\` / \`screens\` / \`delivery\` / \`custom\` and set \`stageId\` plus \`layout\` (\`flow\` / \`diagram\` / \`fixed\`) on every artboard in \`design.json\`.
- Record key open decisions with \`design_mutate(op="add_decision")\` and attach visual or verification reports with \`design_mutate(op="add_report")\` so the user can review them block by block on desktop or phone.
- After every round, run \`design_check\` (supports optional \`categories\` / \`artboardId\` filters) and fix every error to 0, then call \`design_transition(action="submit_review")\` so the user's phone bottom bar immediately shows 待确认. Inspect baseline/revision diffs with \`pm_get(entity="design", id="<designId>", include=["diff"])\`.
- When revising, keep existing \`data-dc-id\` values; do not delete obsolete artboards — move them to group \`99 作废\`.

## Writing pages

- Each page is complete HTML that works offline. Put CSS in \`<style>\` or in local .css files,
  and use local images and fonts. The canvas blocks loading from the network, CDNs included.
- Scripts run, so prototypes can be interactive. Keep them local too.
- Put \`data-dc-id="<short-name>"\` on every element the user may want to talk about: sections,
  cards, buttons, headings, images, form fields. Keep existing ids when you revise, so comments
  stay attached to their elements.
- Put values worth tuning (colors, spacing, radii, font sizes) in CSS custom properties on \`:root\`.
- When asked for options, add variants as new artboards in one group instead of overwriting.
- The user can drag elements on the canvas or fix text inline; treat their edits as intent and preserve them when revising.

## Phone and narrow screens

The user reads designs on the phone often. Write every reflowing page (no fixed \`height\`) so both
desktop (\`1440px\`) and mobile (\`390px\`) hold up cleanly:

- Include \`<meta name="viewport" content="width=device-width, initial-scale=1">\` in every page.
- Add narrow-screen rules (usually \`@media (max-width: 820px)\`): multi-column grids stack to one
  column; fixed-width sidebars collapse to a top bar or drawer; tables scroll inside their card;
  body text stays >= 14px, inputs >= 16px on mobile, and horizontal body overflow stays 0.
- Use fixed \`height\` only for phone frames (\`390x844\`) and slide decks.

## Interactions, Demo Mode & Cross-Board State (\`window.__dcState\`)

A design is a live prototype the user clicks through in Canvas **Demo Mode**, Run mode (\`P\`), or the
exported zero-chrome share link (\`demo.html\` / \`?mode=demo\`):

- Move between artboards with \`<a href="checkout.html">Checkout</a>\` or \`data-dc-link="<artboardId>"\`.
- **Cross-board shared state**: An artboard runs in a sandboxed iframe with an opaque origin, so
  \`localStorage\`, \`sessionStorage\` and \`fetch\` are blocked. Use the built-in synchronous bridge
  \`window.__dcState\` injected automatically by both the Canvas runtime and the share/demo player:
  - \`window.__dcState.get(key, fallback)\` — read synchronously at page boot (zero race condition)
  - \`window.__dcState.set(key, value)\` / \`window.__dcState.patch({ ... })\` — persist across artboard jumps
  - \`window.__dcState.reset()\` — clear demo session state
  - \`window.__dcState.subscribe((state) => { ... })\` — react to live state updates or resets
- **Native Motion Debug Bar hooks**:
  - Duration multiplier CSS var: \`calc(220ms * var(--dc-motion-scale, 1))\` (the host also scales WAAPI & CSS transitions automatically when switching \`1× / 0.25× / 0.1×\`).
  - Reduced-motion toggle: the host overrides \`window.matchMedia("(prefers-reduced-motion: reduce)")\` live and toggles \`html[data-dc-reduced-motion="true"]\`.
  - Replay trigger: listen to \`window.addEventListener("dc:replay", fn)\` to re-run entrance choreography without losing state.

## Quality floor

Every artboard is reviewed against this floor; call \`design_check\` (or click **质检** in the canvas)
before handing off and fix every error it reports.

- Honest content: use real fields and real values; show \`—\` or "无记录" rather than a fake \`0\`,
  and never fake a success message for an unbacked error path.
- Type and colour: visible text >= 12px, body text >= 14px; body contrast >= 4.5:1
  (APCA Lc >= 75 primary, >= 60 secondary, >= 55 muted) and icons, focus rings and field borders
  >= 3:1; keep surface/canvas separation readable on ordinary displays (OKLCH ΔL >= 0.025 or
  border >= 2px). For \`archetype: "ui"\`, scaffold a verified \`tokens.css\` with
  \`design_create(..., theme: "minimal-tool" | "tactile-playful" | "obsidian-dark" | "editorial-paper" | "glass-ios" | "high-contrast-pro")\`
  and avoid hardcoded color literals outside \`:root\`. Use the canvas Grayscale toggle (\`Shift+M\` on
  desktop, overflow menu on phone) to verify the 3-second visual focal point.
- Spatial storytelling flow boards: for mind-maps, architecture walkthroughs, or horizontal
  branching flows, place artboards spatially with \`x\` / \`y\`, connect them via \`connections\`
  (\`{ id, from, to, label?, style?, color?, fromPort?, toPort? }\`), and optionally set
  \`storyOrder\`. On the infinite whiteboard (and exported offline share), presenters can press
  \`S\` for progressive "reveal next" camera gliding, \`L\` for the laser pointer, and \`D\` for
  ephemeral drawing ink.
- SVG geometry & diagram layout: every diagram \`<svg>\` must declare a valid \`viewBox="0 0 W H"\`
  (\`svg-missing-viewbox\`); keep SVG text >= 10px (prefer 11-14px, < 8px is an error) and sized to
  fit inside its card/pill without overflowing (\`svg-tiny-text\`, \`svg-text-overflow\`); leave **>= 48px**
  spacing between node cards (**>= 80px** for channels carrying connector labels); route connectors
  around cards and labels so lines never cross text or cut through intermediate node cards
  (\`svg-connector-crosses-text\`, \`svg-connector-crosses-box\`, \`svg-label-overlap\`); if a label sits
  directly on a connector, paint an opaque background pill \`<rect>\` *after* the connector and *before*
  the \`<text>\`.
- Controls: use \`<button>\` for actions and \`<a>\` for navigation (never bare \`<div onclick>\`);
  never disable viewport pinch-zoom (\`user-scalable=no\` / \`maximum-scale=1\`); avoid Tailwind
  arbitrary magic values (\`p-[13px]\`, \`text-[#555]\`); **every \`<button>\` and \`[role="button"]\` must
  carry visible text, non-empty \`aria-label\`, \`title\`, \`aria-labelledby\`, \`<img alt>\`, or
  \`<svg><title>\`** (\`unlabeled-control\` is a blocking error); \`<img>\` needs \`alt\`; phone touch
  targets >= 44×44px; clickable controls need \`data-dc-id\`.
- Keyboard and motion: \`:focus-visible\` shows a ring immediately (never \`outline: none\` without
  replacement); animate only \`transform\` and \`opacity\`; never write \`transition: all\`; add a
  \`@media (prefers-reduced-motion: reduce)\` fallback for every animation.
- States are part of the design: cover default, hover, active, focus-visible, disabled, empty,
  loading, error, partial failure, forbidden and extreme content. Pair loading with a sized skeleton,
  empty with a clear next action, error with retry + preserved form input, disabled with a reason.

## Tweaks

Declare tweaks in \`design.json\` or via \`design_mutate(op="set_tweaks")\` so the user can tune CSS
custom properties live without a round trip. Link \`<link rel="stylesheet" href="${TWEAKS_CSS}">\` last
in each page's \`<head>\` and inspect current values via \`pm_get(entity="design", id="<designId>")\`.

## Comments

Comments arrive listing each comment's number, artboard, target (\`data-dc-id\` or CSS path) and user
note. Apply the revision, then mark them resolved with \`design_mutate(op="resolve_comments", ...)\`
with a concise one-line resolution per comment.
`;
}
