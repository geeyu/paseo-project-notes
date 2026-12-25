---
name: project-notes
description: >-
  Generic operational guide for the Paseo Project Notes plugin (`paseo-project-notes`):
  projects, tasks, ideas, reusable prompts, Design Canvas (diagrams, tech specs, UI demos,
  motion labs, and spatial storytelling boards), StateReconciler, CLI (`bin/notes.mjs`), and Stdio MCP.
---

# Project Notes — Agent & Canvas Guide

> Bundled generic skill for `paseo-project-notes`. Teaches any coding agent how to operate the 12 core tools, CLI, Stdio MCP server, background state reconciliation, and Design Canvas without private skills.

## 1. Core Entities & v0.23 State Engine

- **Project**: Logical project/pool grouping tasks & designs, binding `0..N` Git repos.
- **Task**: Work item (`todo | doing | done`, `requirement | bug | chore`) with `origin` (`user | auto`), field-level human locks (`lockedFields`), and compact pointer-only handover `snapshot` (<=20 lines; never overwrites `body`).
- **Idea / Prompt**: Lightweight inbox note (promote to Task / incubate to Design) & global reusable `{{variable}}` template.
- **Design**: First-class visual artifact (`diagram | spec | ui`) stored in `dsn-<8hex>/<slug>` — never write `design/` inside a business repo. Full **6-state lifecycle** (`drafting → in_review → approved → implementing → delivered` + `revising`), 4-state decisions (`open | resolved | converged | dropped`) with `actor` / `evidence` / `stateHistory` / `delivery`, and one-click undo (`userLockedState`).
- **Space & Links**: Multi-task workspaces unified across `links.json` + `launches/`, with live chat footer updates (`+N` switcher) & Task/Design dual anchors.
- **StateReconciler**: Event-driven background reconciliation (`agent.turn.after`, `workspace.archive.after`, task completion) with zero-LLM gate for casual chats, deterministic advancement, optional background JSON planning, and stock cleanup (`notes reconcile`).

## 2. Three Equivalent Access Paths

1. **Inside Paseo** (zero setup): Top-level interactive agents receive all 12 tools; subagents/background helpers are strictly read-only (`pm_overview`, `pm_query`, `pm_get`).
2. **CLI**: `node <pluginDir>/bin/notes.mjs <command> --json` (`setup` checks versions/paths).
3. **Stdio MCP**: `node <pluginDir>/bin/notes.mjs mcp`.

## 3. Core 12 Tools & Reconciliation

| Goal | Agent / MCP Tool | CLI Equivalent |
| --- | --- | --- |
| Read current Space, projects, tasks & designs | `pm_overview` | `notes overview --json` |
| Search / list entities | `pm_query` | `notes <project\|task\|idea\|prompt\|design\|space> ls --json` |
| Read full entity details, artboards & version diff (`include: ["diff"]`) | `pm_get` | `notes <task\|prompt\|design\|space> show <id> --json` |
| Create / update / delete projects | `pm_project` | `notes project <create\|update\|delete>` |
| Manage tasks, statuses & handover snapshots | `pm_task` | `notes task <create\|update\|status\|done\|delete\|restore>` |
| Manage ideas & prompts | `pm_idea_prompt` | `notes idea ...` / `notes prompt ...` |
| Maintain links & sync Space designs | `pm_link` | `notes link <ls\|add\|rm>` / `notes space sync-designs` |
| Create a design (`diagram \| spec \| ui`) | `design_create` | `notes design create --slug <s> --title <t> [--archetype ...] [--theme ...]` |
| Decisions (add/converge), reports, tweaks, comments, refs | `design_mutate` | *(Tool / MCP)* |
| Run built-in AST / APCA / WCAG / OKLCH + SVG geometry, shell-pollution & a11y gate | `design_check` | `notes design check <designId> --json` |
| Review / revise / implementing / delivered / archive | `design_transition` | `notes design <submit-review\|start-revision\|implementing\|delivered\|archive>` |
| Publish read-only share (`index.html` + `demo.html`) | `design_share` | `notes design share <designId> [--local] --json` |
| Reconcile workspace or stock task/design states | Gallery "Reconcile" | `notes reconcile --all --dry-run\|--apply --json` |

## 4. Choosing Design Shape & Verified Themes

- **Diagrams / Flows**: `archetype: "diagram"`, 1–2 interactive SVG boards; add `x, y`, `connections`, `storyOrder` for infinite storytelling boards.
- **Specs**: `archetype: "spec"`, 1 board (single API/DDL) or up to 4 orthogonal boards (flow, architecture, ER/DDL, API).
- **UI & Motion**: `archetype: "ui"` + preset `theme`; prefer cohesive App Shell (`app.html`) or `data-dc-link` + `window.__dcState`; scale durations by `var(--dc-motion-scale, 1)`, listen for `dc:replay`, and honor `prefers-reduced-motion`.
- **Preset `theme` options** (writes calibrated `tokens.css`): `minimal-tool`, `tactile-playful`, `obsidian-dark`, `editorial-paper`, `glass-ios`, `high-contrast-pro`.
- **Presentation keys**: `S` progressive story reveal, `L` fading laser pointer, `D` drawing ink; `window.__dcState` (`get/set/patch/remove/reset/subscribe`) bridges cross-board demo state.

## 5. Hard Guardrails

1. **Human owns approval & locks**: Never mark a design `approved`, overwrite a human-resolved decision, or bypass `lockedFields` / `userLockedState` (never pass `force: true` without explicit user instruction). Subagents are strictly read-only.
2. **Quality gate before review**: Run `design_check` and clear all errors before `design_transition(action="submit_review")`.
3. **Offline & accessible**: Zero external CDN fonts/scripts/images; label interactive controls with `data-dc-id`; no hardcoded colors outside `:root`; no `transition: all`; clean reflow at `390px` width.
4. **Content-only artboards**: Never build top `01`–`06` navigation bars or standalone replay/theme headers inside `diagram`/`spec` artboards—leave navigation and stage chrome to the canvas shell.
5. **SVG geometry hygiene**: Always set `viewBox`; keep font size `>= 10px`, node spacing `>= 48px`, and labeled channels `>= 80px`; route connectors around nodes without crossing text or overlapping boxes.
6. **Accessible controls**: Every `<button>` and `[role="button"]` must carry visible text or `aria-label`/`title`; never emit unlabeled color-swatch buttons.
