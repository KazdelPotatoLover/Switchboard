-- Offline rollback only. Never discard decisions, new commands or newer migrations.
BEGIN;
SELECT pg_advisory_xact_lock(48291900);
LOCK TABLE run_decision_events,admin_commands IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS(SELECT FROM run_decision_events) OR EXISTS(SELECT FROM admin_commands WHERE action IN ('ask','redo'))
    OR EXISTS(SELECT FROM schema_migrations WHERE version>19) THEN RAISE EXCEPTION '请保留决定记录，并按备份恢复流程处理'; END IF;
END $$;
DROP VIEW run_cards,run_questions;
DROP TABLE run_receivers,run_decision_events;
ALTER TABLE admin_commands DROP COLUMN taken_at, DROP CONSTRAINT admin_commands_action_check;
ALTER TABLE admin_commands ADD CONSTRAINT admin_commands_action_check CHECK (action IN ('pause','resume','cancel','retry'));
DELETE FROM schema_migrations WHERE version=19;
COMMIT;
