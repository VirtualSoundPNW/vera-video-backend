import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as db from "../src/db";

async function reset() {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM videos"),
    env.DB.prepare("DELETE FROM channels"),
    env.DB.prepare("DELETE FROM overrides"),
    env.DB.prepare("DELETE FROM sources"),
  ]);
}

function video(id: string, overrides: Partial<db.UpsertVideo> = {}): db.UpsertVideo {
  return {
    videoId: id,
    title: `Video ${id}`,
    description: "desc",
    channelId: "UCvera",
    channelTitle: "Vera",
    publishedAt: "2026-01-01T00:00:00Z",
    durationSeconds: 120,
    thumbnailUrl: "https://img.test/a.jpg",
    tags: [],
    score: 5,
    status: "active",
    ...overrides,
  };
}

async function readVideo(id: string) {
  return env.DB.prepare("SELECT * FROM videos WHERE video_id = ?").bind(id).first<any>();
}

describe("upsertVideos", () => {
  beforeEach(reset);

  it("inserts a new video", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    const row = await readVideo("a");
    expect(row).toMatchObject({ video_id: "a", title: "Video a", status: "active" });
    expect(row.first_seen).toBe("2026-07-01T00:00:00Z");
  });

  it("preserves first_seen across re-crawls", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    await db.upsertVideos(env.DB, [video("a")], "2026-07-09T00:00:00Z");
    expect((await readVideo("a")).first_seen).toBe("2026-07-01T00:00:00Z");
  });

  // D1 bills every row written. Discovery mostly re-fetches videos it already
  // has, so an unchanged row is left untouched instead of rewritten.
  it("does not write an unchanged row", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    await db.upsertVideos(env.DB, [video("a")], "2026-07-09T00:00:00Z");
    const row = await readVideo("a");
    expect(row.last_seen).toBe("2026-07-01T00:00:00Z");
    expect(row.checked_at).toBe("2026-07-01T00:00:00Z");
  });

  it("writes a row whose content, status or score changed", async () => {
    await db.upsertVideos(env.DB, [video("t"), video("s"), video("n")], "2026-07-01T00:00:00Z");
    await db.upsertVideos(
      env.DB,
      [video("t", { title: "Retitled" }), video("s", { status: "rejected" }), video("n", { score: 9 })],
      "2026-07-09T00:00:00Z"
    );
    for (const id of ["t", "s", "n"]) expect((await readVideo(id)).last_seen).toBe("2026-07-09T00:00:00Z");
    // A score change alone is server-side bookkeeping: written, but not sent to clients.
    expect((await readVideo("n")).updated_at).toBe("2026-07-01T00:00:00Z");
  });

  it("with markChecked, always advances last_seen and checked_at (refresh)", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    await db.upsertVideos(env.DB, [video("a")], "2026-07-09T00:00:00Z", { markChecked: true });
    const row = await readVideo("a");
    expect(row.last_seen).toBe("2026-07-09T00:00:00Z");
    expect(row.checked_at).toBe("2026-07-09T00:00:00Z");
    expect(row.updated_at).toBe("2026-07-01T00:00:00Z");
  });

  // The delta-sync contract: re-crawling unchanged videos must not churn
  // updated_at, or every client would re-download the catalog after each run.
  it("leaves updated_at alone when nothing user-visible changed", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    await db.upsertVideos(env.DB, [video("a")], "2026-07-09T00:00:00Z");
    expect((await readVideo("a")).updated_at).toBe("2026-07-01T00:00:00Z");
  });

  it("advances updated_at when the title changes", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    await db.upsertVideos(env.DB, [video("a", { title: "Retitled" })], "2026-07-09T00:00:00Z");
    expect((await readVideo("a")).updated_at).toBe("2026-07-09T00:00:00Z");
  });

  it("advances updated_at when status changes", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    await db.upsertVideos(env.DB, [video("a", { status: "rejected" })], "2026-07-09T00:00:00Z");
    expect((await readVideo("a")).updated_at).toBe("2026-07-09T00:00:00Z");
  });

  it("advances updated_at when a thumbnail appears", async () => {
    await db.upsertVideos(env.DB, [video("a", { thumbnailUrl: null })], "2026-07-01T00:00:00Z");
    await db.upsertVideos(env.DB, [video("a", { thumbnailUrl: "https://img.test/b.jpg" })], "2026-07-09T00:00:00Z");
    expect((await readVideo("a")).updated_at).toBe("2026-07-09T00:00:00Z");
  });
});

