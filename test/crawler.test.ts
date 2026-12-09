import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDiscovery, runRefresh, jobForCron } from "../src/crawler";

/**
 * The crawler is exercised end-to-end against a stubbed YouTube. Global fetch
 * is stubbed rather than the client module, so URL construction, quota
 * accounting, parsing, scoring and persistence are all really executed.
 */

interface StubVideo {
  id: string;
  title?: string;
  description?: string;
  channelId?: string;
  channelTitle?: string;
  duration?: string;
  privacyStatus?: string;
  embeddable?: boolean;
  ageRestricted?: boolean;
  regionRestriction?: { allowed?: string[]; blocked?: string[] };
}

/** Build a videos.list item as the API would return it. */
function videoItem(v: StubVideo) {
  return {
    id: v.id,
    snippet: {
      title: v.title ?? `Video ${v.id}`,
      description: v.description ?? "",
      channelId: v.channelId ?? "UCsomechannel",
      channelTitle: v.channelTitle ?? "Some Channel",
      publishedAt: "2026-05-01T00:00:00Z",
      thumbnails: { high: { url: `https://i.ytimg.com/${v.id}.jpg` } },
      tags: [],
    },
    contentDetails: {
      duration: v.duration ?? "PT3M0S",
      ...(v.ageRestricted ? { contentRating: { ytRating: "ytAgeRestricted" } } : {}),
      ...(v.regionRestriction ? { regionRestriction: v.regionRestriction } : {}),
    },
    status: {
      privacyStatus: v.privacyStatus ?? "public",
      embeddable: v.embeddable ?? true,
    },
  };
}

interface StubOptions {
  searchIds?: string[];
  nextPageToken?: string | null;
  videos?: StubVideo[];
  failSearch?: boolean;
  /** Fail one endpoint with Google's JSON error envelope, e.g. 400 invalidPageToken. */
  fail?: { path: "search" | "playlistItems"; status: number; reason: string };
}

function googleError(status: number, reason: string) {
  return Response.json({ error: { code: status, message: reason, errors: [{ reason }] } }, { status });
}

const calls: string[] = [];
/** Every stubbed request's full URL, for assertions on query parameters (page tokens, ids). */
const requests: URL[] = [];

function stubYouTube(opts: StubOptions) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      requests.push(url);
      if (opts.fail && url.pathname.endsWith(`/${opts.fail.path}`)) {
        return googleError(opts.fail.status, opts.fail.reason);
      }

      if (url.pathname.endsWith("/search")) {
        if (opts.failSearch) return new Response("quota exceeded", { status: 403 });
        return Response.json({
          items: (opts.searchIds ?? []).map((id) => ({ id: { videoId: id } })),
          nextPageToken: opts.nextPageToken ?? undefined,
        });
      }

      if (url.pathname.endsWith("/playlistItems")) {
        return Response.json({
          items: (opts.searchIds ?? []).map((id) => ({ contentDetails: { videoId: id } })),
          nextPageToken: opts.nextPageToken ?? undefined,
        });
      }

      if (url.pathname.endsWith("/videos")) {
        const requested = new Set((url.searchParams.get("id") ?? "").split(","));
        return Response.json({
          items: (opts.videos ?? []).filter((v) => requested.has(v.id)).map(videoItem),
        });
      }

      throw new Error(`unexpected fetch: ${url}`);
    })
  );
}

async function seedSearchSource(query = "vera project") {
  await env.DB.prepare("INSERT INTO sources (kind, value, label) VALUES ('search', ?, 'test')").bind(query).run();
  return env.DB.prepare("SELECT id FROM sources WHERE value = ?").bind(query).first<{ id: number }>();
}

async function reset() {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM videos"),
    env.DB.prepare("DELETE FROM channels"),
    env.DB.prepare("DELETE FROM overrides"),
    env.DB.prepare("DELETE FROM sources"),
    env.DB.prepare("DELETE FROM crawl_log"),
  ]);
  calls.length = 0;
  requests.length = 0;
}

beforeEach(reset);
afterEach(() => vi.unstubAllGlobals());

