-- C1: Project-scoped isolation columns, attribution user/membership/credential references,
-- composite (project_id, id) unique keys, and same-project composite foreign keys.

-- 1. Goals: add user attribution and composite unique key (project_id, id)
ALTER TABLE goals
  ADD COLUMN created_by_user_id UUID REFERENCES users(id),
  ADD COLUMN origin_user_id UUID REFERENCES users(id);

ALTER TABLE goals
  ADD CONSTRAINT goals_project_id_id_key UNIQUE (project_id, id);

CREATE UNIQUE INDEX goals_account_conversation_intent_idx
  ON goals(project_id, origin_user_id, conversation_key, intent_key)
  WHERE origin_user_id IS NOT NULL AND conversation_key IS NOT NULL AND intent_key IS NOT NULL;

CREATE INDEX goals_project_order_idx ON goals(project_id, priority, rank, created_at, id);

-- 2. Sessions: bind to project, user, membership, and credential in accounts mode
ALTER TABLE sessions
  ADD COLUMN project_id UUID REFERENCES projects(id),
  ADD COLUMN user_id UUID REFERENCES users(id),
  ADD COLUMN membership_id UUID REFERENCES project_memberships(id),
  ADD COLUMN credential_id UUID REFERENCES agent_credentials(id);

ALTER TABLE sessions
  ADD CONSTRAINT sessions_project_id_id_key UNIQUE (project_id, id);

CREATE INDEX sessions_project_cred_idx ON sessions(project_id, credential_id) WHERE project_id IS NOT NULL;

-- 3. Changes: add NOT NULL project_id (backfilled from goals), user attribution, and composite FK to goals
ALTER TABLE changes
  ADD COLUMN project_id UUID REFERENCES projects(id),
  ADD COLUMN created_by_user_id UUID REFERENCES users(id);

UPDATE changes c SET project_id = g.project_id FROM goals g WHERE c.goal_id = g.id;
ALTER TABLE changes ALTER COLUMN project_id SET NOT NULL;

ALTER TABLE changes
  ADD CONSTRAINT changes_project_id_id_key UNIQUE (project_id, id),
  ADD CONSTRAINT changes_goal_same_project_fk FOREIGN KEY (project_id, goal_id) REFERENCES goals(project_id, id);

CREATE INDEX changes_project_updated_idx ON changes(project_id, updated_at DESC, id DESC);

-- 4. Change dependencies: enforce same-project composite FKs on both ends
ALTER TABLE change_dependencies
  ADD COLUMN project_id UUID REFERENCES projects(id);

UPDATE change_dependencies d SET project_id = c.project_id FROM changes c WHERE d.change_id = c.id;
ALTER TABLE change_dependencies ALTER COLUMN project_id SET NOT NULL;

ALTER TABLE change_dependencies
  ADD CONSTRAINT change_dependencies_change_project_fk FOREIGN KEY (project_id, change_id) REFERENCES changes(project_id, id),
  ADD CONSTRAINT change_dependencies_depends_project_fk FOREIGN KEY (project_id, depends_on_id) REFERENCES changes(project_id, id);

-- 5. Work claims: project_id + user/membership/credential + composite FK to changes
ALTER TABLE work_claims
  ADD COLUMN project_id UUID REFERENCES projects(id),
  ADD COLUMN user_id UUID REFERENCES users(id),
  ADD COLUMN membership_id UUID REFERENCES project_memberships(id),
  ADD COLUMN credential_id UUID REFERENCES agent_credentials(id);

UPDATE work_claims wc SET project_id = c.project_id FROM changes c WHERE wc.change_id = c.id;
ALTER TABLE work_claims ALTER COLUMN project_id SET NOT NULL;

ALTER TABLE work_claims
  ADD CONSTRAINT work_claims_change_project_fk FOREIGN KEY (project_id, change_id) REFERENCES changes(project_id, id);

CREATE INDEX work_claims_project_active_idx ON work_claims(project_id, expires_at) WHERE released_at IS NULL;
CREATE INDEX work_claims_credential_active_idx ON work_claims(credential_id) WHERE released_at IS NULL AND credential_id IS NOT NULL;

-- 6. Change sessions: project_id + composite FK to changes
ALTER TABLE change_sessions
  ADD COLUMN project_id UUID REFERENCES projects(id);

