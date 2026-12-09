import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as db from "../src/db";
import type { CatalogResponse } from "../src/types";

async function reset() {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM videos"),
    env.DB.prepare("DELETE FROM channels"),
    env.DB.prepare("DELETE FROM overrides"),
    env.DB.prepare("DELETE FROM crawl_log"),
  ]);
}

function video(id: string, overrides: Partial<db.UpsertVideo> = {}): db.UpsertVideo {
  return {
    videoId: id,
    title: `Video ${id}`,
    description: "",
    channelId: "UCvera",
    channelTitle: "Vera",
    publishedAt: "2026-01-01T00:00:00Z",
    durationSeconds: 120,
    thumbnailUrl: null,
    tags: [],
    score: 5,
    status: "active",
    ...overrides,
  };
}

describe("GET /health", () => {
  it("reports ok", async () => {
    const res = await SELF.fetch("https://backend.test/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });
});

describe("GET /catalog", () => {
  beforeEach(reset);

  it("returns an empty catalog before any crawl", async () => {
    const res = await SELF.fetch("https://backend.test/catalog");
    expect(res.status).toBe(200);
    const body = (await res.json()) as CatalogResponse;
    expect(body.count).toBe(0);
    expect(body.videos).toEqual([]);
    expect(body.delta).toBe(false);
  });

  it("returns active videos newest first, and hides rejected ones", async () => {
    await db.upsertVideos(
      env.DB,
      [
        video("old", { publishedAt: "2025-01-01T00:00:00Z" }),
        video("new", { publishedAt: "2026-06-01T00:00:00Z" }),
        video("junk", { status: "rejected" }),
      ],
      "2026-07-01T00:00:00Z"
    );

    const res = await SELF.fetch("https://backend.test/catalog");
    const body = (await res.json()) as CatalogResponse;

    expect(body.videos.map((v) => v.videoId)).toEqual(["new", "old"]);
    expect(body.count).toBe(2);
  });

  it("round-trips tags as an array", async () => {
    await db.upsertVideos(env.DB, [video("t", { tags: ["seattle", "all ages"] })], "2026-07-01T00:00:00Z");
    const body = (await SELF.fetch("https://backend.test/catalog").then((r) => r.json())) as CatalogResponse;
    expect(body.videos[0]!.tags).toEqual(["seattle", "all ages"]);
  });

  it("serves 304 when the client's ETag still matches", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");

    const first = await SELF.fetch("https://backend.test/catalog");
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();

    const second = await SELF.fetch("https://backend.test/catalog", { headers: { "If-None-Match": etag! } });
    expect(second.status).toBe(304);
  });

  it("matches an ETag inside an If-None-Match list, and *", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00.000Z");
    const etag = (await SELF.fetch("https://backend.test/catalog")).headers.get("ETag")!;

    for (const header of [`W/"something-else", ${etag}`, etag.replace(/^W\//, ""), "*"]) {
      const res = await SELF.fetch("https://backend.test/catalog", { headers: { "If-None-Match": header } });
      expect(res.status, header).toBe(304);
    }
    const miss = await SELF.fetch("https://backend.test/catalog", { headers: { "If-None-Match": 'W/"stale-full"' } });
    expect(miss.status).toBe(200);
  });

  it("answers HEAD with headers only, without building the catalog", async () => {
    // A version no snapshot test uses, so a stored snapshot can't answer instead.
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00.123Z");
    const get = await SELF.fetch("https://backend.test/catalog");

    // If HEAD still ran the full path, this would be a D1 error, not a 200.
    await env.DB.prepare("ALTER TABLE videos RENAME COLUMN tags TO tags_hidden").run();
    try {
      const head = await SELF.fetch("https://backend.test/catalog", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("ETag")).toBe(get.headers.get("ETag"));
      expect(await head.text()).toBe("");
    } finally {
      await env.DB.prepare("ALTER TABLE videos RENAME COLUMN tags_hidden TO tags").run();
    }
  });

  it("changes the ETag once the catalog changes", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    const before = (await SELF.fetch("https://backend.test/catalog")).headers.get("ETag");

    await db.upsertVideos(env.DB, [video("b")], "2026-07-02T00:00:00Z");
    const after = (await SELF.fetch("https://backend.test/catalog")).headers.get("ETag");

    expect(after).not.toBe(before);
  });

  // The app treats a full response as the whole catalog and marks anything
  // missing from it removed, so a capped full response would delete videos
  // from installed apps.
  it("returns every active video, even past the delta page size", async () => {
    const total = db.MAX_PAGE + 50;
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO videos (video_id, title, channel_id, published_at, status, first_seen, last_seen, updated_at)
       SELECT 'v' || i, 'Video ' || i, 'UCvera', '2026-01-01T00:00:00Z', 'active',
              '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z', '2026-07-01T00:00:00.000Z'
         FROM n`
    )
      .bind(total)
      .run();

    const body = (await SELF.fetch("https://backend.test/catalog").then((r) => r.json())) as CatalogResponse;

    expect(body.count).toBe(total);
    expect(body.hasMore).toBe(false);
  });

  // Most of each crawl's writes are candidates rejected on first sight. They
  // never reach clients, so they must not invalidate every client's ETag.
  it("keeps the ETag when only first-sight rejects are added", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    const before = (await SELF.fetch("https://backend.test/catalog")).headers.get("ETag");

    await db.upsertVideos(env.DB, [video("junk", { status: "rejected" })], "2026-07-02T00:00:00Z");
    const after = await SELF.fetch("https://backend.test/catalog", { headers: { "If-None-Match": before! } });

    expect(after.status).toBe(304);
  });

  it("changes the ETag when an active video is rejected", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    const before = (await SELF.fetch("https://backend.test/catalog")).headers.get("ETag");

    await db.upsertVideos(env.DB, [video("a", { status: "rejected" })], "2026-07-02T00:00:00Z");
    const after = (await SELF.fetch("https://backend.test/catalog")).headers.get("ETag");

    expect(after).not.toBe(before);
  });

  it("changes the ETag when a video is removed", async () => {
    await db.upsertVideos(env.DB, [video("a"), video("b")], "2026-07-01T00:00:00Z");
    const before = (await SELF.fetch("https://backend.test/catalog")).headers.get("ETag");

    await db.markRemoved(env.DB, ["b"], "2026-07-02T00:00:00Z");
    const after = (await SELF.fetch("https://backend.test/catalog")).headers.get("ETag");

    expect(after).not.toBe(before);
  });

  it("rejects a malformed since parameter", async () => {
    const res = await SELF.fetch("https://backend.test/catalog?since=yesterday");
    expect(res.status).toBe(400);
  });
});

describe("GET /catalog?since= (delta sync)", () => {
  beforeEach(reset);

  it("returns only rows touched after the cursor", async () => {
    await db.upsertVideos(env.DB, [video("old")], "2026-07-01T00:00:00Z");
    await db.upsertVideos(env.DB, [video("fresh")], "2026-07-05T00:00:00Z");

    const res = await SELF.fetch("https://backend.test/catalog?since=2026-07-03T00:00:00Z");
    const body = (await res.json()) as CatalogResponse;

    expect(body.delta).toBe(true);
    expect(body.videos.map((v) => v.videoId)).toEqual(["fresh"]);
  });

  it("includes removals so clients can prune", async () => {
    await db.upsertVideos(env.DB, [video("gone")], "2026-07-01T00:00:00Z");
    await db.markRemoved(env.DB, ["gone"], "2026-07-05T00:00:00Z");

    const body = (await SELF.fetch("https://backend.test/catalog?since=2026-07-03T00:00:00Z").then((r) =>
      r.json()
    )) as CatalogResponse;

    expect(body.videos).toHaveLength(1);
    expect(body.videos[0]).toMatchObject({ videoId: "gone", status: "removed" });
  });

  it("includes videos rejected after being active, so clients hide them", async () => {
    await db.upsertVideos(env.DB, [video("demoted")], "2026-07-01T00:00:00Z");
    await db.upsertVideos(env.DB, [video("demoted", { status: "rejected", score: -100 })], "2026-07-05T00:00:00Z");

    const body = (await SELF.fetch("https://backend.test/catalog?since=2026-07-03T00:00:00Z").then((r) =>
      r.json()
    )) as CatalogResponse;

    expect(body.videos).toHaveLength(1);
    expect(body.videos[0]).toMatchObject({ videoId: "demoted", status: "rejected" });
  });

  it("never sends videos rejected at first discovery", async () => {
    await db.upsertVideos(env.DB, [video("junk", { status: "rejected" })], "2026-07-05T00:00:00Z");
    // Re-crawled unchanged later: updated_at stays at first_seen.
    await db.upsertVideos(env.DB, [video("junk", { status: "rejected" })], "2026-07-06T00:00:00Z");

    const body = (await SELF.fetch("https://backend.test/catalog?since=2026-07-03T00:00:00Z").then((r) =>
      r.json()
    )) as CatalogResponse;

    expect(body.count).toBe(0);
  });

  it("compares a since with a UTC offset by the instant it names, not as text", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-05T02:00:00.000Z");

    // 2026-07-04T20:00-08:00 is 2026-07-05T04:00Z: after the row's update.
    // Compared raw as text it would sort before it and wrongly include it.
    const body = (await SELF.fetch(
      `https://backend.test/catalog?since=${encodeURIComponent("2026-07-04T20:00:00-08:00")}`
    ).then((r) => r.json())) as CatalogResponse;

    expect(body.count).toBe(0);
  });

  it("doesn't skip rows within the second a whole-second cursor names", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-05T02:00:00.500Z");

    // "…:00Z" sorts after "…:00.500Z" as text; normalized it doesn't.
    const body = (await SELF.fetch("https://backend.test/catalog?since=2026-07-05T02:00:00Z").then((r) =>
      r.json()
    )) as CatalogResponse;

    expect(body.videos.map((v) => v.videoId)).toEqual(["a"]);
  });

  it("uses a cursor in the stored form verbatim", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-05T02:00:00.500Z");

    const at = await SELF.fetch("https://backend.test/catalog?since=2026-07-05T02:00:00.500Z").then((r) => r.json());
    const before = await SELF.fetch("https://backend.test/catalog?since=2026-07-05T02:00:00.499Z").then((r) => r.json());

    expect((at as CatalogResponse).count).toBe(0);
    expect((before as CatalogResponse).count).toBe(1);
  });

  it("reports hasMore=false when the delta fits in one page", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-05T00:00:00Z");
    const body = (await SELF.fetch("https://backend.test/catalog?since=2026-07-03T00:00:00Z").then((r) =>
      r.json()
    )) as CatalogResponse;
    expect(body.hasMore).toBe(false);
  });

  it("hands back a cursor that yields an empty delta when nothing changed", async () => {
    // Stored the way production stores it: always with milliseconds.
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00.000Z");

    const full = (await SELF.fetch("https://backend.test/catalog").then((r) => r.json())) as CatalogResponse;
    expect(full.cursor).toBeTruthy();

    const delta = (await SELF.fetch(`https://backend.test/catalog?since=${encodeURIComponent(full.cursor!)}`).then((r) =>
      r.json()
    )) as CatalogResponse;

    expect(delta.count).toBe(0);
  });
});