describe("runDiscovery", () => {
  it("stores on-topic videos as active and off-topic ones as rejected", async () => {
    await seedSearchSource();
    stubYouTube({
      searchIds: ["keep1", "drop1"],
      videos: [
        { id: "keep1", title: "Band live at The Vera Project" },
        { id: "drop1", title: "Vera Rubin Observatory tour" },
      ],
    });

    const result = await runDiscovery(env);

    expect(result.kept).toBe(1);
    expect(result.rejected).toBe(1);
    expect(result.added).toBe(2);

    const rows = await env.DB.prepare("SELECT video_id, status FROM videos ORDER BY video_id").all<any>();
    expect(rows.results).toEqual([
      { video_id: "drop1", status: "rejected" },
      { video_id: "keep1", status: "active" },
    ]);
  });

  it("hydrates search hits via videos.list rather than trusting search snippets", async () => {
    await seedSearchSource();
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project", duration: "PT1H2M3S" }] });

    await runDiscovery(env);

    expect(calls).toEqual(["/youtube/v3/search", "/youtube/v3/videos"]);
    const row = await env.DB.prepare("SELECT duration_seconds, thumbnail_url FROM videos WHERE video_id='v1'").first<any>();
    expect(row.duration_seconds).toBe(3723);
    expect(row.thumbnail_url).toBe("https://i.ytimg.com/v1.jpg");
  });

  it("accounts for quota: 100 for search plus 1 for hydration", async () => {
    await seedSearchSource();
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project" }] });

    const result = await runDiscovery(env);

    expect(result.apiUnits).toBe(101);
    const log = await env.DB.prepare("SELECT kind, api_units, error FROM crawl_log").first<any>();
    expect(log).toMatchObject({ kind: "discovery", api_units: 101, error: null });
  });

  it("spends no hydration quota when a page returns nothing", async () => {
    await seedSearchSource();
    stubYouTube({ searchIds: [] });

    const result = await runDiscovery(env);

    expect(result.apiUnits).toBe(100);
    expect(calls).toEqual(["/youtube/v3/search"]);
  });

  it("saves the page token so the next run resumes", async () => {
    const source = await seedSearchSource();
    stubYouTube({ searchIds: ["v1"], nextPageToken: "PAGE2", videos: [{ id: "v1", title: "The Vera Project" }] });

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT page_token, last_crawled_at FROM sources WHERE id = ?")
      .bind(source!.id)
      .first<any>();
    expect(row.page_token).toBe("PAGE2");
    expect(row.last_crawled_at).toBeTruthy();
  });

  it("clears the page token at the end of a source so it restarts and finds new uploads", async () => {
    const source = await seedSearchSource();
    await env.DB.prepare("UPDATE sources SET page_token = 'PAGE9' WHERE id = ?").bind(source!.id).run();
    stubYouTube({ searchIds: ["v1"], nextPageToken: null, videos: [{ id: "v1", title: "The Vera Project" }] });

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT page_token FROM sources WHERE id = ?").bind(source!.id).first<any>();
    expect(row.page_token).toBeNull();
  });

  it("records encountered channels as neutral for later review", async () => {
    await seedSearchSource();
    stubYouTube({
      searchIds: ["v1"],
      videos: [{ id: "v1", title: "The Vera Project", channelId: "UCvera", channelTitle: "The Vera Project" }],
    });

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT title, policy FROM channels WHERE channel_id='UCvera'").first<any>();
    expect(row).toMatchObject({ title: "The Vera Project", policy: "neutral" });
  });

  it("honors an allowed channel for an upload that would not score on its own", async () => {
    await seedSearchSource();
    await env.DB.prepare(
      "INSERT INTO channels (channel_id, title, policy, first_seen) VALUES ('UCvera', 'Vera', 'allow', '2026-01-01T00:00:00Z')"
    ).run();
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "Untitled clip 004", channelId: "UCvera" }] });

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT status FROM videos WHERE video_id='v1'").first<any>();
    expect(row.status).toBe("active");
  });

  it("counts re-crawled videos as seen but not newly added", async () => {
    await seedSearchSource();
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project" }] });

    await runDiscovery(env);
    await env.DB.prepare("UPDATE sources SET last_crawled_at = NULL").run();
    const second = await runDiscovery(env);

    expect(second.added).toBe(0);
    expect(second.kept).toBe(1);
  });

  it("uses the cheap playlist endpoint for channel sources", async () => {
    await env.DB.prepare(
      "INSERT INTO sources (kind, value, label) VALUES ('channel_uploads', 'UCabcdefghijklmnopqrstuv', 'uploads')"
    ).run();
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project" }] });

    // A channel source alone costs 2 units, well under the default 100-unit
    // target, so a low target isolates this to exactly one source-pass.
    const result = await runDiscovery({ ...env, DISCOVERY_QUOTA_TARGET: "1" } as unknown as Env);

    expect(calls[0]).toBe("/youtube/v3/playlistItems");
    expect(result.apiUnits).toBe(2); // 1 for the playlist page + 1 for hydration
  });

  it("does nothing when there are no sources", async () => {
    stubYouTube({});
    const result = await runDiscovery(env);
    expect(result).toMatchObject({ apiUnits: 0, fetched: 0 });
    expect(calls).toEqual([]);
  });
});