describe("markRemoved", () => {
  beforeEach(reset);

  it("flips status and bumps updated_at so clients learn about it", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    await db.markRemoved(env.DB, ["a"], "2026-07-09T00:00:00Z");

    const row = await readVideo("a");
    expect(row.status).toBe("removed");
    expect(row.updated_at).toBe("2026-07-09T00:00:00Z");
  });

  it("does not re-bump updated_at for an already-removed video", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    await db.markRemoved(env.DB, ["a"], "2026-07-09T00:00:00Z");
    await db.markRemoved(env.DB, ["a"], "2026-07-10T00:00:00Z");
    expect((await readVideo("a")).updated_at).toBe("2026-07-09T00:00:00Z");
  });
});

describe("source rotation", () => {
  beforeEach(reset);

  it("prefers a never-crawled source", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO sources (kind, value, last_crawled_at) VALUES ('search', 'old', '2026-07-01T00:00:00Z')"),
      env.DB.prepare("INSERT INTO sources (kind, value, last_crawled_at) VALUES ('search', 'never', NULL)"),
    ]);
    expect((await db.pickSource(env.DB))!.value).toBe("never");
  });

  it("otherwise picks the least recently crawled", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO sources (kind, value, last_crawled_at) VALUES ('search', 'stale', '2026-07-01T00:00:00Z')"),
      env.DB.prepare("INSERT INTO sources (kind, value, last_crawled_at) VALUES ('search', 'fresh', '2026-07-09T00:00:00Z')"),
    ]);
    expect((await db.pickSource(env.DB))!.value).toBe("stale");
  });

  it("skips disabled sources", async () => {
    await env.DB.prepare("INSERT INTO sources (kind, value, enabled) VALUES ('search', 'off', 0)").run();
    expect(await db.pickSource(env.DB)).toBeNull();
  });

  it("rotates through every source before repeating", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO sources (kind, value) VALUES ('search', 'a')"),
      env.DB.prepare("INSERT INTO sources (kind, value) VALUES ('search', 'b')"),
      env.DB.prepare("INSERT INTO sources (kind, value) VALUES ('search', 'c')"),
    ]);

    const seen: string[] = [];
    for (let i = 0; i < 3; i++) {
      const source = (await db.pickSource(env.DB))!;
      seen.push(source.value);
      // Distinct timestamps: same-millisecond ties would make ordering arbitrary.
      await db.advanceSource(env.DB, source.id, null, `2026-07-0${i + 1}T00:00:00Z`);
    }

    expect([...seen].sort()).toEqual(["a", "b", "c"]);
  });
});

