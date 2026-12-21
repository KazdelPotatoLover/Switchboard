-- 016_orchestration_subtask_composite_fks.sql
-- Aligns 015 provenance foreign keys with the repository's same-project composite
-- foreign key convention (project_id, id) to block cross-project references at the DB layer.

ALTER TABLE changes
  DROP CONSTRAINT IF EXISTS changes_parent_run_id_fkey;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'changes_project_parent_run_fk'
      AND connamespace = current_schema()::regnamespace
  ) THEN
    ALTER TABLE changes
      ADD CONSTRAINT changes_project_parent_run_fk
      FOREIGN KEY (project_id, parent_run_id)
      REFERENCES workflow_runs(project_id, id)
      ON DELETE SET NULL (parent_run_id);
  END IF;
END $$;

ALTER TABLE workflow_run_subtasks
  DROP CONSTRAINT IF EXISTS workflow_run_subtasks_worker_session_id_fkey;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'workflow_run_subtasks_project_worker_session_fk'
      AND connamespace = current_schema()::regnamespace
  ) THEN
    ALTER TABLE workflow_run_subtasks
      ADD CONSTRAINT workflow_run_subtasks_project_worker_session_fk
      FOREIGN KEY (project_id, worker_session_id)
      REFERENCES sessions(project_id, id)
      ON DELETE SET NULL (worker_session_id);
  END IF;
END $$;
