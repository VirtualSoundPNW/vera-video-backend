# Code review — 2026-12-01

Scope: everything tracked at `ae7a636`: `src/`, `migrations/`, `test/`, the workflows,
`wrangler.jsonc`, `package.json` and the docs.

Baseline: `npm run typecheck` is clean and `npm test` passes (151 tests in 7 files).
I could not query production D1 to size the live catalog. Run this to see how much
finding 1 matters:

```bash
npx wrangler d1 execute vera-video --remote \
  --command "SELECT status, COUNT(*) FROM videos GROUP BY status"
```

Findings are ranked by severity. Each one has a location, the failure and a suggested fix.

## Resolution (branch `review-fixes`)

| # | Outcome |
|---|---|
| 1 | **Fixed.** The full catalog is uncapped and reports `hasMore: false`. |
| 2 | **Fixed.** Delta pages extend to the end of their last timestamp's group and report `hasMore`. The cursor stays a plain timestamp, so the current app keeps working unchanged. |
| 3 | **Fixed.** `scoreAndStore` stores a relevant but unplayable video as `removed`. |
| 4 | **Fixed.** An unset or empty key locks the page, and the comparison is constant-time. Tests pin a key in `vitest.config.ts`. |
| 5 | **Fixed, then corrected against production data.** `veraproject` matches inside tokens. The first version treated one-word `blacklodge` as decisive too. Checked against production, that turned out to be mostly the Black Lodge Singers (a powwow drum group): only 4 of 40 matching rejected rows were the venue. So it is now a weak signal that needs Seattle/Eastlake context, and `#BlackLodgeSeattle` stays decisive. The same check showed about 400 active non-venue Black Lodge videos (powwow, Crow handgames, Twin Peaks hashtags). These are now handled by new disambiguations plus 11 channel blocks in migration 0009. 0009 also rescues the 2 stuck venue videos and queues every Black Lodge row for re-scoring. |
| 6 | **Fixed.** A 400 on a resumed page resets the token. 4xx streaks disable a source after 10 failures, tracked in the new `consecutive_failures` column. |
| 7 | **Fixed.** Unknown paths share one `(other)` bucket, and the write runs in `waitUntil`. |
| 8 | **Fixed.** The ETag comes from `catalogVersion`, one index seek. |
| 9 | **Partly.** The response no longer selects unused columns, and the full catalog's rows and version come from one transaction. Precomputing the response needs a new KV or R2 binding, so it is deferred. |
| 10 | **Fixed.** Migration 0007 upserts the 0003/0005 channel policies and disables the search by `(kind, value)`. Migration 0008 adds `Black Lodge Seattle`, the search that existed only in production (id 10), so a fresh database has the same 7 enabled searches. |
| 11 | **Fixed.** Ecosystem changed to `npm`, and `github-actions` added. |
| 12 | **Fixed.** Overrides rekeyed as security floors (`pkg@<x`). The lockfile is unchanged. |
| 13 | **Fixed** for age restriction, US region blocks and dead upload statuses. Upcoming premieres are deliberately still treated as playable, because the player shows a countdown for them, not an error. |
| 14 | **Fixed.** Explicit cron map that throws on unknown values, the job is awaited, and the docs are corrected. |
| 15 | **Fixed.** Cursors already in UTC `Z` form are used verbatim; other forms are converted to UTC. |
| 16 | **Fixed.** |
| 17 | **Fixed.** |
| 18 | **Fixed.** Quota is measured in Pacific days (`src/time.ts`), and the query can use the index. |
| 19 | **Fixed.** Rejected rows excluded, plus an index on `first_seen`. |
| 20 | **Fixed.** Charts are zero-filled across the window. |
| 21 | **Comment corrected.** Whether D1 calls count toward the 50-subrequest limit is still unverified. |
| 22 | **Fixed.** |
| 23 | **Fixed.** |
| 24 | **Timeout added (10 s).** No retry: YouTube bills every request, and a hidden retry would undercount quota. |
| 25 | **YouTube key moved to the `X-Goog-Api-Key` header.** The `/status` key stays in the URL; moving it would break bookmarks, so that is your call. |
| 26 | **Fixed.** |
| 27 | **Not changed.** `/stats` is documented as public and used in the local dev workflow; your call. |
| 28 | **No change needed.** New migrations continue at 0007. |
| 29 | **Not changed.** `test/filter.test.ts` deliberately accepts "live at Vera" with venue context. Any change needs tuning against real data. |
| 30 | **Fixed.** The refresh job prunes history older than 365 days. |
| 31 | **Fixed.** |

