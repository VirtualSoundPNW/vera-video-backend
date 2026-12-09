import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { config } from "../src/env";

describe("config", () => {
  // `env` here carries the vars from wrangler.jsonc. If this fails after a
  // tuning change there, update the matching default in src/env.ts too, so
  // a missing var can never quietly change how the crawler behaves.
  it("falls back to exactly the values wrangler.jsonc ships", () => {
    expect(config({} as Env)).toEqual(config(env));
  });

  it("falls back to the default for a value that isn't a number", () => {
    expect(config({ REFRESH_BATCH_SIZE: "lots" } as unknown as Env).refreshBatchSize).toBe(config(env).refreshBatchSize);
  });

  it("clamps to the YouTube API's 50-id cap", () => {
    expect(config({ REFRESH_BATCH_SIZE: "500", DISCOVERY_PAGE_SIZE: "0" } as unknown as Env)).toMatchObject({
      refreshBatchSize: 50,
      discoveryPageSize: 1,
    });
  });
});
