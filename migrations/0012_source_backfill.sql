-- Head-only crawling once a source's backlog is mined, 2026-12-08.
--
-- Discovery used to walk every source page by page forever: on reaching the
-- end it restarted at page 1 and walked the whole backlog again. New uploads
-- only appear on page 1 (uploads playlists and order=date searches are
-- newest first), so a channel with N pages saw its newest uploads once every
-- N visits. With 256 channel sources each visited about every 3.6 days, a
-- 10-page channel's new videos could wait over a month. The repeat walks
-- re-fetched videos already stored, for almost nothing.
--
-- backfilled_at records when a source first reached its last page. From then
-- on discovery fetches only page 1, so every visit checks for new uploads.
ALTER TABLE sources ADD COLUMN backfilled_at TEXT;

-- A crawled source with no resume token has already walked to its end at
-- least once. Sources mid-walk (103 channels and 6 searches in production
-- today) finish their current walk first.
UPDATE sources
   SET backfilled_at = last_crawled_at
 WHERE page_token IS NULL
   AND last_crawled_at IS NOT NULL;

-- Repeat walks were also the only way a removed video ever came back (say its
-- owner re-enabled embedding). Refresh now re-checks a few removed videos in
-- the videos.list call it already makes, stalest first; this partial index
-- serves that, and holds only the removed rows (192 today).
CREATE INDEX IF NOT EXISTS idx_videos_removed_checked ON videos (checked_at) WHERE status = 'removed';