UPDATE change_sessions cs SET project_id = c.project_id FROM changes c WHERE cs.change_id = c.id;
ALTER TABLE change_sessions ALTER COLUMN project_id SET NOT NULL;

ALTER TABLE change_sessions
  ADD CONSTRAINT change_sessions_change_project_fk FOREIGN KEY (project_id, change_id) REFERENCES changes(project_id, id);

-- 7. Findings: project_id + author_user_id + composite FKs to changes and self-references
ALTER TABLE findings
  ADD COLUMN project_id UUID REFERENCES projects(id),
  ADD COLUMN author_user_id UUID REFERENCES users(id);

UPDATE findings f SET project_id = c.project_id FROM changes c WHERE f.change_id = c.id;
ALTER TABLE findings ALTER COLUMN project_id SET NOT NULL;

ALTER TABLE findings
  ADD CONSTRAINT findings_project_id_id_key UNIQUE (project_id, id),
  ADD CONSTRAINT findings_change_project_fk FOREIGN KEY (project_id, change_id) REFERENCES changes(project_id, id),
  ADD CONSTRAINT findings_refutes_project_fk FOREIGN KEY (project_id, refutes_id) REFERENCES findings(project_id, id),
  ADD CONSTRAINT findings_supersedes_project_fk FOREIGN KEY (project_id, supersedes_id) REFERENCES findings(project_id, id);

CREATE INDEX findings_project_created_idx ON findings(project_id, created_at DESC, id DESC);

-- 8. Decisions: project_id (nullable only for pre-project 001 legacy rows) + composite unique key
ALTER TABLE decisions
  ADD COLUMN project_id UUID REFERENCES projects(id),
  ADD COLUMN raised_by_user_id UUID REFERENCES users(id),
  ADD COLUMN resolved_by_user_id UUID REFERENCES users(id);

UPDATE decisions d
SET project_id = sub.project_id
FROM (
  SELECT di.decision_id, min(c.project_id::text)::uuid AS project_id
  FROM decision_impacts di
  JOIN changes c ON c.id = di.change_id
  GROUP BY di.decision_id
) sub
WHERE d.id = sub.decision_id AND d.project_id IS NULL;

ALTER TABLE decisions
  ADD CONSTRAINT decisions_project_id_id_key UNIQUE (project_id, id);

CREATE INDEX decisions_project_status_idx ON decisions(project_id, status, round_deadline_at) WHERE project_id IS NOT NULL;

-- 9. Decision impacts: enforce same-project composite FKs to both decisions and changes
ALTER TABLE decision_impacts
  ADD COLUMN project_id UUID REFERENCES projects(id);

UPDATE decision_impacts di SET project_id = c.project_id FROM changes c WHERE di.change_id = c.id;
ALTER TABLE decision_impacts ALTER COLUMN project_id SET NOT NULL;

ALTER TABLE decision_impacts
  ADD CONSTRAINT decision_impacts_change_project_fk FOREIGN KEY (project_id, change_id) REFERENCES changes(project_id, id),
  ADD CONSTRAINT decision_impacts_decision_project_fk FOREIGN KEY (project_id, decision_id) REFERENCES decisions(project_id, id);

-- 10. Decision reviews: enforce same-project composite FKs to both decisions and changes
ALTER TABLE decision_reviews
  ADD COLUMN project_id UUID REFERENCES projects(id),
  ADD COLUMN user_id UUID REFERENCES users(id);

UPDATE decision_reviews dr SET project_id = c.project_id FROM changes c WHERE dr.change_id = c.id;
ALTER TABLE decision_reviews ALTER COLUMN project_id SET NOT NULL;

ALTER TABLE decision_reviews
  ADD CONSTRAINT decision_reviews_change_project_fk FOREIGN KEY (project_id, change_id) REFERENCES changes(project_id, id),
  ADD CONSTRAINT decision_reviews_decision_project_fk FOREIGN KEY (project_id, decision_id) REFERENCES decisions(project_id, id);

-- 11. Relation feedback: enforce same-project composite FKs on both ends
ALTER TABLE relation_feedback
  ADD COLUMN project_id UUID REFERENCES projects(id),
  ADD COLUMN user_id UUID REFERENCES users(id);

UPDATE relation_feedback rf SET project_id = c.project_id FROM changes c WHERE rf.from_change_id = c.id;
ALTER TABLE relation_feedback ALTER COLUMN project_id SET NOT NULL;

