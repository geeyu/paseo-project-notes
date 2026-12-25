Project Notes keeps tasks, prompts, ideas and design canvases for each Paseo project on the daemon host. Tasks move through to do, doing and done; prompts support reusable `{{variables}}`; unassigned notes live in an inbox. Projects bind one or more repositories (the first is the default), and an inline filter bar below the toolbar exposes project directories, needs-attention, type and priority filters at a glance.

Card and row status glyphs are read-only indicators to prevent accidental edits, and marking tasks as done always asks for confirmation before archiving the linked Space. Creating a note offers starting work right away or saving to do; advanced agent, repository and worktree options remain one click away. Built-in design canvases let agents produce multi-stage interactive HTML artboards, reports and review decisions, and clicking Share on either the design gallery or the canvas immediately publishes a read-only LAN link and copies it to the clipboard.

Open Project Notes from the sidebar, the workspace panel, or the Command Center. `/notes` opens the panel, `/notes <text>` saves an inbox idea, and `/prompt` opens the prompt library.

## Setup

Requires Paseo **0.22.0** or later on both the daemon and the Mobile/Desktop App. No accounts, tokens or external private tools are needed. Installing from Git runs the manifest build step to install production dependencies from the public npm registry according to the lockfile and compile the CLI, so the host needs Node.js 22+ and npm access to the public registry. Starting work requires a configured provider in Paseo; available models and agent profiles come directly from Paseo.

## Languages

English and Simplified Chinese are built in. The UI follows the Paseo app and device language, while the server and CLI resolve language from `$PASEO_HOME/plugin-data/paseo-project-notes/i18n-state.json` or environment variables (`PASEO_LANG`, `LC_ALL`, `LANG`) and fall back to English for missing keys. Place custom language JSON catalogs at `$PASEO_HOME/plugin-data/paseo-project-notes/locales/<code>.json` to add extra languages. Notes keep the language they were written in.

## Notes, filters and prompts

- Filter by project directory, needs-attention, work type (`requirement`, `bug`, `chore`) and priority directly in the collapsible filter bar; pin, flag, search and move notes across projects.
- Deletion moves notes to trash. Permanent deletion and emptying trash require confirmation and remove history snapshots too.
- Visible boards synchronize every 8 seconds (30 seconds after a quiet minute); hidden boards pause polling.
- Prompt templates replace literal `{{variables}}`. Across desktop, web, mobile and split panes, Paseo's native composer API fills, appends or replaces drafts with undo; copy remains available everywhere.
- Sending checks live agent status (including unloaded sessions) and confirms before interrupting a running turn or pending approval. Deferred sends queue safely on the plugin server and deliver automatically when the turn finishes, even while the app is closed.

## One-tap prompts

Turn on "One-tap send" in a prompt's details to show it as a short pill above every agent's composer; more than three fold into one menu pill. A tap sends immediately when the agent is idle, unloaded, or accepts mid-turn messages; otherwise it asks whether to wait for the current turn/approval or send now. Prompts with variables open their fill form. The ordered list is a host setting shared across devices.

## Design canvas, spatial storytelling and one-click sharing

- Review multi-stage artboards, attached reports and open decisions in the desktop three-column workbench or mobile reader, drop element-anchored comments, lock baseline snapshots (`v1.0`, `v1.1`) and sync revisions to dev agents.
- Choose from six built-in APCA/WCAG/OKLCH verified preset UI themes (`minimal-tool`, `tactile-playful`, `obsidian-dark`, `editorial-paper`, `glass-ios`, `high-contrast-pro`) and auto-routed design scopes (single-board API, schema/DDL, spatial flow board, motion lab, or cohesive app demo).
- Infinite spatial flow boards connect artboards with directional arrows and optional `storyOrder`, enabling progressive "reveal next" storytelling (`S`), fading laser pointer (`L`), and ephemeral drawing ink (`D`) on both the desktop whiteboard and offline shares.
- One-click Demo Mode opens a full-bleed zero-chrome stage with cross-board `window.__dcState`, live `1× / 0.25× / 0.1×` slow-motion, `dc:replay` and real `prefers-reduced-motion` controls; built-in AST/APCA/WCAG quality gating attaches verification reports directly to delivery.
- Clicking **Share** on a design gallery card or inside the canvas workbench publishes through the built-in read-only share server (producing both `index.html` and direct `demo.html`), applies your configured share address, and copies the link directly to the clipboard.

## Starting work and task status

- Tasks display live agents started from them (running, needs you, done unread, error, idle) along with sub-agent counts and last activity, driven by Paseo's agent directory and plugin launch records without waking unloaded agents.
- Workflows ship three generic built-in presets (`direct`, `design-first`, `tech-design`) with empty default skill lists and are managed via `$PASEO_HOME/plugin-data/paseo-project-notes/workflows.json` and CLI/config tooling, letting teams control Space reuse (`per-task`, `per-pool`, `per-repo`), concurrency limits, role-to-profile mappings and optionally attach their own local skills.
- Ships a bundled generic skill (`skills/project-notes/SKILL.md`), unified CLI (`node bin/notes.mjs setup` / `--help`), and Stdio MCP server (`node bin/notes.mjs mcp`) with zero private dependencies.

## Data, CLI and privacy

- All data lives under `$PASEO_HOME/plugin-data/paseo-project-notes/` (default `~/.paseo`), separate from the plugin directory, so upgrading or uninstalling preserves your data.
- `node bin/notes.mjs --help` lists CLI commands for reading/updating notes, checking projects and managing share exports. Pass private text via `--body-file -` instead of `--body` or `--title`.
- Boards and revision history are stored locally in SQLite WAL (`$PASEO_HOME/plugin-data/paseo-project-notes/boards/boards.sqlite`) without encryption at rest; avoid storing passwords or API keys. Exported share bundles automatically strip agent configs, provider secrets and local filesystem paths, and serve read-only `GET/HEAD` requests under random 128-bit share IDs.
