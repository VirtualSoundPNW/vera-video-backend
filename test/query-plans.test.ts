import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import * as db from "../src/db";

/**
 * Query-plan guards for the queries that run on every request or every cron
 * run. Every D1 usage problem so far was a plan, not a logic bug: refresh
 * sorting the whole active catalog (0010), deltas reading the whole table
 * through a MULTI-INDEX OR (0011), auto-promotion reading every active video.
 * Each worked correctly and passed every test while reading tens of
 * thousands of rows. These tests run the real db.ts functions against a
 * recording wrapper, then EXPLAIN QUERY PLAN each statement they sent, with
 * the same bound values.
 *
 * Plans here match production's: D1 doesn't keep sqlite_stat1 statistics, so
 * SQLite plans from the schema alone, not from row counts. (Checked against
 * `wrangler d1 insights` for the delta query.)
 */

interface Captured {
  sql: string;
  params: unknown[];
}

/** A D1Database that records every statement prepared through it, and its bound values. */
function recording(d1: D1Database, out: Captured[]): D1Database {
  return new Proxy(d1, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          const entry: Captured = { sql, params: [] };
          out.push(entry);
          const statement = target.prepare(sql);
          const bind = statement.bind.bind(statement);
          // Patched on the real statement, not wrapped: batch() needs the real object.
          statement.bind = (...values: unknown[]) => {
            entry.params = values;
            return bind(...values);
          };
          return statement;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function planOf(query: Captured): Promise<string[]> {
  const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
    .bind(...query.params)
    .all<{ detail: string }>();
  return results.map((r) => r.detail);
}

/** Plan steps that read a hot table in full, or sort what an index should have ordered. */
const FORBIDDEN = [
  /^SCAN (videos|sources|channels|overrides)$/, // a full table scan, no index at all
  /MULTI-INDEX OR/, // one index search per OR branch; the 70K-row delta
  /USE TEMP B-TREE FOR ORDER BY/, // every matching row read, then sorted
];

/**
 * Run `fn` against a recording database and check every statement it sent:
 * no forbidden step, and every index in `uses` appears in some plan.
 */
async function expectIndexServed(fn: (d1: D1Database) => Promise<unknown>, uses: string[]) {
  const captured: Captured[] = [];
  await fn(recording(env.DB, captured));
  expect(captured.length).toBeGreaterThan(0);

  const steps: string[] = [];
  for (const query of captured) {
    const plan = await planOf(query);
    for (const step of plan) {
      for (const bad of FORBIDDEN) {
        expect(step, `${step}\n  in: ${query.sql}`).not.toMatch(bad);
      }
    }
    steps.push(...plan);
  }
  for (const index of uses) {
    expect(
      steps.some((s) => s.includes(index)),
      `expected ${index} in:\n${steps.join("\n")}`
    ).toBe(true);
  }
}

async function seedVideos(count: number, at: string) {
  const rows = Array.from({ length: count }, (_, i) => ({
    videoId: `v${i}`,
    title: "The Vera Project",
    description: "",
    channelId: "UCvera",
    channelTitle: "Vera",
    publishedAt: "2026-01-01T00:00:00Z",
    durationSeconds: 60,
    thumbnailUrl: null,
    tags: [],
    score: 5,
    status: "active" as const,
  }));
  await db.upsertVideos(env.DB, rows, at);
}

describe("hot-path query plans", () => {
  beforeEach(async () => {
    await env.DB.batch([env.DB.prepare("DELETE FROM videos"), env.DB.prepare("DELETE FROM sources")]);
  });

  it("catalog version: one seek on the delta index", async () => {
    await expectIndexServed((d1) => db.catalogVersion(d1), ["idx_videos_delta"]);
  });

  it("full catalog: the status index, already in published order", async () => {
    await expectIndexServed((d1) => db.fullCatalog(d1), ["idx_videos_delta", "idx_videos_status_published"]);
  });

  it("delta: page, same-timestamp tail and hasMore all walk the delta index", async () => {
    // Three rows sharing one timestamp and a page size of 1, so the tail and
    // hasMore queries run too.
    await seedVideos(3, "2026-07-01T00:00:00.000Z");
    await expectIndexServed((d1) => db.catalogSince(d1, "2026-01-01T00:00:00.000Z", 1), ["idx_videos_delta"]);
  });

  it("refresh queue: the partial index of active rows", async () => {
    await expectIndexServed((d1) => db.stalestVideoIds(d1, 30), ["idx_videos_active_checked"]);
  });

  it("removed re-check queue: the partial index of removed rows", async () => {
    await expectIndexServed((d1) => db.stalestRemovedIds(d1, 10), ["idx_videos_removed_checked"]);
  });

  it("channel rotation and due searches: the rotation index", async () => {
    await expectIndexServed((d1) => db.pickSource(d1, "channel_uploads", [1, 2]), ["idx_sources_kind_rotation"]);
    await expectIndexServed((d1) => db.pickDueSearchSource(d1, "2026-07-01T00:00:00.000Z"), ["idx_sources_kind_rotation"]);
  });

  it("auto-promotion: only the given channels' videos", async () => {
    await expectIndexServed((d1) => db.autoPromoteChannels(d1, 2, ["UCa", "UCb"]), ["idx_videos_channel"]);
  });

  it("per-batch lookups: primary keys", async () => {
    const ids = ["a", "b", "c"];
    await expectIndexServed((d1) => db.knownVideoIds(d1, ids), ["sqlite_autoindex_videos_1"]);
    await expectIndexServed((d1) => db.overridesFor(d1, ids), ["sqlite_autoindex_overrides_1"]);
    await expectIndexServed((d1) => db.channelPolicies(d1, ["UCa"]), ["sqlite_autoindex_channels_1"]);
  });

  // The guard itself must catch what it claims to.
  it("flags the old delta query's MULTI-INDEX OR", async () => {
    const old: Captured = {
      sql: `SELECT video_id FROM videos
             WHERE updated_at > ? AND (status IN ('active', 'removed') OR (status = 'rejected' AND updated_at > first_seen))
             ORDER BY updated_at ASC, video_id ASC LIMIT ?`,
      params: ["2026-01-01T00:00:00.000Z", 10],
    };
    const plan = await planOf(old);
    expect(plan.some((step) => FORBIDDEN.some((bad) => bad.test(step)))).toBe(true);
  });
});
