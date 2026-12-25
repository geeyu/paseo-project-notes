Project Notes turns each Paseo project on the daemon host into a self-reconciling engineering workspace for tasks, prompts, ideas, and interactive design canvases. Tasks move through to do, doing, and done; prompts support reusable `{{variables}}`; unassigned notes live in an inbox. Projects bind one or more repositories (the first is the default), and a collapsible filter bar below the toolbar exposes project directories, needs-attention, work type, and priority filters at a glance.

Card and row status glyphs are read-only indicators to prevent accidental edits, and marking tasks as done always asks for confirmation before archiving the linked Space. Creating a note offers starting work right away or saving to do; advanced agent, repository, and worktree options stay one click away. Built-in design canvases let agents produce multi-stage interactive HTML artboards, attached reports, and review decisions, while clicking Share on either the design gallery or the canvas immediately publishes a de-nested read-only LAN link and copies it to the clipboard.

Open Project Notes from the sidebar, the workspace panel, or the Command Center. `/notes` opens the panel, `/notes <text>` saves an inbox idea, and `/prompt` opens the prompt library.

## Setup

Requires Paseo **0.22.0** or later on both the daemon and the Mobile/Desktop App. No accounts, tokens, or external private tools are needed. Installing from Git runs the manifest build step to fetch production dependencies from the public npm registry according to the lockfile and compile the CLI, so the host needs Node.js 22+ and public registry access. Starting work requires a configured provider in Paseo; available models and agent profiles come directly from Paseo.

## Languages

English and Simplified Chinese are built in across the UI, server (including background reconciliation messages), and CLI. The UI follows the Paseo app and device language, while the server and CLI resolve language from `$PASEO_HOME/plugin-data/paseo-project-notes/i18n-state.json` or environment variables (`PASEO_LANG`, `LC_ALL`, `LANG`) and fall back to English for missing keys. Place custom language JSON catalogs at `$PASEO_HOME/plugin-data/paseo-project-notes/locales/<code>.json` to add extra languages. Notes keep the language they were written in.

## Autonomous state engine & multi-task Spaces

- **6-state design lifecycle & 4-state decisions**: Designs advance through `drafting → in_review → approved → implementing → delivered` (plus `revising`), with 4-state decisions (`open`, `resolved`, `converged`, `dropped`) carrying traceable actor, evidence, delivery metadata, and chronological `stateHistory`.
- **Zero-LLM gated two-stage StateReconciler**: Hooks `agent.turn.after`, `workspace.archive.after`, and task completion. Casual chats and read-only lookups short-circuit in 0ms with zero token cost; deterministic rules advance active tasks and designs (`todo → doing`, `approved → implementing`, `done → delivered`); optional background JSON planning registers substantive work (`origin: "auto"`) and refreshes handover snapshots. Run stock cleanup anytime from the Gallery **Reconcile** button or `node bin/notes.mjs reconcile --all --apply` (omitting `--apply` defaults to dry-run preview).
- **Compact pointer-only TaskSnapshot**: Keeps a <=20-line handover snapshot (goal, authoritative design/doc pointers, repo/branch/commit, completed work, next steps, pitfalls, and verification) synced beside the task without overwriting or bloating `body`.
- **Human sovereignty locks & read-only subagent isolation**: Editing task metadata locks those fields (`lockedFields`); undoing or overriding an automatic design transition locks state (`userLockedState`) with one-click undo and per-decision reopen, and human-resolved decisions are never overwritten. Subagents and background helpers receive strictly read-only tools (`pm_overview`, `pm_query`, `pm_get`).
- **Unified multi-task Spaces with live push**: Merges `links.json` and `launches/` into one source of truth, streams real-time updates to chat footers via `WorkspaceStateBus` with a `+N` task switcher, prevents cross-task design hijacking, and protects active multi-task Spaces from premature archiving.

## Notes, filters and prompts

- Filter by project directory, needs-attention, work type (`requirement`, `bug`, `chore`), and priority directly in the collapsible filter bar; pin, flag, search, attach local files/images, and move notes across projects.
- Deletion moves notes to trash. Permanent deletion and emptying trash require confirmation and remove history snapshots too.
- Visible boards synchronize every 8 seconds (30 seconds after a quiet minute) alongside live state-bus updates; hidden boards pause polling.
- Prompt templates replace literal `{{variables}}`. Across desktop, web, mobile, and split panes, Paseo's native composer API fills, appends, or replaces drafts with undo; copy remains available everywhere.
- Sending checks live agent status (including unloaded sessions) and confirms before interrupting a running turn or pending approval. Deferred sends queue safely on the plugin server and deliver automatically when the turn finishes, even while the app is closed.