describe("runDiscovery — spends up to the quota target in one run", () => {
  async function seedChannelSource(value: string) {
    await env.DB.prepare("INSERT INTO sources (kind, value, label) VALUES ('channel_uploads', ?, 'test')")
      .bind(value)
      .run();
  }

  it("keeps crawling additional sources until the target is reached", async () => {
    await seedChannelSource("UCaaaaaaaaaaaaaaaaaaaaaa");
    await seedChannelSource("UCbbbbbbbbbbbbbbbbbbbbbb");
    await seedChannelSource("UCcccccccccccccccccccccc");
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project" }] });

    // 2 units/source (channel_uploads): 2, 4, 6 — needs all 3 to clear a
    // target of 5, since each source alone leaves it unmet.
    const result = await runDiscovery({ ...env, DISCOVERY_QUOTA_TARGET: "5" } as unknown as Env);

    expect(result.apiUnits).toBe(6);
    const log = await env.DB.prepare("SELECT COUNT(*) AS n FROM crawl_log").first<{ n: number }>();
    expect(log!.n).toBe(3); // one crawl_log row per source, not one for the whole run
  });

  it("stops at the per-invocation source cap even if the target isn't met", async () => {
    for (const c of "abcde") await seedChannelSource(`UC${c.repeat(22)}`);
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project" }] });

    // Cheap sources alone would take dozens of visits to reach the (much
    // higher) default target — the safety cap must cut the run off first.
    const result = await runDiscovery(env);

    expect(result.apiUnits).toBe(8); // 4 sources (the cap) x 2 units
    const log = await env.DB.prepare("SELECT COUNT(*) AS n FROM crawl_log").first<{ n: number }>();
    expect(log!.n).toBe(4);
  });

  it("never crawls the same source twice in one run", async () => {
    await seedChannelSource("UCaaaaaaaaaaaaaaaaaaaaaa");
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project" }] });

    const result = await runDiscovery(env);

    expect(result.apiUnits).toBe(2);
    expect(calls.filter((c) => c.endsWith("/playlistItems")).length).toBe(1);
  });
});

