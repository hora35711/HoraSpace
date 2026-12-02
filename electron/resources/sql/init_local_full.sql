-- =============================================
-- Hora 本地完整初始化脚本（SQLite）
-- 包含：用户、工作区、笔记、项目、需求、任务、笔记关联、仪表板视图。
-- 设计目标：Markdown 文件是真相源；SQLite 只存 metadata。
-- 应用的结构迁移事务负责原子执行本脚本。
-- =============================================


-- =============================================
-- 1) 用户
-- =============================================
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  display_name TEXT,
  email TEXT,
  is_local_only INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_username ON users(username);

-- =============================================
-- 2) 工作区
-- =============================================
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (owner_user_id) REFERENCES users(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_workspaces_owner_name
ON workspaces(owner_user_id, name);

-- =============================================
-- 3) 笔记（目录/文件同表，文件内容不入库）
-- =============================================
CREATE TABLE IF NOT EXISTS note_nodes (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  parent_id TEXT,
  node_type TEXT NOT NULL CHECK (node_type IN ('folder', 'file')),
  title TEXT NOT NULL,
  file_path TEXT,                               -- 真实 Markdown 文件路径（绝对路径）。
  file_size INTEGER NOT NULL DEFAULT 0,
  file_hash TEXT,
  sync_status TEXT NOT NULL DEFAULT 'local',
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  content_updated_at TEXT,                      -- 文件内容更新时间。
  meta_updated_at TEXT,                         -- 标题/树结构等元信息更新时间。
  FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
  FOREIGN KEY (parent_id) REFERENCES note_nodes(id),
  FOREIGN KEY (created_by) REFERENCES users(id),
  FOREIGN KEY (updated_by) REFERENCES users(id)
);

-- 注意：不再创建 (workspace_id, parent_id, title) 唯一索引。
-- 文件 X.md 与同名文件夹 X 的 title 都归一化为 “X”，该索引会让第二次插入直接失败，
-- 且全量同步抛错后会导致应用无法启动。同名冲突改由 create/rename/move 前置检查处理。

CREATE UNIQUE INDEX IF NOT EXISTS uq_note_nodes_file_path_alive
ON note_nodes(file_path)
WHERE is_deleted = 0 AND node_type = 'file' AND file_path IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_note_nodes_parent
ON note_nodes(workspace_id, parent_id, is_deleted, sort_order);

-- =============================================
-- 4) 项目
-- =============================================
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'paused', 'done', 'archived')),
  priority TEXT NOT NULL DEFAULT 'normal'
    CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  color TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  due_at TEXT,
  completed_at TEXT,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'local_owner',
  updated_by TEXT NOT NULL DEFAULT 'local_owner',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_projects_title_alive
ON projects(workspace_id, title)
WHERE is_deleted = 0;

CREATE INDEX IF NOT EXISTS idx_projects_workspace
ON projects(workspace_id, is_deleted, sort_order);

CREATE INDEX IF NOT EXISTS idx_projects_status_priority
ON projects(status, priority, updated_at DESC);

-- =============================================
-- 5) 需求
-- =============================================
CREATE TABLE IF NOT EXISTS requirements (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'todo'
    CHECK (status IN ('todo', 'doing', 'done', 'archived')),
  priority TEXT NOT NULL DEFAULT 'normal'
    CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  color TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  due_at TEXT,
  completed_at TEXT,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'local_owner',
  updated_by TEXT NOT NULL DEFAULT 'local_owner',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE INDEX IF NOT EXISTS idx_requirements_project
ON requirements(project_id, is_deleted, sort_order);

CREATE INDEX IF NOT EXISTS idx_requirements_status
ON requirements(status, priority, updated_at DESC);

-- =============================================
-- 6) 任务
-- =============================================
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  requirement_id TEXT,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'todo'
    CHECK (status IN ('todo', 'doing', 'done', 'cancelled')),
  priority TEXT NOT NULL DEFAULT 'normal'
    CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  color TEXT,
  is_completed INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  due_at TEXT,
  started_at TEXT,
  completed_at TEXT,
  created_by TEXT NOT NULL DEFAULT 'local_owner',
  updated_by TEXT NOT NULL DEFAULT 'local_owner',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (project_id) REFERENCES projects(id),
  FOREIGN KEY (requirement_id) REFERENCES requirements(id)
);

CREATE INDEX IF NOT EXISTS idx_tasks_project
ON tasks(project_id, is_deleted, sort_order);

CREATE INDEX IF NOT EXISTS idx_tasks_requirement
ON tasks(requirement_id, is_deleted, sort_order);

