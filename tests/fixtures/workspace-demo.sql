-- 回归场景使用的演示数据，仅测试读取。
INSERT OR IGNORE INTO projects (
  id, workspace_id, title, description, status, sort_order, is_deleted, created_by, updated_by
) VALUES
('proj_001', 'ws_local_default', '官网改版', '主页和项目页视觉升级。', 'active', 0, 0, 'local_owner', 'local_owner'),
('proj_002', 'ws_local_default', '移动端适配', '完成关键页面在移动端响应式适配。', 'active', 1, 0, 'local_owner', 'local_owner');

INSERT OR IGNORE INTO requirements (
  id, project_id, title, description, status, priority, sort_order, due_at, completed_at, is_deleted, created_by, updated_by
) VALUES
('req_001', 'proj_001', '项目卡片模块', '项目列表卡片的展示与交互需求。', 'doing', 'high', 0, NULL, NULL, 0, 'local_owner', 'local_owner'),
('req_002', 'proj_001', '设计系统配色', '统一卡片、标签、按钮配色规范。', 'todo', 'normal', 1, NULL, NULL, 0, 'local_owner', 'local_owner'),
('req_003', 'proj_002', '移动端导航模块', '处理导航和卡片在窄屏下展示。', 'todo', 'normal', 0, NULL, NULL, 0, 'local_owner', 'local_owner');

INSERT OR IGNORE INTO tasks (
  id, project_id, requirement_id, title, description, status, priority, color, is_completed, sort_order, due_at, completed_at, created_by, updated_by
) VALUES
('task_001', 'proj_001', 'req_001', '完成项目卡片悬浮态', '落实悬浮态、点击态和弹窗流程。', 'todo', 'high', '#2563eb', 0, 0, NULL, NULL, 'local_owner', 'local_owner'),
('task_002', 'proj_001', 'req_002', '补齐颜色变量', '统一基础颜色变量并同步页面使用。', 'doing', 'normal', '#16a34a', 0, 1, NULL, NULL, 'local_owner', 'local_owner'),
('task_003', 'proj_002', 'req_003', '适配 iPhone 尺寸', '验证导航和卡片在窄屏下展示。', 'todo', 'normal', '#f59e0b', 0, 0, NULL, NULL, 'local_owner', 'local_owner');

INSERT OR IGNORE INTO note_nodes (
  id, workspace_id, parent_id, node_type, title, file_path, file_size, file_hash, sync_status, sort_order, is_deleted, created_by, updated_by, content_updated_at, meta_updated_at
) VALUES
('node_root_work', 'ws_local_default', NULL, 'folder', '工作', NULL, 0, NULL, 'local', 0, 0, 'local_owner', 'local_owner', NULL, datetime('now')),
('node_root_personal', 'ws_local_default', NULL, 'folder', '个人', NULL, 0, NULL, 'local', 1, 0, 'local_owner', 'local_owner', NULL, datetime('now')),
('node_root_welcome', 'ws_local_default', NULL, 'file', '欢迎.md', NULL, 0, NULL, 'local', 2, 0, 'local_owner', 'local_owner', datetime('now'), datetime('now')),
('node_work_plan', 'ws_local_default', 'node_root_work', 'folder', '方案', NULL, 0, NULL, 'local', 0, 0, 'local_owner', 'local_owner', NULL, datetime('now')),
('node_work_plan_q2', 'ws_local_default', 'node_work_plan', 'folder', '2026Q2', NULL, 0, NULL, 'local', 0, 0, 'local_owner', 'local_owner', NULL, datetime('now')),
('node_work_plan_q2_doc', 'ws_local_default', 'node_work_plan_q2', 'file', '计划.md', NULL, 0, NULL, 'local', 0, 0, 'local_owner', 'local_owner', datetime('now'), datetime('now')),
('node_work_todo', 'ws_local_default', 'node_root_work', 'file', 'TODO.md', NULL, 0, NULL, 'local', 1, 0, 'local_owner', 'local_owner', datetime('now'), datetime('now')),
('node_personal_diary', 'ws_local_default', 'node_root_personal', 'file', '日记.md', NULL, 0, NULL, 'local', 0, 0, 'local_owner', 'local_owner', datetime('now'), datetime('now'));
