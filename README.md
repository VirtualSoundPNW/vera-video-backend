# vera-video-backend

Back end for the [Vera-Video](https://github.com/VirtualSoundPNW/vera-video) Android app.

It uses the YouTube Data API to build and periodically refresh a catalog of
videos related to **The Vera Project**, filters out the many unrelated things
named "Vera", and serves the result as a small JSON API.

```
YouTube Data API ──cron──▶ this Worker ──▶ D1 ──▶ GET /catalog ──▶ Android app
```

The app never calls YouTube directly. Doing the crawl here keeps the API key
server-side, spends one quota budget instead of one per device, and lets the app
search instantly against a local copy of the catalog.

## Stack

TypeScript on **Cloudflare Workers**, with **D1** (SQLite) for the catalog,
**KV** for prebuilt full-catalog responses, and **Cron Triggers** for
scheduling. The workload is a periodic job plus a
read-only endpoint, so there is no server to run and it fits in the free tier.
Routing uses **Hono**; tests run in the real Workers runtime via
`@cloudflare/vitest-pool-workers`.

## API

| Endpoint | Purpose |
|---|---|
| `GET /catalog` | Full catalog: every active video, newest first. Never truncated: clients treat it as the complete catalog. |
| `GET /catalog?since=<iso8601>` | Delta: only rows changed since the cursor, including removals so clients can prune. A video that was active and later rejected (filter change, channel block) comes back with `status: "rejected"`; clients hide anything that isn't `active`. Paged at about 2,000 rows; `hasMore: true` means sync again with the returned cursor. A page is never cut inside a group of rows sharing one `updatedAt`, so it can run slightly over. |
| `GET /stats?key=<STATUS_PAGE_KEY>` | Catalog size and recent crawl history, as JSON. Gated like `/status`, because it reads thousands of D1 rows per request. |
| `GET /status?key=<STATUS_PAGE_KEY>&days=<7\|30\|90>` | Human-readable dashboard: videos over time, catalog availability (a pie of active vs. refresh-removed), refresh's daily checked/marked-unavailable counts, quota burn, crawl errors, endpoint traffic — each chart has axis scales and gridlines, and `days` (default 30) picks the window. Gated by a secret key; wrong/missing key 404s. |
| `GET /health` | Liveness. |

Responses carry an `ETag`; send it back as `If-None-Match` to get a `304`.
The ETag comes from the newest `updated_at` among rows a client can receive
(one index seek), so checking it costs almost nothing, and candidates the
filter rejects on sight don't change it. Each response includes a `cursor`: pass it
back as `since`, verbatim, on the next sync.

```jsonc
{
  "generatedAt": "2026-07-16T19:52:57.290Z",
  "cursor": "2026-07-16T03:45:00.000Z",
  "delta": false,
  "hasMore": false,
  "count": 2,
  "videos": [
    {
      "videoId": "…", "title": "…", "description": "…",
      "channelId": "…", "channelTitle": "…",
      "publishedAt": "2026-05-01T00:00:00Z",
      "durationSeconds": 222, "thumbnailUrl": "…", "tags": ["…"],
      "status": "active", "updatedAt": "2026-07-16T03:45:00.000Z"
    }
  ]
}
```

## How the crawler works

Two cron schedules, dispatched by `controller.cron` in `src/index.ts`:

- **Discovery** (`0 * * * *`, hourly — cut from every 20 minutes since new
  videos are rare enough that 3x less frequent checking is plenty) — budgets
  the two source kinds separately, then crawls until it spends
  `DISCOVERY_QUOTA_TARGET` (default 110 units) or hits the
  `MAX_SOURCES_PER_RUN` safety cap (4). Each **search** source runs on a
  fixed cadence (`SEARCH_INTERVAL_MINUTES`, default 420): when the stalest
  search source is due it gets the run's first slot, and the rest of the run
  is filled with least-recently-crawled **channel** sources — the 110-unit
  target deliberately fits one search (~101) plus three channel fills (~107
  total). Search costs 100 quota units per page; results are then hydrated
  with a `videos.list` call (1 unit) because search snippets carry no tags,
  truncated descriptions and no duration — one extra unit buys much better
  filtering input. Channel sources cost 1 unit/page via `playlistItems.list`
  instead (~2 units per visit including hydration).

  After each search crawl, any channel that has accumulated
  `AUTO_PROMOTE_MIN_ACTIVE` (default 2) filter-accepted videos is
  **auto-promoted** into a `channel_uploads` source, so its whole backlog
  gets mined at 1 unit/page instead of waiting to resurface in 100-unit
  searches. Its `channels.policy` stays `neutral` — the filter still judges
  every upload; only manual `allow` promotion skips scoring. Every source
  (search or channel) walks its backlog page by page once; when it reaches
  the last page it is marked backfilled (`sources.backfilled_at`), and from
  then on each visit fetches page 1 only, which is where new uploads appear
  (uploads playlists and `order=date` searches list the newest first). With
  ~250 channel sources and ~3 channel fills on each of the 24 daily runs (~72
  visits/day), every backfilled channel is checked for new uploads roughly
  every three to four days.
- **Refresh** (`45 * * * *`, hourly) — re-checks the `REFRESH_BATCH_SIZE`
  (default 30) stalest active videos, plus the 10 stalest `removed` ones (so
  a video whose owner re-enables embedding comes back), in one `videos.list`
  call (1 unit):
  updates metadata, re-applies the filter so rule changes reach existing rows,
  and marks a video `removed` if it's either gone (absent from the response —
  deleted or fully private) or still returned but unplayable in the app's
  embedded IFrame player: private, embedding disabled, age-restricted,
  region-blocked in the US, or an upload that failed or was deleted/rejected
  (see `isPlayable` in `src/youtube.ts`). Discovery applies the same check,
  so a newly found unplayable video is stored `removed` rather than `active`,
  and a re-crawl never revives one refresh already removed. That
  second case is why "video unavailable" reports skew toward `[LIVE]`-titled
  videos: a livestream can end and flip private, or have embedding disabled,
  while videos.list keeps returning its metadata as if nothing changed — title
  alone isn't a reliable signal, so this checks actual playability instead. At
  the default batch size that's 24 × 30 = 720 checks/day, cycling a
  ~5,000-video catalog in under a week, for +24 quota units/day.