CREATE INDEX IF NOT EXISTS idx_tasks_status_priority
ON tasks(status, priority, due_at, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_tasks_due
ON tasks(due_at, status, is_deleted);

-- =============================================
-- 7) 插件与笔记关联
-- =============================================
CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY,
  plugin_key TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  description TEXT,
  version TEXT NOT NULL DEFAULT '1.0.0',
  source_path TEXT NOT NULL,
  source_type TEXT NOT NULL DEFAULT 'local',
  ui_mode TEXT NOT NULL DEFAULT 'panel' CHECK (ui_mode IN ('editor', 'display', 'panel')),
  enabled INTEGER NOT NULL DEFAULT 1,
  is_installed INTEGER NOT NULL DEFAULT 1,
  order_index INTEGER NOT NULL DEFAULT 0,
  manifest_json TEXT NOT NULL DEFAULT '{}',
  permissions_json TEXT NOT NULL DEFAULT '{}',
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_plugins_enabled_order
ON plugins(is_installed DESC, enabled DESC, order_index ASC, updated_at DESC);

-- =============================================
-- 8) 邮件：账号、文件夹、离线正文、附件、草稿和同步状态
-- =============================================
CREATE TABLE IF NOT EXISTS mail_accounts (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'space')),
  workspace_id TEXT,
  email_address TEXT NOT NULL,
  display_name TEXT,
  auth_type TEXT NOT NULL DEFAULT 'password' CHECK (auth_type IN ('password', 'oauth2')),
  imap_host TEXT NOT NULL,
  imap_port INTEGER NOT NULL DEFAULT 993,
  imap_secure INTEGER NOT NULL DEFAULT 1,
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL DEFAULT 465,
  smtp_secure INTEGER NOT NULL DEFAULT 1,
  username TEXT NOT NULL,
  credential_ref TEXT,
  sync_enabled INTEGER NOT NULL DEFAULT 1,
  sync_mode TEXT NOT NULL DEFAULT 'manual' CHECK (sync_mode IN ('manual', 'interval', 'realtime')),
  sync_interval_minutes INTEGER NOT NULL DEFAULT 15,
  last_sync_at TEXT,
  last_error TEXT,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_mail_accounts_scope
ON mail_accounts(scope, workspace_id, is_deleted, updated_at DESC);

CREATE TABLE IF NOT EXISTS mail_account_bindings (
  account_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (account_id, workspace_id),
  FOREIGN KEY (account_id) REFERENCES mail_accounts(id)
);