describe("runDiscovery — search cadence", () => {
  async function seedChannelSource(value: string, lastCrawledAt: string | null = null) {
    await env.DB.prepare("INSERT INTO sources (kind, value, label, last_crawled_at) VALUES ('channel_uploads', ?, 'test', ?)")
      .bind(value, lastCrawledAt)
      .run();
  }

  it("gives a due search source the run even when a channel source is staler", async () => {
    await seedChannelSource("UCaaaaaaaaaaaaaaaaaaaaaa", "2020-01-01T00:00:00Z");
    const source = await seedSearchSource();
    await env.DB.prepare("UPDATE sources SET last_crawled_at = '2021-01-01T00:00:00Z' WHERE id = ?").bind(source!.id).run();
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project" }] });

    await runDiscovery(env);

    expect(calls[0]).toBe("/youtube/v3/search");
  });

  it("skips search inside SEARCH_INTERVAL_MINUTES and spends the run on channels", async () => {
    const source = await seedSearchSource();
    await env.DB.prepare("UPDATE sources SET last_crawled_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), source!.id)
      .run();
    await seedChannelSource("UCaaaaaaaaaaaaaaaaaaaaaa");
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project" }] });

    await runDiscovery(env);

    expect(calls).not.toContain("/youtube/v3/search");
    expect(calls[0]).toBe("/youtube/v3/playlistItems");
  });

  it("still searches ahead of cadence when there are no channel sources, rather than sitting idle", async () => {
    const source = await seedSearchSource();
    await env.DB.prepare("UPDATE sources SET last_crawled_at = ? WHERE id = ?")
      .bind(new Date().toISOString(), source!.id)
      .run();
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project" }] });

    await runDiscovery(env);

    expect(calls[0]).toBe("/youtube/v3/search");
  });

  it("packs one search plus channel fills into a run when the quota target allows", async () => {
    const source = await seedSearchSource();
    await env.DB.prepare("UPDATE sources SET last_crawled_at = '2020-01-01T00:00:00Z' WHERE id = ?").bind(source!.id).run();
    await seedChannelSource("UCaaaaaaaaaaaaaaaaaaaaaa");
    await seedChannelSource("UCbbbbbbbbbbbbbbbbbbbbbb");
    await seedChannelSource("UCcccccccccccccccccccccc");
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project" }] });

    const result = await runDiscovery({ ...env, DISCOVERY_QUOTA_TARGET: "110" } as unknown as Env);

    // One search (101) + three channel visits (2 each) up to the source cap.
    expect(result.apiUnits).toBe(107);
    expect(calls.filter((c) => c.endsWith("/search")).length).toBe(1);
    expect(calls.filter((c) => c.endsWith("/playlistItems")).length).toBe(3);
  });

  it("never chains a second search into the same run, even with quota to spare", async () => {
    await seedSearchSource("query one");
    await seedSearchSource("query two");
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project" }] });

    const result = await runDiscovery({ ...env, DISCOVERY_QUOTA_TARGET: "500" } as unknown as Env);

    expect(calls.filter((c) => c.endsWith("/search")).length).toBe(1);
    expect(result.apiUnits).toBe(101);
  });
});

describe("runDiscovery — head-only crawling after backfill", () => {
  async function sourceRow(id: number) {
    return env.DB.prepare("SELECT page_token, backfilled_at FROM sources WHERE id = ?").bind(id).first<any>();
  }

  it("keeps walking a source's backlog until the last page", async () => {
    const source = await seedSearchSource();
    await env.DB.prepare("UPDATE sources SET page_token = 'PAGE3' WHERE id = ?").bind(source!.id).run();
    stubYouTube({ searchIds: ["v1"], nextPageToken: "PAGE4", videos: [{ id: "v1", title: "The Vera Project" }] });

    await runDiscovery(env);

    expect(requests[0]!.searchParams.get("pageToken")).toBe("PAGE3");
    expect(await sourceRow(source!.id)).toEqual({ page_token: "PAGE4", backfilled_at: null });
  });

  it("marks a source backfilled when its walk reaches the last page", async () => {
    const source = await seedSearchSource();
    await env.DB.prepare("UPDATE sources SET page_token = 'PAGE9' WHERE id = ?").bind(source!.id).run();
    stubYouTube({ searchIds: ["v1"], nextPageToken: null, videos: [{ id: "v1", title: "The Vera Project" }] });

    await runDiscovery(env);

    const row = await sourceRow(source!.id);
    expect(row.page_token).toBeNull();
    expect(row.backfilled_at).toBeTruthy();
  });

  it("only fetches page 1 of a backfilled source, and never stores a token for it", async () => {
    const source = await seedSearchSource();
    await env.DB.prepare("UPDATE sources SET backfilled_at = '2026-07-01T00:00:00.000Z' WHERE id = ?").bind(source!.id).run();
    // Page 1 has more pages after it; a backfilled source ignores them.
    stubYouTube({ searchIds: ["v1"], nextPageToken: "PAGE2", videos: [{ id: "v1", title: "The Vera Project" }] });

    await runDiscovery(env);

    expect(requests[0]!.searchParams.has("pageToken")).toBe(false);
    // The first backfill time is kept, not overwritten.
    expect(await sourceRow(source!.id)).toEqual({ page_token: null, backfilled_at: "2026-07-01T00:00:00.000Z" });
  });
});

describe("runDiscovery — auto-promotion", () => {
  it("promotes a channel to a channel_uploads source once enough of its videos are accepted", async () => {
    await seedSearchSource();
    stubYouTube({
      searchIds: ["v1", "v2"],
      videos: [
        { id: "v1", title: "Band live at The Vera Project", channelId: "UCprolific", channelTitle: "Prolific" },
        { id: "v2", title: "Encore at The Vera Project", channelId: "UCprolific", channelTitle: "Prolific" },
      ],
    });

    // Pin the target to exactly one search so the run ends before the channel
    // fill would crawl the just-promoted source and set its last_crawled_at.
    await runDiscovery({ ...env, DISCOVERY_QUOTA_TARGET: "101" } as unknown as Env);

    const row = await env.DB.prepare("SELECT kind, label, enabled, last_crawled_at FROM sources WHERE value = 'UCprolific'").first<any>();
    expect(row).toMatchObject({ kind: "channel_uploads", label: "Prolific uploads (auto)", enabled: 1 });
    // Never crawled, so it goes to the head of the channel rotation.
    expect(row.last_crawled_at).toBeNull();
  });

  it("does not promote a channel still below AUTO_PROMOTE_MIN_ACTIVE", async () => {
    await seedSearchSource();
    stubYouTube({
      searchIds: ["v1", "v2"],
      videos: [
        { id: "v1", title: "Band live at The Vera Project", channelId: "UConehit", channelTitle: "One Hit" },
        { id: "v2", title: "Vera Rubin Observatory tour", channelId: "UConehit", channelTitle: "One Hit" },
      ],
    });

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT id FROM sources WHERE value = 'UConehit'").first();
    expect(row).toBeNull();
  });

  it("promotes a channel whose earlier accepted video and this search's video together reach the threshold", async () => {
    await seedSearchSource();
    stubYouTube({
      searchIds: ["v1"],
      videos: [{ id: "v1", title: "Band live at The Vera Project", channelId: "UCreturning", channelTitle: "Returning" }],
    });
    // One accepted video from an earlier crawl.
    await env.DB.prepare(
      `INSERT INTO videos (video_id, title, channel_id, published_at, status, first_seen, last_seen, updated_at)
       VALUES ('earlier', 'Earlier', 'UCreturning', '2026-01-01T00:00:00Z', 'active',
               '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z')`
    ).run();

    await runDiscovery({ ...env, DISCOVERY_QUOTA_TARGET: "101" } as unknown as Env);

    const row = await env.DB.prepare("SELECT kind FROM sources WHERE value = 'UCreturning'").first();
    expect(row).toMatchObject({ kind: "channel_uploads" });
  });
});

describe("runDiscovery — failure handling", () => {
  it("logs the error instead of throwing", async () => {
    await seedSearchSource();
    stubYouTube({ failSearch: true });

    const result = await runDiscovery(env);

    expect(result.error).toMatch(/403/);
    const log = await env.DB.prepare("SELECT error, finished_at FROM crawl_log").first<any>();
    expect(log.error).toMatch(/403/);
    expect(log.finished_at).toBeTruthy();
  });

  // YouTube bills the request, not the response, so a failed search still costs
  // 100 units. Recording 0 would make the log understate real quota burn.
  it("still charges quota for a failed call", async () => {
    await seedSearchSource();
    stubYouTube({ failSearch: true });

    const result = await runDiscovery(env);

    expect(result.apiUnits).toBe(100);
    const log = await env.DB.prepare("SELECT api_units FROM crawl_log").first<any>();
    expect(log.api_units).toBe(100);
  });

  // A source that always errors must not sit at the head of the rotation
  // forever and starve every other source.
  it("still advances the rotation so one broken source cannot wedge it", async () => {
    const source = await seedSearchSource();
    stubYouTube({ failSearch: true });

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT last_crawled_at FROM sources WHERE id = ?").bind(source!.id).first<any>();
    expect(row.last_crawled_at).toBeTruthy();
  });

  it("preserves the page token on failure so no page is skipped", async () => {
    const source = await seedSearchSource();
    await env.DB.prepare("UPDATE sources SET page_token = 'PAGE5' WHERE id = ?").bind(source!.id).run();
    stubYouTube({ failSearch: true });

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT page_token FROM sources WHERE id = ?").bind(source!.id).first<any>();
    expect(row.page_token).toBe("PAGE5");
  });
});

describe("runRefresh", () => {
  async function seedActive(id: string, title = "The Vera Project set") {
    await env.DB.prepare(
      `INSERT INTO videos (video_id, title, description, channel_id, channel_title, published_at,
         duration_seconds, thumbnail_url, tags, score, status, first_seen, last_seen, updated_at, checked_at)
       VALUES (?, ?, '', 'UCvera', 'Vera', '2026-01-01T00:00:00Z', 60, NULL, '[]', 5, 'active',
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL)`
    )
      .bind(id, title)
      .run();
  }

  it("marks videos YouTube no longer returns as removed", async () => {
    await seedActive("gone");
    stubYouTube({ videos: [] }); // videos.list returns nothing for it

    const result = await runRefresh(env);

    expect(result.apiUnits).toBe(1);
    expect(result.removed).toBe(1);
    const row = await env.DB.prepare("SELECT status FROM videos WHERE video_id='gone'").first<any>();
    expect(row.status).toBe("removed");

    const log = await env.DB.prepare("SELECT removed FROM crawl_log").first<any>();
    expect(log.removed).toBe(1);
  });

  it("refreshes metadata for videos that still exist", async () => {
    await seedActive("v1", "Old title");
    stubYouTube({ videos: [{ id: "v1", title: "The Vera Project — remastered", duration: "PT10M" }] });

    await runRefresh(env);

    const row = await env.DB.prepare("SELECT title, duration_seconds, checked_at FROM videos WHERE video_id='v1'").first<any>();
    expect(row.title).toBe("The Vera Project — remastered");
    expect(row.duration_seconds).toBe(600);
    expect(row.checked_at).toBeTruthy();
  });

  // Retuning the filter (or adding an override) has to be able to retire rows
  // that were accepted under the old rules.
  it("re-applies the filter, retiring a video that no longer qualifies", async () => {
    await seedActive("v1");
    stubYouTube({ videos: [{ id: "v1", title: "Vera Rubin Observatory tour" }] });

    await runRefresh(env);

    const row = await env.DB.prepare("SELECT status FROM videos WHERE video_id='v1'").first<any>();
    expect(row.status).toBe("rejected");
  });

  it("applies a manual include added after the fact", async () => {
    await seedActive("v1");
    await env.DB.prepare(
      "INSERT INTO overrides (video_id, action, created_at) VALUES ('v1', 'exclude', '2026-01-01T00:00:00Z')"
    ).run();
    stubYouTube({ videos: [{ id: "v1", title: "The Vera Project" }] });

    await runRefresh(env);

    const row = await env.DB.prepare("SELECT status FROM videos WHERE video_id='v1'").first<any>();
    expect(row.status).toBe("rejected");
  });

  // A livestream that ends and turns private is still returned by videos.list
  // with full metadata — absence alone can't catch it, which is why reports of
  // "video unavailable" skew toward [LIVE]-titled videos.
  it("marks a video removed when it comes back private, even though it still exists", async () => {
    await seedActive("v1");
    stubYouTube({ videos: [{ id: "v1", title: "The Vera Project", privacyStatus: "private" }] });

    await runRefresh(env);

    const row = await env.DB.prepare("SELECT status FROM videos WHERE video_id='v1'").first<any>();
    expect(row.status).toBe("removed");
  });

  it("marks a video removed when embedding has been disabled", async () => {
    await seedActive("v1");
    stubYouTube({ videos: [{ id: "v1", title: "The Vera Project", embeddable: false }] });

    await runRefresh(env);

    const row = await env.DB.prepare("SELECT status FROM videos WHERE video_id='v1'").first<any>();
    expect(row.status).toBe("removed");
  });

  it("does not treat an unlisted video as unavailable", async () => {
    await seedActive("v1");
    stubYouTube({ videos: [{ id: "v1", title: "The Vera Project", privacyStatus: "unlisted" }] });

    await runRefresh(env);

    const row = await env.DB.prepare("SELECT status FROM videos WHERE video_id='v1'").first<any>();
    expect(row.status).toBe("active");
  });

  it("skips the API entirely when there is nothing to refresh", async () => {
    stubYouTube({ videos: [] });
    const result = await runRefresh(env);
    expect(result.apiUnits).toBe(0);
    expect(calls).toEqual([]);
  });

  it("logs failures rather than throwing", async () => {
    await seedActive("v1");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));

    const result = await runRefresh(env);

    expect(result.error).toMatch(/500/);
  });
});

