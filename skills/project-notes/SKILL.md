---
name: project-notes
description: >-
  Generic operational guide for the Paseo Project Notes plugin (`paseo-project-notes` v0.24):
  SQLite v2 WAL unified storage (`boards/boards.sqlite`), infinite-depth WorkNode tasks & Rollup,
  decoupled PromptStore, Project auto-affiliation (`ensure_space` + `project-action` timeline cards),
  Space Cockpit, native `page-peek` Side Peek, optional `project-tree` sidebar, 4-view Workbench,
  Design Canvas with archetype-scoped `authoringGuide`, StateReconciler, CLI (`bin/notes.mjs`),
  and Stdio MCP.
---

# Project Notes — v0.24 "Notion × Paseo" Agent & Canvas Guide

> Bundled generic skill for `paseo-project-notes`. Teaches any coding agent how to operate the 12 core tools, CLI, Stdio MCP server, infinite-depth WorkNode tree, decoupled PromptStore, automated project affiliation, and Design Canvas without private skills.

## 1. Core Entities & v0.24 Architecture

- **Unified SQLite v2 WAL Storage (`boards/boards.sqlite`)**: Tasks, projects (taxonomy), M:N links graph, Spaces, global PromptStore, and plugin metadata live cleanly in `$PASEO_HOME/plugin-data/paseo-project-notes/boards/boards.sqlite` (WAL mode, cross-process safe, zero legacy JSON metadata drift).
- **WorkNode (Unified Task & Inbox)**: Single hierarchical entity (`status`: `inbox | todo | doing | done`, `workType`: `requirement | bug | chore`) with arbitrary-depth `parentId` nesting & live **Rollup** progress (`doneDescendants / totalDescendants`), `origin` (`user | auto`), human field locks (`lockedFields`), concise `autoSummary`, and pointer-only handover `snapshot` (<=20 lines; never overwrites `body`). Legacy ideas project directly into `inbox`.
- **Project (Pool) & Tiered Auto-Affiliation**: Logical project grouping WorkNodes, Designs, and Spaces (`0..N` bound Git repos). `pm_project(action="ensure_space", name/poolId, confidence, reason)` automates project creation/binding:
  - `confidence="high"` (unbound Space or matching repo): auto-creates/binds the pool, migrates Space tasks, and emits an undoable `project-action` timeline card (`mode: "applied"` — Undo / Switch Project).
  - `confidence="low"` or already bound to another pool: emits a non-destructive 1-click confirmation card (`mode: "proposal"` — Confirm / Dismiss).
