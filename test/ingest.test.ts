import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleIngest, signIngest } from "../src/ingest";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { dueListingMessages, type EntryFetcher } from "../src/prices/listing";
import { EPIC_CANARY_LISTING, epicAdapter } from "../src/stores/epic/adapter";
import { epicFreeGamesUrl, epicOfferUrl } from "../src/stores/epic/plan";
import challenge from "./fixtures/epic/cloudflare_challenge_403.html?raw";
import freeGamesUs from "./fixtures/epic/free_games_us.json";
import usOnSale from "./fixtures/epic/search_us_onsale.json";

const t0 = Date.parse("2026-12-02T12:00:00Z");
const us = { code: "us", currency: "USD" };
const collectorKey = "test-collector-key";
const ingestEnv = { ...env, INGEST_KEY_EPIC: collectorKey, INGEST_TICKET_SECRET: "test-ticket-secret" };
/** The free-games feed is read by the Worker itself, never taken from the collector. */
const directFeed: EntryFetcher = async () => new Response(JSON.stringify(freeGamesUs), { status: 200 });

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch(
    ["price_current", "game_price_snapshot", "price_check", "store_health", "store_canary", "job_lease", "store_product_slug", "listing_dispatch"].map(
      (table) => env.DB.prepare(`DELETE FROM ${table}`),
    ),
  );
});

let clock = 0;
async function ingest(
  body: unknown,
  options: { store?: string; at?: number; signedAt?: number; key?: string; target?: Record<string, unknown>; raw?: { timestamp: string; signature: string } } = {},
) {
  const store = options.store ?? "epic";
  const text = JSON.stringify(body);
  // A distinct timestamp per call, so each request has its own (single-use) signature.
  const signedAt = options.signedAt ?? (options.at ?? t0) + (clock += 1);
  const headers = options.raw
    ? { "X-GDA-Timestamp": options.raw.timestamp, "X-GDA-Signature": options.raw.signature }
    : { "X-GDA-Timestamp": String(signedAt), "X-GDA-Signature": await signIngest(options.key ?? collectorKey, signedAt, store, text) };
  const request = new Request(`https://game-data-api.test/v1/ingest/${store}`, { method: "POST", headers, body: text });
  const target = (options.target ?? ingestEnv) as typeof ingestEnv;
  const response = await handleIngest(request, target, store, options.at ?? t0, directFeed);
  return { status: response.status, body: (await response.json()) as Record<string, unknown>, headers };
}

async function openGate() {
  await env.DB.prepare(
    "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('epic', ?1, ?2, ?2, 5, 5, ?2)",
  )
    .bind(t0 - DAY_MS, t0 - 6 * HOUR_MS)
    .run();
}

/** An on-sale page of `n` priced offers (copies of the fixture's first element with new ids) out of `total`. */
function onSalePage(n: number, total = 211) {
  const page = structuredClone(usOnSale);
  const template = page.data.Catalog.searchStore.elements[0];
  page.data.Catalog.searchStore.paging = { count: 40, total };
  page.data.Catalog.searchStore.elements = Array.from({ length: n }, (_, index) => ({
    ...structuredClone(template),
    id: index.toString(16).padStart(32, "0"),
  }));
  return page;
}

type Work = { canary: { ticket: string } | null; pages: { ticket: string; entry: { key: string; url: string } }[] };

describe("ingest authentication", () => {
  it("rejects a wrong key, a stale or malformed signature, a missing secret and a non-collector store", async () => {
    expect((await ingest({ type: "due" }, { key: "nope" })).status).toBe(401);
    expect((await ingest({ type: "due" }, { signedAt: t0 - 6 * 60_000 })).status).toBe(401);
    expect((await ingest({ type: "due" }, { raw: { timestamp: String(t0), signature: "zz" } })).status).toBe(401);
    expect((await ingest({ type: "due" }, { target: { ...env, INGEST_TICKET_SECRET: "x" } })).status).toBe(503);
    expect((await ingest({ type: "due" }, { store: "gog" })).status).toBe(404);
    expect((await ingest({ type: "due" })).status).toBe(200);
  });

  it("refuses a replayed signed request", async () => {
    const signedAt = t0 + 5;
    const signature = await signIngest(collectorKey, signedAt, "epic", JSON.stringify({ type: "due" }));
    const raw = { timestamp: String(signedAt), signature };
    expect((await ingest({ type: "due" }, { raw })).status).toBe(200);
    expect((await ingest({ type: "due" }, { raw })).status).toBe(409);
  });

  it("refuses bodies and tickets it did not issue", async () => {
    expect((await ingest({ type: "price", finalMinor: 1 })).status).toBe(400);
    expect((await ingest({ type: "page", ticket: "e30.00", status: 200, body: "{}" })).status).toBe(400);
  });
});

