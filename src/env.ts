/**
 * `Env` itself is ambient: `wrangler types` generates it from the bindings in
 * wrangler.jsonc plus the keys in .dev.vars, so it is not declared by hand
 * here. Run `npm run cf-typegen` after changing either.
 */

/**
 * Vars arrive as strings; parse once with defensive defaults and API caps.
 *
 * Each default is the value wrangler.jsonc ships (test/env.test.ts holds the
 * two together), so a var that goes missing changes nothing. They used to
 * drift: a missing DISCOVERY_QUOTA_TARGET fell back to 100, under one
 * search's cost of 101, which silently ended every run after its search with
 * no channel fills; SEARCH_INTERVAL_MINUTES fell back to 240, not 420.
 */
export function config(env: Env) {
  return {
    refreshBatchSize: clamp(int(env.REFRESH_BATCH_SIZE, 30), 1, 50),
    discoveryPageSize: clamp(int(env.DISCOVERY_PAGE_SIZE, 50), 1, 50),
    relevanceThreshold: int(env.RELEVANCE_THRESHOLD, 3),
    discoveryQuotaTarget: clamp(int(env.DISCOVERY_QUOTA_TARGET, 110), 1, 10_000),
    searchIntervalMinutes: clamp(int(env.SEARCH_INTERVAL_MINUTES, 420), 0, 10_080),
    autoPromoteMinActive: clamp(int(env.AUTO_PROMOTE_MIN_ACTIVE, 2), 1, 1_000),
  };
}

function int(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}
