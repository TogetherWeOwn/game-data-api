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
          STEAM_OPENING_REPLAY: process.env.STEAM_OPENING_REPLAY ?? "off",
          EXPORT_OPENING_REPLAY: process.env.EXPORT_OPENING_REPLAY ?? "off",
          STEAM_WATCHED_REPLAY: process.env.STEAM_WATCHED_REPLAY ?? "off",
          SALE_CALENDAR: "on",
          ADMIN_TOKEN_SHA256: createHash("sha256").update("test-admin-token").digest("hex"),
          IGDB_IMAGE_SIGNING_KEY: "ab".repeat(32),
          STRIPE_WEBHOOK_SECRET: "whsec_test_only_secret",
          STRIPE_SECRET_KEY: "sk_test_vitest",
          STRIPE_PRICE_STARTER: "price_test_starter",
          STRIPE_PRICE_PRO: "price_test_pro",
        },
        d1Databases: { UNMIGRATED_DB: "unmigrated" },
        ratelimits: {
          AUTH_LIMITER: { namespace_id: "4101", simple: { limit: 1_000_000, period: 10 } },
          SIGNUP_LIMITER: { namespace_id: "4121", simple: { limit: 1_000_000, period: 60 } },
        },
      },
    }),
  ],
  test: {
    exclude: [...configDefaults.exclude, ".github/**"],
    hookTimeout: 30_000,
    testTimeout: 20_000,
    coverage: {
      provider: "istanbul",
      include: ["src/**"],
      reporter: ["text-summary", "text"],
      thresholds: {
        "src/{admission,auth,keys,limiter,plans,routes}.ts": {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100,
        },
        "src/{accounts,api,billing,env,http,index,metering,openapi}.ts": {
          statements: 95,
          branches: 90,
        },
        "src/{signup,portal}.ts": { statements: 95, branches: 90 },
        "src/{queue.ts,prices/**}": { statements: 90, branches: 80 },
        "src/catalog/**": { statements: 95, branches: 85 },
        "src/site/**": { statements: 95, branches: 85 },
        "src/global/**": { statements: 95, branches: 85 },
        "src/stores/**": { statements: 90, branches: 72 },
      },
    },
  },
});