---

## High

### 1. Full `/catalog` silently drops everything past 2,000 videos, for good
`src/db.ts:18`, `src/db.ts:283`, `src/index.ts:61-67`

`fullCatalog` returns `LIMIT 2000` (newest by `published_at`). The response does not
say it was cut short (`count` is just `videos.length`), and its `cursor` is
`meta.maxUpdated`, the **global** max. A client that does a full sync gets the newest
2,000 videos. It then sends deltas starting at the newest timestamp, so it never
receives the older ones. This applies once the active catalog is over 2,000 rows, and
the comments in `wrangler.jsonc` already plan for about 5,000.

**Fix:** page the full catalog with a keyset on `(published_at, video_id)` and add a
`next` token or `hasMore` flag. Capture `maxUpdated` before the first page and return it
as the cursor on the last page. Another option is finding 9: precompute the whole
catalog, which removes the need for the limit.

### 2. Delta pages skip rows that share an `updated_at` at the page boundary
`src/db.ts:301-313`, `src/index.ts:67`

A delta's cursor is the last row's `updated_at`, and the next request asks for
`updated_at > cursor`. Many rows share the same timestamp: each crawl writes its whole
batch with one `at`, and migrations 0005/0006 set hundreds of rows to one
`strftime('now')`. If the 2,000-row cut falls inside such a group, the rest of that group
is never sent. Clients also can't tell that a delta was truncated.

**Fix:** use a composite cursor `(updated_at, video_id)` with
`WHERE (updated_at, video_id) > (?, ?) ORDER BY updated_at, video_id`, and add `hasMore`.
Encode the cursor as an opaque string so the app doesn't parse it.

### 3. Discovery never checks playability, so unplayable videos go active and removed ones flap
`src/crawler.ts:111-116`, `src/crawler.ts:56-68`

`isPlayable` is applied only in `runRefresh`. Discovery hydrates through `videos.list`,
which returns `embeddable` and `privacyStatus`, but `scoreAndStore` sets status from the
filter alone. Two effects:

- A newly discovered video with embedding disabled goes `active` and stays visible until
  refresh reaches it, which can take up to about a week.
- A video that refresh marked `removed` is set back to `active` whenever a channel source
  revisits page 1, which happens often. Refresh then removes it again. Each flip bumps
  `updated_at`, so every client downloads the row again each cycle.

**Fix:** in `scoreAndStore`, set `status = 'removed'` when `!isPlayable(video)` (after any
override), so both jobs use the same rule. Add a crawler test: discovery of an
`embeddable: false` video must not produce an `active` row.

### 4. `/status` is open to anyone when `STATUS_PAGE_KEY` is unset or empty
`src/index.ts:91-92`

`key !== c.env.STATUS_PAGE_KEY` evaluates to `undefined !== undefined`, which is false.
So if the secret was never `wrangler secret put` in an environment, a request with no
`?key=` gets the dashboard. `.dev.vars.example` ships `STATUS_PAGE_KEY=""`, so `?key=`
with an empty value also passes locally.

**Fix:** use `const expected = c.env.STATUS_PAGE_KEY; if (!expected || key !== expected) → 404`,
and compare in constant time (`crypto.subtle.timingSafeEqual` on encoded bytes). Add a
test with an empty or unset key.

### 5. The filter scores hashtags that run words together as "no mention" (−10)
`src/filter.ts:40`, `src/filter.ts:94-95`, `src/filter.ts:121`

`normalize` keeps `#TheVeraProject` as one token, `theveraproject`. I checked these
three and none of them match `\bvera\b`, `\bveraproject\b` or `\bblack lodge\b`:

| Input | Normalized |
|---|---|
| `#TheVeraProject` | `theveraproject` |
| `#VeraProjectSeattle` | `veraprojectseattle` |
| `#BlackLodgeSeattle` | `blacklodgeseattle` |

