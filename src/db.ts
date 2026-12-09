/**
 * D1 access for the catalog. All queries use prepared statements with bind();
 * never interpolate values into SQL.
 */

import { pacificOffsetHours, quotaDayStart } from "./time";
import type {
  CatalogVideo,
  ChannelPolicy,
  CrawlLogRow,
  CrawlKind,
  OverrideAction,
  SourceKind,
  SourceRow,
  VideoRow,
  VideoStatus,
} from "./types";

/**
 * Target rows per delta response. A delta can exceed it slightly: a page is
 * never cut inside a group of rows sharing one updated_at (see catalogSince).
 * The full catalog is not capped at all; see fullCatalog.
 */
export const MAX_PAGE = 2000;

/**
 * Consecutive client-side (4xx) failures after which a source is disabled,
 * e.g. a deleted channel whose uploads playlist now 404s. Quota exhaustion and
 * 5xx/network errors don't count: those say nothing about the source itself.
 */
export const MAX_SOURCE_FAILURES = 10;

/** D1 batches are capped at 1,000 statements on the free plan. */
const MAX_BATCH = 1000;

async function batched(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  if (statements.length === 0) return;
  for (let i = 0; i < statements.length; i += MAX_BATCH) {
    await db.batch(statements.slice(i, i + MAX_BATCH));
  }
}

/* ------------------------------- sources -------------------------------- */

const SOURCE_COLUMNS = `id, kind, value, label, enabled, page_token, last_crawled_at, backfilled_at`;

/**
 * Least-recently-crawled enabled source; NULLs (never crawled) sort first,
 * which is SQLite's own ascending order. Written as a plain `ORDER BY
 * last_crawled_at` (no `IS NOT NULL` expression) so idx_sources_kind_rotation
 * returns rows already in order instead of every source being read and sorted.
 * Optionally restricted to one kind, so the crawler can budget cheap
 * channel_uploads sources separately from expensive searches. `excludeIds`
 * skips sources already crawled in the current run, so a small pool can't
 * hand the same source back twice in one invocation.
 */
export async function pickSource(
  db: D1Database,
  kind?: SourceKind,
  excludeIds: number[] = []
): Promise<SourceRow | null> {
  const conditions = ["enabled = 1"];
  const params: Array<string | number> = [];
  if (kind) {
    conditions.push("kind = ?");
    params.push(kind);
  }
  if (excludeIds.length > 0) {
    conditions.push(`id NOT IN (${excludeIds.map(() => "?").join(",")})`);
    params.push(...excludeIds);
  }
  return db
    .prepare(
      `SELECT ${SOURCE_COLUMNS}
         FROM sources
        WHERE ${conditions.join(" AND ")}
        ORDER BY last_crawled_at ASC
        LIMIT 1`
    )
    .bind(...params)
    .first<SourceRow>();
}

/** Stalest enabled search source not crawled since `cutoff`; null when none is due. */
export async function pickDueSearchSource(db: D1Database, cutoff: string): Promise<SourceRow | null> {
  return db
    .prepare(
      `SELECT ${SOURCE_COLUMNS}
         FROM sources
        WHERE enabled = 1 AND kind = 'search'
          AND (last_crawled_at IS NULL OR last_crawled_at < ?)
        ORDER BY last_crawled_at ASC
        LIMIT 1`
    )
    .bind(cutoff)
    .first<SourceRow>();
}

/**
 * Add every channel that has earned a spot in the rotation as a cheap
 * channel_uploads source (1 unit/page vs 100 for search): at least `minActive`
 * filter-accepted videos, not blocked, a real UC... id (anything else can't be
 * mapped to an uploads playlist), and not already a source. The channel's
 * policy is left alone — usually 'neutral', so its other uploads still go
 * through the filter. This promotes the *crawl*, not the *trust*; 'allow' is
 * still an operator decision (see migrations/0003_promote_high_yield_channels).
 * Returns how many sources were added.
 *
 * Only `channelIds` are considered: the channels in the search page just
 * crawled. A channel's active count only rises when discovery stores one of
 * its videos, and a channel that isn't a source yet is only reached through a
 * search, so those are the only candidates that can have crossed the
 * threshold. Considering every channel read all ~5.6K active videos plus
 * their rows, ~12K rows per search run and the largest daily read in
 * `wrangler d1 insights`. Restricted, it reads only these channels' videos
 * through idx_videos_channel. (A channel lifted over the threshold some other
 * way, e.g. an override migration, is picked up the next time a search
 * returns one of its videos.) At most 50 ids, inside D1's 100 bound
 * parameters per query.
 */
