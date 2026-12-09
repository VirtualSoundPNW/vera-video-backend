import { SELF, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as db from "../src/db";
import worker from "../src/index";
import { publishCatalogSnapshot } from "../src/snapshot";
import type { CatalogResponse } from "../src/types";

async function reset() {
  await env.DB.batch([env.DB.prepare("DELETE FROM videos"), env.DB.prepare("DELETE FROM crawl_log")]);
  const { keys } = await env.CATALOG_SNAPSHOTS.list();
  await Promise.all(keys.map((k) => env.CATALOG_SNAPSHOTS.delete(k.name)));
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
    tags: ["seattle"],
    score: 5,
    status: "active",
    ...overrides,
  };
}

const KEY = (version: string) => `catalog/full/${version}`;

describe("catalog snapshots", () => {
  beforeEach(reset);
  afterEach(() => vi.unstubAllGlobals());

  it("publishes nothing for an empty catalog", async () => {
    expect(await publishCatalogSnapshot(env)).toBe(false);
    expect((await env.CATALOG_SNAPSHOTS.list()).keys).toHaveLength(0);
  });

  it("publishes once per catalog version", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00.000Z");

    expect(await publishCatalogSnapshot(env)).toBe(true);
    expect(await publishCatalogSnapshot(env)).toBe(false);

    const stored = JSON.parse((await env.CATALOG_SNAPSHOTS.get(KEY("2026-07-01T00:00:00.000Z")))!) as CatalogResponse;
    expect(stored).toMatchObject({ cursor: "2026-07-01T00:00:00.000Z", delta: false, hasMore: false, count: 1 });
    expect(stored.videos[0]).toMatchObject({ videoId: "a", tags: ["seattle"] });
  });

  it("renews a current snapshot once it is half way to expiring", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00.000Z");
    const t0 = Date.now();

    expect(await publishCatalogSnapshot(env, t0)).toBe(true);
    expect(await publishCatalogSnapshot(env, t0 + 11 * 3600_000)).toBe(false);
    expect(await publishCatalogSnapshot(env, t0 + 13 * 3600_000)).toBe(true);
  });

  it("serves the published snapshot for the current version", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00.000Z");
    // A sentinel body proves the response came from KV, not from D1.
    await env.CATALOG_SNAPSHOTS.put(KEY("2026-07-01T00:00:00.000Z"), '{"from":"snapshot"}');

    const res = await SELF.fetch("https://backend.test/catalog");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("ETag")).toBe('W/"2026-07-01T00:00:00.000Z-full"');
    expect(await res.json()).toEqual({ from: "snapshot" });
  });

  it("never serves a snapshot of an older version", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00.000Z");
    await publishCatalogSnapshot(env);
    await db.upsertVideos(env.DB, [video("b")], "2026-07-02T00:00:00.000Z");

    const body = (await SELF.fetch("https://backend.test/catalog").then((r) => r.json())) as CatalogResponse;

    expect(body.cursor).toBe("2026-07-02T00:00:00.000Z");
    expect(body.videos.map((v) => v.videoId).sort()).toEqual(["a", "b"]);
  });

  it("serves the same response from the snapshot as from D1, apart from generatedAt", async () => {
    await db.upsertVideos(env.DB, [video("a"), video("b", { publishedAt: "2026-02-01T00:00:00Z" })], "2026-07-01T00:00:00.000Z");
    const fromD1 = await SELF.fetch("https://backend.test/catalog");
    const d1Etag = fromD1.headers.get("ETag");
    const d1Body = (await fromD1.json()) as CatalogResponse;

    await publishCatalogSnapshot(env);
    const fromKv = await SELF.fetch("https://backend.test/catalog");
    const kvBody = (await fromKv.json()) as CatalogResponse;

    expect(fromKv.headers.get("ETag")).toBe(d1Etag);
    expect({ ...kvBody, generatedAt: null }).toEqual({ ...d1Body, generatedAt: null });
  });

  it("publishes after a cron job", async () => {
    await db.upsertVideos(env.DB, [video("a")], "2026-07-01T00:00:00.000Z");
    // YouTube fails; refresh logs that, and the publish still runs.
    vi.stubGlobal("fetch", async () => new Response("unavailable", { status: 503 }));
    const controller = { cron: "45 * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController;
    await worker.scheduled(controller, env);

    expect(await env.CATALOG_SNAPSHOTS.get(KEY("2026-07-01T00:00:00.000Z"))).not.toBeNull();
  });
});
