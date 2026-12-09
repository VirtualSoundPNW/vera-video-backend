/**
 * The two scheduled jobs.
 *
 * Both are deliberately bounded: a few sources (or one 50-video batch) per
 * run. That keeps each invocation inside the Workers free-tier envelope (10ms
 * CPU, 50 subrequests) and spreads YouTube quota across the day instead of
 * spending it in one burst. Search sources run on a fixed cadence; channel
 * sources rotate least-recently-crawled first, so adding channels slows the
 * channel pool's cadence rather than raising total cost (see runDiscovery).
 */

import * as db from "./db";
import { config } from "./env";
import { evaluate } from "./filter";
import {
  QUOTA_COST,
  YouTubeError,
  fetchVideoDetails,
  isPlayable,
  playlistPage,
  searchPage,
  uploadsPlaylistId,
  type Page,
  type VideoDetails,
} from "./youtube";
import type { CrawlKind, SourceRow, VideoStatus } from "./types";

/**
 * Hard ceiling on sources processed per discovery invocation, independent of
 * DISCOVERY_QUOTA_TARGET. Protects the Workers free-tier subrequest budget
 * (50/invocation). One source with results makes ~8 calls: 2 to YouTube
 * (page + videos.list) and ~6 to D1 (pick, start, one lookup batch, one
 * write batch, advance, finish). 4 sources plus auto-promotion come to ~33,
 * so even if D1 calls count toward that 50 there is room. Cloudflare's limits page gives
 * calls to its own services a separate, higher cap; if that applies here,
 * only the ~8 YouTube calls count and this cap is conservative. Re-check that
 * before raising it.
 */
const MAX_SOURCES_PER_RUN = 4;

/**
 * Removed videos re-checked per refresh run, in the videos.list call refresh
 * already makes (billed per call, not per id, so they cost no quota). With
 * REFRESH_BATCH_SIZE=30 there is room for them under the 50-id cap; 10 a run
 * is 240 a day, which covers today's ~190 removed videos daily.
 */
const REMOVED_RECHECKS_PER_RUN = 10;

/** videos.list accepts at most this many ids per call. */
const MAX_IDS_PER_CALL = 50;

/** crawl_log / endpoint_stats rows older than this are pruned by the refresh job. */
const HISTORY_KEEP_DAYS = 365;

/** A source whose configuration can never work (e.g. a channel id with no uploads playlist). */
class SourceConfigError extends Error {}

/**
 * Score a hydrated batch and write it, returning counts for the crawl log.
 * One D1 round trip to read what scoring needs, one to write the result.
 *
 * `job` decides what is worth doing. Discovery meets new videos and new
 * channels, so it counts the new ones and records the channels. Refresh only
 * re-checks videos already stored, whose channels were recorded when they
 * were discovered, so it skips both; it must always advance checked_at
 * instead (see upsertVideos).
 */
