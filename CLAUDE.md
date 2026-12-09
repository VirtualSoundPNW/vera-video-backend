# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

**vera-video-backend** — a Cloudflare Worker that crawls the YouTube Data API on
a cron, builds a filtered catalog of videos related to The Vera Project (the
Seattle all-ages venue), and serves it as a small read-only JSON API.

The consumer is the **Vera-Video** Android app, in a separate repo
(`../vera-video` / `VirtualSoundPNW/vera-video`). The app never calls YouTube
directly: it syncs `GET /catalog` into a local Room database and searches that.
Doing the crawl here keeps the API key server-side and spends one quota budget
instead of one per device.

See [README.md](README.md) for setup, the API shape, and how the crawler works.

## Commands

```bash
npm run dev                # local worker on :8787
npm test                   # vitest, running in the real Workers runtime
npm run typecheck          # regenerates worker types, then tsc
npm run db:migrate:local   # apply D1 schema locally
npm run deploy
```

Trigger the cron jobs by hand against `wrangler dev` — note the path is
`/cdn-cgi/handler/scheduled`, **not** `/__scheduled` (which older docs and the
Cloudflare skill still show; it falls through to the Hono router and 404s):

```bash
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=0+*+*+*+*"     # discovery
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=45+*+*+*+*"    # refresh
curl "http://localhost:8787/stats?key=$STATUS_PAGE_KEY"                   # inspect result (key from .dev.vars)
```

## Layout

| Path | What |
|---|---|
| `src/index.ts` | Hono routes + cron dispatch (`jobForCron`) |
| `src/crawler.ts` | The two scheduled jobs |
| `src/youtube.ts` | YouTube Data API client, `QUOTA_COST` |
| `src/filter.ts` | Relevance scoring |
| `src/db.ts` | All D1 access |
| `src/env.ts` | Var parsing (`Env` itself is ambient — see below) |
| `src/charts.ts` | Dependency-free inline SVG chart helpers |
| `src/status.ts` | Data gathering + HTML for `GET /status` |
| `src/snapshot.ts` | Full-catalog responses prebuilt into KV by the crons |
| `src/time.ts` | Pacific-time helpers: YouTube's quota day starts at midnight Pacific |
| `migrations/` | D1 schema |

## Design decisions worth knowing before changing things

- **Each cron run is deliberately bounded**, just not to a single source
  anymore. Discovery loops sources until it spends `DISCOVERY_QUOTA_TARGET`
  or hits `MAX_SOURCES_PER_RUN` in `crawler.ts` (currently 4) — the latter is
  the real safety bound: it protects the Workers free tier's **10 ms CPU, 50
  subrequests/invocation** ceiling independent of the quota target, since one
  source with results costs ~10 subrequests. Refresh stays bounded to one
  50-video batch. Raising `MAX_SOURCES_PER_RUN` needs the subrequest math
  re-checked, not just a bigger number.
- **Search and channel sources are budgeted separately.** Search sources run
  on a per-source cadence (`SEARCH_INTERVAL_MINUTES`) with first claim on a
  run when due; all other runs fill with least-recently-crawled
  `channel_uploads` sources. Don't fold them back into one LRU rotation: the
  channel pool grows via auto-promotion, and in a shared rotation hundreds of
  cheap channel sources would starve the searches — the only mechanism that
  discovers *new* channels — down to ~1 crawl/day.
- **Channels are auto-promoted to sources, not to trust.** After each search
  crawl, `autoPromoteChannels` looks at the channels that search returned
  (only those can newly cross the threshold; scanning every channel read
  ~12K rows per run) and adds any with
  `AUTO_PROMOTE_MIN_ACTIVE` filter-accepted videos as a `channel_uploads`
  source (label suffixed `(auto)`), leaving `channels.policy` at `neutral` so
  its uploads are still scored. Setting `policy='allow'` (skip scoring) stays
  a manual operator decision. Auto-added source rows are runtime data —
  reproducible by re-crawling — so they don't need a migration, unlike
  operator tuning.
- **Quota is billed per request, not per success.** `crawler.ts` adds
  `QUOTA_COST.*` *before* awaiting, so a failed call still shows up in
  `crawl_log`. Moving that after the await understates real burn.
- **Discovery always hydrates via `videos.list`.** `search.list` returns ids
  only and its snippets lack tags/full descriptions/duration; one extra quota
  unit buys the filter much better input.