CREATE TABLE IF NOT EXISTS mail_folders (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'custom'
    CHECK (role IN ('inbox', 'sent', 'drafts', 'trash', 'archive', 'junk', 'custom')),
  delimiter TEXT,
  uid_validity TEXT,
  uid_next INTEGER,
  highest_modseq TEXT,
  total_count INTEGER NOT NULL DEFAULT 0,
  unread_count INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_remote INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (account_id) REFERENCES mail_accounts(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_mail_folders_account_path
ON mail_folders(account_id, path);

CREATE INDEX IF NOT EXISTS idx_mail_folders_account_role
ON mail_folders(account_id, role, sort_order);

CREATE TABLE IF NOT EXISTS mail_messages (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  message_uid TEXT,
  message_id TEXT,
  subject TEXT,
  from_json TEXT NOT NULL DEFAULT '[]',
  to_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  bcc_json TEXT NOT NULL DEFAULT '[]',
  reply_to_json TEXT NOT NULL DEFAULT '[]',
  sent_at TEXT,
  received_at TEXT,
  snippet TEXT,
  flags_json TEXT NOT NULL DEFAULT '[]',
  is_read INTEGER NOT NULL DEFAULT 0,
  is_starred INTEGER NOT NULL DEFAULT 0,
  has_attachments INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  body_cache_path TEXT,
  raw_cache_path TEXT,
  pending_action TEXT,
  sync_status TEXT NOT NULL DEFAULT 'synced'
    CHECK (sync_status IN ('synced', 'pending', 'error')),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (account_id) REFERENCES mail_accounts(id),
  FOREIGN KEY (folder_id) REFERENCES mail_folders(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_mail_messages_account_folder_uid
ON mail_messages(account_id, folder_id, message_uid)
WHERE message_uid IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_mail_messages_folder_received
ON mail_messages(folder_id, received_at DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS mail_bodies (
  message_id TEXT PRIMARY KEY,
  text_body TEXT,
  html_body TEXT,
  content_hash TEXT,
  downloaded_at TEXT,
  FOREIGN KEY (message_id) REFERENCES mail_messages(id)
);

CREATE TABLE IF NOT EXISTS mail_attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  content_id TEXT,
  cache_path TEXT,
  downloaded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (message_id) REFERENCES mail_messages(id)
);

CREATE INDEX IF NOT EXISTS idx_mail_attachments_message
ON mail_attachments(message_id);

CREATE TABLE IF NOT EXISTS mail_drafts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  folder_id TEXT,
  message_id TEXT,
  to_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  bcc_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT,
  text_body TEXT,
  html_body TEXT,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  remote_uid TEXT,
  sync_status TEXT NOT NULL DEFAULT 'local'
    CHECK (sync_status IN ('local', 'pending', 'synced', 'error')),
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (account_id) REFERENCES mail_accounts(id),
  FOREIGN KEY (folder_id) REFERENCES mail_folders(id)
);

CREATE INDEX IF NOT EXISTS idx_mail_drafts_account_updated
ON mail_drafts(account_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS mail_sync_state (
  account_id TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  sync_phase TEXT NOT NULL DEFAULT 'idle',
  last_synced_uid TEXT,
  last_synced_modseq TEXT,
  last_full_sync_at TEXT,
  last_incremental_sync_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (account_id, folder_id),
  FOREIGN KEY (account_id) REFERENCES mail_accounts(id),
  FOREIGN KEY (folder_id) REFERENCES mail_folders(id)
);

CREATE TABLE IF NOT EXISTS mail_notification_settings (
  workspace_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  inbox_only INTEGER NOT NULL DEFAULT 1,
  include_body_preview INTEGER NOT NULL DEFAULT 0,
  quiet_start TEXT,
  quiet_end TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS mail_reminders (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  remind_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'cancelled')),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (message_id) REFERENCES mail_messages(id)
);

CREATE INDEX IF NOT EXISTS idx_mail_reminders_due
ON mail_reminders(status, remind_at);

CREATE TABLE IF NOT EXISTS mail_rules (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  name TEXT NOT NULL,
  rule_type TEXT NOT NULL DEFAULT 'archive'
    CHECK (rule_type IN ('archive', 'block')),
  field TEXT NOT NULL DEFAULT 'from'
    CHECK (field IN ('from', 'sender_name', 'subject')),
  operator TEXT NOT NULL DEFAULT 'contains'
    CHECK (operator IN ('contains', 'equals')),
  value TEXT NOT NULL,
  target_folder_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (account_id) REFERENCES mail_accounts(id),
  FOREIGN KEY (target_folder_id) REFERENCES mail_folders(id)
);

CREATE INDEX IF NOT EXISTS idx_mail_rules_account_enabled
ON mail_rules(account_id, enabled, rule_type);

CREATE TABLE IF NOT EXISTS note_project_links (
  note_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (note_id, project_id),
  FOREIGN KEY (note_id) REFERENCES note_nodes(id),
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE TABLE IF NOT EXISTS note_requirement_links (
  note_id TEXT NOT NULL,
  requirement_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (note_id, requirement_id),
  FOREIGN KEY (note_id) REFERENCES note_nodes(id),
  FOREIGN KEY (requirement_id) REFERENCES requirements(id)
);

CREATE TABLE IF NOT EXISTS note_task_links (
  note_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (note_id, task_id),
  FOREIGN KEY (note_id) REFERENCES note_nodes(id),
  FOREIGN KEY (task_id) REFERENCES tasks(id)
);

-- =============================================
-- 8) 仪表板视图
-- =============================================
DROP VIEW IF EXISTS v_dashboard_summary;

CREATE VIEW v_dashboard_summary AS
SELECT
  p.workspace_id AS workspace_id,
  COUNT(DISTINCT p.id) AS project_total,
  SUM(CASE WHEN p.status = 'active' AND p.is_deleted = 0 THEN 1 ELSE 0 END) AS project_active,
  SUM(CASE WHEN p.status = 'archived' AND p.is_deleted = 0 THEN 1 ELSE 0 END) AS project_archived,
  SUM(CASE WHEN r.status = 'todo' AND r.is_deleted = 0 THEN 1 ELSE 0 END) AS requirement_todo,
  SUM(CASE WHEN r.status = 'done' AND r.is_deleted = 0 THEN 1 ELSE 0 END) AS requirement_done,
  SUM(CASE WHEN r.priority = 'urgent' AND r.is_deleted = 0 THEN 1 ELSE 0 END) AS requirement_urgent
FROM projects p
LEFT JOIN requirements r ON r.project_id = p.id
WHERE p.is_deleted = 0
GROUP BY p.workspace_id;

-- =============================================
-- 9) 账号和数据库内部空间记录（首次安装后即有）
-- =============================================
INSERT OR IGNORE INTO users (id, username, display_name, email, is_local_only)
VALUES ('local_owner', 'local_owner', '本地用户', NULL, 1);

INSERT OR IGNORE INTO workspaces (id, owner_user_id, name)
VALUES ('ws_local_default', 'local_owner', '我的工作区');