export async function autoPromoteChannels(db: D1Database, minActive: number, channelIds: string[]): Promise<number> {
  const ids = [...new Set(channelIds)];
  if (ids.length === 0) return 0;
  const result = await db
    .prepare(
      `INSERT OR IGNORE INTO sources (kind, value, label)
       SELECT 'channel_uploads', c.channel_id, c.title || ' uploads (auto)'
         FROM channels c
         JOIN videos v INDEXED BY idx_videos_channel ON v.channel_id = c.channel_id AND v.status = 'active'
        WHERE c.channel_id IN (${ids.map(() => "?").join(",")})
          AND c.policy != 'block'
          AND c.channel_id LIKE 'UC%'
          AND c.channel_id NOT IN (SELECT value FROM sources WHERE kind = 'channel_uploads')
        GROUP BY c.channel_id, c.title
       HAVING COUNT(*) >= ?`
    )
    .bind(...ids, minActive)
    .run();
  return result.meta.changes ?? 0;
}

/**
 * A successful crawl: store where to resume and clear the failure streak. A
 * null `nextPageToken` means the crawl ended on the source's last page (or
 * the source is head-only already), so the first one also stamps
 * backfilled_at: the backlog is mined, and from now on only page 1 matters.
 */
export async function advanceSource(
  db: D1Database,
  sourceId: number,
  nextPageToken: string | null,
  at: string
): Promise<void> {
  await db
    .prepare(
      `UPDATE sources
          SET page_token = ?, last_crawled_at = ?, consecutive_failures = 0,
              backfilled_at = COALESCE(backfilled_at, ?)
        WHERE id = ?`
    )
    .bind(nextPageToken, at, nextPageToken === null ? at : null, sourceId)
    .run();
}

/**
 * A failed crawl. last_crawled_at always advances so one broken source can't
 * wedge the rotation. `pageToken` is what to resume from: the same token
 * normally (so no page is skipped), or null when the token itself was the
 * problem. `countsAgainstSource` grows the failure streak; at
 * MAX_SOURCE_FAILURES the source is disabled. Returns whether that happened.
 */
export async function recordSourceFailure(
  db: D1Database,
  sourceId: number,
  pageToken: string | null,
  at: string,
  countsAgainstSource: boolean
): Promise<boolean> {
  const row = await db
    .prepare(
      `UPDATE sources
          SET page_token = ?,
              last_crawled_at = ?,
              consecutive_failures = consecutive_failures + ?,
              enabled = CASE WHEN consecutive_failures + ? >= ? THEN 0 ELSE enabled END
        WHERE id = ?
        RETURNING consecutive_failures`
    )
    .bind(pageToken, at, countsAgainstSource ? 1 : 0, countsAgainstSource ? 1 : 0, MAX_SOURCE_FAILURES, sourceId)
    .first<{ consecutive_failures: number }>();
  // True only on the failure that crossed the threshold, not on every later one.
  return countsAgainstSource && row?.consecutive_failures === MAX_SOURCE_FAILURES;
}

/* ------------------------- channels & overrides -------------------------- */

/** What scoring a batch needs from D1, read in one round trip by scoringContext. */
export interface ScoringContext {
  /** Video ids already stored, so the crawler can count genuinely new discoveries. */
  known: Set<string>;
  /** Stored policy per channel; a channel missing from the map is neutral. */
  policies: Map<string, ChannelPolicy>;
  overrides: Map<string, OverrideAction>;
}

const placeholders = (n: number) => Array.from({ length: n }, () => "?").join(",");

