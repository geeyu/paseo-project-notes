---
name: project-notes
description: >-
  Generic operational guide for the Paseo Project Notes plugin (`paseo-project-notes`):
  projects, tasks, ideas, reusable prompts, Design Canvas (diagrams, tech specs, UI demos,
  motion labs, and spatial storytelling boards), CLI (`bin/notes.mjs`), and Stdio MCP server.
---

# Project Notes — Agent & Canvas Guide

> This is the bundled, generic skill shipped with `paseo-project-notes`. It teaches any coding agent how to operate the plugin's built-in tools, CLI, MCP server, and Design Canvas without requiring any private or third-party skills.

## 1. Core Entities

- **Project**: Logical project / pool that groups tasks and designs and optionally binds `0..N` Git repositories.
- **Task**: Trackable work item (`todo | doing | done`, type `requirement | bug | chore`).
- **Idea**: Lightweight inbox note that can be promoted to a Task or incubated into a Design.
- **Prompt**: Global reusable `{{variable}}` template with optional one-tap composer pill.
- **Design**: First-class visual artifact (`diagram | spec | ui`) stored in its own decoupled folder `dsn-<8hex>/<slug>` — never write `design/` inside a business code repository.
- **Space & Links**: Connects Paseo workspaces, tasks, projects, and designs (`links.json`).

## 2. Three Equivalent Access Paths

1. **Inside Paseo** (zero setup): Every interactive Paseo agent automatically receives the 12 core tools below.
2. **CLI**: `node <pluginDir>/bin/notes.mjs <command> --json` (run `node bin/notes.mjs setup` to verify Node/Paseo versions and inspect paths).
3. **External Agents via Stdio MCP**: Configure MCP command `node <pluginDir>/bin/notes.mjs mcp`.

## 3. Core 12 Tools

| Goal | Agent / MCP Tool | CLI Equivalent |
| --- | --- | --- |
| Read current Space, projects, tasks & designs | `pm_overview` | `notes overview --json` |
| Search / list entities | `pm_query` | `notes <project\|task\|idea\|prompt\|design\|space> ls --json` |
| Read full entity details & artboards | `pm_get` | `notes <task\|prompt\|design\|space> show <id> --json` |
| Create / update / delete projects | `pm_project` | `notes project <create\|update\|delete>` |
| Manage tasks & statuses | `pm_task` | `notes task <create\|update\|status\|done\|delete\|restore>` |
| Manage ideas & prompts | `pm_idea_prompt` | `notes idea ...` / `notes prompt ...` |
| Maintain links & sync Space designs | `pm_link` | `notes link <ls\|add\|rm>` / `notes space sync-designs` |
| Create a design (`diagram \| spec \| ui`) | `design_create` | `notes design create --slug <s> --title <t> [--archetype ...] [--theme ...]` |
| Decisions, reports, tweaks, comments, references | `design_mutate` | *(Tool / MCP)* |
| Run built-in AST / APCA / WCAG / OKLCH gate | `design_check` | `notes design check <designId> --json` |
| Submit for review / start revision / archive | `design_transition` | `notes design <submit-review\|start-revision\|archive>` |
| Publish read-only share (`index.html` + `demo.html`) | `design_share` | `notes design share <designId> [--local] --json` |

## 4. Choosing the Right Design Shape

| Request Type | Archetype & Pattern |
| --- | --- |
| Architecture / flowchart / sequence diagram | `archetype: "diagram"`, 1–2 interactive SVG HTML boards |
| Infinite horizontal storytelling / mind-map / branched walkthrough | `archetype: "diagram"` or `"ui"` with explicit `x, y` artboard coordinates, `connections: [{ id, from, to, label, style, color }]`, and `storyOrder: [...]` for progressive "reveal next" presentation |
| Single API contract or single DB schema/DDL | `archetype: "spec"`, 1 focused interactive board (avoid empty filler chapters) |
| Full technical specification | `archetype: "spec"`, up to 4 orthogonal boards (flow, architecture, ER/DDL, API) |
| Interactive UI / admin console / app demo | `archetype: "ui"` + preset `theme`; prefer cohesive App Shell (`app.html`) with in-memory routes & real mock data, or link boards via `data-dc-link` + `window.__dcState` |
| Motion & micro-interaction showcase | `archetype: "ui"`, animate only `transform`/`opacity`, scale CSS durations by `var(--dc-motion-scale, 1)`, listen for `dc:replay`, and honor `prefers-reduced-motion` |

## 5. Built-in Verified Preset Themes (APCA + WCAG 2.1 AA + OKLCH)

Pass `theme` to `design_create` (or `--theme` in CLI) to scaffold `tokens.css` automatically:

- `minimal-tool`: Crisp light workspace (default for admin tools & dashboards)
- `tactile-playful`: Warm paper surface with chunky tactile borders & vivid green CTA
- `obsidian-dark`: Calibrated dark engineering console with elevated surfaces
- `editorial-paper`: Warm editorial ivory surface with vermilion accent
- `glass-ios`: Airy mist-blue rounded consumer surface
- `high-contrast-pro`: High-legibility stark borders & navy accent for dense data

## 6. Presentation & Interactive Runtime Conventions

- **Spatial Storytelling (`connections` + `storyOrder`)**: On the infinite whiteboard (and exported share's `白板` / `demo.html` view), presenters press `S` to step through frames progressively ("reveal next" + animated connector arrows + branch buttons), `L` for the fading laser pointer, and `D` for ephemeral drawing ink.
- **One-Click Demo Mode & Cross-Board State**: Use `window.__dcState` (`get/set/patch/remove/reset/subscribe`) to share live interactive state across artboards linked with `data-dc-link="board-id"`.
- **Motion Debug Bar Hooks**: Multiply CSS transition/animation durations by `var(--dc-motion-scale, 1)`, listen for `window.addEventListener("dc:replay", ...)`, and read `window.matchMedia("(prefers-reduced-motion: reduce)").matches`.

## 7. Hard Guardrails

1. **Human owns approval**: Never mark a design `approved` or overwrite a resolved user decision.
2. **Quality gate before review**: Always run `design_check` and clear all errors before calling `design_transition(action="submit_review")`.
3. **Offline & accessible**: Never rely on external CDN fonts/scripts/images; label clickable controls with `data-dc-id`, avoid hardcoded color literals outside `:root`, never use `transition: all`, and ensure clean reflow at `390px` mobile width.