describe("jobForCron", () => {
  it("routes the :00 hourly schedule to discovery and :45 to refresh", () => {
    expect(jobForCron("45 * * * *")).toBe("refresh");
    expect(jobForCron("0 * * * *")).toBe("discovery");
  });

  // A silent default would turn refresh into a second discovery if its
  // schedule were changed in wrangler.jsonc alone.
  it("throws for a cron expression it doesn't know", () => {
    expect(() => jobForCron("45 3 * * *")).toThrow(/no job is mapped/);
  });
});

describe("runDiscovery — playability", () => {
  it("stores a relevant but non-embeddable video as removed, never active", async () => {
    await seedSearchSource();
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project", embeddable: false }] });

    const result = await runDiscovery(env);

    const row = await env.DB.prepare("SELECT status FROM videos WHERE video_id = 'v1'").first<any>();
    expect(row.status).toBe("removed");
    expect(result).toMatchObject({ kept: 0, removed: 1 });
  });

  // Previously every channel revisit flipped such a video back to active,
  // and every flip made clients download it again.
  it("does not revive a video refresh already removed as unplayable", async () => {
    await seedSearchSource();
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project", privacyStatus: "private" }] });
    await env.DB.prepare(
      // Same metadata the stub returns, so only a status flip could move updated_at.
      `INSERT INTO videos (video_id, title, description, channel_id, channel_title, published_at,
         duration_seconds, thumbnail_url, tags, score, status, first_seen, last_seen, updated_at)
       VALUES ('v1', 'The Vera Project', '', 'UCsomechannel', 'Some Channel', '2026-05-01T00:00:00Z',
         180, 'https://i.ytimg.com/v1.jpg', '[]', 5,
         'removed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`
    ).run();

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT status, updated_at FROM videos WHERE video_id = 'v1'").first<any>();
    expect(row.status).toBe("removed");
    expect(row.updated_at).toBe("2026-01-02T00:00:00.000Z");
  });

  it("stores an age-restricted video as removed", async () => {
    await seedSearchSource();
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "The Vera Project", ageRestricted: true }] });

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT status FROM videos WHERE video_id = 'v1'").first<any>();
    expect(row.status).toBe("removed");
  });

  it("still rejects an off-topic unplayable video rather than calling it removed", async () => {
    await seedSearchSource();
    stubYouTube({ searchIds: ["v1"], videos: [{ id: "v1", title: "Vera Rubin Observatory", embeddable: false }] });

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT status FROM videos WHERE video_id = 'v1'").first<any>();
    expect(row.status).toBe("rejected");
  });
});