describe("ingest due work (Epic)", () => {
  it("hands out one canary ticket per 6 h slot and no pages until the gate opens", async () => {
    const first = (await ingest({ type: "due" })).body as Work;
    expect(first.canary?.ticket).toEqual(expect.any(String));
    expect(first.pages).toEqual([]);
    expect(((await ingest({ type: "due" }, { at: t0 + HOUR_MS })).body as Work).canary).toBeNull();
    // The Worker's own scheduler never queues home-line work.
    expect((await dueListingMessages(env, epicAdapter, t0 + 7 * HOUR_MS)).messages).toEqual([]);
  });

  it("hands out the full and on-sale sweeps once the gate is open, once per period", async () => {
    await openGate();
    const due = (await ingest({ type: "due" }, { at: t0 + HOUR_MS })).body as Work;
    expect(due.pages).toHaveLength(36);
    expect(due.pages.filter((page) => page.entry.key.includes(":on_sale:"))).toHaveLength(18);
    expect(((await ingest({ type: "due" }, { at: t0 + 2 * HOUR_MS })).body as Work).pages).toEqual([]);
    const later = (await ingest({ type: "due" }, { at: t0 + 3 * HOUR_MS })).body as Work;
    expect(later.pages).toHaveLength(18);
  });
});

describe("ingest canary (Epic)", () => {
  async function canaryTicket() {
    return ((await ingest({ type: "due" })).body as Work).canary!.ticket;
  }

  it("asks for each home-line read in turn, reads the feed itself, then passes once", async () => {
    const ticket = await canaryTicket();
    const page = onSalePage(25);
    const template = page.data.Catalog.searchStore.elements[0];
    const responses: Record<string, { status: number; body: string }> = {};
    const asked: string[] = [];
    let reply: Record<string, unknown> = {};
    for (let round = 0; round < 10; round += 1) {
      reply = (await ingest({ type: "canary", ticket, responses })).body;
      const need = reply.need as { key: string; url: string } | undefined;
      if (need === undefined) break;
      asked.push(need.url);
      if (need.key === EPIC_CANARY_LISTING.key) {
        responses[need.key] = { status: 200, body: JSON.stringify(page) };
      } else {
        const id = new URL(need.url).searchParams.get("variables")!.match(/"offerId":"([^"]+)"/)![1];
        responses[need.key] = { status: 200, body: JSON.stringify({ data: { Catalog: { catalogOffer: { ...structuredClone(template), id } } } }) };
      }
    }
    expect(reply).toMatchObject({ passed: true, failures: [], storeCalls: 7, productsChecked: 25 });
    expect(asked).toHaveLength(6);
    expect(asked).not.toContain(epicFreeGamesUrl(us));
    expect(asked[1]).toBe(epicOfferUrl(us, template.namespace, "0".repeat(32)));
    expect(await env.DB.prepare("SELECT passes FROM store_canary WHERE store = 'epic'").first("passes")).toBe(1);
    expect((await ingest({ type: "canary", ticket, responses })).status).toBe(409);
  });

  it("fails when a second read disagrees, and records a relayed challenge as a block", async () => {
    const ticket = await canaryTicket();
    const page = onSalePage(25);
    const template = page.data.Catalog.searchStore.elements[0];
    const changed = structuredClone(template);
    changed.price.totalPrice.discountPrice = 3999;
    changed.price.totalPrice.fmtPrice.discountPrice = "$39.99";
    const responses: Record<string, { status: number; body: string }> = { [EPIC_CANARY_LISTING.key]: { status: 200, body: JSON.stringify(page) } };
    for (let index = 0; index < 5; index += 1) {
      const id = index.toString(16).padStart(32, "0");
      responses[`epic:canary:offer:${id}`] = {
        status: 200,
        body: JSON.stringify({ data: { Catalog: { catalogOffer: { ...(index === 2 ? changed : template), id } } } }),
      };
    }
    const reply = (await ingest({ type: "canary", ticket, responses })).body;
    expect(reply).toMatchObject({ passed: false });
    expect((reply.failures as string[])[0]).toMatch(/^0{31}2: listing 5499\/4949\/\d+, offer 5499\/3999\/\d+$/);

    const next = ((await ingest({ type: "due" }, { at: t0 + 6 * HOUR_MS })).body as Work).canary!.ticket;
    const blocked = (
      await ingest({ type: "canary", ticket: next, responses: { [EPIC_CANARY_LISTING.key]: { status: 403, body: challenge } } }, { at: t0 + 6 * HOUR_MS })
    ).body;
    expect(blocked).toMatchObject({ passed: false, failures: ["http_403"] });
    expect(await env.DB.prepare("SELECT state FROM store_health WHERE store = 'epic'").first("state")).toBe("blocked");
  });

  it("refuses an oversized responses map", async () => {
    const ticket = await canaryTicket();
    const responses = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, { status: 200, body: "{}" }]));
    expect((await ingest({ type: "canary", ticket, responses })).status).toBe(400);
  });
});