/**
 * Everything scoring a batch needs from D1 (known ids, channel policies,
 * overrides), as one db.batch: one subrequest instead of three, against the
 * free plan's 50 per invocation. Each lookup is a primary-key probe per id.
 * Pass `known: false` when every id is known to exist already (refresh only
 * re-checks stored videos), and that lookup is skipped. At most 50 ids each,
 * inside D1's 100 bound parameters per query.
 */
export async function scoringContext(
  db: D1Database,
  videoIds: string[],
  channelIds: string[],
  { known: lookUpKnown = true }: { known?: boolean } = {}
): Promise<ScoringContext> {
  const context: ScoringContext = { known: new Set(), policies: new Map(), overrides: new Map() };
  const queries: Array<{ statement: D1PreparedStatement; collect: (rows: unknown[]) => void }> = [];

  if (lookUpKnown && videoIds.length > 0) {
    queries.push({
      statement: db.prepare(`SELECT video_id FROM videos WHERE video_id IN (${placeholders(videoIds.length)})`).bind(...videoIds),
      collect: (rows) => (rows as Array<{ video_id: string }>).forEach((r) => context.known.add(r.video_id)),
    });
  }
  if (channelIds.length > 0) {
    queries.push({
      statement: db
        .prepare(`SELECT channel_id, policy FROM channels WHERE channel_id IN (${placeholders(channelIds.length)})`)
        .bind(...channelIds),
      collect: (rows) =>
        (rows as Array<{ channel_id: string; policy: ChannelPolicy }>).forEach((r) => context.policies.set(r.channel_id, r.policy)),
    });
  }
  if (videoIds.length > 0) {
    queries.push({
      statement: db.prepare(`SELECT video_id, action FROM overrides WHERE video_id IN (${placeholders(videoIds.length)})`).bind(...videoIds),
      collect: (rows) =>
        (rows as Array<{ video_id: string; action: OverrideAction }>).forEach((r) => context.overrides.set(r.video_id, r.action)),
    });
  }
  if (queries.length === 0) return context;

  const results = await db.batch(queries.map((q) => q.statement));
  queries.forEach((q, i) => q.collect(results[i]!.results));
  return context;
}

/**
 * Record channels the crawler encountered as 'neutral' so an operator can later
 * review and promote them. Existing rows keep their policy (INSERT OR IGNORE).
 */
export async function recordChannels(
  db: D1Database,
  channels: Array<{ channelId: string; title: string }>,
  at: string
): Promise<void> {
  await batched(db, recordChannelStatements(db, channels, at));
}

function recordChannelStatements(
  db: D1Database,
  channels: Array<{ channelId: string; title: string }>,
  at: string
): D1PreparedStatement[] {
  const unique = new Map(channels.map((c) => [c.channelId, c.title]));
  const insert = db.prepare(`INSERT OR IGNORE INTO channels (channel_id, title, policy, first_seen) VALUES (?, ?, 'neutral', ?)`);
  return [...unique].map(([channelId, title]) => insert.bind(channelId, title, at));
}

/* -------------------------------- videos -------------------------------- */

export interface UpsertVideo {
  videoId: string;
  title: string;
  description: string;
  channelId: string;
  channelTitle: string;
  publishedAt: string;
  durationSeconds: number | null;
  thumbnailUrl: string | null;
  tags: string[];
  score: number;
  status: VideoStatus;
}

/**
 * The columns a client sees, plus status. If none of them differ from the
 * stored row, the client has nothing new to download.
 */
const CONTENT_CHANGED = `
  videos.title            IS NOT excluded.title
  OR videos.description      IS NOT excluded.description
  OR videos.channel_title    IS NOT excluded.channel_title
  OR videos.published_at     IS NOT excluded.published_at
  OR videos.duration_seconds IS NOT excluded.duration_seconds
  OR videos.thumbnail_url    IS NOT excluded.thumbnail_url
  OR videos.tags             IS NOT excluded.tags
  OR videos.status           IS NOT excluded.status`;

