/**
 * vera-video-backend — HTTP entrypoint and cron dispatch.
 *
 * The read API is intentionally tiny: the Android app syncs the catalog into a
 * local Room database and does all searching there, so this only has to hand
 * over the catalog cheaply and let clients skip unchanged payloads.
 */

import { Hono } from "hono";
import { cors } from "hono/cors";
import * as db from "./db";
import { jobForCron, runDiscovery, runRefresh } from "./crawler";
import { buildFullCatalogBody, publishCatalogSnapshot, snapshotFor } from "./snapshot";
import { gatherStatusData, parseWindowDays, renderStatusPage } from "./status";
import type { CatalogResponse } from "./types";

const app = new Hono<{ Bindings: Env }>();

/**
 * Paths recorded individually in endpoint_stats. Anything else (scanner
 * probes, typos) shares one bucket, so the table stays routes × days in size
 * no matter what gets requested.
 */
const TRACKED_PATHS = new Set(["/health", "/catalog", "/stats", "/status"]);
const UNTRACKED_PATH = "(other)";

// The catalog is public, read-only data; allow browsers to read it for
// debugging dashboards. The Android client is unaffected by CORS.
app.use("/*", cors({ origin: "*", allowMethods: ["GET", "HEAD", "OPTIONS"] }));

// Aggregate usage per (day, path) for the /status page. The write runs after
// the response is sent (waitUntil), so it adds no latency, and a tracking
// hiccup is logged rather than failing the real request.
app.use("/*", async (c, next) => {
  await next();
  const path = TRACKED_PATHS.has(c.req.path) ? c.req.path : UNTRACKED_PATH;
  const day = new Date().toISOString().slice(0, 10);
  const status = c.res.status;
  c.executionCtx.waitUntil(
    db.recordEndpointHit(c.env.DB, day, path, status).catch((err) => {
      console.error("failed to record endpoint stat", err);
    })
  );
});

app.get("/health", (c) => c.json({ ok: true, service: "vera-video-backend" }));

const CATALOG_CACHE_CONTROL = "public, max-age=300";

/**
 * The exact form of every stored updated_at, and so of every cursor we hand
 * out: UTC with exactly three fractional digits (toISOString(), and
 * strftime('%Y-%m-%dT%H:%M:%fZ') in migrations).
 */
const STORED_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * updated_at is compared as text, which is only correct between strings of
 * exactly the stored form. A cursor already in that form is used verbatim.
 * Anything else Date.parse accepted is converted to it first. Compared raw,
 * an offset like -08:00 or a bare date sorts wrongly, and so does a UTC time
 * without milliseconds: "…:00Z" sorts *after* "…:00.500Z" ("Z" > "."), so a
 * delta from it would skip every row stamped within that second.
 */
function toCursorForm(raw: string, parsedMs: number): string {
  return STORED_TIMESTAMP.test(raw) ? raw : new Date(parsedMs).toISOString();
}

/**
 * If-None-Match per RFC 9110: `*`, or a comma-separated list of entity tags
 * compared weakly (a W/ prefix on either side is ignored). Our ETags never
 * contain commas or quotes inside, so splitting on commas is safe.
 */
function ifNoneMatchHits(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
  return header.split(",").some((tag) => opaque(tag) === opaque(etag));
}

/**
 * GET /catalog          -> full catalog (every active video, newest first)
 * GET /catalog?since=ts -> only rows touched since `ts`, including removals,
 *                          in pages of about db.MAX_PAGE; `hasMore` says
 *                          whether to sync again with the returned cursor
 *
 * Clients should send back the previous ETag as If-None-Match and, for delta
 * sync, the `cursor` from the last response as `since`.
 */