describe("ingest pages (Epic)", () => {
  async function onSaleTicket() {
    await openGate();
    const due = (await ingest({ type: "due" }, { at: t0 + HOUR_MS })).body as Work;
    return due.pages.find((page) => page.entry.key === "epic:us:on_sale:editions:0")!;
  }

  it("refuses pages until the canary gate opens", async () => {
    const forged = (await ingest({ type: "page", ticket: "x.y", status: 200, body: "{}" })).status;
    expect(forged).toBe(400);
  });

  it("writes a relayed page once and returns ticketed follow-ups", async () => {
    const { ticket } = await onSaleTicket();
    const reply = await ingest({ type: "page", ticket, status: 200, body: JSON.stringify(onSalePage(40)) }, { at: t0 + HOUR_MS });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ result: "written", changes: 40 });
    const next = reply.body.next as { ticket: string; entry: { key: string } }[];
    expect(next.map((page) => page.entry.key)).toEqual([40, 80, 120, 160, 200].map((start) => `epic:us:on_sale:editions:${start}`));
    const row = await env.DB.prepare(
      "SELECT final_minor, sale_ends_at, fetch_step, source_route FROM price_current WHERE store = 'epic' AND product_id = ?",
    )
      .bind("0".repeat(32))
      .first();
    expect(row).toMatchObject({ final_minor: 4949, sale_ends_at: Date.parse("2027-01-28T14:00:00.000Z"), fetch_step: "home_proxy", source_route: "store_api" });
    // A ticket is single use: a replayed or repeated relay is refused.
    expect((await ingest({ type: "page", ticket, status: 200, body: JSON.stringify(onSalePage(40)) }, { at: t0 + HOUR_MS })).status).toBe(409);
  });

  it("frees the ticket after a transient failure and fails a short page", async () => {
    const { ticket } = await onSaleTicket();
    const short = await ingest({ type: "page", ticket, status: 200, body: JSON.stringify(onSalePage(12)) }, { at: t0 + HOUR_MS });
    expect(short.body).toMatchObject({ result: "failed", signal: "epic search: short_page" });
    const retry = await ingest({ type: "page", ticket, status: 200, body: JSON.stringify(onSalePage(40)) }, { at: t0 + HOUR_MS });
    expect(retry.body).toMatchObject({ result: "written" });
  });

  it("turns a relayed Cloudflare challenge into a store block", async () => {
    const { ticket } = await onSaleTicket();
    const reply = await ingest({ type: "page", ticket, status: 403, body: challenge }, { at: t0 + HOUR_MS });
    expect(reply.body).toMatchObject({ result: "blocked" });
    expect(await env.DB.prepare("SELECT last_signal FROM store_health WHERE store = 'epic'").first("last_signal")).toBe("http_403");
  });
});