describe("GET /stats", () => {
  beforeEach(reset);

  it("reports catalog size and crawl history", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00Z");
    const id = await db.startCrawl(env.DB, "discovery", null, "2026-07-01T00:00:00Z");
    await db.finishCrawl(
      env.DB,
      id,
      { apiUnits: 101, fetched: 50, kept: 4, rejected: 46, added: 4 },
      "2026-07-01T00:00:05Z"
    );

    const res = await SELF.fetch(`https://backend.test/stats?key=${env.STATUS_PAGE_KEY}`);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const body = (await res.json()) as any;
    expect(body.activeVideos).toBe(1);
    expect(body.recentCrawls).toHaveLength(1);
    expect(body.recentCrawls[0]).toMatchObject({ api_units: 101, kept: 4, rejected: 46 });
    expect(body.lastUpdated).toBe("2026-07-01T00:00:00Z");
  });

  // It reads thousands of rows per request, so it must not be open to anyone.
  it("404s like an unknown route without the key", async () => {
    for (const url of ["https://backend.test/stats", "https://backend.test/stats?key=wrong"]) {
      const res = await SELF.fetch(url);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not found" });
    }
  });
});

describe("unknown routes", () => {
  it("404s as JSON", async () => {
    const res = await SELF.fetch("https://backend.test/nope");
    expect(res.status).toBe(404);
  });
});
