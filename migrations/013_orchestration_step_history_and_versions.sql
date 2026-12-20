-- 013_orchestration_step_history_and_versions.sql
-- Preserves cross-epoch workflow_steps history (unique per run_id + run_epoch + phase + attempt + subtask_id)
-- and tracks task_definition_version alongside goal definition_version on runs and steps.

ALTER TABLE workflow_runs
  ADD COLUMN IF NOT EXISTS task_definition_version INT NOT NULL DEFAULT 1;

ALTER TABLE workflow_steps
  ADD COLUMN IF NOT EXISTS task_definition_version INT NOT NULL DEFAULT 1;

ALTER TABLE workflow_steps
  DROP CONSTRAINT IF EXISTS workflow_steps_unique_attempt;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'workflow_steps'::regclass
      AND conname = 'workflow_steps_unique_epoch_attempt'
  ) THEN
    ALTER TABLE workflow_steps
      ADD CONSTRAINT workflow_steps_unique_epoch_attempt
      UNIQUE (run_id, run_epoch, phase, attempt, subtask_id);
  END IF;
END $$;