describe("runDiscovery — source failures", () => {
  async function seedChannelSource(value = "UCaaaaaaaaaaaaaaaaaaaaaa") {
    await env.DB.prepare("INSERT INTO sources (kind, value, label) VALUES ('channel_uploads', ?, 'test')").bind(value).run();
    return env.DB.prepare("SELECT id FROM sources WHERE value = ?").bind(value).first<{ id: number }>();
  }

  it("starts a source over from page 1 when its saved page token is rejected", async () => {
    const source = await seedSearchSource();
    await env.DB.prepare("UPDATE sources SET page_token = 'EXPIRED' WHERE id = ?").bind(source!.id).run();
    stubYouTube({ fail: { path: "search", status: 400, reason: "invalidPageToken" } });

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT page_token, consecutive_failures, enabled FROM sources WHERE id = ?")
      .bind(source!.id)
      .first<any>();
    expect(row).toEqual({ page_token: null, consecutive_failures: 0, enabled: 1 });
  });

  it("disables a source after repeated client errors, and logs each one", async () => {
    const source = await seedChannelSource();
    await env.DB.prepare("UPDATE sources SET consecutive_failures = 9 WHERE id = ?").bind(source!.id).run();
    stubYouTube({ fail: { path: "playlistItems", status: 404, reason: "playlistNotFound" } });

    const result = await runDiscovery(env);

    expect(result.error).toMatch(/404/);
    const row = await env.DB.prepare("SELECT consecutive_failures, enabled FROM sources WHERE id = ?")
      .bind(source!.id)
      .first<any>();
    expect(row).toEqual({ consecutive_failures: 10, enabled: 0 });
  });

  it("gives a source re-enabled by hand a fresh failure streak", async () => {
    const source = await seedChannelSource();
    await env.DB.prepare("UPDATE sources SET consecutive_failures = 10, enabled = 0 WHERE id = ?").bind(source!.id).run();

    // The operator re-enables it (e.g. from a migration).
    await env.DB.prepare("UPDATE sources SET enabled = 1 WHERE id = ?").bind(source!.id).run();
    stubYouTube({ fail: { path: "playlistItems", status: 404, reason: "playlistNotFound" } });
    await runDiscovery(env);

    // One failure is one failure, not an instant re-disable.
    const row = await env.DB.prepare("SELECT consecutive_failures, enabled FROM sources WHERE id = ?")
      .bind(source!.id)
      .first<any>();
    expect(row).toEqual({ consecutive_failures: 1, enabled: 1 });
  });

  it("does not count server errors against the source", async () => {
    const source = await seedChannelSource();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 503 })));

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT consecutive_failures, enabled FROM sources WHERE id = ?")
      .bind(source!.id)
      .first<any>();
    expect(row).toEqual({ consecutive_failures: 0, enabled: 1 });
  });

  it("resets the failure streak after a success", async () => {
    const source = await seedChannelSource();
    await env.DB.prepare("UPDATE sources SET consecutive_failures = 5 WHERE id = ?").bind(source!.id).run();
    stubYouTube({ searchIds: [] });

    await runDiscovery(env);

    const row = await env.DB.prepare("SELECT consecutive_failures FROM sources WHERE id = ?").bind(source!.id).first<any>();
    expect(row.consecutive_failures).toBe(0);
  });

  it("ends the run once YouTube reports the daily quota exhausted", async () => {
    await seedChannelSource("UCaaaaaaaaaaaaaaaaaaaaaa");
    await seedChannelSource("UCbbbbbbbbbbbbbbbbbbbbbb");
    await seedChannelSource("UCcccccccccccccccccccccc");
    stubYouTube({ fail: { path: "playlistItems", status: 403, reason: "quotaExceeded" } });

    await runDiscovery(env);

    expect(calls.filter((c) => c.endsWith("/playlistItems")).length).toBe(1);
    const rows = await env.DB.prepare("SELECT consecutive_failures FROM sources").all<any>();
    expect(rows.results.every((r: any) => r.consecutive_failures === 0)).toBe(true);
  });

  it("sends the API key in a header, never in the URL", async () => {
    await seedSearchSource();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ items: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await runDiscovery(env);

    const [input, init] = fetchMock.mock.calls[0]!;
    expect(new URL(String(input)).searchParams.has("key")).toBe(false);
    expect(new Headers(init?.headers).get("X-Goog-Api-Key")).toBe(env.YOUTUBE_API_KEY);
  });
});

