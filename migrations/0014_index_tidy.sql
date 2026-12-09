-- Drop indexes nothing reads, and narrow one, 2026-12-09.
--
-- Every index on a table costs a written row per insert, and D1 bills rows
-- written (100K/day on the free plan). Most inserts into videos are
-- candidates the filter rejects on sight, which no query here reads back.

-- 1. Superseded by idx_videos_delta (0011): every updated_at query (deltas,
--    the catalog version) now names that index, so this one was written on
--    every insert and every content change, and never read.
DROP INDEX IF EXISTS idx_videos_updated_at;

-- 2. Nothing filters channels by policy in a way an index can serve
--    (auto-promotion tests `policy != 'block'` on rows already found by
--    primary key). It was only written, once per new channel.
DROP INDEX IF EXISTS idx_channels_policy;

-- 3. The (day, path) primary key already serves every `day >= ?` range on
--    endpoint_stats; a separate index on day alone was a duplicate.
DROP INDEX IF EXISTS idx_endpoint_stats_day;

-- 4. idx_videos_first_seen (0007) only serves the status page's "videos
--    added" chart, which leaves rejected rows out. Partial, it holds the
--    ~5.8K non-rejected rows instead of all ~70K, and a rejected insert no
--    longer writes an entry. Building it writes ~5.8K rows once (a one-day
--    bump; see the index notes in CLAUDE.md). The query names it with
--    INDEXED BY, and repeats its condition, which SQLite requires.
DROP INDEX IF EXISTS idx_videos_first_seen;
CREATE INDEX IF NOT EXISTS idx_videos_added ON videos (first_seen) WHERE status != 'rejected';
