import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Read once at config time; test/apply-migrations.ts applies these to the
// isolated D1 instance each test worker gets.
const migrations = await readD1Migrations("./migrations");

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // STATUS_PAGE_KEY is pinned here rather than read from .dev.vars:
        // CI copies .dev.vars.example (empty key), and an empty key now
        // correctly locks /status, which would fail the tests that need it.
        bindings: { TEST_MIGRATIONS: migrations, STATUS_PAGE_KEY: "test-status-key" },
      },
    }),
  ],
  test: {
    globals: true,
    setupFiles: ["./test/apply-migrations.ts"],
  },
});
