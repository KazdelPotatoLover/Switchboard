-- 011_workflow_orchestration.sql
-- Adds multi-model orchestration run tracking, per-step model/evidence attribution,
-- and epoch/sequence-fenced timeline events with strict project-level composite foreign keys.

CREATE TABLE IF NOT EXISTS workflow_runs (
  id UUID PRIMARY KEY,
  repo TEXT NOT NULL,
  project_id UUID NOT NULL REFERENCES projects(id),
  change_id UUID NOT NULL,
  goal_id UUID NOT NULL,
  initiator_member TEXT NOT NULL,
  initiator_user_id UUID REFERENCES users(id),
  membership_id UUID REFERENCES project_memberships(id),
  credential_id UUID REFERENCES agent_credentials(id),
  executor_session_id UUID,
  template TEXT NOT NULL,
  template_version INT NOT NULL DEFAULT 1,
  base_sha TEXT NOT NULL,
  candidate_branch TEXT,
  candidate_sha TEXT,
  requirement_version INT NOT NULL DEFAULT 1,
  state TEXT NOT NULL,
  run_epoch INT NOT NULL DEFAULT 1,
  control_version INT NOT NULL DEFAULT 1,
  last_event_seq INT NOT NULL DEFAULT 0,
  waiting_reason TEXT,
  failure_reason TEXT,
  budget JSONB NOT NULL DEFAULT '{}'::jsonb,
  budget_usage JSONB NOT NULL DEFAULT '{}'::jsonb,
  config_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  delivery_summary JSONB,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT workflow_runs_project_id_id_key UNIQUE (project_id, id),
  CONSTRAINT workflow_runs_project_change_fk FOREIGN KEY (project_id, change_id) REFERENCES changes(project_id, id),
  CONSTRAINT workflow_runs_project_goal_fk FOREIGN KEY (project_id, goal_id) REFERENCES goals(project_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS workflow_runs_single_active_per_change_idx
  ON workflow_runs (project_id, change_id)
  WHERE state NOT IN ('completed', 'cancelled', 'failed');

CREATE INDEX IF NOT EXISTS workflow_runs_project_started_idx
  ON workflow_runs (project_id, started_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS workflow_steps (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL,
  run_id UUID NOT NULL,
  phase TEXT NOT NULL,
  attempt INT NOT NULL,
  subtask_id TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  runtime_kind TEXT NOT NULL,
  requested_model TEXT NOT NULL,
  actual_model TEXT,
  model_verified BOOLEAN NOT NULL DEFAULT false,
  input_version INT NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  artifact_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  candidate_sha TEXT,
  duration_ms INT,
  usage JSONB,
  failure_code TEXT,
  failure_message TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT workflow_steps_project_run_fk FOREIGN KEY (project_id, run_id) REFERENCES workflow_runs(project_id, id) ON DELETE CASCADE,
  CONSTRAINT workflow_steps_unique_attempt UNIQUE (run_id, phase, attempt, subtask_id)
);

CREATE INDEX IF NOT EXISTS workflow_steps_run_started_idx
  ON workflow_steps (run_id, started_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS workflow_events (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL,
  run_id UUID NOT NULL,
  run_epoch INT NOT NULL,
  seq INT NOT NULL,
  event_type TEXT NOT NULL,
  source TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT workflow_events_project_run_fk FOREIGN KEY (project_id, run_id) REFERENCES workflow_runs(project_id, id) ON DELETE CASCADE,
  CONSTRAINT workflow_events_unique_seq UNIQUE (run_id, run_epoch, seq)
);

CREATE INDEX IF NOT EXISTS workflow_events_run_seq_idx
  ON workflow_events (run_id, run_epoch ASC, seq ASC);
