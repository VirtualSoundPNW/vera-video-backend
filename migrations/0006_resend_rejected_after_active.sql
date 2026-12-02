-- Re-send videos that were rejected after being active, 2026-11-22.
--
-- Until this change, GET /catalog?since= sent only 'active' and 'removed'
-- rows, so a video that was active and was later rejected (a filter change,
-- a channel block, an exclude override) never reached clients that had
-- already synced it: it stayed visible in installed apps until a full
-- re-sync. catalogSince now also sends 'rejected' rows whose updated_at moved
-- after first discovery, but only going forward from each client's cursor.
--
-- Bump those rows (348 on 2026-11-22) so the next delta carries them. Some
-- were never active (rejected, then their metadata changed); clients store
-- those as hidden rows, which is harmless.
UPDATE videos
   SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE status = 'rejected'
   AND updated_at > first_seen;
