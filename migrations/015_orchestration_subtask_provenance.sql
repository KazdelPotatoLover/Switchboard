-- 015_orchestration_subtask_provenance.sql
-- Establishes server-verified provenance for parallel_split child subtasks so
-- ordinary run updates can never fabricate or swap subtask bindings onto independent work.

ALTER TABLE changes
  ADD COLUMN IF NOT EXISTS parent_run_id UUID REFERENCES workflow_runs(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS changes_parent_run_idx
  ON changes (project_id, parent_run_id)
  WHERE parent_run_id IS NOT NULL;

ALTER TABLE workflow_run_subtasks
  ADD COLUMN IF NOT EXISTS worker_session_id UUID REFERENCES sessions(id) ON DELETE SET NULL;

-- Backfill provenance for any pre-existing 014 subtask bindings cleanly.
UPDATE changes c
SET parent_run_id = s.run_id
FROM workflow_run_subtasks s
WHERE c.id = s.change_id
  AND c.project_id = s.project_id
  AND c.parent_run_id IS NULL;
