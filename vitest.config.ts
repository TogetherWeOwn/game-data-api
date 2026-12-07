import { createHash } from "node:crypto";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
          // `STEAM_OPENING_REPLAY=on npx vitest run test/steam-opening-replay.test.ts` runs the opening-day budget replay.
          STEAM_OPENING_REPLAY: process.env.STEAM_OPENING_REPLAY ?? "off",
          // `EXPORT_OPENING_REPLAY=on npx vitest run test/exports-sale-opening-replay.test.ts` prices one export build at opening scale.
          EXPORT_OPENING_REPLAY: process.env.EXPORT_OPENING_REPLAY ?? "off",
          // `STEAM_WATCHED_REPLAY=on npx vitest run test/steam-watched-replay.test.ts` runs the watched-app budget replay.
          STEAM_WATCHED_REPLAY: process.env.STEAM_WATCHED_REPLAY ?? "off",
          SALE_CALENDAR: "on",
          // Tests authenticate as admin with the literal token "test-admin-token".
          ADMIN_TOKEN_SHA256: createHash("sha256").update("test-admin-token").digest("hex"),
          IGDB_IMAGE_SIGNING_KEY: "ab".repeat(32),
          STRIPE_WEBHOOK_SECRET: "whsec_test_only_secret",
          // Never reaches Stripe: tests replace stripeHttp.fetch with an in-memory fake.
          STRIPE_SECRET_KEY: "sk_test_vitest",
          STRIPE_PRICE_STARTER: "price_test_starter",
          STRIPE_PRICE_PRO: "price_test_pro",
        },
        d1Databases: { UNMIGRATED_DB: "unmigrated" },
        // Tests share one client IP; the auth gate has its own test with a strict fake.
        ratelimits: {
          AUTH_LIMITER: { namespace_id: "4101", simple: { limit: 1_000_000, period: 10 } },
          SIGNUP_LIMITER: { namespace_id: "4121", simple: { limit: 1_000_000, period: 60 } },
        },
      },
    }),
  ],
  test: {
    // The repo blueprint's .github/scripts tests run under node --test in CI, not in the Workers pool.
    exclude: [...configDefaults.exclude, ".github/**"],
    // D1 migration and Worker RPCs can exceed Vitest's defaults on shared runners.
    hookTimeout: 30_000,
    testTimeout: 20_000,
    coverage: {
      provider: "istanbul",
      include: ["src/**"],
      reporter: ["text-summary", "text"],
      thresholds: {
        // Auth, rate limit, quota and metering paths: every branch is tested.
        "src/{admission,auth,keys,limiter,plans,routes}.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100,
        },
        // The accounts gateway's original 95/90 promise, scoped to its own files.
        "src/{accounts,api,billing,env,http,index,metering,openapi}.ts": {
          statements: 95,
          branches: 90,
        },
        // Self-serve signup and its pages (GDA-PORTAL): auth and billing paths.
        "src/{signup,portal}.ts": { statements: 95, branches: 90 },
        // Price engine floor, set just under what its tests measure (92 / 84 at introduction).
        "src/{queue.ts,prices/**}": { statements: 90, branches: 80 },
        "src/catalog/**": { statements: 95, branches: 85 },
        // Public pages and docs (GDA-PORTAL), just under what their tests measure.
        "src/site/**": { statements: 95, branches: 85 },
        "src/global/**": { statements: 95, branches: 85 },
        // Store adapters (parsers, plans, canaries), set just under what their tests measure.
        "src/stores/**": { statements: 90, branches: 72 },
      },
    },
  },
});
