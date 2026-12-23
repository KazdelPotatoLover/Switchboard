-- Conversations are private to the authorized run, not part of public evidence.
CREATE TABLE run_decision_events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES workflow_runs(id), snapshot jsonb NOT NULL,
  kind text NOT NULL CHECK (kind IN ('answer','defer','hold','ask','reply','send','prepare_redo','redo')),
  body text CHECK (length(body) BETWEEN 1 AND 1600),
  actor text NOT NULL, command_id uuid REFERENCES admin_commands(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX run_decision_history ON run_decision_events(run_id,seq DESC);
CREATE UNIQUE INDEX run_decision_once ON run_decision_events(command_id,kind) WHERE command_id IS NOT NULL;
CREATE TABLE run_receivers (
  run_id uuid PRIMARY KEY REFERENCES workflow_runs(id),
  epoch int NOT NULL, control_version int NOT NULL, candidate text,
  can_ask boolean NOT NULL, seen_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE admin_commands DROP CONSTRAINT admin_commands_action_check;
ALTER TABLE admin_commands ADD CONSTRAINT admin_commands_action_check CHECK (action IN ('pause','resume','cancel','retry','ask','redo'));
ALTER TABLE admin_commands ADD COLUMN taken_at timestamptz;
UPDATE admin_commands SET taken_at=created_at WHERE status='dispatching';

-- Stable across a heartbeat, not across a change of question, candidate or definition.
CREATE VIEW run_questions AS
SELECT r.id, r.xmin::text AS revision, r.run_epoch, r.control_version, r.project_id, r.change_id,
  r.initiator_user_id, r.initiator_member, r.state, r.started_at, r.updated_at, r.waiting_reason, r.failure_reason,
  r.budget,r.budget_usage,r.template,c.title, s.artifact_summary AS artifact, s.phase,
  (c.definition_version<>r.task_definition_version OR g.definition_version<>r.requirement_version OR
    g.plan_state<>'ready' OR p.state<>'active' OR c.status IN ('completed','abandoned')) AS stale,
  jsonb_build_array(r.run_epoch,r.control_version,r.requirement_version,r.task_definition_version,
    r.candidate_sha,s.id,r.waiting_reason) AS snapshot,
  CASE
    WHEN r.state<>'waiting_input' THEN 'other'
    WHEN r.waiting_reason LIKE '缺少历史证据%' THEN 'history'
    WHEN r.waiting_reason LIKE '重复提问%' THEN 'repeat'
    WHEN r.waiting_reason ~* '^(Repair budget|Plan revision budget|Budget exceeded|workflow_timeout|需要授权|额外授权|预算不足)' THEN 'permission'
    WHEN r.waiting_reason ~ '^(缺少|限制违规|补证|隔离|等待本地核查|已确认违反限制)' THEN 'fault'
    WHEN (c.acceptance_contract IS NOT NULL OR g.acceptance_contract IS NOT NULL OR s.artifact_summary ? 'decision_kinds')
      THEN CASE WHEN r.waiting_reason='需要业务决定' THEN 'restricted' ELSE 'fault' END
    WHEN s.status='completed' AND s.phase IN ('code_review','plan_review') AND s.artifact_summary->>'verdict'='needs_input'
      AND s.input_version=r.requirement_version AND s.task_definition_version=r.task_definition_version
      AND (s.candidate_sha IS NULL OR s.candidate_sha=r.candidate_sha)
      AND (r.waiting_reason ~ '^(Code audit needs user decision:|Plan review needs user input:|需要业务决定)' OR
        (r.waiting_reason ~ '[？?]$' AND s.artifact_summary ? 'decision_options'))
      THEN CASE WHEN s.artifact_summary->>'decision_type'='authorization' THEN 'permission' ELSE 'business' END
    ELSE 'fault' END AS issue
FROM workflow_runs r JOIN live_changes c ON c.id=r.change_id AND c.project_id=r.project_id
JOIN live_goals g ON g.id=r.goal_id AND g.id=c.goal_id JOIN live_projects p ON p.id=r.project_id
LEFT JOIN LATERAL (SELECT * FROM workflow_steps w WHERE w.run_id=r.id AND w.project_id=r.project_id
  AND w.run_epoch=r.run_epoch AND w.subtask_id='' ORDER BY w.started_at DESC,w.id DESC LIMIT 1) s ON true;

CREATE VIEW run_cards AS
SELECT q.*, d.kind AS choice,d.body AS answer,coalesce(v.seq::text,'0') AS turn,
  (h.run_id IS NOT NULL) AS online,coalesce(h.can_ask,false) AS can_ask,
  cmd.id AS command_id, cmd.action, cmd.detail, cmd.replacement,
  CASE WHEN cmd.status IN ('pending','dispatching') AND cmd.expires_at<=now() THEN 'expired' ELSE cmd.status END AS status,
  coalesce(cmd.status='delivered' AND cmd.action<>'ask' AND cmd.state=q.state AND cmd.epoch=q.run_epoch
    AND cmd.control_version=q.control_version AND cmd.expires_at>now(),false) AS awaiting,
  coalesce(cmd.taken_at IS NOT NULL AND cmd.status IN ('expired','dispatching','delivered') AND cmd.action<>'ask'
    AND cmd.expires_at<=now() AND cmd.epoch=q.run_epoch AND cmd.control_version=q.control_version AND cmd.state=q.state,false) AS uncertain,
  EXISTS (SELECT FROM run_decision_events e JOIN admin_commands a ON a.id=e.command_id
    WHERE e.run_id=q.id AND e.kind='prepare_redo' AND a.status='delivered' AND a.action='cancel') AS prepared
FROM run_questions q
LEFT JOIN run_receivers h ON h.run_id=q.id AND h.epoch=q.run_epoch AND h.control_version=q.control_version
  AND h.candidate IS NOT DISTINCT FROM (q.snapshot->>4) AND h.seen_at>now()-interval '65 seconds'
LEFT JOIN LATERAL (SELECT e.seq FROM run_decision_events e WHERE e.run_id=q.id ORDER BY seq DESC LIMIT 1) v ON true
LEFT JOIN LATERAL (SELECT e.kind,e.body FROM run_decision_events e WHERE e.run_id=q.id AND e.snapshot=q.snapshot
  AND e.kind IN ('answer','defer','hold') ORDER BY seq DESC LIMIT 1) d ON true
LEFT JOIN LATERAL (SELECT * FROM admin_commands a WHERE a.run_id=q.id ORDER BY a.created_at DESC,a.id DESC LIMIT 1) cmd ON true;
