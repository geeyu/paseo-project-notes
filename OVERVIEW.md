Project Notes keeps tasks, prompts, ideas and design canvases for each Paseo project on the daemon host. Tasks move through to do, doing and done; prompts support reusable `{{variables}}`; unassigned notes live in an inbox. Projects bind one or more repositories (the first is the default), and an inline filter bar below the toolbar exposes project directories, needs-attention, type and priority filters at a glance.

Card and row status glyphs are read-only indicators to prevent accidental edits, and marking tasks as done always asks for confirmation before archiving the linked Space. Creating a note offers starting work right away or saving to do; advanced agent, repository and worktree options remain one click away. Built-in design canvases let agents produce multi-stage interactive HTML artboards, reports and review decisions, and clicking Share on either the design gallery or the canvas immediately publishes a read-only LAN link and copies it to the clipboard.

Open Project Notes from the sidebar, the workspace panel, or the Command Center. `/notes` opens the panel, `/notes <text>` saves an inbox idea, and `/prompt` opens the prompt library.

## Setup

Requires Paseo **0.22.1** or later on the daemon and **0.19.2** or later on the app. No accounts, tokens or external private tools are needed. Installing from Git runs the manifest build (`npm ci --omit=dev --ignore-scripts && npm run build`) so the host needs Node.js 22+ and npm access to the public registry. Starting work requires a configured provider in Paseo; available models and agent profiles come directly from Paseo.

## Languages

English and Simplified Chinese are built in. The device language is used unless **Settings → Plugins → Project Notes → Language** picks one; the CLI follows the same choice and falls back to English for missing keys. Copy a bundled template in `~/.paseo/plugin-data/paseo-project-notes/locales/templates/` to add a custom language. Notes keep the language they were written in.

## Notes, filters and prompts

- Filter by project directory, needs-attention, work type (`requirement`, `bug`, `chore`) and priority directly in the collapsible filter bar; pin, flag, search and move notes across projects.
- Deletion moves notes to trash. Permanent deletion and emptying trash require confirmation and remove history snapshots too.
- Visible boards synchronize every 8 seconds (30 seconds after a quiet minute); hidden boards pause polling.
- Prompt templates replace literal `{{variables}}`. On web and macOS desktop, the composer pill can fill, append or replace drafts with undo; copy remains available everywhere.
- Sending checks live agent status (including unloaded sessions) and confirms before interrupting a running turn or pending approval. Deferred sends queue safely on the plugin server and deliver automatically when the turn finishes, even while the app is closed.

## One-tap prompts

Turn on "One-tap send" in a prompt's details to show it as a short pill above every agent's composer; more than three fold into one menu pill. A tap sends immediately when the agent is idle, unloaded, or accepts mid-turn messages; otherwise it asks whether to wait for the current turn/approval or send now. Prompts with variables open their fill form. The ordered list is a host setting shared across devices.

## Design canvas and one-click sharing

- Review multi-stage artboards, attached reports and open decisions in the desktop three-column workbench or mobile reader, drop element-anchored comments, lock baseline snapshots (`v1.0`, `v1.1`) and sync revisions to dev agents.
- Clicking **Share** on a design gallery card or inside the canvas workbench publishes through the same built-in read-only share server, applies your configured share address (LAN IP, localhost, or custom origin), and copies the link directly to the clipboard.
- Exported single-design share pages auto-measure each artboard's rendered height inside the sandboxed iframe so tall desktop and mobile pages scroll cleanly without bottom truncation. Manage active shares, stop links immediately, configure share addresses or export offline static folders from **Share manager**.

## Starting work and task status

- Tasks display live agents started from them (running, needs you, done unread, error, idle) along with sub-agent counts and last activity, driven by Paseo's agent directory and plugin launch records without waking unloaded agents.
- Configurable workflows in plugin settings control Space reuse (`per-task`, `per-pool`, `per-repo`), concurrency limits, role-to-profile mappings and optional local skill directories. Shipped defaults are completely generic with no hardcoded private workflow or external tool.

## Data, CLI and privacy

- All data lives under `$PASEO_HOME/plugin-data/paseo-project-notes/` (default `~/.paseo`, with automatic fallback to legacy `plugin-data/project-notes/`), separate from the plugin directory, so upgrading or uninstalling preserves your data.
- `node bin/notes.mjs --help` lists CLI commands for reading/updating notes, checking projects and managing share exports. Pass private text via `--body-file -` instead of `--body` or `--title`.
- Notes are stored as local JSON without encryption at rest; avoid storing passwords or API keys. Exported share bundles automatically strip agent configs, provider secrets and local filesystem paths, and serve read-only `GET/HEAD` requests under random 128-bit share IDs.
