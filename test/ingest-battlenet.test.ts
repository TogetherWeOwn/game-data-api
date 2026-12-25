import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { importIgdbGames, resolveExternalGameId } from "../src/catalog/repository";
import { battleNetIngestEnabled, type WorkerEnv } from "../src/env";
import { handleIngest, signIngest } from "../src/ingest";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { dueListingMessages, dueListingWork } from "../src/prices/listing";
import { BNET_CANARY_FAMILY, BNET_CANARY_HOME, bnetAdapter } from "../src/stores/battlenet/adapter";
import familyKr from "./fixtures/battlenet/family-diablo-iv.kr.rsc?raw";
import familyUs from "./fixtures/battlenet/family-diablo-iv.us.rsc?raw";
import homeUs from "./fixtures/battlenet/home.us.rsc?raw";

const t0 = Date.parse("2026-12-03T12:00:00Z");
const collectorKey = "test-collector-key";
const ingestEnv: WorkerEnv = {
  ...env,
  KEY_ENV: "live",
  BATTLENET_INGEST: "on",
  INGEST_KEY_BATTLENET: collectorKey,
  INGEST_TICKET_SECRET_BATTLENET: "test-battlenet-ticket-secret",
  INGEST_TICKET_SECRET: undefined,
};

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DATA.delete([
    "ingest/outstanding/battlenet.json",
    "ingest/outstanding-canary/battlenet.json",
  ]);
  await env.DB.batch(
    [
      "price_current",
      "game_price_snapshot",
      "price_check",
      "store_health",
      "store_canary",
      "job_lease",
      "store_product_slug",
      "listing_dispatch",
      "ingest_followup",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
});

