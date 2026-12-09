-- Serve delta sync from an index that holds only delta-visible rows, 2026-12-08.
--
-- `wrangler d1 insights` showed every GET /catalog?since= reading ~70K rows
-- (the whole table) at ~650 ms. The delta filter is an OR across statuses,
-- so SQLite answered it with a MULTI-INDEX OR over idx_videos_status_published:
-- it read every active, removed *and rejected* row, then filtered on
-- updated_at and sorted, however recent the cursor was. At that cost ~70
-- syncs a day would have used up the free plan's 5M daily row reads.
--
-- This index holds exactly the rows a delta can return (the same expression
-- as DELTA_ROWS in src/db.ts, which must stay identical for SQLite to use
-- the index), ordered the way deltas page. A delta now reads only the rows
-- changed after its cursor, and the catalog version (the ETag) is one seek.
-- Rows rejected on first sight -- ~63K of ~70K, and most new inserts --
-- never enter it, so they cost no index writes and no longer bust the ETag.
--
-- Building it writes one entry per delta-visible row (~6-7K, a one-day bump
-- well inside the 100K/day write allowance).
CREATE INDEX IF NOT EXISTS idx_videos_delta ON videos (updated_at, video_id)
  WHERE status IN ('active', 'removed') OR (status = 'rejected' AND updated_at > first_seen);