/**
 * Insert or update videos.
 *
 * `updated_at` only moves when user-visible content actually changes, because
 * it is the delta-sync cursor: bumping it on every crawl would make every
 * client re-download the whole catalog after each run.
 *
 * An existing row whose content, status and score are all unchanged is not
 * written at all unless `markChecked` is set. D1 bills every row and index
 * entry written, and most of what discovery fetches is videos it already has
 * (a channel's newest uploads, a search's same top results). Rewriting them
 * just to move `last_seen`/`checked_at` was ~16K row writes a day, almost all
 * of the database's steady write load. So for discovery, `last_seen` means
 * "last crawl that changed the row". Refresh passes `markChecked: true`. It
 * must always advance `checked_at`, or stalestVideoIds would return the same
 * batch forever.
 */
export async function upsertVideos(
  db: D1Database,
  videos: UpsertVideo[],
  at: string,
  { markChecked = false }: { markChecked?: boolean } = {}
): Promise<void> {
  await batched(db, upsertVideoStatements(db, videos, at, markChecked));
}

/**
 * A crawled batch's writes in one db.batch (one subrequest, one
 * transaction): first the channels it met, recorded as neutral for operator
 * review, then the scored videos. See recordChannels and upsertVideos.
 */
export async function storeScored(
  db: D1Database,
  channels: Array<{ channelId: string; title: string }>,
  videos: UpsertVideo[],
  at: string,
  { markChecked = false }: { markChecked?: boolean } = {}
): Promise<void> {
  await batched(db, [...recordChannelStatements(db, channels, at), ...upsertVideoStatements(db, videos, at, markChecked)]);
}

function upsertVideoStatements(db: D1Database, videos: UpsertVideo[], at: string, markChecked: boolean): D1PreparedStatement[] {
  if (videos.length === 0) return [];
  // Prepared once and bound per row, rather than re-preparing this SQL for each video.
  const upsert = db.prepare(
        `INSERT INTO videos (
           video_id, title, description, channel_id, channel_title, published_at,
           duration_seconds, thumbnail_url, tags, score, status,
           first_seen, last_seen, updated_at, checked_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (video_id) DO UPDATE SET
           title            = excluded.title,
           description      = excluded.description,
           channel_title    = excluded.channel_title,
           published_at     = excluded.published_at,
           duration_seconds = excluded.duration_seconds,
           thumbnail_url    = excluded.thumbnail_url,
           tags             = excluded.tags,
           score            = excluded.score,
           status           = excluded.status,
           last_seen        = excluded.last_seen,
           checked_at       = excluded.checked_at,
           updated_at       = CASE WHEN ${CONTENT_CHANGED} THEN excluded.updated_at ELSE videos.updated_at END
         WHERE ? = 1 OR videos.score IS NOT excluded.score OR ${CONTENT_CHANGED}`
  );
  const touchAll = markChecked ? 1 : 0;
  return videos.map((v) =>
    upsert.bind(
      v.videoId,
      v.title,
      v.description,
      v.channelId,
      v.channelTitle,
      v.publishedAt,
      v.durationSeconds,
      v.thumbnailUrl,
      JSON.stringify(v.tags),
      v.score,
      v.status,
      at,
      at,
      at,
      at,
      touchAll
    )
  );
}

/**
 * Active videos not checked recently; NULL checked_at (never checked) first,
 * which is SQLite's own ascending order. This reads `limit` entries of the
 * partial index idx_videos_active_checked. The old `ORDER BY checked_at IS NOT
 * NULL, …` form couldn't use an index, so every refresh read and sorted the
 * whole active catalog: ~12K rows a run, the largest read in the system.
 * INDEXED BY because left alone the planner picks idx_videos_status_published
 * and sorts (checked on a seeded copy); it also makes a dropped index an
 * error rather than a silent full scan.
 */
