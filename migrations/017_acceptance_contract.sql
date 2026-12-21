ALTER TABLE goals ADD COLUMN IF NOT EXISTS acceptance_contract jsonb;
ALTER TABLE changes ADD COLUMN IF NOT EXISTS acceptance_contract jsonb;
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS policy_history jsonb;
CREATE TABLE IF NOT EXISTS workflow_evidence (
  project_id uuid NOT NULL, run_id uuid NOT NULL, rule_id text NOT NULL,
  evidence_id uuid NOT NULL, record jsonb NOT NULL,
  PRIMARY KEY (project_id,run_id,rule_id,evidence_id),
  FOREIGN KEY (project_id,run_id) REFERENCES workflow_runs(project_id,id),
  CHECK (record->>'rule_id' = rule_id AND record->>'evidence_id' = evidence_id::text
    AND record->>'project_id' = project_id::text AND record->>'run_id' = run_id::text)
);