let clock = 0;
async function ingest(body: unknown, at = t0, bindings = ingestEnv) {
  const text = JSON.stringify(body);
  const signedAt = at + (clock += 1);
  const headers = {
    "X-GDA-Timestamp": String(signedAt),
    "X-GDA-Signature": await signIngest(collectorKey, signedAt, "battlenet", text),
  };
  const request = new Request("https://game-data-api.test/v1/ingest/battlenet", {
    method: "POST",
    headers,
    body: text,
  });
  const response = await handleIngest(request, bindings, "battlenet", at);
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

type Ticketed = { ticket: string; entry: { key: string; url: string } };
type Work = { canary: { ticket: string } | null; pages: Ticketed[] };

describe("Battle.net through the signed home-line ingest", () => {
  it("uses the shared ticket secret only in test environments", async () => {
    const shared = {
      ...ingestEnv,
      INGEST_TICKET_SECRET_BATTLENET: undefined,
      INGEST_TICKET_SECRET: "test-shared-ticket-secret",
    };
    expect(battleNetIngestEnabled(shared)).toBe(false);
    expect((await ingest({ type: "due" }, t0, shared)).status).toBe(503);

    const staging = { ...shared, KEY_ENV: "test" } satisfies WorkerEnv;
    expect(battleNetIngestEnabled(staging)).toBe(true);
    expect(await ingest({ type: "due" }, t0, staging)).toMatchObject({
      status: 200,
      body: { canary: { ticket: expect.any(String) }, pages: [] },
    });
  });

  it("keeps other stores disabled when only the Battle.net ticket secret is set", async () => {
    const request = new Request("https://game-data-api.test/v1/ingest/allyouplay", {
      method: "POST",
    });
    const reply = await handleIngest(
      request,
      { ...ingestEnv, INGEST_KEY_ALLYOUPLAY: "test-other-store-key" },
      "allyouplay",
      t0,
    );
    expect(reply.status).toBe(403);
    expect(await reply.json()).toMatchObject({ error: { code: "ingest_disabled" } });
  });

  it.each([undefined, "off"] as const)(
    "refuses signed collector work with activation %s",
    async (flag) => {
      const reply = await ingest({ type: "due" }, t0, { ...ingestEnv, BATTLENET_INGEST: flag });
      expect(reply.status).toBe(403);
      expect(reply.body).toMatchObject({ error: { code: "ingest_disabled" } });
      expect(await env.DATA.head("ingest/outstanding-canary/battlenet.json")).toBeNull();
    },
  );

  it("is a home-line store the Worker never fetches itself", async () => {
    expect((await dueListingMessages(env, bnetAdapter, t0)).messages).toEqual([]);
  });

  it("passes its canary on the relayed home and Diablo IV pages", async () => {
    const due = (await ingest({ type: "due" })).body as Work;
    expect(due.pages).toEqual([]);
    const responses = {
      [BNET_CANARY_HOME.key]: { status: 200, body: homeUs },
      [BNET_CANARY_FAMILY.key]: { status: 200, body: familyUs },
    };
    const reply = await ingest({ type: "canary", ticket: due.canary!.ticket, responses });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ passed: true });
  });

  it("offers one sweep per region each hour without duplicating a retry", async () => {
    await env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('battlenet', ?1, ?1)",
    )
      .bind(t0 - HOUR_MS)
      .run();
    const start = t0 + 14 * 60_000;
    const regions = async (at: number) =>
      (await dueListingWork(ingestEnv, bnetAdapter, at)).pages.map((page) => page.region).sort();
    expect(await regions(start)).toEqual(["eu", "kr", "tw", "us"]);
    expect(await regions(start + 60_000)).toEqual([]);
    expect(await regions(start + HOUR_MS)).toEqual(["eu", "kr", "tw", "us"]);
  });

  it("stores a relayed giveaway but not a price that only rounds to zero", async () => {
    await env.DB.prepare(
      "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('battlenet', ?1, ?2, ?2, 6, 6, ?2)",
    )
      .bind(t0 - DAY_MS, t0 - HOUR_MS)
      .run();
    // Edits the recorded page as text. A JavaScript number would already be rounded.
    const giveaway = (page: string, full: string, sale: string) => {
      const price = new RegExp(
        `("fullAmount":"\\$\\$${full}",[^}]*"rawDiscountAmount":)null([^}]*"raw":)${full},"discountPercentage":null`,
      );
      expect(page).toMatch(price);
      return page.replace(
        price,
        (_, before: string, between: string) =>
          `${before}${full}${between}${sale},"discountPercentage":100`,
      );
    };
    const body = giveaway(giveaway(familyUs, "89.99", "1e-400"), "49.99", "0");

    const due = (await ingest({ type: "due" })).body as Work;
    const home = due.pages.find((page) => page.entry.url === "https://us.shop.battle.net/en-us")!;
    const homeReply = await ingest({
      type: "page",
      ticket: home.ticket,
      status: 200,
      body: homeUs,
    });
    const family = (homeReply.body.next as Ticketed[]).find(
      (page) => page.entry.url === "https://us.shop.battle.net/en-us/family/diablo-iv",
    )!;
    const reply = await ingest({ type: "page", ticket: family.ticket, status: 200, body });
    expect(reply.body).toMatchObject({ result: "written" });
    const { results } = await env.DB.prepare(
      "SELECT product_id, initial_minor, final_minor, low_minor FROM price_current WHERE store = 'battlenet' AND status = 'priced' ORDER BY product_id",
    ).all();
    expect(results).toEqual([
      { product_id: "1831178", initial_minor: 4999, final_minor: 0, low_minor: 0 },
      { product_id: "1971232", initial_minor: 3999, final_minor: 3999, low_minor: 3999 },
      { product_id: "1971233", initial_minor: 5999, final_minor: 5999, low_minor: 5999 },
      { product_id: "2027418", initial_minor: 6999, final_minor: 6999, low_minor: 6999 },
    ]);
  });

  it("sweeps from the shop home through relayed family pages into stored prices", async () => {
    const metadata = {
      first_release_date: null,
      genres: [],
      platforms: ["PC (Microsoft Windows)"],
    };
    await importIgdbGames(env.DB, [
      { external_id: "125165", name: "Diablo IV", metadata, external_ids: [] },
      { external_id: "381239", name: "Diablo IV: Lord of Hatred", metadata, external_ids: [] },
    ]);
    await env.DB.prepare(
      "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('battlenet', ?1, ?2, ?2, 6, 6, ?2)",
    )
      .bind(t0 - DAY_MS, t0 - HOUR_MS)
      .run();
    const due = (await ingest({ type: "due" })).body as Work;
    const home = due.pages.find((page) => page.entry.url === "https://us.shop.battle.net/en-us")!;
    expect(home).toBeDefined();
    const homeReply = await ingest({
      type: "page",
      ticket: home.ticket,
      status: 200,
      body: homeUs,
    });
    const next = homeReply.body.next as Ticketed[];
    const d4 = next.find(
      (page) => page.entry.url === "https://us.shop.battle.net/en-us/family/diablo-iv",
    )!;
    expect(d4).toBeDefined();
    const familyReply = await ingest({
      type: "page",
      ticket: d4.ticket,
      status: 200,
      body: familyUs,
    });
    expect(familyReply.body).toMatchObject({ result: "written" });
    const row = await env.DB.prepare(
      "SELECT currency, final_minor, fetch_step FROM price_current WHERE store = 'battlenet' AND product_id = '1971190'",
    ).first();
    expect(row).toMatchObject({ currency: "USD", final_minor: 8999, fetch_step: "home_proxy" });
    const expansion = await resolveExternalGameId(env.DB, "igdb", "381239");
    expect(expansion).toBeTruthy();
    expect(await resolveExternalGameId(env.DB, "battlenet", "1971190")).toBe(expansion);
    expect(await resolveExternalGameId(env.DB, "battlenet", "2027418")).toBeNull();

    const koreanHome = due.pages.find(
      (page) => page.entry.url === "https://kr.shop.battle.net/ko-kr",
    )!;
    const koreanHomeReply = await ingest({
      type: "page",
      ticket: koreanHome.ticket,
      status: 200,
      body: homeUs,
    });
    const koreanFamily = (koreanHomeReply.body.next as Ticketed[]).find(
      (page) => page.entry.url === "https://kr.shop.battle.net/ko-kr/family/diablo-iv",
    )!;
    const koreanReply = await ingest(
      { type: "page", ticket: koreanFamily.ticket, status: 200, body: familyKr },
      t0 + 1_000,
    );
    expect(koreanReply.body).toMatchObject({ result: "written" });
    expect(
      await env.DB.prepare(
        "SELECT currency FROM price_current WHERE store = 'battlenet' AND product_id = '1971190' AND region = 'kr'",
      ).first(),
    ).toEqual({ currency: "KRW" });
    expect(await resolveExternalGameId(env.DB, "battlenet", "1971190")).toBe(expansion);
    const product = (familyReply.body.next as Ticketed[])[0];
    expect(
      (await ingest({ type: "page", ticket: product.ticket, status: 404, body: "" })).body,
    ).not.toMatchObject({ result: "blocked" });
  });
});