app.get("/catalog", async (c) => {
  const rawSince = c.req.query("since");

  let since: string | undefined;
  if (rawSince) {
    const ms = Date.parse(rawSince);
    if (Number.isNaN(ms)) {
      return c.json({ error: "`since` must be an ISO 8601 timestamp" }, 400);
    }
    since = toCursorForm(rawSince, ms);
  }

  // One index seek, so an unchanged catalog costs almost nothing to answer.
  const version = await db.catalogVersion(c.env.DB);
  const etagFor = (v: string | null) => `W/"${v ?? "empty"}-${since ?? "full"}"`;

  if (ifNoneMatchHits(c.req.header("If-None-Match"), etagFor(version))) {
    return new Response(null, {
      status: 304,
      headers: { ETag: etagFor(version), "Cache-Control": CATALOG_CACHE_CONTROL },
    });
  }

  // Hono answers HEAD by running this GET handler and dropping the body, so
  // without this a HEAD would build a whole catalog just to discard it. The
  // headers are all a HEAD needs, and they are already known.
  if (c.req.method === "HEAD") {
    return c.body(null, 200, {
      "Content-Type": "application/json",
      ETag: etagFor(version),
      "Cache-Control": CATALOG_CACHE_CONTROL,
    });
  }

  if (since) {
    // A delta's cursor is the last row's updated_at, so the next request
    // resumes exactly where this page stopped.
    const page = await db.catalogSince(c.env.DB, since);
    const body: CatalogResponse = {
      generatedAt: new Date().toISOString(),
      cursor: page.cursor,
      delta: true,
      hasMore: page.hasMore,
      count: page.videos.length,
      videos: page.videos,
    };
    return c.json(body, 200, { ETag: etagFor(version), "Cache-Control": CATALOG_CACHE_CONTROL });
  }

  // Full catalog: stream the snapshot the cron jobs published for exactly
  // this version (see src/snapshot.ts). Without one, build it from D1.
  const headers = { "Content-Type": "application/json", "Cache-Control": CATALOG_CACHE_CONTROL };
  if (version) {
    try {
      const snapshot = await snapshotFor(c.env.CATALOG_SNAPSHOTS, version);
      if (snapshot) return c.body(snapshot, 200, { ...headers, ETag: etagFor(version) });
    } catch (error) {
      // KV trouble must not take the catalog down; D1 can still answer.
      console.error("catalog snapshot read failed", error);
    }
  }
  const built = await buildFullCatalogBody(c.env.DB);
  return c.body(built.body, 200, { ...headers, ETag: etagFor(built.version) });
});

/**
 * Constant-time key check. Both sides are hashed first so the comparison
 * doesn't leak the expected key's length either. A missing or empty
 * configured key never matches: if STATUS_PAGE_KEY isn't set, the page is
 * closed, not open to anyone.
 */
async function statusKeyMatches(given: string | undefined, expected: string | undefined): Promise<boolean> {
  if (!expected || !given) return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

/**
 * Operator-only routes: `?key=` must match STATUS_PAGE_KEY. A wrong or
 * missing key gets the same 404 as an unknown path, so a scanner can't tell
 * the route exists. These routes read thousands of D1 rows per request
 * (/stats counts the active catalog; /status also groups the whole videos
 * table), and the free plan's daily read allowance is shared with the
 * crawler and the app: left public, a few hundred requests a day would use
 * it up and fail every query until the reset. The key rides in the URL, so
 * the response must never be cached anywhere it could leak from.
 */
const OPERATOR_PATHS = ["/stats", "/status"] as const;
for (const path of OPERATOR_PATHS) {
  app.use(path, async (c, next) => {
    if (!(await statusKeyMatches(c.req.query("key"), c.env.STATUS_PAGE_KEY))) {
      return c.json({ error: "not found" }, 404);
    }
    await next();
    c.header("Cache-Control", "private, no-store");
  });
}

/** Crawl history — the tuning surface for the relevance filter and quota use. */
app.get("/stats", async (c) => {
  const [meta, crawls] = await Promise.all([db.catalogMeta(c.env.DB), db.recentCrawls(c.env.DB)]);
  return c.json({ activeVideos: meta.count, lastUpdated: meta.maxUpdated, recentCrawls: crawls });
});

/** Operator dashboard: videos over time, quota burn, errors, endpoint usage. */
app.get("/status", async (c) => {
  const windowDays = parseWindowDays(c.req.query("days"));
  const data = await gatherStatusData(c.env.DB, windowDays);
  // The key gate above has already checked it is present and correct.
  return c.html(renderStatusPage(data, c.req.query("key")!));
});

app.notFound((c) => c.json({ error: "not found" }, 404));

app.onError((error, c) => {
  console.error("unhandled error", error);
  return c.json({ error: "internal error" }, 500);
});

export default {
  fetch: app.fetch,

  // Cron triggers are at-least-once, so both jobs are written to be safe to
  // re-run: discovery upserts by video_id, refresh only rewrites metadata.
  // The job is awaited rather than handed to waitUntil, so a thrown error
  // shows up as a failed cron run instead of an unhandled rejection.
  //
  // Test locally against `wrangler dev` with:
  //   curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=0+*+*+*+*"     # discovery
  //   curl "http://localhost:8787/cdn-cgi/handler/scheduled?cron=45+*+*+*+*"    # refresh
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    const job = jobForCron(controller.cron);
    const result = await (job === "refresh" ? runRefresh(env) : runDiscovery(env));
    console.log(`${job} complete`, result);

    // The jobs are the catalog's only regular writers, so publish its
    // snapshot right after them. A failure here only means full syncs build
    // from D1 until the next run; it must not mark the crawl itself failed.
    try {
      if (await publishCatalogSnapshot(env)) console.log("published catalog snapshot");
    } catch (error) {
      console.error("catalog snapshot publish failed", error);
    }
  },
} satisfies ExportedHandler<Env>;
