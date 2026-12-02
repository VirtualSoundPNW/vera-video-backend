-- Schema and data fixes from REVIEW.md, 2026-12-01.

-- 1. Failure streak per source (REVIEW.md #6). A source that keeps failing
--    with a client error (a deleted channel's uploads playlist 404s, a bad
--    query) is disabled after db.MAX_SOURCE_FAILURES consecutive failures
--    instead of retrying forever. Any success resets the streak.
ALTER TABLE sources ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;

-- 2. The /status "videos added" chart filters on first_seen; without an index
--    that was a full scan of every row, the ~60K rejected candidates included
--    (REVIEW.md #19).
CREATE INDEX IF NOT EXISTS idx_videos_first_seen ON videos (first_seen);

-- 3. Make the channel policies from 0003 and 0005 hold on a fresh database
--    too (REVIEW.md #10). Those migrations UPDATE channel rows, but on a
--    fresh database the rows don't exist yet (the crawler only records a
--    channel when it meets one, as 'neutral'), so local dev, tests and any
--    rebuilt environment ran without them. Upserting creates the rows. The
--    conflict branch only raises a still-'neutral' channel, so it can never
--    undo a later deliberate change. On production, where 0003/0005 already
--    applied, it changes nothing.
INSERT INTO channels (channel_id, title, policy, notes, first_seen) VALUES
  ('UC7xj2aDfZqd4ByUpUo-PkyA', 'Klaydawg Barks',          'allow', 'High-yield channel (0003)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCrw67tL_c-Htu9UiAcflX-Q', 'chris williams',          'allow', 'High-yield channel (0003)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCOxC7unCQqO_oecUSyoOb8Q', 'snorkboy89',              'allow', 'High-yield channel (0003)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCFofKGo6IEJd9T0DR6kKNag', 'Kissing the War Goodbye', 'allow', 'High-yield channel (0003)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCAWGT36Z-6k-c2cNIsKTZrQ', 'bentley rogers',          'allow', 'High-yield channel (0003)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UC96Be1h9DJSDNiqK89HOYfA', 'Campfire Island',         'allow', 'High-yield channel (0003)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCI9iKjGm3SFGx6gYUonyUug', 'TheGoldenNeedle',         'allow', 'High-yield channel (0003)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCenM4X5osBNJOwz3SWVSJNw', 'The Vera Project',        'block', 'Unrelated channel sharing the venue name (0005)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UC7RX9faQZDX0ZjDzG4Y6KHg', 'VERA Project',            'block', 'Unrelated channel sharing the venue name (0005)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT (channel_id) DO UPDATE SET
  policy = excluded.policy,
  notes  = COALESCE(channels.notes, excluded.notes)
WHERE channels.policy = 'neutral';

-- 4. 0003 disabled the "all ages show" search by autoincrement id (4), which
--    only names the right row if the seed inserts ran in exactly that order.
--    Re-state it by (kind, value). On production this matches the row 0003
--    already disabled, so nothing changes.
UPDATE sources SET enabled = 0 WHERE kind = 'search' AND value = 'Vera Project all ages show';