describe("runRefresh — scoring lookups", () => {
  it("neither records channels nor counts additions, since every video is already stored", async () => {
    await env.DB.prepare(
      `INSERT INTO videos (video_id, title, channel_id, published_at, status, first_seen, last_seen, updated_at)
       VALUES ('v1', 'The Vera Project set', 'UCunrecorded', '2026-01-01T00:00:00Z', 'active',
         '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`
    ).run();
    stubYouTube({ videos: [{ id: "v1", title: "The Vera Project set", channelId: "UCunrecorded" }] });

    const result = await runRefresh(env);

    expect(result.added).toBe(0);
    expect(result.kept).toBe(1);
    const channels = await env.DB.prepare("SELECT COUNT(*) AS n FROM channels").first<{ n: number }>();
    expect(channels!.n).toBe(0);
  });
});

describe("runRefresh — removed videos", () => {
  async function seed(id: string, status: string, checkedAt: string | null) {
    await env.DB.prepare(
      `INSERT INTO videos (video_id, title, channel_id, published_at, status, first_seen, last_seen, updated_at, checked_at)
       VALUES (?, 'The Vera Project set', 'UCvera', '2026-01-01T00:00:00Z', ?,
         '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ?)`
    )
      .bind(id, status, checkedAt)
      .run();
  }

  async function row(id: string) {
    return env.DB.prepare("SELECT status, updated_at, checked_at FROM videos WHERE video_id = ?").bind(id).first<any>();
  }

  it("re-checks removed videos in the same call, at no extra quota", async () => {
    await seed("active1", "active", null);
    await seed("removed1", "removed", "2026-02-01T00:00:00.000Z");
    stubYouTube({ videos: [{ id: "active1", title: "The Vera Project set" }] });

    const result = await runRefresh(env);

    expect(result.apiUnits).toBe(1);
    expect(calls).toEqual(["/youtube/v3/videos"]);
    expect(requests[0]!.searchParams.get("id")!.split(",").sort()).toEqual(["active1", "removed1"]);
    expect(result.fetched).toBe(2);
    // Still gone, but not newly removed.
    expect(result.removed).toBe(0);
  });

  it("restores a removed video that is playable again", async () => {
    await seed("back", "removed", "2026-02-01T00:00:00.000Z");
    stubYouTube({ videos: [{ id: "back", title: "Band live at The Vera Project" }] });

    await runRefresh(env);

    const r = await row("back");
    expect(r.status).toBe("active");
    // Clients must receive it again.
    expect(r.updated_at > "2026-01-01T00:00:00.000Z").toBe(true);
  });

  it("only moves checked_at for a removed video that is still unplayable", async () => {
    await seed("still-gone", "removed", "2026-02-01T00:00:00.000Z");
    await seed("still-private", "removed", "2026-02-01T00:00:00.000Z");
    stubYouTube({ videos: [{ id: "still-private", title: "The Vera Project set", privacyStatus: "private" }] });

    await runRefresh(env);

    for (const id of ["still-gone", "still-private"]) {
      const r = await row(id);
      expect(r.status).toBe("removed");
      expect(r.updated_at).toBe("2026-01-01T00:00:00.000Z");
      expect(r.checked_at > "2026-02-01T00:00:00.000Z").toBe(true);
    }
  });

  it("re-checks the stalest removed videos first, a few per run", async () => {
    for (let i = 0; i < 12; i++) {
      await seed(`r${String(i).padStart(2, "0")}`, "removed", `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`);
    }
    stubYouTube({ videos: [] });

    await runRefresh(env);

    const ids = requests[0]!.searchParams.get("id")!.split(",");
    expect(ids).toHaveLength(10);
    expect(ids).not.toContain("r10");
    expect(ids).not.toContain("r11");
  });
});

describe("runRefresh — bookkeeping", () => {
  it("counts every re-checked id, including ones YouTube no longer returns", async () => {
    for (const id of ["a", "b", "c"]) {
      await env.DB.prepare(
        `INSERT INTO videos (video_id, title, channel_id, published_at, status, first_seen, last_seen, updated_at)
         VALUES (?, 'The Vera Project set', 'UCvera', '2026-01-01T00:00:00Z', 'active',
           '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
      )
        .bind(id)
        .run();
    }
    stubYouTube({ videos: [{ id: "a", title: "The Vera Project set" }] });

    const result = await runRefresh(env);

    expect(result.fetched).toBe(3);
    expect(result.removed).toBe(2);
  });

  it("prunes crawl history older than the retention window", async () => {
    await env.DB.prepare("INSERT INTO crawl_log (kind, started_at) VALUES ('discovery', '2020-01-01T00:00:00Z')").run();
    stubYouTube({ videos: [] });

    await runRefresh(env);

    const old = await env.DB.prepare("SELECT COUNT(*) AS n FROM crawl_log WHERE started_at < '2021-01-01'").first<any>();
    expect(old.n).toBe(0);
    const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM crawl_log").first<any>();
    expect(recent.n).toBe(1); // this run's own row
  });
});