export async function stalestVideoIds(db: D1Database, limit: number): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT video_id FROM videos INDEXED BY idx_videos_active_checked
        WHERE status = 'active'
        ORDER BY checked_at ASC
        LIMIT ?`
    )
    .bind(limit)
    .all<{ video_id: string }>();
  return results.map((r) => r.video_id);
}

/**
 * Removed videos not checked recently, stalest first: refresh re-checks a few
 * each run in case one became playable again (embedding re-enabled, made
 * public again). Reads `limit` entries of the partial index
 * idx_videos_removed_checked, which holds only removed rows.
 */
export async function stalestRemovedIds(db: D1Database, limit: number): Promise<string[]> {
  if (limit <= 0) return [];
  const { results } = await db
    .prepare(
      `SELECT video_id FROM videos INDEXED BY idx_videos_removed_checked
        WHERE status = 'removed'
        ORDER BY checked_at ASC
        LIMIT ?`
    )
    .bind(limit)
    .all<{ video_id: string }>();
  return results.map((r) => r.video_id);
}

/**
 * Removed videos re-checked and still unplayable: only checked_at moves, so
 * they go to the back of the re-check queue. updated_at stays put, because
 * nothing a client sees changed.
 */
export async function markRemovedChecked(db: D1Database, videoIds: string[], at: string): Promise<void> {
  const update = db.prepare(`UPDATE videos SET checked_at = ? WHERE video_id = ? AND status = 'removed'`);
  await batched(
    db,
    videoIds.map((id) => update.bind(at, id))
  );
}

/** A video YouTube no longer returns is gone (deleted/private); tell clients. */
export async function markRemoved(db: D1Database, videoIds: string[], at: string): Promise<void> {
  const statements = videoIds.map((id) =>
    db
      .prepare(`UPDATE videos SET status = 'removed', updated_at = ?, checked_at = ? WHERE video_id = ? AND status != 'removed'`)
      .bind(at, at, id)
  );
  await batched(db, statements);
}

/* ------------------------------- catalog -------------------------------- */

/** Just the columns the catalog response carries; score and bookkeeping timestamps stay server-side. */
type CatalogRow = Pick<
  VideoRow,
  | "video_id"
  | "title"
  | "description"
  | "channel_id"
  | "channel_title"
  | "published_at"
  | "duration_seconds"
  | "thumbnail_url"
  | "tags"
  | "status"
  | "updated_at"
>;

function toCatalogVideo(row: CatalogRow): CatalogVideo {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(row.tags);
    if (Array.isArray(parsed)) tags = parsed;
  } catch {
    // Malformed tags must not break the whole response; an empty list is fine.
  }
  return {
    videoId: row.video_id,
    title: row.title,
    description: row.description,
    channelId: row.channel_id,
    channelTitle: row.channel_title,
    publishedAt: row.published_at,
    durationSeconds: row.duration_seconds,
    thumbnailUrl: row.thumbnail_url,
    tags,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

const CATALOG_COLUMNS = `video_id, title, description, channel_id, channel_title, published_at,
  duration_seconds, thumbnail_url, tags, status, updated_at`;

/**
 * Which rows a delta carries. 'removed' rows are included so clients can
 * prune. 'rejected' rows only when they changed after first discovery
 * (`updated_at > first_seen`), which is how a video that was active and later
 * rejected looks (a filter change, a channel block); without them, clients
 * that already synced the video would keep showing it. Rejected at first
 * sight never changes after insert, so the ~63K filtered-out candidates never
 * reach clients. The app treats any status other than 'active' as hidden.
 *
 * This is also the WHERE clause of the partial index idx_videos_delta
 * (migrations/0011). SQLite only uses a partial index when the query repeats
 * its condition, so the two must stay identical. Every query below names the
 * index with INDEXED BY: if they ever drift apart, the query fails loudly
 * instead of silently reading the whole table again (it used to: ~70K rows
 * per delta, through a MULTI-INDEX OR on status).
 */
const DELTA_ROWS = `(status IN ('active', 'removed') OR (status = 'rejected' AND updated_at > first_seen))`;
const DELTA_INDEX = `INDEXED BY idx_videos_delta`;

const CATALOG_VERSION_SQL = `SELECT MAX(updated_at) AS version FROM videos ${DELTA_INDEX} WHERE ${DELTA_ROWS}`;

/**
 * Catalog version: the newest updated_at across the rows a client can ever
 * receive (DELTA_ROWS). One seek on idx_videos_delta, so it is cheap enough
 * to run on every request, including ones answered 304. Every client-visible
 * change moves it, because each one bumps the updated_at of a delta-visible
 * row: a new or changed active row, a removal, an active row turning
 * rejected. A candidate rejected on first sight is invisible to clients and
 * doesn't move it, so the hourly crawl's rejects no longer change the ETag.
 */
export async function catalogVersion(db: D1Database): Promise<string | null> {
  const row = await db.prepare(CATALOG_VERSION_SQL).first<{ version: string | null }>();
  return row?.version ?? null;
}

/**
 * Full catalog: every active video, newest first, plus the catalog version
 * read in the same transaction (a D1 batch), so the version is exactly the
 * state the rows came from. Deliberately uncapped: the app treats a full
 * response as the complete catalog and marks anything missing from it as
 * removed, so truncating it would delete videos from installed apps.
 */
export async function fullCatalog(db: D1Database): Promise<{ videos: CatalogVideo[]; version: string | null }> {
  const [versionResult, rowsResult] = await db.batch([
    db.prepare(CATALOG_VERSION_SQL),
    db.prepare(`SELECT ${CATALOG_COLUMNS} FROM videos WHERE status = 'active' ORDER BY published_at DESC`),
  ]);
  const version = (versionResult!.results[0] as { version: string | null } | undefined)?.version ?? null;
  return { videos: (rowsResult!.results as CatalogRow[]).map(toCatalogVideo), version };
}

export interface DeltaPage {
  videos: CatalogVideo[];
  /** Pass back as `since` to continue; the last row's updated_at, or `since` itself when empty. */
  cursor: string;
  /** More rows exist past `cursor`; the client should sync again. */
  hasMore: boolean;
}

/**
 * Delta: rows touched after `since`, oldest change first, about `limit` per
 * page. The cursor is a plain updated_at timestamp, and the next page asks
 * for `updated_at > cursor`. Many rows share one updated_at (a crawl writes
 * its whole batch with one timestamp; data migrations stamp hundreds at
 * once), so a page that fills up is extended to the end of its last
 * timestamp's group. Cutting inside a group would skip the rest of it.
 *
 * All three queries walk idx_videos_delta (updated_at, video_id) in order, so
 * a page reads only the rows it returns, plus one row to answer hasMore.
 */
export async function catalogSince(db: D1Database, since: string, limit = MAX_PAGE): Promise<DeltaPage> {
  const { results: page } = await db
    .prepare(
      `SELECT ${CATALOG_COLUMNS} FROM videos ${DELTA_INDEX}
        WHERE updated_at > ? AND ${DELTA_ROWS}
        ORDER BY updated_at ASC, video_id ASC
        LIMIT ?`
    )
    .bind(since, limit)
    .all<CatalogRow>();

  const last = page.at(-1);
  if (!last || page.length < limit) {
    return { videos: page.map(toCatalogVideo), cursor: last?.updated_at ?? since, hasMore: false };
  }

  const [tailResult, moreResult] = await db.batch([
    db
      .prepare(
        `SELECT ${CATALOG_COLUMNS} FROM videos ${DELTA_INDEX}
          WHERE updated_at = ? AND video_id > ? AND ${DELTA_ROWS}
          ORDER BY video_id ASC`
      )
      .bind(last.updated_at, last.video_id),
    db
      .prepare(`SELECT 1 AS more FROM videos ${DELTA_INDEX} WHERE updated_at > ? AND ${DELTA_ROWS} LIMIT 1`)
      .bind(last.updated_at),
  ]);
  const rows = [...page, ...(tailResult!.results as CatalogRow[])];
  return { videos: rows.map(toCatalogVideo), cursor: last.updated_at, hasMore: moreResult!.results.length > 0 };
}

/**
 * Active count and catalog version, for /stats. The count reads one
 * idx_videos_status_published entry per active video (~5.6K rows), which is
 * why /stats is key-gated. The version used to be MAX(updated_at) over active
 * rows, which also fetched every one of those rows (~11K rows read in all).
 */
export async function catalogMeta(db: D1Database): Promise<{ count: number; maxUpdated: string | null }> {
  const [countResult, versionResult] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS count FROM videos WHERE status = 'active'`),
    db.prepare(CATALOG_VERSION_SQL),
  ]);
  const count = (countResult!.results[0] as { count: number } | undefined)?.count ?? 0;
  const version = (versionResult!.results[0] as { version: string | null } | undefined)?.version ?? null;
  return { count, maxUpdated: version };
}