ALTER TABLE relation_feedback
  ADD CONSTRAINT relation_feedback_from_project_fk FOREIGN KEY (project_id, from_change_id) REFERENCES changes(project_id, id),
  ADD CONSTRAINT relation_feedback_to_project_fk FOREIGN KEY (project_id, to_change_id) REFERENCES changes(project_id, id);

-- 12. Work relations: enforce same-project composite FKs on from/to/supersedes
ALTER TABLE work_relations
  ADD COLUMN project_id UUID REFERENCES projects(id),
  ADD COLUMN user_id UUID REFERENCES users(id);

UPDATE work_relations wr SET project_id = c.project_id FROM changes c WHERE wr.from_change_id = c.id;
ALTER TABLE work_relations ALTER COLUMN project_id SET NOT NULL;

ALTER TABLE work_relations
  ADD CONSTRAINT work_relations_project_id_id_key UNIQUE (project_id, id),
  ADD CONSTRAINT work_relations_from_project_fk FOREIGN KEY (project_id, from_change_id) REFERENCES changes(project_id, id),
  ADD CONSTRAINT work_relations_to_project_fk FOREIGN KEY (project_id, to_change_id) REFERENCES changes(project_id, id),
  ADD CONSTRAINT work_relations_supersedes_project_fk FOREIGN KEY (project_id, supersedes_id) REFERENCES work_relations(project_id, id);

CREATE INDEX work_relations_project_created_idx ON work_relations(project_id, created_at DESC);

-- 13. Finding feedback uses: enforce same-project composite FKs to changes and findings
ALTER TABLE finding_feedback_uses
  ADD COLUMN project_id UUID REFERENCES projects(id),
  ADD COLUMN user_id UUID REFERENCES users(id);

UPDATE finding_feedback_uses ffu SET project_id = c.project_id FROM changes c WHERE ffu.change_id = c.id;
ALTER TABLE finding_feedback_uses ALTER COLUMN project_id SET NOT NULL;

ALTER TABLE finding_feedback_uses
  ADD CONSTRAINT finding_feedback_uses_change_project_fk FOREIGN KEY (project_id, change_id) REFERENCES changes(project_id, id),
  ADD CONSTRAINT finding_feedback_uses_finding_project_fk FOREIGN KEY (project_id, finding_id) REFERENCES findings(project_id, id);

CREATE INDEX finding_feedback_uses_project_idx ON finding_feedback_uses(project_id, created_at DESC);

-- 14. Domain events, mutation requests, session runtimes, and event deliveries
ALTER TABLE domain_events
  ADD COLUMN project_id UUID REFERENCES projects(id),
  ADD COLUMN actor_user_id UUID REFERENCES users(id);

CREATE INDEX domain_events_project_created_idx ON domain_events(project_id, created_at DESC, id DESC) WHERE project_id IS NOT NULL;

ALTER TABLE mutation_requests
  ADD COLUMN project_id UUID REFERENCES projects(id),
  ADD COLUMN membership_id UUID REFERENCES project_memberships(id),
  ADD COLUMN user_id UUID REFERENCES users(id),
  ADD COLUMN credential_id UUID REFERENCES agent_credentials(id);

CREATE UNIQUE INDEX mutations_account_scope_idx
  ON mutation_requests(project_id, membership_id, actor, action, request_id)
  WHERE project_id IS NOT NULL AND membership_id IS NOT NULL;

ALTER TABLE session_runtimes
  ADD COLUMN user_id UUID REFERENCES users(id),
  ADD COLUMN membership_id UUID REFERENCES project_memberships(id),
  ADD COLUMN credential_id UUID REFERENCES agent_credentials(id);

CREATE INDEX runtimes_project_state_idx ON session_runtimes(project_id, state, expires_at);
CREATE INDEX runtimes_credential_idx ON session_runtimes(credential_id) WHERE credential_id IS NOT NULL;

ALTER TABLE event_deliveries
  ADD COLUMN project_id UUID REFERENCES projects(id);

UPDATE event_deliveries ed SET project_id = ce.project_id FROM coordination_events ce WHERE ed.event_id = ce.id;
ALTER TABLE event_deliveries ALTER COLUMN project_id SET NOT NULL;

CREATE INDEX deliveries_project_pending_idx ON event_deliveries(project_id, session_id, created_at, id) WHERE acked_at IS NULL;
