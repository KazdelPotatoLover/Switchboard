ALTER TABLE findings DROP CONSTRAINT findings_kind_check;
ALTER TABLE findings ADD CONSTRAINT findings_kind_check CHECK(kind IN (
  'observation','hypothesis','root_cause','constraint','test_result','failed_attempt','patch_summary','user_feedback'
));
ALTER TABLE findings ADD COLUMN feedback JSONB;

CREATE TABLE work_relations (
  id UUID PRIMARY KEY,
  repo TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  from_change_id UUID NOT NULL REFERENCES changes(id),
  to_change_id UUID NOT NULL REFERENCES changes(id),
  member TEXT NOT NULL,
  relation TEXT NOT NULL CHECK(relation IN (
    'same_work','related_but_distinct','not_related','intentional_parallel','depends_on','collaborates','reuses'
  )),
  rationale TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK(status IN ('proposed','confirmed','declared')),
  report_source TEXT NOT NULL DEFAULT 'agent_report' CHECK(report_source IN ('agent_report')),
  CHECK(from_change_id != to_change_id)
);
CREATE INDEX work_relations_repo_idx ON work_relations(repo, created_at DESC);
CREATE INDEX work_relations_from_idx ON work_relations(from_change_id);
CREATE INDEX work_relations_to_idx ON work_relations(to_change_id);

CREATE TABLE finding_feedback_uses (
  id UUID PRIMARY KEY,
  repo TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  change_id UUID NOT NULL REFERENCES changes(id),
  session_id UUID NOT NULL REFERENCES sessions(id),
  finding_id UUID NOT NULL REFERENCES findings(id),
  member TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('adopted','not_applicable','retest','refuted')),
  rationale TEXT NOT NULL,
  evidence JSONB NOT NULL DEFAULT '[]',
  report_source TEXT NOT NULL DEFAULT 'agent_report' CHECK(report_source IN ('agent_report'))
);
CREATE INDEX finding_feedback_uses_repo_idx ON finding_feedback_uses(repo, created_at DESC);
CREATE INDEX finding_feedback_uses_finding_idx ON finding_feedback_uses(finding_id);
