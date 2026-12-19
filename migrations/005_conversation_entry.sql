ALTER TABLE goals ADD COLUMN origin_source TEXT CHECK(origin_source IN ('agent_report'));
ALTER TABLE goals ADD COLUMN origin_member TEXT;
ALTER TABLE goals ADD COLUMN conversation_key UUID;
ALTER TABLE goals ADD COLUMN intent_key UUID;
ALTER TABLE goals ADD CONSTRAINT goals_conversation_origin_check CHECK(
  (origin_source IS NULL AND origin_member IS NULL AND conversation_key IS NULL AND intent_key IS NULL)
  OR (origin_source = 'agent_report' AND origin_member IS NOT NULL AND conversation_key IS NOT NULL AND intent_key IS NOT NULL)
);
CREATE UNIQUE INDEX goals_conversation_intent_idx
  ON goals(repo, project_id, origin_member, conversation_key, intent_key)
  WHERE conversation_key IS NOT NULL AND intent_key IS NOT NULL;
