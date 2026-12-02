-- Cut D1 row reads/writes, 2026-12-02 (Cloudflare usage alert).
--
-- Measured with `wrangler d1 insights` before this change. Refresh's
-- stalestVideoIds read ~12K rows per run: ORDER BY `checked_at IS NOT NULL,
-- checked_at` is an expression no index can serve, so every run read and
-- sorted the whole active catalog. That was ~290K-420K of the ~1.1M rows
-- read per day. The queries now use a plain ORDER BY (SQLite sorts NULL first
-- ascending, so the order is unchanged), and these indexes serve them.

-- 1. Refresh queue: only active rows are ever refreshed, so index only those.
--    Partial, so the ~63K rejected rows no longer pay an index write every
--    time their checked_at changes, and building it writes ~5.6K entries, not
--    ~69K. (Building 0007's full index on videos was the ~69K-row write spike
--    behind the alert.)
DROP INDEX IF EXISTS idx_videos_checked_at;
CREATE INDEX IF NOT EXISTS idx_videos_active_checked ON videos (checked_at) WHERE status = 'active';

-- 2. Source rotation: pickSource filters on kind too, so kind belongs in
--    the index, ahead of the ordering column.
DROP INDEX IF EXISTS idx_sources_rotation;
CREATE INDEX IF NOT EXISTS idx_sources_kind_rotation ON sources (enabled, kind, last_crawled_at);
