-- 014_orchestration_subtask_binding.sql
-- Authoritatively binds parallel_split subtask changes to their owning workflow run
-- so atomic completion verifies exact run ownership, integration SHA, and lease isolation.

CREATE TABLE IF NOT EXISTS workflow_run_subtasks (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL,
  run_id UUID NOT NULL,
  change_id UUID NOT NULL,
  subtask_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'bound',
  subtask_sha TEXT,
  integrated_sha TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT workflow_run_subtasks_project_run_fk FOREIGN KEY (project_id, run_id) REFERENCES workflow_runs(project_id, id) ON DELETE CASCADE,
  CONSTRAINT workflow_run_subtasks_project_change_fk FOREIGN KEY (project_id, change_id) REFERENCES changes(project_id, id),
  CONSTRAINT workflow_run_subtasks_run_subtask_unique UNIQUE (run_id, subtask_id),
  CONSTRAINT workflow_run_subtasks_run_change_unique UNIQUE (run_id, change_id)
);

CREATE INDEX IF NOT EXISTS workflow_run_subtasks_project_run_idx
  ON workflow_run_subtasks (project_id, run_id);

CREATE INDEX IF NOT EXISTS workflow_run_subtasks_project_change_idx
  ON workflow_run_subtasks (project_id, change_id);