/* ------------------------------ crawl log ------------------------------- */

export async function startCrawl(db: D1Database, kind: CrawlKind, sourceId: number | null, at: string): Promise<number> {
  const row = await db
    .prepare(`INSERT INTO crawl_log (kind, source_id, started_at) VALUES (?, ?, ?) RETURNING id`)
    .bind(kind, sourceId, at)
    .first<{ id: number }>();
  return row!.id;
}

export interface CrawlResult {
  apiUnits: number;
  fetched: number;
  kept: number;
  rejected: number;
  added: number;
  /**
   * Stored as removed this run. Refresh: re-checked videos found gone or
   * unplayable. Discovery: relevant videos that were unplayable when found.
   */
  removed?: number;
  error?: string;
}

export async function finishCrawl(db: D1Database, id: number, result: CrawlResult, at: string): Promise<void> {
  await db
    .prepare(
      `UPDATE crawl_log
          SET finished_at = ?, api_units = ?, fetched = ?, kept = ?, rejected = ?, added = ?, removed = ?, error = ?
        WHERE id = ?`
    )
    .bind(
      at,
      result.apiUnits,
      result.fetched,
      result.kept,
      result.rejected,
      result.added,
      result.removed ?? 0,
      result.error ?? null,
      id
    )
    .run();
}

