-- Capture the reported model at write time. Historical harness and member names are not model IDs.
ALTER TABLE sessions ADD COLUMN model_name TEXT;
ALTER TABLE goals ADD COLUMN model_name TEXT;
ALTER TABLE changes ADD COLUMN model_name TEXT;
ALTER TABLE findings ADD COLUMN model_name TEXT;
ALTER TABLE finding_feedback_uses ADD COLUMN model_name TEXT;
ALTER TABLE work_relations ADD COLUMN model_name TEXT;
ALTER TABLE decision_reviews ADD COLUMN model_name TEXT;