describe("autoPromoteChannels", () => {
  beforeEach(reset);

  async function seedChannel(channelId: string, policy = "neutral", title = "Ch") {
    await env.DB.prepare("INSERT INTO channels (channel_id, title, policy, first_seen) VALUES (?, ?, ?, '2026-01-01T00:00:00Z')")
      .bind(channelId, title, policy)
      .run();
  }

  async function seedActiveVideos(channelId: string, count: number, status = "active") {
    const rows = Array.from({ length: count }, (_, i) =>
      video(`${channelId}-v${i}`, { channelId, status: status as db.UpsertVideo["status"] })
    );
    await db.upsertVideos(env.DB, rows, "2026-07-01T00:00:00Z");
  }

  it("adds a channel_uploads source once a channel reaches the threshold", async () => {
    await seedChannel("UCgood", "neutral", "Good Channel");
    await seedActiveVideos("UCgood", 2);

    expect(await db.autoPromoteChannels(env.DB, 2, ["UCgood"])).toBe(1);

    const row = await env.DB.prepare("SELECT kind, label FROM sources WHERE value = 'UCgood'").first<any>();
    expect(row).toMatchObject({ kind: "channel_uploads", label: "Good Channel uploads (auto)" });
    // Crawl promotion must not touch trust: the filter still applies.
    const channel = await env.DB.prepare("SELECT policy FROM channels WHERE channel_id = 'UCgood'").first<any>();
    expect(channel.policy).toBe("neutral");
  });

  it("only counts active videos, not rejected or removed ones", async () => {
    await seedChannel("UCnoisy");
    await seedActiveVideos("UCnoisy", 1);
    await db.upsertVideos(
      env.DB,
      [video("UCnoisy-r1", { channelId: "UCnoisy", status: "rejected" }), video("UCnoisy-r2", { channelId: "UCnoisy", status: "removed" })],
      "2026-07-01T00:00:00Z"
    );

    expect(await db.autoPromoteChannels(env.DB, 2, ["UCnoisy"])).toBe(0);
  });

  it("never promotes a blocked channel", async () => {
    await seedChannel("UCblocked", "block");
    await seedActiveVideos("UCblocked", 5);

    expect(await db.autoPromoteChannels(env.DB, 2, ["UCblocked"])).toBe(0);
  });

  it("skips channels that are already sources, and is safe to re-run", async () => {
    await seedChannel("UCgood");
    await seedActiveVideos("UCgood", 3);

    expect(await db.autoPromoteChannels(env.DB, 2, ["UCgood"])).toBe(1);
    expect(await db.autoPromoteChannels(env.DB, 2, ["UCgood"])).toBe(0);

    const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM sources WHERE value = 'UCgood'").first<{ n: number }>();
    expect(row!.n).toBe(1);
  });

  it("skips ids that cannot map to an uploads playlist", async () => {
    await seedChannel("HCweirdid");
    await seedActiveVideos("HCweirdid", 3);

    expect(await db.autoPromoteChannels(env.DB, 2, ["HCweirdid"])).toBe(0);
  });

  it("only considers the channels it is given", async () => {
    await seedChannel("UCcrawled");
    await seedChannel("UCelsewhere");
    await seedActiveVideos("UCcrawled", 2);
    await seedActiveVideos("UCelsewhere", 2);

    expect(await db.autoPromoteChannels(env.DB, 2, ["UCcrawled", "UCcrawled"])).toBe(1);

    const { results } = await env.DB.prepare("SELECT value FROM sources WHERE kind = 'channel_uploads'").all<{ value: string }>();
    expect(results.map((r) => r.value)).toEqual(["UCcrawled"]);
  });

  it("does nothing without channel ids", async () => {
    await seedChannel("UCgood");
    await seedActiveVideos("UCgood", 3);

    expect(await db.autoPromoteChannels(env.DB, 2, [])).toBe(0);
  });
});

describe("pickDueSearchSource", () => {
  beforeEach(reset);

  it("returns the stalest search source past the cutoff, never channel sources", async () => {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO sources (kind, value, last_crawled_at) VALUES ('channel_uploads', 'UCa', '2019-01-01T00:00:00Z')"),
      env.DB.prepare("INSERT INTO sources (kind, value, last_crawled_at) VALUES ('search', 'older', '2020-01-01T00:00:00Z')"),
      env.DB.prepare("INSERT INTO sources (kind, value, last_crawled_at) VALUES ('search', 'newer', '2021-01-01T00:00:00Z')"),
    ]);

    expect((await db.pickDueSearchSource(env.DB, "2022-01-01T00:00:00Z"))!.value).toBe("older");
  });

  it("returns null when every search source is inside the interval", async () => {
    await env.DB.prepare("INSERT INTO sources (kind, value, last_crawled_at) VALUES ('search', 'fresh', '2026-01-01T00:00:00Z')").run();
    expect(await db.pickDueSearchSource(env.DB, "2025-01-01T00:00:00Z")).toBeNull();
  });

  it("treats never-crawled search sources as due", async () => {
    await env.DB.prepare("INSERT INTO sources (kind, value) VALUES ('search', 'new')").run();
    expect((await db.pickDueSearchSource(env.DB, "2020-01-01T00:00:00Z"))!.value).toBe("new");
  });
});