const CRAWL_LOG_COLUMNS = `id, kind, source_id, started_at, finished_at, api_units, fetched, kept, rejected, added, removed, error`;

export async function recentCrawls(db: D1Database, limit = 20): Promise<CrawlLogRow[]> {
  const { results } = await db
    .prepare(`SELECT ${CRAWL_LOG_COLUMNS} FROM crawl_log ORDER BY started_at DESC LIMIT ?`)
    .bind(limit)
    .all<CrawlLogRow>();
  return results;
}

/* ---------------------------- status page -------------------------------- */

export interface DayCount {
  day: string;
  count: number;
}

/**
 * Videos added to the catalog per day, most recent `sinceDays` days, by first
 * discovery. Rows rejected by the filter are left out: they never reached
 * the catalog, and they outnumber real additions many times over. The
 * partial index idx_videos_added (0014) holds exactly the non-rejected rows;
 * its condition is repeated here verbatim, which SQLite needs to use it.
 */
export async function videosAddedByDay(db: D1Database, sinceDays: number): Promise<DayCount[]> {
  const { results } = await db
    .prepare(
      `SELECT date(first_seen) AS day, COUNT(*) AS count
         FROM videos INDEXED BY idx_videos_added
        WHERE first_seen >= date('now', ?) AND status != 'rejected'
        GROUP BY day
        ORDER BY day`
    )
    .bind(`-${sinceDays} days`)
    .all<DayCount>();
  return results;
}

export interface RefreshDayCounts {
  day: string;
  checked: number;
  removed: number;
}

/**
 * Refresh's hourly liveness check, per day: how many videos it re-checked
 * (`fetched`) and how many of those it found gone or unplayable (`removed`) —
 * see isPlayable in src/youtube.ts. Discovery runs are excluded: their
 * `removed` counts unplayable videos stored on first sight, not re-checks.
 */
export async function refreshActivityByDay(db: D1Database, sinceDays: number): Promise<RefreshDayCounts[]> {
  const { results } = await db
    .prepare(
      `SELECT date(started_at) AS day, SUM(fetched) AS checked, SUM(removed) AS removed
         FROM crawl_log
        WHERE kind = 'refresh' AND started_at >= date('now', ?)
        GROUP BY day
        ORDER BY day`
    )
    .bind(`-${sinceDays} days`)
    .all<RefreshDayCounts>();
  return results;
}

/**
 * YouTube quota spent per *quota day*, most recent `sinceDays` days. YouTube
 * resets quota at midnight Pacific, so rows are bucketed by Pacific date. The
 * current UTC offset is applied to the whole window, so the buckets either
 * side of a DST switch are off by an hour. That doesn't matter on a chart.
 */