- **Prefer `playlistItems.list` over `search.list`** wherever a channel is known:
  1 unit/page vs 100.
- **`updated_at` is the delta-sync cursor**, and `upsertVideos` only advances it
  when user-visible content actually changed. Bumping it on every crawl would
  make every client re-download the whole catalog after each run.
- **D1 bills rows, not queries: watch rows read and written.** The free plan
  allows 5M rows read and 100K rows written per day. Every index entry an
  insert or update touches counts as a written row. So:
  - Discovery's `upsertVideos` doesn't write a row whose content, status and
    score are unchanged, which is most of what it fetches. Refresh passes
    `markChecked: true` because it must always advance `checked_at`.
    `last_seen` therefore only moves when discovery changes the row.
  - Hot-path ordering must be index-served. SQLite sorts NULL first in
    ascending order, so write `ORDER BY col ASC`, never `ORDER BY col IS NOT
    NULL, col`: no index can serve that expression. Index only the rows a
    query reads (the partial `idx_videos_active_checked`).
  - Building a full index on `videos` (~70K rows, mostly `rejected`) writes
    one row per entry. 0007's `first_seen` index alone caused the Dec 2026
    usage alert. Prefer partial indexes, and expect a one-day spike when
    adding any index on `videos`.
  - Check `npx wrangler d1 insights vera-video --sort-by reads` (or
    `writes`) after any query change.
  - `test/query-plans.test.ts` runs `EXPLAIN QUERY PLAN` on every hot-path
    query the real `db.ts` functions send, and fails on a full scan, a
    MULTI-INDEX OR, or a sort an index should have done. Add a case there
    for any new query that runs per request or per cron run.
  - Pagination is already keyset (an `updated_at` cursor, see `catalogSince`).
    Don't introduce `OFFSET`: it reads every skipped row.
- **Videos are never hard-deleted**; a vanished video becomes `status='removed'`
  so clients can prune. `rejected` rows are kept too, for filter tuning.
- **"Vanished" includes unplayable, not just absent.** `videos.list` keeps
  returning full metadata for a video whose owner made it private or disabled
  embedding (or that is age-restricted or US-region-blocked) — it hasn't
  disappeared from the API, but it's still unplayable in the app's embedded
  IFrame player. `runRefresh` treats both cases (missing entirely, or returned
  but failing `isPlayable` in `src/youtube.ts`) as removed. Discovery applies
  `isPlayable` too (in `scoreAndStore`): a relevant but unplayable video is
  stored `removed`, never `active`. Without that, every channel re-crawl
  revived videos refresh had removed, and each flip made every client
  download them again. Unplayability is common for ended livestreams, which
  is why "video unavailable" reports skew toward `[LIVE]`-titled videos — but
  the title itself is not the signal to check.