Such a video gets `NO_MENTION_SCORE` and is rejected even though it names the venue.
The existing test only covers `#veraproject`.

**Fix:** add strong positives that match the run-together forms anywhere inside a token
(`/veraproject/`, `/blacklodge/`). Don't drop `\b` on plain `vera`, because that would
match `primavera`/`veracruz`. Add the gate check too. Pin the three cases above in
`test/filter.test.ts`. As CLAUDE.md requires after any change that loosens the filter,
find the stuck `rejected` rows that now match and flip them.

---

## Medium

### 6. An expired or invalid page token wedges a source permanently
`src/crawler.ts:121-127`

On any error, discovery keeps `source.page_token` so that no page is skipped. If the
token itself is the problem (search tokens can expire; YouTube answers 400
`invalidPageToken`), every later visit fails the same way. For a search source that
costs 100 units every `SEARCH_INTERVAL_MINUTES` (about 340 units a day) and finds
nothing. A deleted channel's uploads playlist fails the same way at 1 unit per visit and
fills the error list.

**Fix:** on `YouTubeError` with status 400, reset `page_token` to null. Also track
consecutive failures, for example with a `fail_count` column, and set `enabled = 0` after
N failures. Log that in `crawl_log`.

### 7. Endpoint stats: unbounded path keys, and a database write on every response
`src/index.ts:24-31`, `migrations/0003_endpoint_stats.sql`

The middleware records `c.req.path` as given, so every distinct 404 path a scanner tries
becomes a new `(day, path)` row. That contradicts the table's "a handful of rows" design.
The write is also awaited *before* the response returns, which adds a D1 round trip to
every request, `/catalog` included.

