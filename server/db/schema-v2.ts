/**
 * Normalized SQLite WAL v2 Relational Schema (`PRAGMA user_version = 2`).
 *
 * Single physical database (`boards.sqlite`) shared across every bounded context:
 * - Work Planning: `boards`, `tasks`, `tasks_fts`, `task_history`, `task_summaries`, `projects`, `saved_filters`
 * - Design Authoring: `design_records`, `design_folders`
 * - Execution & Space: `workspaces`, `workspace_events`, `execution_runs`
 * - Productivity & Publishing: `prompts`, `deferred_messages`, `deferred_receipts`, `deferred_own_sends`, `published_exports`
 * - Shared Spine: `schema_meta`, `idempotency_receipts`, `entity_links`, `outbox_events`, `domain_events`
 */
export const SQLITE_SCHEMA_VERSION = 2;

export const TASK_SUMMARIES_DDL = `
CREATE TABLE IF NOT EXISTS task_summaries (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  workspace_id TEXT,
  agent_id TEXT,
  summary TEXT NOT NULL,
  branch TEXT,
  head_commit TEXT,
  source TEXT NOT NULL DEFAULT 'agent',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_summaries_task_created ON task_summaries(task_id, created_at DESC);
`;

export const ENTITIES_FTS_DDL = `
CREATE TABLE IF NOT EXISTS entity_index_meta (
  uid TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('task', 'design', 'space', 'decision', 'prompt')),
  entity_id TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  pool_id TEXT,
  parent_uid TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  content_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entity_index_kind_updated ON entity_index_meta(kind, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_entity_index_pool ON entity_index_meta(pool_id) WHERE pool_id IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS entities_fts USING fts5(
  uid UNINDEXED,
  kind UNINDEXED,
  title,
  body,
  tags,
  tokenize = 'trigram'
);
`;

export const SAVED_VIEWS_DDL = `
CREATE TABLE IF NOT EXISTS saved_views (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  layout TEXT NOT NULL CHECK(layout IN ('list', 'tree', 'board', 'canvas')),
  filters_json TEXT NOT NULL DEFAULT '{}',
  pinned INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saved_views_order ON saved_views(pinned DESC, sort_order ASC, updated_at DESC);
`;