export async function quotaUsedByDay(db: D1Database, sinceDays: number, now = new Date()): Promise<DayCount[]> {
  const offsetHours = pacificOffsetHours(now);
  const windowStart = new Date(Date.parse(quotaDayStart(now)) - sinceDays * 86_400_000).toISOString();
  const { results } = await db
    .prepare(
      `SELECT date(started_at, ?) AS day, SUM(api_units) AS count
         FROM crawl_log
        WHERE started_at >= ?
        GROUP BY day
        ORDER BY day`
    )
    .bind(`${offsetHours} hours`, windowStart)
    .all<DayCount>();
  return results;
}

/**
 * Quota spent in the current quota day (since midnight Pacific), to compare
 * against the 10,000/day cap. A range on started_at, so idx_crawl_log_started
 * applies.
 */
export async function quotaUsedToday(db: D1Database, now = new Date()): Promise<number> {
  const row = await db
    .prepare(`SELECT COALESCE(SUM(api_units), 0) AS count FROM crawl_log WHERE started_at >= ?`)
    .bind(quotaDayStart(now))
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/**
 * Delete operational history older than `keepDays`: crawl_log and
 * endpoint_stats otherwise grow forever. Keep this well beyond the status
 * page's widest window (90 days).
 */
export async function pruneHistory(db: D1Database, keepDays: number): Promise<void> {
  const modifier = `-${keepDays} days`;
  await db.batch([
    db.prepare(`DELETE FROM crawl_log WHERE started_at < date('now', ?)`).bind(modifier),
    db.prepare(`DELETE FROM endpoint_stats WHERE day < date('now', ?)`).bind(modifier),
  ]);
}

/** Most recent crawl runs that failed, for the status page's error list. */
export async function recentCrawlErrors(db: D1Database, limit = 20): Promise<CrawlLogRow[]> {
  const { results } = await db
    .prepare(`SELECT ${CRAWL_LOG_COLUMNS} FROM crawl_log WHERE error IS NOT NULL ORDER BY started_at DESC LIMIT ?`)
    .bind(limit)
    .all<CrawlLogRow>();
  return results;
}

/** Catalog split by status (active/removed/rejected). */
export async function videosByStatus(db: D1Database): Promise<Record<VideoStatus, number>> {
  const { results } = await db.prepare(`SELECT status, COUNT(*) AS count FROM videos GROUP BY status`).all<{
    status: VideoStatus;
    count: number;
  }>();
  const out: Record<VideoStatus, number> = { active: 0, removed: 0, rejected: 0 };
  for (const row of results) out[row.status] = row.count;
  return out;
}

/**
 * Record one HTTP hit against (day, path), aggregated rather than per-row so
 * this table stays small (routes x days). Never throws to the caller —
 * intended to be awaited from a middleware that must not fail the real
 * response over a stats-tracking hiccup.
 */
export async function recordEndpointHit(db: D1Database, day: string, path: string, status: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO endpoint_stats (day, path, hits, errors) VALUES (?, ?, 1, ?)
         ON CONFLICT (day, path) DO UPDATE SET
           hits = hits + 1,
           errors = errors + excluded.errors`
    )
    .bind(day, path, status >= 500 ? 1 : 0)
    .run();
}

export interface EndpointUsage {
  path: string;
  hits: number;
  errors: number;
}

/** Per-path totals over the last `sinceDays` days, busiest first. */
export async function endpointUsage(db: D1Database, sinceDays: number): Promise<EndpointUsage[]> {
  const { results } = await db
    .prepare(
      `SELECT path, SUM(hits) AS hits, SUM(errors) AS errors
         FROM endpoint_stats
        WHERE day >= date('now', ?)
        GROUP BY path
        ORDER BY hits DESC`
    )
    .bind(`-${sinceDays} days`)
    .all<EndpointUsage>();
  return results;
}

/** Total hits across all paths per day, for the traffic chart. */
export async function endpointHitsByDay(db: D1Database, sinceDays: number): Promise<DayCount[]> {
  const { results } = await db
    .prepare(
      `SELECT day, SUM(hits) AS count
         FROM endpoint_stats
        WHERE day >= date('now', ?)
        GROUP BY day
        ORDER BY day`
    )
    .bind(`-${sinceDays} days`)
    .all<DayCount>();
  return results;
}