`MAX_SOURCES_PER_RUN` is what actually keeps each invocation inside the
free-tier envelope (10 ms CPU, 50 subrequests) — one source with results makes
~11 calls (2 to YouTube, the rest to D1). Quota spend is governed almost entirely by the search
cadence: `enabled searches × (1440 / SEARCH_INTERVAL_MINUTES) × ~101` units,
capped at 24 search runs/day (one per cron invocation). At the defaults (7
searches, every 420 min) that cap is exactly met: every run does one search
plus ~3 channel fills, ~24 × 107 ≈ 2,570 units/day (~26% of the 10,000-unit
cap). Check `GET /status` for the real figure. Lowering
`SEARCH_INTERVAL_MINUTES` or enabling more search sources is what burns
quota; adding channel sources is nearly free but stretches the channel
revisit cadence. The 24 invocations/day and the extra D1 reads/writes they
bring are trivial against Workers' 100k requests/day and D1's 5M rows
read/day free-tier limits.

### Relevance filtering

The Vera Project operates two venues, both accepted here: the venue itself,
and **Black Lodge** (Eastlake Ave, Seattle). Both names are noisy — "Vera"
competes with the Vera Rubin Observatory, Vera Wang, aloe vera, the ITV
series, and a radio-astronomy program also called "the VERA project"; "Black
Lodge" competes with Twin Peaks, the Black Lodge Singers (a powwow drum group),
Crow Nation handgame teams, and an Anthrax song, each handled as a
disambiguation (one-word "BlackLodge" needs Seattle/Eastlake context). `src/filter.ts`
scores candidates and keeps those at or above `RELEVANCE_THRESHOLD`. Precedence:

1. **manual override** (`overrides` table) — always wins
2. **channel policy** (`channels.policy` = `allow` / `block`)
3. **keyword score** — either venue's name scores positive, supporting context
   (Seattle, all-ages, live at Vera, Eastlake) adds a capped bonus, and
   decisive disambiguations (`vera rubin`, `aloe vera`, `vlbi`, `twin peaks`, …)
   subtract.

These weights are a starting point, not truth. `GET /stats?key=` and the `crawl_log`
table exist to tune them against real results.

