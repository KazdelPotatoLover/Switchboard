-- Each root has its own deletion group. A later parent deletion never adopts
-- already trashed children. Keep history after restore for credential fencing.
CREATE TABLE admin_trash (
  id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id),
  kind text NOT NULL CHECK (kind IN ('project','goal','task')),
  target uuid NOT NULL, title text NOT NULL, actor text NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT clock_timestamp(), retain_until timestamptz NOT NULL,
  restored_at timestamptz
);
CREATE INDEX admin_trash_project ON admin_trash(project_id, deleted_at DESC);
ALTER TABLE projects ADD COLUMN trash_id uuid REFERENCES admin_trash(id);
ALTER TABLE goals ADD COLUMN trash_id uuid REFERENCES admin_trash(id);
ALTER TABLE changes ADD COLUMN trash_id uuid REFERENCES admin_trash(id);
CREATE INDEX goals_trash ON goals(trash_id) WHERE trash_id IS NOT NULL;
CREATE INDEX changes_trash ON changes(trash_id) WHERE trash_id IS NOT NULL;

-- Updatable views: ordinary domain queries (including MCP writes) cannot
-- address a tombstone. Only the lifecycle service uses the base tables.
CREATE VIEW live_projects AS SELECT * FROM projects WHERE trash_id IS NULL WITH CHECK OPTION;
CREATE VIEW live_goals AS SELECT * FROM goals WHERE trash_id IS NULL WITH CHECK OPTION;
CREATE VIEW live_changes AS SELECT * FROM changes WHERE trash_id IS NULL WITH CHECK OPTION;
CREATE VIEW live_milestones AS SELECT * FROM milestones WHERE project_id IN (SELECT id FROM live_projects);
CREATE VIEW live_decisions AS SELECT * FROM decisions WHERE project_id IS NULL OR project_id IN (SELECT id FROM live_projects);
CREATE VIEW live_findings AS SELECT * FROM findings WHERE change_id IN (SELECT id FROM live_changes);

CREATE TABLE admin_commands (
  id uuid PRIMARY KEY, run_id uuid NOT NULL REFERENCES workflow_runs(id),
  action text NOT NULL CHECK (action IN ('pause','resume','cancel','retry')),
  actor text NOT NULL, epoch integer NOT NULL, control_version integer NOT NULL,
  state text NOT NULL, revision text NOT NULL, answer text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','dispatching','delivered','rejected','withdrawn','expired')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '10 minutes',
  detail text, replacement uuid
);
CREATE UNIQUE INDEX admin_command_pending ON admin_commands(run_id) WHERE status='pending';
CREATE INDEX admin_command_history ON admin_commands(run_id,created_at DESC);
