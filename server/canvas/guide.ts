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
points at elements and writes comments, and asks you to revise. Designs live in the plugin's own
data library (\`$PASEO_HOME/plugin-data/paseo-project-notes/designs/<key>/<slug>/\`); never create a
\`design/\` folder or \`canvas.json\` inside a business repository. The design tools resolve the
current task's key (\`note-<itemId>\`) automatically: call \`design_list\` or \`design_create\` to
get the actual absolute directory, and never scan the disk (\`find ~\`, \`ls ~\`) for \`design.json\`.

## Layout

- \`<slug>/design.json\`: the design's manifest.
- \`<slug>/<artboard>.html\`: one self-contained HTML page per artboard.
- \`<slug>/references/<id>.webp\`: reference images, such as an implementation screenshot, shown as image artboards.
- \`<slug>/comments.json\`: the user's comments, written by the canvas. Only mark comments resolved (below).
- \`<slug>/${TWEAKS_FILE}\` and \`${TWEAKS_CSS}\`: the tweak values the user set, written by the canvas. Don't edit them.
- \`canvas.json\`: marks this workspace as using the canvas.

\`design.json\`:

\`\`\`json
{
  "version": 1,
  "title": "Pricing page",
  "kind": "prototype",
  "description": "What this design is for, in a sentence or two.",
  "artboards": [
    { "id": "desktop", "title": "Desktop", "file": "desktop.html", "width": 1440 },
    { "id": "mobile", "title": "Mobile", "file": "mobile.html", "width": 390, "height": 844 }
  ]
}
\`\`\`

- \`kind\` is one of prototype, wireframe, one-pager, slides, other.
- \`id\` uses lowercase letters, digits and dashes; \`file\` is an .html file in the same folder.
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

- \`design_add_reference\` adds a PNG, JPEG, WebP or HEIC image as an image artboard: it compresses the
  image to WebP (at most 2048 px wide, normally under 500 KB), writes \`references/<id>.webp\` and puts
  it on the canvas beside the artboard named by \`pairWith\`.
- After implementing a design in the app, screenshot the result at the same viewport as the artboard,
  then add it with \`design_add_reference\` and \`pairWith\` set to that artboard's id, so the canvas
  shows the implementation next to the design. Do this for every artboard you implemented.
- Give the reference a \`title\` the user can read, such as "Built desktop", and a \`note\` on how it
  was captured when that matters.

## Design type: UI/UX vs Technical Spec

Choose the right design mode up front; do not mix UI prototype rules and technical architecture rules on one canvas.

- **UI / Interactive prototype** (\`kind: "prototype"\` or \`"wireframe"\`, stages include \`screens\`): for web/mobile pages, admin consoles and workbenches. Focus on information hierarchy, visual tokens, full interactive states (default/hover/focus/disabled/empty/loading/error/forbidden/extreme), 390px + desktop layouts, and pair implementation screenshots via \`design_add_reference\` after coding.
- **Technical / Architecture spec** (\`kind: "one-pager"\` or \`"report"\`, stages use \`flow\` / \`concept\` / \`structure\` / \`delivery\` without \`screens\`): for backend systems, cross-service workflows, DB schemas and API contracts.
  1. Read the target repo's \`AGENTS.md\` and existing sibling implementations FIRST; reuse existing route families, session/action flows, pagination shells and naming — never invent parallel concepts or fields.
  2. Split orthogonally into up to 4 non-overlapping artboards (never copy the same table across artboards): **01 Flowchart & Role Sequence** (\`flow\`) / **02 System Architecture & Isolation Boundaries** (\`concept\`) / **03 Database ER & Interactive DDL** (\`structure\`) / **04 Interactive API Explorer & Error/State Matrix** (\`structure\`).
  3. Pin exact literal contracts (sign delimiters, timestamp units, casing, node prefixes, optional-param auth rules, concurrency/lock invariants) and verify cross-repo call sites in source code rather than guessing from endpoint names.
  4. When handed off for implementation, verify via contract parity, live HTTP tests and independent review (no UI screenshot restoration required).

## Design depth: light vs full

Choose the design depth by the request; never force a heavy staged document onto a small one.

- **Light / quick** (single-screen check, small tweak, quick sketch): produce **1–2 clean, interactive artboards** in one slug and stop. Never invent heavy multi-stage boilerplate for a small change.
- **Full feature / complex system** (scope, invariants or cross-end alignment really need it): split by stage into separate small artboards in one slug, aligned cleanly with your product / design / architecture methodology:
  - \`concept\`: product entities, boundaries, goals/non-goals, open gaps (pair key open questions with \`design_add_decision\`).
  - \`structure\`: data ownership, schema/DDL, API contracts with real JSON, error codes, migration/rollback.
  - \`flow\`: end-to-end interaction paths, action semantics, state machine, clickable in Run mode.
  - \`screens\`: visual direction/tokens (1 recommended direction by default; 2–3 variants only when asked to compare), high-fidelity pages and state matrix, phone-first with real data.
  - \`delivery\`: review findings, acceptance checklist, verification reports (\`design_add_report\`), and paired implementation screenshots (\`design_add_reference\`).

Rules shared by both depths:

- **Never pack several stages or seven or eight pages into one giant artboard.** One slug for the whole design; declare \`stages\` with \`kind\` one of \`concept\` / \`structure\` / \`flow\` / \`screens\` / \`delivery\` / \`custom\` (never \`ui\` or other values) and set \`stageId\` plus \`layout\` (\`flow\` / \`diagram\` / \`fixed\`) on every artboard in \`design.json\`.
- Record key open decisions with \`design_add_decision\` and attach visual reports (business relationships, architecture proposals, verification results) with \`design_add_report\`, so the user can review them block by block on a phone.
- After every round, run \`design_check\` and fix every error to 0, then call \`design_submit_review\` so the user's phone bottom bar immediately shows 待评审.
- If the user asks for one stage only, stop at that stage and leave later stages pending.
- When revising, keep existing \`data-dc-id\` values; do not delete obsolete artboards — move them to group 99 作废.

## Writing pages

- Each page is complete HTML that works offline. Put CSS in \`<style>\` or in local .css files,
  and use local images and fonts. The canvas blocks loading from the network, CDNs included.
- Scripts run, so prototypes can be interactive. Keep them local too.
- Put \`data-dc-id="<short-name>"\` on every element the user may want to talk about: sections,
  cards, buttons, headings, images, form fields. Keep existing ids when you revise, so comments
  stay attached to their elements.
- Put values worth tuning (colors, spacing, radii, font sizes) in CSS custom properties on \`:root\`.
- When asked for options, add variants as new artboards in one group instead of overwriting.
- The user can drag elements on the canvas. A move adds \`translate\` (or \`left\`/\`top\` on positioned
  elements) to that element's inline style, and a dragged artboard gets \`x\` and \`y\` in design.json.
  Treat these as the user's intent: keep them, or fold them into proper layout when you revise.
- The user can also fix text on the canvas; it writes straight into the page. Keep their wording.

 ## Phone and narrow screens

The user reads designs on the phone often. The phone viewer defaults to the 电脑 view (the page at
its designed width, panned and zoomed), and offers a 手机 view where an artboard without a \`height\`
reflows to the viewer's width (~390px). Write every page so both views hold up — the desktop layout
for judging the design, the narrow layout for reading on a phone.

- Include \`<meta name="viewport" content="width=device-width, initial-scale=1">\` in every page.
- A page without a fixed height needs a narrow-screen layout, usually
  \`@media (max-width: 820px)\`: multi-column grids stack to one column; a fixed-width sidebar
  becomes a horizontal top bar or is hidden; tables scroll inside their card; forms and buttons go
  full width; body text stays 14px or more; the page has no horizontal body overflow.
- Test the page at 390px wide before handing over (resize / a 390px iframe). A desktop layout
  squeezed into 390px — columns a few characters wide, overflowing buttons — is a defect even if
  the 1440px artboard looks fine.
- A fixed-height artboard is scaled to fit on a phone and does not reflow; use fixed heights for
  phone frames (390x844) and slide decks.

## Interactions

A design is a prototype the user clicks through, on the canvas and on the phone, not a set of pictures.

- Move between pages with ordinary links: \`<a href="checkout.html">Checkout</a>\`. The canvas and the
  phone's viewer open the artboard whose \`file\` that is, instead of leaving the design.
- To land on an artboard regardless of its file, use \`data-dc-link="<artboard id>"\` on any element:
  \`<button data-dc-link="success">Pay</button>\`. A \`data-dc-id\` on the same element is fine.
- Do what happens inside one page with inline scripts: tabs, accordions, drawers, validation, a fake
  submit. No network: the CSP allows no remote scripts, styles or fonts, and \`fetch\` is blocked.
- Keep \`data-dc-id\` on the elements that react too, so a comment can point at "the tab that does not
  switch" and not just at the page.
- Links to external sites, \`#\` anchors and \`javascript:\` URLs are left alone; only pages of the design
  navigate.
- Say in your reply which paths you built, e.g. "desktop.html → pricing.html → success".

## Run mode

The canvas's Run button (also \`P\`) plays the design as a prototype: the page's own scripts run,
links and \`data-dc-link\` jump between artboards, and annotations are hidden. The user judges a
design by clicking through it in Run, so every path must be reachable and every button must do
something visible. An artboard runs in a sandboxed iframe with an opaque origin: \`localStorage\`,
\`sessionStorage\` and network calls throw there. Keep prototype state in memory, or hand it to the
canvas with \`postMessage\`. When you finish a revision, list the paths that now work.

## Quality floor

Every artboard is reviewed against this floor; call \`design_check\` before saying a design is done
and fix every error it reports.

- Honest content: use real fields and real values; show \`—\` or "no data" rather than a fake \`0\`,
  and never fake a success message for a request that does not happen.
- Type and colour: visible text at least 12px, body text at least 14px; body contrast at least 4.5:1
  (APCA Lc >= 75 primary, >= 60 secondary, >= 55 muted) and icons, focus rings and field borders at
  least 3:1; keep surface/canvas separation readable on ordinary displays (OKLCH ΔL >= 0.025 or
  border >= 2px). Put colour, type, spacing and radius in CSS custom properties on \`:root\` or a
  shared \`tokens.css\` (for \`archetype: "ui"\`, \`design_check\` flags hardcoded color literals outside
  \`:root\` and enforces APCA/WCAG/OKLCH contrast; you can scaffold a verified \`tokens.css\` with
  \`design_create(..., theme: "minimal-tool" | "tactile-playful")\`). Use the canvas Grayscale toggle
  (\`Shift+M\` on desktop, overflow menu on phone) to verify the 3-second visual focal point.
- Controls: use \`<button>\` for actions and \`<a>\` for navigation (never bare \`<div onclick>\`);
  never disable viewport pinch-zoom (\`user-scalable=no\` / \`maximum-scale=1\`); avoid Tailwind
  arbitrary magic values (\`p-[13px]\`, \`text-[#555]\`); every icon-only button needs an
  \`aria-label\`; every \`<img>\` needs \`alt\` (empty for decoration); touch targets on phone artboards
  at least 44×44px; every clickable element (including buttons and controls your scripts render)
  needs a \`data-dc-id\`.
- Phone-readable: in the phone viewer's 手机 view an artboard without a fixed height is laid out at
  ~390px wide, so it must have a narrow-screen layout (see "Phone and narrow screens") with no
  horizontal overflow; the default 电脑 view shows the desktop layout at the designed width.
  \`design_check\` flags a reflowing page that has no narrow-screen media query.
- Keyboard and motion: \`:focus-visible\` must show a ring immediately (never \`outline: none\` without
  one); animate only \`transform\` and \`opacity\`; never write \`transition: all\`; add a
  \`@media (prefers-reduced-motion: reduce)\` fallback for every animation.
- States are part of the design: scale them to the request's depth. A light sketch covers the
  states its flow actually has; a full feature design covers default, hover, active, focus-visible,
  disabled, empty, loading, error, partial failure, forbidden and extreme content (very long text,
  0 / 1 / many rows). Pair loading with a sized skeleton, empty with the one action that fills it,
  error with a retry, disabled with a visible reason, submit-in-flight with a locked button, and
  any colour-coded state with text or an icon.
- Write actions share one rhythm: validate before sending, lock the button while in flight, show a
  toast on success or the error inline while keeping the user's input. A destructive action asks for
  confirmation or can be undone.

## Tweaks

Tweaks are controls the canvas shows beside a design, so the user can tune it without a round trip.
Each one drives a CSS custom property that the pages read. Declare them in design.json (or with the
design_set_tweaks tool):

\`\`\`json
"tweaks": [
  { "id": "accent", "label": "Accent", "type": "color", "var": "--accent", "default": "#d97757" },
  { "id": "gap", "label": "Card gap", "type": "range", "var": "--card-gap", "min": 8, "max": 48, "step": 4, "unit": "px", "default": 24 },
  { "id": "badge", "label": "Show badge", "type": "toggle", "var": "--badge-display", "on": "inline-flex", "off": "none", "default": true },
  { "id": "hero", "label": "Hero", "type": "select", "var": "--hero-align",
    "options": [{ "label": "Left", "value": "start" }, { "label": "Center", "value": "center" }], "default": "start" }
]
\`\`\`

- Set each variable on \`:root\` in the page's CSS with the same value as \`default\`, and use it with
  \`var(--name)\`. Toggles and selects switch the variable between CSS values, e.g.
  \`display: var(--badge-display)\` or \`justify-content: var(--hero-align)\`.
- Link \`<link rel="stylesheet" href="${TWEAKS_CSS}">\` last in each page's \`<head>\`: it holds the user's
  values, so the page looks the same outside the canvas.
- When revising, keep the tweaks and the user's values; design_read lists them. Fold a value into
  the design (and its \`default\`) only when the user asks.

## Comments

Comments arrive as a message listing each comment's number, artboard, the element it points at
(its data-dc-id or CSS path, and a text excerpt) and what the user wants. Make the change, then
mark the comments resolved with the design_resolve_comments tool, with one line per comment on
what you changed for it.
Without the tool, edit comments.json yourself: set each handled comment's \`status\` to
\`"resolved"\` and add a \`"resolution"\` with that one line. Change nothing else in the file.
`;
}