The crawler records every channel it meets into `channels` as `neutral`, and
once a channel accumulates `AUTO_PROMOTE_MIN_ACTIVE` accepted videos it is
automatically added as a cheap `channel_uploads` source — but its *policy*
stays `neutral`, so every upload is still scored. Promoting a channel to
`allow` (skip the filter entirely) remains an operator decision. Read-only
lookups are fine as an ad hoc query:

```bash
wrangler d1 execute vera-video --remote --command \
  "SELECT channel_id, title FROM channels ORDER BY title"
```

But the actual promotion — anything that changes `channels` or `sources` — should
go in a new migration file instead of a raw `d1 execute` write, so the change has
a git trail and `npm run db:migrate:remote` can reproduce it if the database is
ever rebuilt. Upsert the channel rather than `UPDATE` it: on a fresh database
the row doesn't exist until the crawler meets the channel, so a bare `UPDATE`
does nothing there (see `migrations/0007_review_fixes.sql`). Use
`INSERT OR IGNORE` for sources, so it's safe to re-run:

```sql
INSERT INTO channels (channel_id, title, policy, first_seen)
  VALUES ('UC…', 'The Vera Project', 'allow', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ON CONFLICT (channel_id) DO UPDATE SET policy = excluded.policy
  WHERE channels.policy = 'neutral';

-- Then crawl its uploads at 1 unit/page instead of 100:
INSERT OR IGNORE INTO sources (kind, value, label)
  VALUES ('channel_uploads', 'UC…', 'Vera uploads');
```

## Setup

```bash
npm install

# 1. Create the database and the catalog-snapshot KV namespace, then put
#    the printed ids into wrangler.jsonc.
npx wrangler d1 create vera-video
npx wrangler kv namespace create vera-video-catalog-snapshots

# 2. Apply the schema.
npm run db:migrate:local     # local
npm run db:migrate:remote    # production

# 3. Provide a YouTube Data API v3 key and a status-page key.
cp .dev.vars.example .dev.vars            # local: paste both in (STATUS_PAGE_KEY can be anything)
npx wrangler secret put YOUTUBE_API_KEY   # production
npx wrangler secret put STATUS_PAGE_KEY   # production

# 4. Run it.
npm run dev
```

Get an API key from the [Google Cloud console](https://console.cloud.google.com/):
create a project, enable **YouTube Data API v3**, create an API key, and
restrict it to that API.

## Development

```bash
npm run dev         # local worker at http://localhost:8787
npm test            # runs in the real Workers runtime
npm run typecheck   # regenerates worker types, then tsc
npm run deploy
```

Trigger the cron jobs by hand against `wrangler dev`:

```bash
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=0+*+*+*+*"     # discovery
curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=45+*+*+*+*"    # refresh
curl "http://localhost:8787/stats?key=$STATUS_PAGE_KEY"                   # inspect the result (key from .dev.vars)
```

`Env` is generated by `wrangler types` into `worker-configuration.d.ts` (from
the bindings in `wrangler.jsonc` plus the keys in `.dev.vars`). It is
gitignored; `npm run typecheck` regenerates it. Re-run `npm run cf-typegen`
after changing bindings.

## CI

Two GitHub Actions workflows in [`.github/workflows`](.github/workflows):

- **CI** (`ci.yml`), on every pull request and push to `main`: installs with `npm ci`
  on Node 24, regenerates the Worker types and type-checks, then runs the tests inside
  the real Workers runtime. Placeholder dev vars stand in for secrets, so no real keys
  are needed.
- **Deploy** (`deploy.yml`), on every push to `main` or on demand: runs in the protected
  `production` environment, never runs two deploys at once, re-runs the type check and
  tests, applies new D1 database migrations, deploys the Worker with Wrangler, then
  smoke-tests the live `/health` endpoint and fails the run if it doesn't answer.

## Layout

| Path | What |
|---|---|
| `src/index.ts` | Hono routes and cron dispatch |
| `src/crawler.ts` | The two scheduled jobs |
| `src/youtube.ts` | YouTube Data API client and quota costs |
| `src/filter.ts` | Relevance scoring |
| `src/db.ts` | D1 queries |
| `src/charts.ts` | Dependency-free inline SVG charts |
| `src/status.ts` | Data gathering and HTML for `GET /status` |
| `src/snapshot.ts` | Prebuilt full-catalog responses in KV |
| `migrations/` | D1 schema |

## License

Apache-2.0 — see [LICENSE](LICENSE).