**Fix:** record `c.req.routePath` (Hono's matched pattern), with unmatched requests
counted as a single `(unmatched)` bucket. Run the write inside
`c.executionCtx.waitUntil(...)` so it doesn't delay the response.

### 8. `catalogMeta` reads every active row on every `/catalog` request, 304s included
`src/db.ts:316-321`, `src/index.ts:45`

`COUNT(*)` plus `MAX(updated_at)` over `status='active'` reads every active row through
`idx_videos_status_published`, then looks up each row to get `updated_at`. At about
5,000 active videos, 1,000 requests a day uses the free tier's whole 5M rows-read
budget. The ETag check exists to make a client poll cheap, but this query makes the
check cost as much as the catalog.

**Fix:** base the ETag on `SELECT MAX(updated_at) FROM videos` over all rows. That is one
index seek on `idx_videos_updated_at`. Every user-visible change, including removals and
migrations, already bumps `updated_at`. The only side effect is that newly inserted
rejected rows also invalidate the tag, which is harmless. Drop `count` from the ETag.
`/stats` can keep the full count.

### 9. Full catalog is rebuilt on every request (memory and CPU)
`src/db.ts:279-289`, `src/index.ts:61`

Each full sync selects up to 2,000 rows, each with a description of up to 5 KB. It holds
the D1 result, the mapped objects and the serialized JSON at the same time, which can
reach tens of MB per request, and it runs `JSON.parse` on tags for every row. On the free
plan's 10 ms CPU limit that is likely to fail once the catalog grows. Check CPU time in
Workers observability. The data changes at most hourly.

**Fix:** have the cron build the full-catalog JSON once per change, store it in R2, KV or
the Cache API keyed by ETag, and serve it directly. Also drop the columns that are
selected but never returned (`score, first_seen, last_seen, checked_at`) from
`CATALOG_COLUMNS`.

### 10. Migrations don't reproduce operator tuning on a fresh database, and production has drifted from git
`migrations/0003_promote_high_yield_channels.sql:19-41`,
`migrations/0005_block_unrelated_vera_channels.sql:19-22`

- `UPDATE channels SET policy = …` does nothing on a fresh database, because the
  `channels` rows don't exist until the crawler records them, as `neutral`. Local dev,
  tests and any rebuilt environment therefore run without the `allow` and `block`
  decisions that CLAUDE.md says are "under git".
- `UPDATE sources SET enabled = 0 WHERE id = 4` depends on autoincrement order.
- 0003 refers to "our 5 search sources" (4 Vera, 1 Black Lodge), but the migrations seed
  only 4. One Black Lodge search exists only in production D1. The quota math in
  CLAUDE.md ("7 searches × 420 min = 24 runs/day") depends on it. A fresh install has 6
  enabled searches.

**Fix:** add a migration that upserts the channel policies
(`INSERT … ON CONFLICT(channel_id) DO UPDATE SET policy = excluded.policy`), adds the
missing search source with `INSERT OR IGNORE`, and targets sources by `(kind, value)`
rather than `id`.

### 11. The Dependabot config is invalid, so version updates aren't running
`.github/dependabot.yml:8`

`package-ecosystem: "nodeJS"` is not a valid value; it should be `"npm"`. The recent
Dependabot PR (#26) was a security update, and those don't use this file. Consider also
adding a `github-actions` entry for the workflow actions.

### 12. `package.json` overrides cap the next major with no dependency hold
`package.json:27-30`

`"undici": "^7.30.1"` means `<8`, and `"sharp": "^0.35.5"` means `<0.36`. Under the
global dependency-hold rule, each of these blocks the next major the same way an ignore
does, and there is no `.github/dependency-holds.yml`. If these are security floors, give
them version-range keys instead, so they raise old copies without capping new ones:
`"undici@<7.30.1": "^7.30.1"`, `"sharp@<0.35.5": "^0.35.5"`. If they really are caps, add
holds.

### 13. `isPlayable` misses other cases where the embedded player won't play
`src/youtube.ts:55-57`, `src/youtube.ts:158`

`videos.list` returns these videos normally, but the IFrame player still won't play them:

- **Age-restricted videos.** `contentDetails.contentRating.ytRating === "ytAgeRestricted"`;
  the embedded player refuses these.
- **Region-blocked in the US.** `contentDetails.regionRestriction.blocked` includes `US`,
  or `allowed` exists and excludes it.
- **Not yet processed.** `status.uploadStatus !== "processed"`, which covers failed,
  rejected and still-processing uploads.
- **Upcoming livestreams and premieres.** `snippet.liveBroadcastContent === "upcoming"`;
  nothing plays yet.

All of these fields are in parts the request already asks for, so the extra checks cost
no quota.

### 14. Cron dispatch is fragile, and its failures are hidden
`src/crawler.ts:252-254`, `src/index.ts:119-129`, `DEPLOYMENT.md:103-108`

- `jobForCron` treats any cron string it doesn't recognise as discovery. If someone edits
  the refresh schedule in `wrangler.jsonc` only, refresh quietly becomes a second
  discovery. Map both crons explicitly and throw on anything else.
- The comment at `index.ts:121` says to trigger refresh with `cron=45+3+*+*+*`. That
  string now dispatches **discovery**. `DEPLOYMENT.md` still uses `*/20` and talks about
  "20 minutes".
- `scheduled` hands the job to `ctx.waitUntil(...)` with no `.catch`. A thrown D1 error
  becomes an unhandled rejection, and the cron still reports success. `await` the job
  directly so failures show up as failed cron runs.

---

## Low

15. **`since` is validated with `Date.parse` but compared as a string** (`src/index.ts:55`).
    `2026-12-01T00:00:00-08:00` and `Dec 1 2026` both pass validation and then compare
    wrongly against stored UTC `…Z` strings. Normalize the value with
    `new Date(since).toISOString()` before querying.
16. **A `published_at` change doesn't bump `updated_at`** (`src/db.ts:197-207`). When a
    premiere or stream goes live its publish time changes, but clients keep the old one
    and sort by it. Add `published_at` to the change check.
17. **Refresh's "checked" count is too low** (`src/crawler.ts:226`). `fetched` is
    `videos.length`, which leaves out ids that came back missing, and those were checked
    too. Use `ids.length`.
18. **"Quota today" uses the UTC day** (`src/db.ts:448-453`). YouTube resets quota at
    midnight Pacific, so the tile and the daily chart are offset by 7–8 hours.
    `date(started_at) = date('now')` also can't use the index; use a range comparison.
19. **The "Videos added" chart counts rejected candidates** (`src/db.ts:392-404`). The
    docstring says "added to the catalog", but most new rows are filtered-out
    candidates. Filter to non-rejected rows, or chart both series. `first_seen` has no
    index either, so this scans the whole table.
20. **Sparklines skip days with no data** (`src/charts.ts:33`). A 5-day gap is drawn as
    two adjacent points, so the x-axis is not linear in time. Fill missing days with 0
    over the window.
21. **The subrequest margin is thinner than the comments say** (`src/crawler.ts:27-33`).
    One source makes about 11 calls (start, page, videos, 3 lookups, 2 batches, advance,
    finish, plus a pick). Four sources plus the auto-promote call comes to about 47. If
    D1 calls count toward the 50 limit, there is almost no headroom. Cloudflare's limits
    page lists a separate, higher cap for calls to its own services; if that applies,
    `MAX_SOURCES_PER_RUN` is too conservative. Check which it is and correct the comment.
22. **The same channel can be crawled twice in one run** (`src/crawler.ts:171`). When the
    enabled channel pool has fewer than 3 sources, the least-recently-crawled pick can
    return a source already crawled in this run. Exclude ids already processed.
23. **Discovery keeps calling the API after quota runs out.** After a 403
    `quotaExceeded`, the loop still calls the remaining sources. Break out of the loop
    on that error reason.
24. **YouTube calls have no timeout or retry** (`src/youtube.ts:64`). Add
    `signal: AbortSignal.timeout(10_000)` and retry 5xx responses once.
25. **Secrets travel in URLs.** The YouTube key is a query parameter
    (`src/youtube.ts:62`), and `/status?key=` puts its key in the request URL. With
    `observability.enabled`, both can end up in Workers Logs. Send the YouTube key in the
    `X-Goog-Api-Key` header. For `/status`, consider Cloudflare Access or a header or
    cookie.
26. **`upsertVideos` prepares the same large SQL statement once per row**
    (`src/db.ts:177`). Prepare it once and `.bind()` it per row.
27. **`/stats` is public and returns raw `crawl_log` rows** (`src/index.ts:84-87`),
    including source ids and error strings. Consider gating it like `/status`.
28. **Two migrations share the number `0003`**
    (`0003_endpoint_stats.sql`, `0003_promote_high_yield_channels.sql`). Wrangler sorts
    by filename, so this works. Don't renumber migrations that have already been applied.
29. **The filter can accept a video without the venue name** (`src/filter.ts:121-143`).
    A bare `vera` plus two context terms scores 4, which is at least the threshold of 3.
    For example, "Vera Bella live, Seattle all-ages venue" passes. `seattle` and
    `seattle center` also both count for the same phrase. Consider requiring a name match
    or one venue-specific context term (`live at vera`, `vera stage`, `eastlake`).
30. **`crawl_log` and `endpoint_stats` are never pruned.** `crawl_log` gains about 120
    rows a day. Add a periodic `DELETE` older than, say, 180 days, run from the refresh
    cron.
31. **A failure inside the error handler leaves the crawl_log row unfinished**
    (`src/crawler.ts:126`). If `advanceSource` throws there, `finishCrawl` never runs and
    the row has no `finished_at`. Wrap it in its own try/catch, or move `finishCrawl` into
    a `finally`.

---

## Test gaps worth closing alongside the fixes

- Full catalog with more than `MAX_PAGE` active rows (finding 1).
- A delta whose page boundary falls inside a group sharing one `updated_at` (finding 2).
- Discovery of an `embeddable: false` or `private` video (finding 3).
- `/status` with the key unset or empty (finding 4).
- Hashtags with words run together (finding 5).
- A 400 `invalidPageToken` response resetting the token (finding 6).
- `jobForCron` with an unknown cron string (finding 14).

## Suggested order

1. Findings 4 and 11: one-line fixes.
2. Finding 3: small change, stops client churn.
3. Findings 1 and 2: together, as one pagination change coordinated with the Android app.
4. Findings 5 and 13: filter and playability fixes, then rescue stuck rows.
5. Findings 7, 8, 9 and 6: cost and robustness.
6. The rest as convenient.
