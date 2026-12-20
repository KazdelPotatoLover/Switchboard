-- 012_orchestration_step_epoch.sql
-- Tracks run_epoch on workflow_steps so completion validation and recovery never count
-- stale steps from superseded epochs, and ensures cross-epoch event/step attribution is explicit.

ALTER TABLE workflow_steps
  ADD COLUMN IF NOT EXISTS run_epoch INT NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS workflow_steps_run_epoch_phase_idx
  ON workflow_steps (run_id, run_epoch, phase, attempt);