describe("stalestVideoIds", () => {
  beforeEach(reset);

  it("returns never-checked videos first and ignores removed ones", async () => {
    await db.upsertVideos(env.DB, [video("never"), video("gone", { status: "removed" })], "2026-07-01T00:00:00Z");
    await env.DB.prepare("UPDATE videos SET checked_at = NULL WHERE video_id = 'never'").run();

    expect(await db.stalestVideoIds(env.DB, 10)).toEqual(["never"]);
  });

  it("honors the batch limit", async () => {
    await db.upsertVideos(
      env.DB,
      Array.from({ length: 5 }, (_, i) => video(`v${i}`)),
      "2026-07-01T00:00:00Z"
    );
    expect(await db.stalestVideoIds(env.DB, 2)).toHaveLength(2);
  });

  it("returns the oldest check first after the never-checked ones", async () => {
    await db.upsertVideos(env.DB, [video("mid")], "2026-07-05T00:00:00Z");
    await db.upsertVideos(env.DB, [video("old")], "2026-07-01T00:00:00Z");
    await db.upsertVideos(env.DB, [video("new")], "2026-07-09T00:00:00Z");
    await db.upsertVideos(env.DB, [video("never")], "2026-07-09T00:00:00Z");
    await env.DB.prepare("UPDATE videos SET checked_at = NULL WHERE video_id = 'never'").run();
    expect(await db.stalestVideoIds(env.DB, 10)).toEqual(["never", "old", "mid", "new"]);
  });

  // Refresh runs hourly; a full scan of the active catalog here was the
  // largest D1 read in the system.
  it("reads the active-only index in order, without sorting", async () => {
    const { results } = await env.DB.prepare(
      `EXPLAIN QUERY PLAN SELECT video_id FROM videos INDEXED BY idx_videos_active_checked
        WHERE status = 'active' ORDER BY checked_at ASC LIMIT 30`
    ).all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join(" | ");
    expect(plan).toContain("idx_videos_active_checked");
    expect(plan).not.toContain("TEMP B-TREE");
  });
});

describe("source rotation — index use", () => {
  it.each([
    `SELECT id FROM sources WHERE enabled = 1 AND kind = 'channel_uploads' AND id NOT IN (1) ORDER BY last_crawled_at ASC LIMIT 1`,
    `SELECT id FROM sources WHERE enabled = 1 AND kind = 'search' AND (last_crawled_at IS NULL OR last_crawled_at < '2026-07-01') ORDER BY last_crawled_at ASC LIMIT 1`,
  ])("orders by index: %s", async (sql) => {
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>();
    const plan = results.map((r) => r.detail).join(" | ");
    expect(plan).toContain("idx_sources_kind_rotation");
    expect(plan).not.toContain("TEMP B-TREE");
  });
});

describe("channels and overrides", () => {
  beforeEach(reset);

  it("records unseen channels as neutral without clobbering existing policy", async () => {
    await db.recordChannels(env.DB, [{ channelId: "UCa", title: "A" }], "2026-07-01T00:00:00Z");
    await env.DB.prepare("UPDATE channels SET policy='allow' WHERE channel_id='UCa'").run();

    // A later crawl sees the same channel again.
    await db.recordChannels(env.DB, [{ channelId: "UCa", title: "A renamed" }], "2026-07-09T00:00:00Z");

    const { policies } = await db.scoringContext(env.DB, [], ["UCa"]);
    expect(policies.get("UCa")).toBe("allow");
  });

  it("reports neutral for channels it has never seen", async () => {
    const { policies } = await db.scoringContext(env.DB, [], ["UCunknown"]);
    expect(policies.get("UCunknown")).toBeUndefined();
  });

  it("looks up overrides by video id", async () => {
    await env.DB.prepare(
      "INSERT INTO overrides (video_id, action, created_at) VALUES ('x', 'exclude', '2026-07-01T00:00:00Z')"
    ).run();
    const { overrides } = await db.scoringContext(env.DB, ["x", "y"], []);
    expect(overrides.get("x")).toBe("exclude");
    expect(overrides.get("y")).toBeUndefined();
  });
});

describe("scoringContext", () => {
  beforeEach(reset);

  it("distinguishes new discoveries from re-crawls", async () => {
    await db.upsertVideos(env.DB, [video("existing")], "2026-07-01T00:00:00Z");
    const { known } = await db.scoringContext(env.DB, ["existing", "brand-new"], []);
    expect(known.has("existing")).toBe(true);
    expect(known.has("brand-new")).toBe(false);
  });

  it("skips the known-ids lookup when asked", async () => {
    await db.upsertVideos(env.DB, [video("existing")], "2026-07-01T00:00:00Z");
    const { known } = await db.scoringContext(env.DB, ["existing"], [], { known: false });
    expect(known.size).toBe(0);
  });

  it("reads all three lookups in one round trip", async () => {
    let batches = 0;
    const counting = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") batches++;
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await db.scoringContext(counting, ["a", "b"], ["UCa"]);
    expect(batches).toBe(1);
  });

  it("handles empty input without querying", async () => {
    const context = await db.scoringContext(env.DB, [], []);
    expect(context.known).toEqual(new Set());
    expect(context.policies).toEqual(new Map());
    expect(context.overrides).toEqual(new Map());
  });
});