## One-tap prompts

Turn on "One-tap send" in a prompt's details to show it as a short pill above every agent's composer; more than three fold into one menu pill. A tap sends immediately when the agent is idle, unloaded, or accepts mid-turn messages; otherwise it asks whether to wait for the current turn/approval or send now. Prompts with variables open their fill form. The ordered list is a host setting shared across devices.

## Upgraded Design Canvas, mobile reader and one-click sharing

- **Unified desktop three-column workbench**: Switch cleanly across overview, presentation, infinite spatial whiteboard, and version comparison. Includes a `⌘K` command palette for jumping to artboards, reports, decisions, comments, or actions; side-by-side and overlay baseline/revision compare; responsive viewport presets (`Native / 1440 / 768 / 390`); detail zoom lightbox; whiteboard minimap and floating control pill; dedicated quality-gate drawer tab; and one-click review summary copy.
- **Dedicated 390px mobile reading & review**: Code-split mobile canvas bundle built for phones with full-screen immersive reading, one-handed bottom thumb reading pill, pinch-to-zoom with edge-swipe paging, real-capture comparison slider, read-only baseline/revision browsing, element pick expand/shrink, and a grouped toolbox (`View & layout`, `Review & history`, `Share & manage`).
- **Spatial storytelling, preset themes & Demo Mode**: Choose from six APCA/WCAG/OKLCH verified themes (`minimal-tool`, `tactile-playful`, `obsidian-dark`, `editorial-paper`, `glass-ios`, `high-contrast-pro`). Connect artboards with directional arrows (`connections`) and `storyOrder` for progressive reveal (`S`), fading laser pointer (`L`), and ephemeral ink (`D`). One-click Demo Mode opens a full-bleed zero-chrome stage with cross-board `window.__dcState`, `1× / 0.25× / 0.1×` slow-motion, `dc:replay`, and real `prefers-reduced-motion` controls.
- **Zero-dependency SVG geometry gate & de-nested offline sharing**: Built-in AST/APCA/WCAG/OKLCH quality gate adds zero-dependency SVG geometry checks (preventing text/box overlap and cramped channels), artboard shell-pollution checks, and control accessibility checks (`html | css | color | svg | a11y`), paired with `pm_get(include:["diff"])`. Clicking **Share** publishes de-nested offline bundles (`index.html` + `demo.html`) featuring a single-row liquid-glass mobile bar and copies the link straight to the clipboard.

## Starting work, workflows, CLI and MCP

- Tasks display live agents started from them (running, needs you, done unread, error, idle) along with sub-agent counts and last activity, driven by Paseo's agent directory and plugin launch records without waking unloaded agents.
- Workflows ship three generic built-in presets (`direct`, `design-first`, `tech-design`) with empty default skill lists and are managed via `$PASEO_HOME/plugin-data/paseo-project-notes/workflows.json` and CLI/config tooling, letting teams control Space reuse (`per-task`, `per-pool`, `per-repo`), concurrency limits, role-to-profile mappings, and optional local skills.
- Ships a bundled generic skill (`skills/project-notes/SKILL.md`), unified 12-tool CLI (`node bin/notes.mjs setup` / `reconcile` / `--help`), and Stdio MCP server (`node bin/notes.mjs mcp`) with zero private dependencies.

## Data, CLI and privacy

- All data lives under `$PASEO_HOME/plugin-data/paseo-project-notes/` (default `~/.paseo`), separate from the plugin directory, so upgrading or uninstalling preserves your data.
- `node bin/notes.mjs --help` lists CLI commands for reading/updating notes, checking projects, reconciling states, and managing share exports. Pass private text via `--body-file -` instead of `--body` or `--title`.
- Boards and revision history are stored locally in SQLite WAL (`$PASEO_HOME/plugin-data/paseo-project-notes/boards/boards.sqlite`) without encryption at rest; avoid storing passwords or API keys. Exported share bundles automatically strip agent configs, provider secrets, and local filesystem paths, and serve read-only `GET/HEAD` requests under random 128-bit share IDs.
