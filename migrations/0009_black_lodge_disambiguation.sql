-- Operator tuning, 2026-12-01: "Black Lodge" false positives.
--
-- Checked against production while preparing the REVIEW.md #5 rescue: the
-- bare phrase "black lodge" was enough to pass the filter, and on YouTube it
-- mostly means something else:
--   * the Black Lodge Singers, a Blackfeet powwow drum group (~330 active
--     videos of powwow content)
--   * the Black Lodge district's teams in Crow Nation handgame tournaments
--   * Twin Peaks fan content tagged #twinpeaks / #davidlynch
-- Each of those channels then crossed AUTO_PROMOTE_MIN_ACTIVE, became a
-- channel_uploads source, and had its whole upload history mined, which grew
-- the problem further. src/filter.ts now has disambiguations for all of these
-- (402 of 6,147 active videos no longer pass, none of them Vera-side), but
-- the handgame and song videos from these channels are often titled just
-- "Black Lodge vs Big Horn 3" or "Black Lodge - Dance for Me", with nothing
-- else to match on. So the channels themselves are blocked.
--
-- Each channel below had 6-169 active "Black Lodge" videos and not one
-- mentioning Seattle, Eastlake or Vera (washdaylow's only match is a UW
-- powwow).

-- 1. Block the channels, so their uploads are rejected without scoring.
--    Upsert rather than UPDATE (see 0007), and only raise a still-'neutral'
--    channel, never override a deliberate decision.
INSERT INTO channels (channel_id, title, policy, notes, first_seen) VALUES
  ('UCJJK3popICxH4v-wiN-bsXw', 'Garey White Hip Sr',          'block', 'Crow handgames, not the venue (0009)',       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCZoT1VGN8Fw9SD_RHHe3W9g', 'Black Lodge Singers - Topic', 'block', 'Powwow drum group, not the venue (0009)',    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCJ8PAzZ96Gs4dMyQqQV7IHA', 'Amigo Kandu',                 'block', 'Powwow recordings, not the venue (0009)',    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCQuw9MmHC-X3OTwLafwCXlg', 'Ree Oh',                      'block', 'Black Lodge Singers songs, not the venue (0009)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UC5VzmyOqeNBukTN55-cdPyw', 'proudnish',                   'block', 'Black Lodge Singers songs, not the venue (0009)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCXKQyKoZcP1W984Cel86VEQ', 'HeapPlentyFunny',             'block', 'Black Lodge Singers songs, not the venue (0009)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCqQOLoM5BRgGhKeqMwRyOzQ', 'MDenny',                      'block', 'Powwow recordings, not the venue (0009)',    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCVfCSlTtR-4gJFm0uGfTmKw', 'r centeno',                   'block', 'Round dance recordings, not the venue (0009)', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UC_0xKh7s3oyPUCEfDqLbrlA', 'Scott Scout',                 'block', 'Powwow recordings, not the venue (0009)',    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCumtUIlOUZofJjEJ6M6E0ew', 'Misko-Makwa',                 'block', 'Powwow recordings, not the venue (0009)',    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('UCdh0WR0887m0GKeSFIkZQSQ', 'washdaylow',                  'block', 'Powwow recordings, not the venue (0009)',    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT (channel_id) DO UPDATE SET
  policy = excluded.policy,
  notes  = COALESCE(channels.notes, excluded.notes)
WHERE channels.policy = 'neutral';

-- 2. Stop mining their uploads. All 11 were auto-promoted channel_uploads
--    sources; autoPromoteChannels never re-adds a blocked channel.
UPDATE sources
   SET enabled = 0
 WHERE kind = 'channel_uploads'
   AND value IN (SELECT channel_id FROM channels
                  WHERE policy = 'block' AND notes LIKE '%(0009)');

-- 3. Take their videos out of installed apps now, rather than waiting up to
--    ~9 days for refresh to reach them. A rejected row whose updated_at moved
--    past first_seen is sent in deltas (see catalogSince), and the app hides
--    anything not 'active'.
UPDATE videos
   SET status     = 'rejected',
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE status = 'active'
   AND channel_id IN (SELECT channel_id FROM channels
                       WHERE policy = 'block' AND notes LIKE '%(0009)');

-- 4. Every other active row mentioning Black Lodge goes to the front of the
--    refresh queue (NULL checked_at sorts first), so the new filter re-scores
--    it within days instead of a ~9-day cycle. The filter makes the call:
--    real venue shows stay, the rest are rejected and reach clients the same
--    way as step 3.
UPDATE videos
   SET checked_at = NULL
 WHERE status = 'active'
   AND lower(title || ' ' || description || ' ' || tags || ' ' || channel_title) LIKE '%black%lodge%';

-- 5. Rescue the two real venue videos the old filter rejected: one-word
--    "BlackLodge" plus Seattle, which the new filter accepts (REVIEW.md #5).
--    NULL checked_at puts them first in the refresh queue, so playability is
--    re-checked right away too.
UPDATE videos
   SET status     = 'active',
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       checked_at = NULL
 WHERE status = 'rejected'
   AND video_id IN ('doAMPsId2Gk', 'agPDnXsf02E');
