ALTER TABLE work_relations
  ADD COLUMN from_version INT,
  ADD COLUMN to_version INT,
  ADD COLUMN from_scope_hash TEXT,
  ADD COLUMN to_scope_hash TEXT,
  ADD COLUMN supersedes_id UUID REFERENCES work_relations(id);

CREATE INDEX work_relations_supersedes_idx ON work_relations(supersedes_id) WHERE supersedes_id IS NOT NULL;