- **`refresh` now runs hourly** (`45 * * * *`, offset from discovery's `:00`)
  instead of nightly, specifically so this playability check reaches the
  whole active catalog roughly weekly instead of over months — at
  `REFRESH_BATCH_SIZE=30` that's 24 × 30 = 720 checks/day for +24 quota
  units/day. Raising the batch size or adding a separate cron for this needs
  the same daily-checks-vs-catalog-size math re-done.
- **Sources are walked once, then crawled head-only.** A source pages through
  its backlog until `nextPageToken` runs out, which stamps
  `sources.backfilled_at`; after that, discovery fetches page 1 only. The old
  behavior restarted the walk forever, so a channel with N pages saw its new
  uploads only every N visits (weeks, at ~250 channels) and re-fetched old
  videos for nothing. Clearing `backfilled_at` (and `page_token`) makes a
  source walk its backlog again, e.g. after a filter change that should
  re-score old uploads.
- **Removed videos are re-checked too, a few per refresh run**
  (`REMOVED_RECHECKS_PER_RUN`, in the same `videos.list` call, so no extra
  quota). Re-walking old pages used to be the only way a removed video came
  back; head-only crawling ended that. Still-unplayable ones only move
  `checked_at` (no `updated_at` bump, so clients download nothing); one
  that plays again goes through the filter like any refreshed video.
- **`refresh` only re-scores `status='active'` rows**, plus the few removed
  ones above (`stalestVideoIds` filters on active). A filter change that should *rescue* previously-rejected
  videos won't reach them on its own — check for stuck `rejected` rows
  matching the new rule and flip them by hand (or via `overrides`) after any
  change that loosens the filter.
- **A broken source must not wedge the rotation** — discovery advances
  `last_crawled_at` even on failure, and normally preserves `page_token` so no
  page is skipped. Two exceptions. A 400 on a resumed page means the token
  itself expired, so the source restarts from page 1 rather than retrying a
  dead token forever. And `sources.consecutive_failures` counts client errors
  (4xx other than quota, or a non-UC channel id): at `MAX_SOURCE_FAILURES`
  (10) in `db.ts` the source is disabled. Re-enabling it (in a migration)
  is just `UPDATE sources SET enabled = 1 …`: a trigger (0013) resets the
  streak on any disabled-to-enabled change. Quota exhaustion, 5xx and timeouts
  don't count. A `quotaExceeded` response also ends the discovery run early.
- **The delta cursor is a plain `updated_at` string, used verbatim.** Many rows
  share one timestamp (a crawl writes its batch with one `at`; data
  migrations stamp hundreds at once), so `catalogSince` never ends a page
  inside such a group, and it reports `hasMore`. The full catalog is
  deliberately uncapped: the app treats a full response as the complete
  catalog and marks anything missing from it as removed. The ETag comes from
  `catalogVersion` (MAX `updated_at` over delta-visible rows, one index
  seek), not a count. Every client-visible change bumps some row's
  `updated_at`; first-sight rejects don't, so they leave the ETag alone.
- **A full `GET /catalog` streams a snapshot from KV**, keyed by catalog
  version (`src/snapshot.ts`). Building it from D1 is ~5.6K rows read and
  ~45 ms of CPU for ~3 MB of JSON (measured with `wrangler tail`), so the
  cron jobs build it once per version, right after they run, and requests
  pass the stored bytes through. A request only gets the snapshot for the
  *live* version; without one (e.g. just after a data migration, until the
  next cron run) it builds from D1 as before. Requests never write to KV:
  the free plan allows 1,000 writes/day, and a request path that wrote
  could be driven to use them up. Change the response shape in
  `buildFullCatalogBody`, which both paths share.
- **Deltas read through the partial index `idx_videos_delta`** (migration
  0011), whose WHERE clause is `DELTA_ROWS` in `db.ts`, verbatim. SQLite
  only uses a partial index when the query repeats its condition, so change
  both together (a new migration recreating the index). The queries name it
  with `INDEXED BY`, so drift fails loudly in tests instead of silently going
  back to reading all ~70K rows per delta, which is what the OR across
  statuses did without it.
- **The Vera Project's channel ID is deliberately not hardcoded.** Inventing a
  plausible `UC...` would silently crawl the wrong channel. The crawler records
  every channel it meets as `neutral` for an operator to promote (see README).
  Promotions and other `sources`/`channels` tuning belong in a new migration
  file, not a raw `wrangler d1 execute` write. That keeps operator tuning
  under git, not just live in D1. Set a channel's policy with an *upsert*
  (`INSERT … ON CONFLICT (channel_id) DO UPDATE … WHERE channels.policy =
  'neutral'`), as `migrations/0007_review_fixes.sql` does, not a bare
  `UPDATE`. On a fresh database the channel row doesn't exist yet, so an
  `UPDATE` (as in 0003/0005) silently does nothing. Target sources by
  `(kind, value)`, never by autoincrement `id`.
- **`GET /status` and `GET /stats` are gated by `?key=` against
  `STATUS_PAGE_KEY`, not public.** Both read thousands of D1 rows per request
  and share the free plan's daily read allowance with the crawler and the
  app, so a public one is a cheap way to take the service down for a day.
  A wrong/missing key gets the same JSON 404 as an unknown path, so a scanner
  can't tell the routes exist. An unset or empty `STATUS_PAGE_KEY` locks the page rather than
  opening it; tests pin the key in `vitest.config.ts`, because CI's
  `.dev.vars` is the empty example. The comparison is constant-time. Because
  the secret rides in the URL, the response always sets
  `Cache-Control: private, no-store` — don't let that regress or the key can
  leak into a shared/edge cache.

### The filter is the part that needs tuning

The Vera Project operates two venues, both accepted by the filter: the venue
itself, and **Black Lodge** (Eastlake Ave, Seattle — reopened by Vera in 2021).
Both names are overloaded. "Vera" collides with Vera Rubin Observatory, Vera
Wang, aloe vera, the ITV series, and a radio-astronomy program *also* called
"the VERA project". "Black Lodge" collides with Twin Peaks, the **Black Lodge
Singers** (a Blackfeet powwow drum group), the Black Lodge district's teams in
Crow Nation handgame tournaments, and Anthrax's song of that name. One-word
"BlackLodge" is mostly the drum group, so it only counts as a weak signal that
needs Seattle/Eastlake context. Real venue uploads are often titled just
"Band @ Black Lodge 7.12.26", so the spaced name stays decisive and the other
senses are handled with disambiguations and, where a channel posts nothing
but bare titles, channel blocks (`migrations/0009`). Watch for this with
**auto-promotion**: a channel whose off-topic videos pass on a name match gets
promoted to a source and its whole upload history gets mined, so one filter
gap turns into hundreds of rows. `src/filter.ts` scores candidates;
precedence is **override → channel policy → keyword score**. The weights are
a starting point, not truth — `crawl_log` and `GET /stats?key=` exist to tune them
against real results. `test/filter.test.ts` pins the specific disambiguations
for both venues; keep adding cases there rather than tweaking weights blind.
Before changing a rule, run the active catalog through the old and new
filter offline and diff the decisions. That is how the Black Lodge problem
was sized: 402 of 6,147 active videos, none of them Vera-side.

## Toolchain gotchas

- **`Env` is ambient and gitignored.** `wrangler types` generates
  `worker-configuration.d.ts` from the bindings in `wrangler.jsonc` *plus* the
  keys in `.dev.vars`; it supersedes `@cloudflare/workers-types` (do not
  reinstall that). Don't hand-write an `Env` interface — run `npm run cf-typegen`.
  `npm run typecheck` regenerates it first, which is why CI copies
  `.dev.vars.example` into place.
- **vitest-pool-workers v0.18 changed API.** It is the `cloudflareTest()` *Vite
  plugin* from the package root — `defineWorkersConfig` and the
  `/config` subpath no longer exist. Types come from
  `@cloudflare/vitest-pool-workers/types`. There is no `fetchMock` in this
  version; `test/crawler.test.ts` stubs global `fetch` with `vi.stubGlobal`.
- **D1/SQLite has no booleans or dates.** Booleans are INTEGER 0/1; timestamps
  are TEXT in ISO 8601 UTC (which sorts lexicographically).
- **Always use prepared statements with `bind()`** — never interpolate values
  into SQL. Chunk `IN (...)` lists; D1 batches cap at 1,000 statements on free.

## Hard constraints

- **Never commit secrets.** `YOUTUBE_API_KEY` and `STATUS_PAGE_KEY` live in
  `.dev.vars` (gitignored) locally and `wrangler secret put` in production.
  `.dev.vars.example` is the only one that gets committed.
- **Watch the quota.** Default is 10,000 units/day. Spend is governed almost
  entirely by search cadence: `enabled searches × (1440 /
  SEARCH_INTERVAL_MINUTES) × ~101` units, capped at 24 search runs/day (one
  search per cron invocation, enforced in `runDiscovery`). The defaults (7
  searches, 420 min, `DISCOVERY_QUOTA_TARGET=110`) sit exactly at that cap:
  every hourly run does one search plus ~3 cheap channel fills, ~24 × 107
  ≈ 2,570/day (~26% of the cap). The cron was cut from every 20 minutes to
  hourly — new videos are rare enough that 3x less frequent checking is
  plenty, and `SEARCH_INTERVAL_MINUTES` was tripled alongside it (140 → 420)
  to stay matched to the new invocation cap. Check `GET /status` for the
  real number. Enabling more search sources no longer raises spend past the
  24-run ceiling — it spreads the same budget across more queries; adding
  channel sources is nearly free quota-wise but stretches how often each
  channel gets re-checked (~72 channel visits/day across the whole pool).
  Any change to those knobs, `MAX_SOURCES_PER_RUN`, or the cron cadence
  needs re-checking against the 10,000 cap. Refresh's hourly cron adds a flat
  +24 units/day on top of that (1 unit/run regardless of `REFRESH_BATCH_SIZE`,
  since a `videos.list` call is billed per call, not per id) — negligible, but
  count it if you also raise discovery's spend closer to the cap.
- **YouTube ToS**: this service only reads metadata via the official API. Video
  playback is the app's problem and must stay in the embedded IFrame player — do
  not add stream extraction or downloading here.
