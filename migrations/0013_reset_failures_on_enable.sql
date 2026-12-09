-- Re-enabling a source starts its failure streak over, 2026-12-09.
--
-- Discovery disables a source after MAX_SOURCE_FAILURES (10) consecutive
-- client errors (src/db.ts). Re-enabling it by hand (a migration, or
-- `wrangler d1 execute`) left consecutive_failures at 10, so its very next
-- failure disabled it again, and without the warning, which only fires on
-- the failure that crosses the threshold. Doing it in SQL means no operator
-- step to forget, however the source is re-enabled.
--
-- Fires only on a disabled -> enabled change, so the crawler's own writes
-- never trigger it: recordSourceFailure only ever disables.
CREATE TRIGGER IF NOT EXISTS sources_reset_failures_on_enable
AFTER UPDATE OF enabled ON sources
WHEN OLD.enabled = 0 AND NEW.enabled = 1
BEGIN
  UPDATE sources SET consecutive_failures = 0 WHERE id = NEW.id;
END;