async function scoreAndStore(
  env: Env,
  videos: VideoDetails[],
  at: string,
  job: CrawlKind
): Promise<{ kept: number; rejected: number; added: number; removed: number; channelIds: string[] }> {
  const { relevanceThreshold } = config(env);
  const discovery = job === "discovery";
  const videoIds = videos.map((v) => v.videoId);
  const channelIds = [...new Set(videos.map((v) => v.channelId))].filter(Boolean);

  const { known, policies, overrides } = await db.scoringContext(env.DB, videoIds, channelIds, { known: discovery });

  let kept = 0;
  let rejected = 0;
  let removed = 0;

  const rows: db.UpsertVideo[] = videos.map((video) => {
    const decision = evaluate(video, {
      channelPolicy: policies.get(video.channelId) ?? "neutral",
      override: overrides.get(video.videoId) ?? null,
      threshold: relevanceThreshold,
    });

    // Relevant but unplayable in the app's embedded player (see isPlayable)
    // is stored as 'removed', never 'active'. Otherwise discovery would put
    // such a video in front of users, and would revive one that refresh had
    // already removed every time its channel was re-crawled. Each of those
    // flips would make every client download the row again.
    let status: VideoStatus;
    if (!decision.keep) {
      status = "rejected";
      rejected++;
    } else if (!isPlayable(video)) {
      status = "removed";
      removed++;
    } else {
      status = "active";
      kept++;
    }
    return { ...video, score: decision.score, status };
  });

  // Channels are recorded so an operator can review and promote them.
  const channels = discovery
    ? videos.filter((v) => v.channelId).map((v) => ({ channelId: v.channelId, title: v.channelTitle }))
    : [];
  await db.storeScored(env.DB, channels, rows, at, { markChecked: !discovery });

  const added = discovery ? videoIds.filter((id) => !known.has(id)).length : 0;
  return { kept, rejected, added, removed, channelIds };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Crawl one page of a single source, start to finish (its own crawl_log row).
 *
 * search.list costs 100 units and returns only ids, so we always hydrate via
 * videos.list (1 unit) — for one extra unit we get full descriptions, tags and
 * durations, which the relevance filter needs and search snippets don't carry.
 */
async function crawlOneSource(
  env: Env,
  source: SourceRow,
  discoveryPageSize: number
): Promise<{ result: db.CrawlResult; quotaExceeded: boolean; channelIds: string[] }> {
  const at = new Date().toISOString();
  const crawlId = await db.startCrawl(env.DB, "discovery", source.id, at);
  const result: db.CrawlResult = { apiUnits: 0, fetched: 0, kept: 0, rejected: 0, added: 0 };
  let quotaExceeded = false;
  let channelIds: string[] = [];

  // A source walks its whole backlog once, page by page. After that
  // (backfilled_at is set) every visit fetches page 1 only: uploads
  // playlists and order=date searches list the newest videos first, so that
  // is where anything new appears, and walking the old pages again would only
  // re-fetch videos already stored.
  const headOnly = source.backfilled_at !== null;
  const resumeToken = headOnly ? null : source.page_token;

  try {
    // Quota is billed per request, so charge before awaiting: a call that
    // fails still spent its units and the log must show that.
    let page: Page;
    if (source.kind === "search") {
      result.apiUnits += QUOTA_COST.search;
      page = await searchPage(source.value, resumeToken, discoveryPageSize, env.YOUTUBE_API_KEY);
    } else {
      const playlistId = uploadsPlaylistId(source.value);
      if (!playlistId) {
        throw new SourceConfigError(`channel_uploads source ${source.id} has a non-UC channel id: ${source.value}`);
      }
      result.apiUnits += QUOTA_COST.playlistItems;
      page = await playlistPage(playlistId, resumeToken, discoveryPageSize, env.YOUTUBE_API_KEY);
    }

    result.fetched = page.videoIds.length;

    if (page.videoIds.length > 0) {
      result.apiUnits += QUOTA_COST.videos;
      const videos = await fetchVideoDetails(page.videoIds, env.YOUTUBE_API_KEY);
      // Most of what discovery fetches is already stored unchanged; those
      // rows are skipped rather than rewritten (see upsertVideos).
      const stored = await scoreAndStore(env, videos, at, "discovery");
      result.kept = stored.kept;
      result.rejected = stored.rejected;
      result.added = stored.added;
      result.removed = stored.removed;
      channelIds = stored.channelIds;
    }

    // A null nextPageToken means the backlog walk reached the end, which
    // marks the source backfilled (see advanceSource); a head-only source
    // always stores null.
    await db.advanceSource(env.DB, source.id, headOnly ? null : page.nextPageToken, at);
  } catch (error) {
    result.error = errorMessage(error);
    console.error("discovery failed", { sourceId: source.id, error: result.error });

    const youtube = error instanceof YouTubeError ? error : null;
    quotaExceeded = youtube?.quotaExceeded ?? false;

    // Normally keep the page token so no page is skipped. But a 400 on a
    // resumed page means the token itself is bad (expired; invalidPageToken).
    // Retrying it would fail the same way forever, at 100 units a time for a
    // search, so start the source over from page 1.
    const badToken = youtube?.status === 400 && resumeToken !== null;
    const resumeFrom = badToken ? null : resumeToken;

    // Only failures that say something about *this source* count toward
    // disabling it: a 4xx (playlist gone, bad query) or a source that can
    // never work. Quota exhaustion, 5xx, timeouts and D1 hiccups don't.
    const countsAgainstSource =
      error instanceof SourceConfigError ||
      (youtube !== null && youtube.status >= 400 && youtube.status < 500 && !quotaExceeded && !badToken);

    try {
      // Still advances last_crawled_at, so one broken source can't wedge the
      // rotation and starve the others.
      const disabled = await db.recordSourceFailure(env.DB, source.id, resumeFrom, at, countsAgainstSource);
      if (disabled) {
        console.warn(`discovery: disabled source ${source.id} after ${db.MAX_SOURCE_FAILURES} consecutive failures`);
      }
    } catch (dbError) {
      console.error("discovery: failed to record source failure", { sourceId: source.id, error: errorMessage(dbError) });
    }
  }

  await db.finishCrawl(env.DB, crawlId, result, new Date().toISOString());
  return { result, quotaExceeded, channelIds };
}

/**
 * Keep crawling sources until spent quota reaches DISCOVERY_QUOTA_TARGET or
 * MAX_SOURCES_PER_RUN sources have been processed, whichever comes first.
 *
 * The two source kinds are budgeted separately. Search sources run on a fixed
 * per-source cadence (SEARCH_INTERVAL_MINUTES) and get first claim on a run
 * when due; the rest of the run is filled with least-recently-crawled
 * channel_uploads sources. In a single shared rotation, a growing pool of
 * cheap channel sources would crowd the expensive searches — the only thing
 * that discovers *new* channels — down to almost never running.
 *
 * After each search crawl, channels that have accumulated enough accepted
 * videos are auto-promoted into cheap channel_uploads sources, so a channel
 * found via search gets its whole backlog mined at 1 unit/page instead of
 * waiting to resurface in more 100-unit searches. Once a source's backlog is
 * mined it stays in the rotation head-only: each later visit fetches just
 * page 1 (see crawlOneSource), a ~2-unit check for new uploads.
 */
export async function runDiscovery(env: Env): Promise<db.CrawlResult> {
  const { discoveryPageSize, discoveryQuotaTarget, searchIntervalMinutes, autoPromoteMinActive } = config(env);

  const total: db.CrawlResult = { apiUnits: 0, fetched: 0, kept: 0, rejected: 0, added: 0, removed: 0 };
  const processedIds: number[] = [];
  let searchTurnTaken = false;

  while (total.apiUnits < discoveryQuotaTarget && processedIds.length < MAX_SOURCES_PER_RUN) {
    let source: SourceRow | null = null;

    if (!searchTurnTaken) {
      searchTurnTaken = true;
      const cutoff = new Date(Date.now() - searchIntervalMinutes * 60_000).toISOString();
      source = await db.pickDueSearchSource(env.DB, cutoff);
    }
    // Fill the rest of the run with channel sources not already crawled in
    // this run. The unfiltered fallback only matters when no channel sources
    // exist yet (a fresh install seeded with searches only): better to
    // search ahead of cadence than sit idle. It only applies to the run's
    // first pick, so a quota target above one search's cost (~101) can never
    // chain two searches into the same run.
    source ??= await db.pickSource(env.DB, "channel_uploads", processedIds);
    if (!source && processedIds.length === 0) source = await db.pickSource(env.DB);
    if (!source) {
      if (processedIds.length === 0) console.warn("discovery: no enabled sources");
      break;
    }

    const { result, quotaExceeded, channelIds } = await crawlOneSource(env, source, discoveryPageSize);
    total.apiUnits += result.apiUnits;
    total.fetched += result.fetched;
    total.kept += result.kept;
    total.rejected += result.rejected;
    total.added += result.added;
    total.removed = (total.removed ?? 0) + (result.removed ?? 0);
    if (result.error && !total.error) total.error = result.error;
    processedIds.push(source.id);

    // Every further call today would fail the same way; stop spending calls
    // (and filling the error log) until the quota resets.
    if (quotaExceeded) {
      console.warn("discovery: YouTube quota exhausted; ending this run early");
      break;
    }

    // Only search results can surface a channel we aren't already mining, so
    // this only needs to run after search crawls, and only over the channels
    // that search just returned. Newly added sources have a NULL
    // last_crawled_at and jump to the head of the channel rotation.
    if (source.kind === "search" && channelIds.length > 0) {
      const promoted = await db.autoPromoteChannels(env.DB, autoPromoteMinActive, channelIds);
      if (promoted > 0) console.log(`discovery: auto-promoted ${promoted} channel(s) to channel_uploads sources`);
    }
  }

  return total;
}

/**
 * Re-check the stalest active videos: refresh titles/thumbnails/durations,
 * mark vanished or unplayable ones removed, and re-apply the filter so that
 * tuning the rules (or adding an override) eventually propagates to
 * already-stored rows.
 *
 * "Vanished" covers two cases YouTube reports differently. A fully deleted or
 * fully private video is simply absent from the videos.list response (see
 * fetchVideoDetails). But a video can also come back *with* metadata while
 * being unplayable in the app's embedded IFrame player — embedding disabled,
 * privacy flipped after the fact (common for ended livestreams, which is why
 * a "video unavailable" report tends to have [LIVE] in the title), age
 * restriction, or a US region block — so every returned video is also checked
 * with isPlayable before it is allowed to stay (or become) active.
 *
 * The same call also re-checks a few removed videos (REMOVED_RECHECKS_PER_RUN),
 * so one that becomes playable again goes back through the filter and
 * returns to the catalog. Discovery no longer re-walks old pages, so this is
 * the only way an old removed video comes back.
 *
 * Also prunes old crawl_log / endpoint_stats rows; the refresh run is the
 * cheap one, so it carries the housekeeping.
 */
export async function runRefresh(env: Env): Promise<db.CrawlResult> {
  const at = new Date().toISOString();
  const { refreshBatchSize } = config(env);

  const crawlId = await db.startCrawl(env.DB, "refresh", null, at);
  const result: db.CrawlResult = { apiUnits: 0, fetched: 0, kept: 0, rejected: 0, added: 0 };

  try {
    const activeIds = await db.stalestVideoIds(env.DB, refreshBatchSize);
    const removedIds = await db.stalestRemovedIds(
      env.DB,
      Math.min(REMOVED_RECHECKS_PER_RUN, MAX_IDS_PER_CALL - activeIds.length)
    );
    const ids = [...activeIds, ...removedIds];

    if (ids.length > 0) {
      result.apiUnits += QUOTA_COST.videos;
      const videos = await fetchVideoDetails(ids, env.YOUTUBE_API_KEY);
      // Every requested id was checked, including the ones that came back
      // missing, so count those too.
      result.fetched = ids.length;

      // Missing from the response, or returned but unplayable: either way
      // the app can't play it.
      const playable = videos.filter((v) => isPlayable(v));
      const playableIds = new Set(playable.map((v) => v.videoId));

      const gone = activeIds.filter((id) => !playableIds.has(id));
      if (gone.length > 0) await db.markRemoved(env.DB, gone, at);
      result.removed = gone.length;

      const stillGone = removedIds.filter((id) => !playableIds.has(id));
      if (stillGone.length > 0) await db.markRemovedChecked(env.DB, stillGone, at);
      const restored = removedIds.length - stillGone.length;
      if (restored > 0) console.log(`refresh: ${restored} removed video(s) are playable again; re-scoring them`);

      if (playable.length > 0) {
        // Refresh's whole job is checking these, so checked_at must move
        // even when nothing else changed. A restored removed video goes
        // through the filter like any other: active or rejected.
        const counts = await scoreAndStore(env, playable, at, "refresh");
        result.kept = counts.kept;
        result.rejected = counts.rejected;
      }
    }
  } catch (error) {
    result.error = errorMessage(error);
    console.error("refresh failed", { error: result.error });
  }

  await db.finishCrawl(env.DB, crawlId, result, new Date().toISOString());

  try {
    await db.pruneHistory(env.DB, HISTORY_KEEP_DAYS);
  } catch (error) {
    console.error("refresh: history pruning failed", { error: errorMessage(error) });
  }

  return result;
}

/**
 * Cron expression → job. Must match the triggers in wrangler.jsonc exactly.
 * An unknown expression throws rather than falling back to a job: if the
 * refresh schedule were edited only in wrangler.jsonc, a silent default would
 * turn refresh into a second discovery run.
 */
const CRON_JOBS: Record<string, CrawlKind> = {
  "0 * * * *": "discovery",
  "45 * * * *": "refresh",
};

export function jobForCron(cron: string): CrawlKind {
  const job = CRON_JOBS[cron];
  if (!job) throw new Error(`no job is mapped to cron "${cron}"; update CRON_JOBS in src/crawler.ts`);
  return job;
}