describe("storeScored", () => {
  beforeEach(reset);

  it("records the channels and the videos together", async () => {
    await db.storeScored(env.DB, [{ channelId: "UCnew", title: "New" }], [video("v", { channelId: "UCnew" })], "2026-07-01T00:00:00.000Z");

    const channel = await env.DB.prepare("SELECT policy FROM channels WHERE channel_id = 'UCnew'").first<any>();
    const row = await env.DB.prepare("SELECT status FROM videos WHERE video_id = 'v'").first<any>();
    expect(channel.policy).toBe("neutral");
    expect(row.status).toBe("active");
  });
});

describe("status page queries", () => {
  beforeEach(async () => {
    await reset();
    await env.DB.batch([env.DB.prepare("DELETE FROM crawl_log"), env.DB.prepare("DELETE FROM endpoint_stats")]);
  });

  it("buckets videos added by day, ignoring rows older than the window", async () => {
    const today = new Date().toISOString();
    await db.upsertVideos(env.DB, [video("recent")], today);
    await env.DB.prepare("UPDATE videos SET first_seen = ? WHERE video_id = 'recent'").bind(today).run();

    await db.upsertVideos(env.DB, [video("ancient")], today);
    await env.DB.prepare("UPDATE videos SET first_seen = '2000-01-01T00:00:00Z' WHERE video_id = 'ancient'").run();

    const rows = await db.videosAddedByDay(env.DB, 30);
    const total = rows.reduce((sum, r) => sum + r.count, 0);
    expect(total).toBe(1);
  });

  it("sums quota used today across multiple crawl runs", async () => {
    const at = new Date().toISOString();
    const a = await db.startCrawl(env.DB, "discovery", null, at);
    await db.finishCrawl(env.DB, a, { apiUnits: 101, fetched: 0, kept: 0, rejected: 0, added: 0 }, at);
    const b = await db.startCrawl(env.DB, "refresh", null, at);
    await db.finishCrawl(env.DB, b, { apiUnits: 50, fetched: 0, kept: 0, rejected: 0, added: 0 }, at);

    expect(await db.quotaUsedToday(env.DB)).toBe(151);
  });

  it("aggregates refresh checks and removals per day, ignoring discovery runs", async () => {
    const at = new Date().toISOString();
    const refresh = await db.startCrawl(env.DB, "refresh", null, at);
    await db.finishCrawl(env.DB, refresh, { apiUnits: 1, fetched: 30, kept: 25, rejected: 3, added: 0, removed: 2 }, at);
    const discovery = await db.startCrawl(env.DB, "discovery", null, at);
    await db.finishCrawl(env.DB, discovery, { apiUnits: 101, fetched: 50, kept: 40, rejected: 10, added: 5 }, at);

    const rows = await db.refreshActivityByDay(env.DB, 30);
    const checked = rows.reduce((sum, r) => sum + r.checked, 0);
    const removed = rows.reduce((sum, r) => sum + r.removed, 0);
    expect(checked).toBe(30);
    expect(removed).toBe(2);
  });

  it("lists only crawls that recorded an error, most recent first", async () => {
    const at = new Date().toISOString();
    const ok = await db.startCrawl(env.DB, "discovery", null, at);
    await db.finishCrawl(env.DB, ok, { apiUnits: 1, fetched: 0, kept: 0, rejected: 0, added: 0 }, at);
    const bad = await db.startCrawl(env.DB, "discovery", null, at);
    await db.finishCrawl(env.DB, bad, { apiUnits: 1, fetched: 0, kept: 0, rejected: 0, added: 0, error: "boom" }, at);

    const errors = await db.recentCrawlErrors(env.DB, 20);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.error).toBe("boom");
  });

  it("splits the catalog by status", async () => {
    const at = new Date().toISOString();
    await db.upsertVideos(
      env.DB,
      [video("a", { status: "active" }), video("b", { status: "active" }), video("c", { status: "rejected" })],
      at
    );
    expect(await db.videosByStatus(env.DB)).toEqual({ active: 2, removed: 0, rejected: 1 });
  });

  it("increments hits on repeated calls instead of overwriting the row", async () => {
    await db.recordEndpointHit(env.DB, "2026-07-20", "/catalog", 200);
    await db.recordEndpointHit(env.DB, "2026-07-20", "/catalog", 200);
    await db.recordEndpointHit(env.DB, "2026-07-20", "/catalog", 500);

    const row = await env.DB.prepare("SELECT hits, errors FROM endpoint_stats WHERE day = ? AND path = ?")
      .bind("2026-07-20", "/catalog")
      .first<{ hits: number; errors: number }>();
    expect(row).toEqual({ hits: 3, errors: 1 });
  });

  it("reports per-path usage busiest first", async () => {
    const today = new Date().toISOString().slice(0, 10);
    await db.recordEndpointHit(env.DB, today, "/catalog", 200);
    await db.recordEndpointHit(env.DB, today, "/catalog", 200);
    await db.recordEndpointHit(env.DB, today, "/health", 200);

    const usage = await db.endpointUsage(env.DB, 30);
    expect(usage[0]).toMatchObject({ path: "/catalog", hits: 2 });
  });
});