- **PromptStore (Decoupled Prompt Library)**: Independent global reusable `{{variable}}` template store persisted in SQLite v2 WAL (`boards/boards.sqlite`), completely decoupled from WorkNode boards and project filters.
- **Design**: First-class visual artifact (`diagram | spec | ui`) stored in `dsn-<8hex>/<slug>` — never write `design/` inside a business repo. `design_create` returns an archetype-scoped `authoringGuide` and writes `README.md` plus valid 0-error starter artboards; existing designs can fetch the tailored guide anytime via `pm_get(entity="design", id, include=["guide"])`. Full 6-state lifecycle (`drafting → in_review → approved → implementing → delivered` + `revising`), 4-state decisions (`open | resolved | converged | dropped`) with `actor` / `evidence` / `stateHistory` / `delivery`, and 1-click undo (`userLockedState`).
- **Native Paseo Surfaces & Commands**:
  - **Right-Split Space Cockpit (`project-notes`)**: Isomorphic 2-tab panel (`Current Space | Global`) featuring project affiliation bar, Space designs, infinite-depth task tree, AI Organize, dismissible `NeedsYouStrip`, and embedded live `<AgentChat />`.
  - **Native Single-Slot Side Peek (`page-peek`)**: Reuses one workspace tab in place with ancestor breadcrumbs, pinned properties, AI live telemetry, subtask Rollup tree, and Design/Space backlinks.
  - **Optional Sidebar (`project-tree`)** & **Fullscreen 4-View Workbench** (`Outline Tree | Board | Inbox | Design`) + standalone Prompt Library entry.
  - **Slash Commands & StateReconciler**: `/notes [text]` (capture a quick Inbox WorkNode, or open the Space Cockpit when text is omitted), `/prompt [keywords]` (open and filter the Prompt Library for the active agent), `/summary` (trigger manual AI workspace reconciliation and state sync), and `/design` (open the Space's latest design canvas or Design view); event-driven background reconciliation (`agent.turn.after`, `workspace.archive.after`, task completion) with zero-LLM casual-chat gate.

## 2. Three Equivalent Access Paths

1. **Inside Paseo** (zero setup): Top-level interactive agents receive all 12 tools; authorized top-level orchestrators (`im/connection` + `personal_admin` or `paseo.role=orchestrator`, depth `0`) additionally receive the 3 orchestration tools; subagents/background helpers are strictly read-only (`pm_overview`, `pm_query`, `pm_get`).
2. **CLI**: `node <pluginDir>/bin/notes.mjs <command> --json` (`setup` checks versions/paths).
3. **Stdio MCP**: `node <pluginDir>/bin/notes.mjs mcp`.

## 3. Core 12 Tools & CLI Reference

| Goal | Agent / MCP Tool | CLI Equivalent |
| --- | --- | --- |
| Read current Space, projects, tasks & designs | `pm_overview` | `notes overview [--scope context\|all] --json` |
| Search / list entities | `pm_query` | `notes <project\|task\|idea\|prompt\|design\|space> ls --json` |
| Read full details, artboards, diff (`include: ["diff"]`) & authoring guide (`include: ["guide"]`) | `pm_get` | `notes <task\|prompt\|design\|space> show <id> --json` |
| Create/update/delete pools & tiered Space affiliation (`ensure_space`) | `pm_project` | `notes project <ls\|create\|update\|delete>` |
| Create (auto-binds current Space; supports `parentId`/`autoSummary`), atomic `transition` (status + `autoSummary` + `snapshot`), & `reparent` (`set_parent`\|`promote`\|`demote`) | `pm_task` | `notes task <create\|update\|status\|done\|reparent\|delete\|restore>` |
| Manage Inbox captures & decoupled `PromptStore` (SQLite v2 WAL `boards/boards.sqlite`) | `pm_idea_prompt` | `notes idea ...` / `notes prompt <ls\|show\|create\|update\|render\|delete>` |
| Maintain SQLite v2 WAL M:N relation graph & sync Space designs | `pm_link` | `notes link <ls\|add\|rm>` / `notes space sync-designs` |
| Create a design (`diagram \| spec \| ui`), auto-write `README.md` + starter HTML & return archetype-scoped `authoringGuide` | `design_create` | `notes design create --slug <s> --title <t> [--archetype ...] [--theme ...]` |
| Decisions (add/converge), reports, tweaks, comments, refs | `design_mutate` | *(Tool / MCP)* |
| Built-in AST / APCA / WCAG / OKLCH + SVG geometry & a11y gate with `fixSummary` & `nextStep` | `design_check` | `notes design check <designId> --json` |
| Review / revise / implementing / delivered / archive | `design_transition` | `notes design <submit-review\|start-revision\|implementing\|delivered\|archive>` |
| Publish read-only share (`index.html` + `demo.html`) | `design_share` | `notes design share <designId> [--local] --json` |
| Reconcile workspace or stock task/design states | `/summary` or "AI Organize" | `notes reconcile --all --dry-run\|--apply --json` |

### Key v0.24 Workflow Examples

- **Hierarchy & Subtasks**: `pm_task(action="create", title, parentId, autoSummary)` binds the current Space by default (pass `bindCurrentSpace: false` for detached backlog items). Restructure freely via `pm_task(action="reparent", id, mode="set_parent"|"promote"|"demote")` or `notes task reparent <id> --parent <pid>|--promote|--demote --json`.
- **Atomic Completion**: Call `pm_task(action="transition", id, status="done", autoSummary="<1 concise factual sentence>", snapshot={ completed, verified, nextSteps, headCommit })` in one call. Only include human-readable PRD/spec docs (`.md`, `spec/*.yaml`, `.proto`) or URLs (`https://`, `viking://`) in optional `snapshot.authorityRefs` — NEVER pass modified source code files or git commit strings (link designs via `linkDesignIds`/`pm_link`, record commits in `headCommit`).
- **Project Auto-Bind**: Call `pm_project(action="ensure_space", name, confidence="high"|"low", reason)` whenever a Space belongs to a new or different project.
- **Progressive Canvas Authoring**: Call `design_create(...)` and follow the returned `authoringGuide` directly (or fetch it for any existing design via `pm_get(entity="design", id, include=["guide"])`). After editing, run `design_check` and use its `fixSummary` + `nextStep` to clear all errors before `design_transition(action="submit_review")`.

## 4. Orchestrator-Only Tools & `paseo-bot` Coordination

- **Injection & Runtime Boundaries**: The 3 orchestration tools are injected ONLY into top-level interactive sessions carrying `im/connection` with `im/policy-profile=personal_admin` (or unset for legacy hosts) OR `paseo.role=orchestrator`, AND `paseo.dispatch-depth` unset or `"0"`. They are NEVER injected into regular coding agents, dispatched workers (`paseo.dispatch-depth >= 1`), `im/subagent` sessions, background/child subagents (`paseo.parent-agent-id`), or restricted IM profiles (`im/policy-profile` in `ops_triage_readonly` or `standard`). Runtime calls re-verify identity and fail closed with `FORBIDDEN_DISPATCH`.

| Tool | Purpose & Guardrails |
| --- | --- |
| `pm_dispatch` | Optionally creates a task via `AdminService` and dispatches it into a managed Space with server-synthesized labels (`labels` is never exposed to LLM input), defaulting to a ready `antigravity` profile. Rejects `expectsCodeChange=true` on projectless targets (`VALIDATION_ERROR`) and auto-defaults `expectsCodeChange=false` for projectless or `stage="design"` runs. |
| `pm_launch_status` | Inspects launches by `launchId`, `itemId`, or `workspaceId`, enriched with live agent `status`, `pendingPermissionsCount`, `archivedAt` (including daemon fallback for UI-archived Spaces), and `queued` flag. |
| `pm_space_action` | Controlled Space lifecycle (`followup` \| `archive` \| `restore` \| `cancel_queued`). `followup` fails closed when live agent status cannot be verified or `pendingPermissionsCount > 0` (defaults to `activeTurnBehavior="queue"` with deferred fallback). `archive` allows only plugin-managed non-bound non-self Spaces, never passes `force: true`, and blocks on active tasks, open design decisions, dirty/unpushed Git state, active turns, or daemon warnings. |

- **`paseo-bot` Coordination Labels & Markers**:
  - **Dispatched worker labels**: `paseo.managed-by=paseo-bot` (for IM orchestrators), `paseo.wake.owner=trigger-bus`, `paseo.dispatch-depth=1`, `paseo.task-ref=<taskId>`, `paseo.task-title=<sanitizedTitle>`, `paseo.expects-code-change=true|false` (plus `paseo.orchestrator-bot-id` and `paseo.notify.owner=paseo-bot`).
  - **Reconciler coordination**: `StateReconciler` skips automatic background runs on bot control sessions and `im/subagent` sessions, and never auto-transitions tasks to `done` for `paseo-bot` / `trigger-bus` workers so TriggerBus remains sole owner of final completion and notifications.
  - **Worker outcome markers**: `[PASEO_DONE]` (task completed and verified), `[PASEO_NEED_HUMAN]` (requires human approval, decision, or input), `[PASEO_BLOCKED]` (blocked by error or external dependency).

## 5. Choosing Design Shape, Creative Freedom & Mobile Viewer

- **Creative freedom over fixed templates**: Tailor artboard count, layout, and narrative order to the real problem—never pad empty chapters or force a rigid 4-chapter template when 1–2 crisp boards explain the design better.
- **Diagrams / Flows (`archetype: "diagram"`)**: Interactive inline `<svg viewBox>` + `<g data-dc-id>` click-highlight and linked detail panel; add `x, y`, `connections`, `storyOrder` for infinite storytelling boards.
- **Specs (`archetype: "spec"`)**: Read the target repository's real code and sibling conventions first; split organically by complexity (1 board for a single API/DDL, orthogonal views for complex systems without forcing 4 boards); register open trade-offs via `design_mutate(op="add_decision")`.
- **UI & Motion (`archetype: "ui"`)**: Prefer a cohesive single-entry App Shell (`app.html`) or multi-board `data-dc-link` + `window.__dcState`; use real domain data and cover key interactive states; scale durations by `var(--dc-motion-scale, 1)`, listen for `dc:replay`, and honor `prefers-reduced-motion`.
- **Preset `theme` options** (writes calibrated `tokens.css`): `minimal-tool`, `tactile-playful`, `obsidian-dark`, `editorial-paper`, `glass-ios`, `high-contrast-pro`.
- **Mobile & Desktop Viewer**: Reflowing artboards (omit `height`) must include `<meta name="viewport">` and `@media (max-width: 820px)` 390px single-column reflow; reserve fixed `height` for phone frames (`390×844`) or slide decks. The mobile viewer supports automatic adaptation as well as manually locking Phone or Desktop view without resetting across artboard switches.
- **Presentation keys**: `S` progressive story reveal, `L` fading laser pointer, `D` drawing ink; `window.__dcState` (`get/set/patch/remove/reset/subscribe`) bridges cross-board demo state.

## 6. Hard Guardrails

1. **Human owns approval & locks**: Never mark a design `approved`, overwrite a human-resolved decision, or bypass `lockedFields` / `userLockedState` (never pass `force: true` without explicit user instruction). Subagents are strictly read-only.
2. **Quality gate before review**: Run `design_check` and clear all errors using `fixSummary` / `nextStep` before `design_transition(action="submit_review")`.
3. **Offline & accessible**: Zero external CDN fonts/scripts/images; label interactive controls with `data-dc-id`; no hardcoded colors outside `:root`; no `transition: all`; clean reflow at `390px` width.
4. **Content-only artboards**: Never build top `01`–`06` navigation bars or standalone replay/theme headers inside `diagram`/`spec` artboards—leave navigation and stage chrome to the canvas shell.
5. **SVG geometry hygiene**: Always set `viewBox`; keep font size `>= 10px`, node spacing `>= 48px`, and labeled channels `>= 80px`; route connectors around nodes without crossing text or overlapping boxes.
6. **Accessible controls**: Every `<button>` and `[role="button"]` must carry visible text or `aria-label`/`title`; never emit unlabeled color-swatch buttons.
7. **Designs vs reference docs vs code commits**: Link designs via `design_create` / `linkDesignIds` / `pm_link` (never duplicate them into `snapshot.authorityRefs`). Restrict `snapshot.authorityRefs` strictly to human-readable PRD/architecture/API docs (`.md`, `spec/*.yaml`, `.proto`) or external/knowledge links (`https://`, `viking://`). Never put modified source code files (`.ts`/`.tsx`/`.go`/`.py` etc.), build configs, or bare git commit strings into `authorityRefs` — record code changes in `snapshot.branch` + `snapshot.headCommit` and omit `authorityRefs` on pure code-change tasks.
