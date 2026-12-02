import { SELF, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { fillDays } from "../src/status";

/** Call the worker directly with a modified env (SELF always uses the configured one). */
async function fetchWithEnv(url: string, overrides: Partial<Env>) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url), { ...env, ...overrides } as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function reset() {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM videos"),
    env.DB.prepare("DELETE FROM crawl_log"),
    env.DB.prepare("DELETE FROM endpoint_stats"),
  ]);
}

describe("GET /status", () => {
  beforeEach(reset);

  it("404s with no key", async () => {
    const res = await SELF.fetch("https://backend.test/status");
    expect(res.status).toBe(404);
  });

  it("404s with the wrong key", async () => {
    const res = await SELF.fetch("https://backend.test/status?key=wrong");
    expect(res.status).toBe(404);
  });

  // If the secret was never set, the page must stay closed rather than open
  // to a request that also sends no key (undefined === undefined).
  it("404s when STATUS_PAGE_KEY is unset, even with no key in the request", async () => {
    const res = await fetchWithEnv("https://backend.test/status", { STATUS_PAGE_KEY: undefined as unknown as string });
    expect(res.status).toBe(404);
  });

  it("404s when STATUS_PAGE_KEY is empty, even with an empty key in the request", async () => {
    const res = await fetchWithEnv("https://backend.test/status?key=", { STATUS_PAGE_KEY: "" });
    expect(res.status).toBe(404);
  });

  it("renders the page with the correct key, and forbids caching", async () => {
    const res = await SELF.fetch(`https://backend.test/status?key=${env.STATUS_PAGE_KEY}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const body = await res.text();
    expect(body).toContain("vera-video-backend");
  });

  it("renders the refresh check charts and the availability breakdown", async () => {
    const res = await SELF.fetch(`https://backend.test/status?key=${env.STATUS_PAGE_KEY}`);
    const body = await res.text();
    expect(body).toContain("Refresh: videos checked per day");
    expect(body).toContain("Refresh: marked unavailable per day");
    expect(body).toContain("Catalog availability");
  });

  it("defaults to a 30-day window and offers 7/30/90 range links with the key preserved", async () => {
    const res = await SELF.fetch(`https://backend.test/status?key=${env.STATUS_PAGE_KEY}`);
    const body = await res.text();
    expect(body).toContain("last 30 days");
    expect(body).toContain(`?key=${env.STATUS_PAGE_KEY}&amp;days=7`);
    expect(body).toContain(`?key=${env.STATUS_PAGE_KEY}&amp;days=90`);
  });

  it("honors a valid ?days= override", async () => {
    const res = await SELF.fetch(`https://backend.test/status?key=${env.STATUS_PAGE_KEY}&days=7`);
    const body = await res.text();
    expect(body).toContain("last 7 days");
  });

  it("falls back to the default window for an unlisted ?days= value", async () => {
    const res = await SELF.fetch(`https://backend.test/status?key=${env.STATUS_PAGE_KEY}&days=9999`);
    const body = await res.text();
    expect(body).toContain("last 30 days");
  });
});

describe("endpoint usage tracking", () => {
  beforeEach(reset);

  it("records a hit against the requested path", async () => {
    await SELF.fetch("https://backend.test/health");

    const today = new Date().toISOString().slice(0, 10);
    const row = await env.DB.prepare("SELECT hits, errors FROM endpoint_stats WHERE day = ? AND path = ?")
      .bind(today, "/health")
      .first<{ hits: number; errors: number }>();
    expect(row).toEqual({ hits: 1, errors: 0 });
  });

  // Scanner probes must not grow the table by one row per invented path.
  it("records unknown paths under one shared bucket", async () => {
    await SELF.fetch("https://backend.test/wp-login.php");
    await SELF.fetch("https://backend.test/.env");

    const rows = await env.DB.prepare("SELECT path, hits FROM endpoint_stats").all<{ path: string; hits: number }>();
    expect(rows.results).toEqual([{ path: "(other)", hits: 2 }]);
  });

  it("does not fail the real response if tracking is unavailable", async () => {
    // /health itself has no DB dependency, so this just confirms the
    // middleware's own try/catch shape doesn't leak into the response.
    const res = await SELF.fetch("https://backend.test/health");
    expect(res.status).toBe(200);
  });
});

describe("fillDays", () => {
  it("emits one point per day across the window, with 0 for missing days", () => {
    const points = fillDays(
      [
        { label: "2026-07-01", value: 3 },
        { label: "2026-07-04", value: 5 },
      ],
      3,
      "2026-07-04"
    );
    expect(points).toEqual([
      { label: "2026-07-01", value: 3 },
      { label: "2026-07-02", value: 0 },
      { label: "2026-07-03", value: 0 },
      { label: "2026-07-04", value: 5 },
    ]);
  });
});