describe("catalogSince paging", () => {
  beforeEach(reset);

  // A crawl writes its whole batch with one timestamp. Cutting a page inside
  // such a group, then resuming from `updated_at > cursor`, would skip the
  // rest of the group forever.
  it("never splits rows that share an updated_at across pages", async () => {
    await db.upsertVideos(env.DB, [video("a"), video("b"), video("c")], "2026-07-01T00:00:00.000Z");
    await db.upsertVideos(env.DB, [video("d")], "2026-07-02T00:00:00.000Z");

    const first = await db.catalogSince(env.DB, "2026-06-01T00:00:00.000Z", 2);
    expect(first.videos.map((v) => v.videoId)).toEqual(["a", "b", "c"]);
    expect(first.cursor).toBe("2026-07-01T00:00:00.000Z");
    expect(first.hasMore).toBe(true);

    const second = await db.catalogSince(env.DB, first.cursor, 2);
    expect(second.videos.map((v) => v.videoId)).toEqual(["d"]);
    expect(second.hasMore).toBe(false);
  });

  it("returns the given since as the cursor when nothing changed", async () => {
    const page = await db.catalogSince(env.DB, "2026-06-01T00:00:00.000Z");
    expect(page).toEqual({ videos: [], cursor: "2026-06-01T00:00:00.000Z", hasMore: false });
  });
});

describe("upsertVideos — publish time", () => {
  beforeEach(reset);

  // A premiere or stream changes publishedAt when it goes live; clients sort by it.
  it("advances updated_at when published_at changes", async () => {
    await db.upsertVideos(env.DB, [video("p")], "2026-07-01T00:00:00Z");
    await db.upsertVideos(env.DB, [video("p", { publishedAt: "2026-06-15T00:00:00Z" })], "2026-07-02T00:00:00Z");
    expect((await readVideo("p")).updated_at).toBe("2026-07-02T00:00:00Z");
  });
});

describe("pickSource exclusions", () => {
  beforeEach(reset);

  it("skips sources already crawled in this run", async () => {
    await env.DB.prepare("INSERT INTO sources (kind, value) VALUES ('channel_uploads', 'UCone'), ('channel_uploads', 'UCtwo')").run();
    const first = await db.pickSource(env.DB, "channel_uploads");
    const second = await db.pickSource(env.DB, "channel_uploads", [first!.id]);
    expect(second!.value).not.toBe(first!.value);
    expect(await db.pickSource(env.DB, "channel_uploads", [first!.id, second!.id])).toBeNull();
  });
});

describe("status page queries — catalog additions", () => {
  beforeEach(reset);

  it("leaves filter-rejected candidates out of 'videos added'", async () => {
    const now = new Date().toISOString();
    await db.upsertVideos(env.DB, [video("kept"), video("junk", { status: "rejected" })], now);
    const rows = await db.videosAddedByDay(env.DB, 30);
    expect(rows.reduce((sum, r) => sum + r.count, 0)).toBe(1);
  });
});