export const SCHEMA_V2_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS boards (
  project_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL DEFAULT 0,
  token TEXT NOT NULL,
  approx_bytes INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL REFERENCES boards(project_id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'task' CHECK(kind = 'task'),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('inbox', 'todo', 'doing', 'done')),
  work_type TEXT NOT NULL DEFAULT 'requirement' CHECK(work_type IN ('requirement', 'bug', 'chore')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('normal', 'high')),
  pinned INTEGER NOT NULL DEFAULT 0,
  due TEXT,
  pool_id TEXT,
  repo_id TEXT,
  parent_id TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  locked_fields_json TEXT NOT NULL DEFAULT '[]',
  last_actor TEXT,
  origin TEXT,
  auto_summary TEXT,
  snapshot_json TEXT,
  last_auto_transition_json TEXT,
  reconcile_cursor_json TEXT,
  source_json TEXT,
  history_keys_json TEXT NOT NULL DEFAULT '[]',
  history_count INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_board_pos ON tasks(board_id, position);
CREATE INDEX IF NOT EXISTS idx_tasks_pool_status ON tasks(pool_id, status) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_status_updated ON tasks(status, updated_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_deleted ON tasks(deleted_at) WHERE deleted_at IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS tasks_fts USING fts5(
  board_id UNINDEXED,
  item_id UNINDEXED,
  title,
  body,
  tokenize = 'trigram'
);

CREATE TABLE IF NOT EXISTS task_history (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  board_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  version_key TEXT NOT NULL,
  version_json TEXT NOT NULL,
  protected INTEGER NOT NULL DEFAULT 0,
  UNIQUE(task_id, version_key)
);

CREATE INDEX IF NOT EXISTS idx_task_history_task_seq ON task_history(task_id, seq);
${TASK_SUMMARIES_DDL}
CREATE TABLE IF NOT EXISTS idempotency_receipts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  request_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  stable_hash TEXT,
  entity_id TEXT NOT NULL,
  UNIQUE(scope, request_id)
);

CREATE INDEX IF NOT EXISTS idx_receipts_scope_seq ON idempotency_receipts(scope, seq);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  repo_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_projects_order ON projects(sort_order ASC, id ASC);

CREATE TABLE IF NOT EXISTS saved_filters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saved_filters_order ON saved_filters(sort_order ASC, id ASC);

CREATE TABLE IF NOT EXISTS entity_links (
  id TEXT PRIMARY KEY,
  relation TEXT NOT NULL CHECK(relation IN ('design_task', 'design_space', 'design_project', 'space_project', 'space_task', 'idea_origin')),
  from_type TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_type TEXT NOT NULL,
  to_id TEXT NOT NULL,
  role TEXT,
  agent_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_entity_links_space_project
  ON entity_links(from_id) WHERE relation = 'space_project';
CREATE UNIQUE INDEX IF NOT EXISTS uq_entity_links_design_project
  ON entity_links(from_id) WHERE relation = 'design_project';
CREATE INDEX IF NOT EXISTS idx_entity_links_from ON entity_links(from_type, from_id, relation);
CREATE INDEX IF NOT EXISTS idx_entity_links_to ON entity_links(to_type, to_id, relation);
CREATE INDEX IF NOT EXISTS idx_entity_links_rel ON entity_links(relation);

CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id TEXT PRIMARY KEY,
  space_key TEXT,
  title TEXT,
  title_updated_at TEXT,
  repo_id TEXT,
  pool_id TEXT,
  state TEXT NOT NULL DEFAULT 'active',
  payload_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workspaces_space_key ON workspaces(space_key) WHERE space_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspaces_pool_id ON workspaces(pool_id) WHERE pool_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspaces_title_updated ON workspaces(title_updated_at ASC) WHERE title IS NOT NULL;

CREATE TABLE IF NOT EXISTS workspace_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  space_key TEXT,
  workspace_id TEXT,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_workspace_events_seq ON workspace_events(seq DESC);

CREATE TABLE IF NOT EXISTS execution_runs (
  launch_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL DEFAULT '',
  workspace_id TEXT,
  space_id TEXT,
  agent_id TEXT,
  repo_id TEXT,
  stage TEXT NOT NULL,
  bound INTEGER NOT NULL DEFAULT 0,
  workflow_stage TEXT,
  archived_at TEXT,
  error TEXT,
  queued_input_json TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_exec_runs_item ON execution_runs(item_id);
CREATE INDEX IF NOT EXISTS idx_exec_runs_ws ON execution_runs(workspace_id);
CREATE INDEX IF NOT EXISTS idx_exec_runs_stage ON execution_runs(stage);
CREATE INDEX IF NOT EXISTS idx_exec_runs_updated ON execution_runs(updated_at DESC);

CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  pinned INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_prompts_active ON prompts(pinned DESC, updated_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS design_records (
  id TEXT PRIMARY KEY,
  design_key TEXT NOT NULL,
  slug TEXT,
  archived INTEGER,
  dismissed_needs_you_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_design_records_key ON design_records(design_key);

CREATE TABLE IF NOT EXISTS design_folders (
  folder_key TEXT PRIMARY KEY,
  title TEXT,
  note TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deferred_messages (
  ledger_key TEXT NOT NULL DEFAULT 'default',
  message_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  msg_key TEXT NOT NULL,
  group_key TEXT,
  state TEXT NOT NULL,
  not_before INTEGER,
  created_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (ledger_key, message_id)
);

CREATE INDEX IF NOT EXISTS idx_deferred_messages_agent ON deferred_messages(ledger_key, agent_id);

CREATE TABLE IF NOT EXISTS deferred_receipts (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ledger_key TEXT NOT NULL DEFAULT 'default',
  message_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  msg_key TEXT NOT NULL,
  group_key TEXT,
  state TEXT NOT NULL,
  at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deferred_receipts_key_at ON deferred_receipts(ledger_key, at DESC);

CREATE TABLE IF NOT EXISTS deferred_own_sends (
  ledger_key TEXT NOT NULL DEFAULT 'default',
  agent_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (ledger_key, agent_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_deferred_own_sends_at ON deferred_own_sends(ledger_key, recorded_at);

CREATE TABLE IF NOT EXISTS published_exports (
  id TEXT PRIMARY KEY,
  share_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL,
  design_key TEXT,
  design_slug TEXT,
  dir TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_published_exports_serving_share
  ON published_exports(share_id) WHERE status = 'serving';
CREATE INDEX IF NOT EXISTS idx_published_exports_design
  ON published_exports(design_key, design_slug) WHERE scope = 'design';

CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  dedupe_key TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbox_events_pending ON outbox_events(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_outbox_events_dedupe ON outbox_events(kind, dedupe_key, status);

CREATE TABLE IF NOT EXISTS domain_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_domain_events_agg ON domain_events(aggregate_type, aggregate_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_domain_events_type ON domain_events(event_type, seq DESC);
${ENTITIES_FTS_DDL}
${SAVED_VIEWS_DDL}`;
