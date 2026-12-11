import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  classifyFanatical,
  fanaticalAdapter,
  fanaticalCanary,
} from "../../src/stores/fanatical/adapter";
import { parseKeyResponse } from "../../src/stores/fanatical/parse";
import {
  FANATICAL_KEY_URL,
  FANATICAL_QUERIES_URL,
  FANATICAL_REGIONS,
  QUERIES_PER_REQUEST,
  PAGES_PER_SLICE,
  SLICE_EDGES,
  queryEntries,
  queryParams,
  sliceOf,
  sweepQueries,
} from "../../src/stores/fanatical/plan";
import { queueBatches } from "../../src/prices/listing-dispatch";
import type { PlanEntry, PriceListingMessage, Region } from "../../src/prices/types";
import { handleQueue } from "../../src/queue";
import caCases from "../fixtures/fanatical/ca_cases.json";
import key from "../fixtures/fanatical/key.json";
import usFullPage0 from "../fixtures/fanatical/us_full_page0.json";
import usHotCanary from "../fixtures/fanatical/us_hot_canary.json";

const region = (code: string): Region =>
  FANATICAL_REGIONS.find((candidate) => candidate.code === code)!;
const fixtureEntry = (fixture: { entry: unknown }) => fixture.entry as PlanEntry;
const body = (fixture: { body: unknown }) => JSON.stringify(fixture.body);

describe("fanatical plan", () => {
  it("schedules the full and hot query pages directly", () => {
    expect(fanaticalAdapter.listingPlan(region("us"))).toEqual(queryEntries(region("us"), "full"));
    expect(fanaticalAdapter.hotListingPlan!(region("gb"))).toEqual(
      queryEntries(region("gb"), "hot"),
    );
  });

  it("plans every page of contiguous half-year slices, independent of the data", () => {
    const queries = sweepQueries();
    expect(queries).toHaveLength((SLICE_EDGES.length - 1) * PAGES_PER_SLICE);
    expect(queries[0]).toEqual({ lo: 0, hi: SLICE_EDGES[1], page: 0 });
    expect(queries[PAGES_PER_SLICE - 1].page).toBe(9);
    expect(queries.at(-1)!.hi).toBe(SLICE_EDGES.at(-1));
    for (let index = PAGES_PER_SLICE; index < queries.length; index += PAGES_PER_SLICE) {
      expect(queries[index].lo).toBe(queries[index - 1].hi);
    }
  });

  it("round-trips a slice through its query params and filters by region, type and sale", () => {
    const params = queryParams(region("ca"), "hot", { lo: 10, hi: 20, page: 3 });
    expect(sliceOf(params)).toEqual({ lo: 10, hi: 20, page: 3 });
    const search = new URLSearchParams(params);
    expect(JSON.parse(search.get("facetFilters")!)).toEqual([
      ["type:game", "type:dlc", "type:bundle"],
      "included_regions:CA",
      "on_sale:true",
    ]);
    expect(search.get("attributesToRetrieve")).toContain("price.CAD");
    expect(search.get("analytics")).toBe("false");
    expect(
      JSON.parse(
        new URLSearchParams(queryParams(region("us"), "full", { lo: 0, hi: 1, page: 0 })).get(
          "facetFilters",
        )!,
      ),
    ).toHaveLength(2);
  });

  it("batches the sweep into POST requests without queuing search credentials", () => {
    const entries = queryEntries(region("de"), "full");
    expect(entries).toHaveLength(Math.ceil(sweepQueries().length / QUERIES_PER_REQUEST));
    expect(entries.map((entry) => entry.key)).toEqual(
      entries.map((_, index) => `fanatical:de:full:q${index}`),
    );
    expect(entries[0]).toMatchObject({
      url: FANATICAL_QUERIES_URL,
      init: { method: "POST", headers: { "x-algolia-application-id": "W2M9492DDV" } },
    });
    expect(entries.every((entry) => !entry.init?.headers?.["x-algolia-api-key"])).toBe(true);
    expect(JSON.parse(entries[0].init!.body!).requests).toHaveLength(QUERIES_PER_REQUEST);
  });
});

describe("fanatical queue messages", () => {
  it("fit Cloudflare Queues' 256 KB sendBatch and 128 KB message limits", () => {
    const entries = queryEntries(region("us"), "full");
    const messages = entries.map((entry) => ({
      kind: "price.listing",
      store: "fanatical",
      region: "us",
      entry,
      sweep: "full",
      sweepAt: Date.UTC(2026, 11, 3),
      first: false,
    }));
    const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    expect(size(messages)).toBeGreaterThan(256_000);
    const batches = queueBatches(messages);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat()).toEqual(messages);
    for (const batch of batches) expect(size(batch)).toBeLessThan(256_000);
    for (const message of messages) expect(size(message)).toBeLessThan(128_000);
  });

  it("replaces a delayed legacy query's key, reuses the fresh key, and refreshes it before expiry", async () => {
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    const sweepAt = Date.UTC(2026, 11, 3);
    let now = sweepAt + 18 * 60_000;
    await env.DB.prepare(
      "INSERT INTO store_canary (store, enabled_at, last_run_at) VALUES ('fanatical', ?1, ?1)",
    )
      .bind(sweepAt)
      .run();
    const legacy = fixtureEntry(usFullPage0);
    const slices = (JSON.parse(legacy.init!.body!).requests as { params: string }[]).map(
      ({ params }) => sliceOf(params),
    );
    const [planned] = queryEntries(region("us"), "full", slices);
    const fresh = ["A".repeat(80), "B".repeat(80)];
    const sent: string[] = [];
    let keyReads = 0;
    let acks = 0;
    let retries = 0;
    const messages = [
      legacy,
      { ...planned, key: "fanatical:us:full:q1" },
      { ...planned, key: "fanatical:us:full:q2" },
    ].map((entry) => ({
      body: {
        kind: "price.listing",
        store: "fanatical",
        region: "us",
        entry,
        sweep: "full",
        sweepAt,
        first: false,
      } satisfies PriceListingMessage,
      ack: () => {
        acks += 1;
      },
      retry: () => {
        retries += 1;
      },
    }));
    const batch = { messages } as unknown as MessageBatch<PriceListingMessage>;
    await handleQueue(batch, env, {
      now: () => now,
      fetcher: () => {
        throw new Error("unexpected price refresh");
      },
      fetchEntry: async (entry) => {
        if (entry.url === FANATICAL_KEY_URL) {
          return Response.json({ key: fresh[keyReads++], validUntil: now + 360_000 });
        }
        const apiKey = entry.init?.headers?.["x-algolia-api-key"] ?? "";
        sent.push(apiKey);
        if (sent.length === 2) now += 350_000;
        if (!fresh.includes(apiKey))
          return Response.json({ message: "expired key" }, { status: 400 });
        return Response.json(usFullPage0.body);
      },
    });
    expect(sent).toEqual([fresh[0], fresh[0], fresh[1]]);
    expect(keyReads).toBe(2);
    expect(acks).toBe(3);
    expect(retries).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM price_check WHERE store = 'fanatical' AND last_error IS NULL",
      ).first("n"),
    ).toBe(3);
    expect(
      await env.DB.prepare(
        "SELECT final_minor FROM price_current WHERE store = 'fanatical' AND product_id = ?",
      )
        .bind("game/18-wheels-of-steel-american-long-haul")
        .first("final_minor"),
    ).toBeGreaterThan(0);
    expect(
      await env.DB.prepare(
        "SELECT store_calls FROM price_refresh_day WHERE store = 'fanatical'",
      ).first("store_calls"),
    ).toBe(5);
  });
});

describe("fanatical parse", () => {
  it("continues a legacy key entry with unsigned query pages", () => {
    expect(parseKeyResponse(JSON.stringify(key)).key).toBe(key.key);
    const legacyEntry = { key: "fanatical:us:full:key", url: FANATICAL_KEY_URL };
    const parsed = fanaticalAdapter.parseListing(JSON.stringify(key), region("us"), legacyEntry);
    expect(parsed.offers).toEqual([]);
    expect(parsed.next).toEqual(queryEntries(region("us"), "full"));
    expect(() =>
      fanaticalAdapter.parseListing('{"message":"nope"}', region("us"), legacyEntry),
    ).toThrow();
  });

  it("reads a live multi-query response with each slice's size", () => {
    const parsed = fanaticalAdapter.parseListing(
      body(usFullPage0),
      region("us"),
      fixtureEntry(usFullPage0),
    );
    expect(parsed.rejected).toEqual([]);
    expect(parsed.offers).toHaveLength(12);
    expect(parsed.total).toBe(243 + 34 + 60);
    expect(parsed.next).toBeUndefined();
    expect(parsed.offers[0]).toMatchObject({
      productId: "game/18-wheels-of-steel-american-long-haul",
      status: "priced",
      currency: "USD",
      meta: { kind: "game", slug: "18-wheels-of-steel-american-long-haul" },
    });
  });

  it("counts a slice over the 1,000-hit limit as an anomaly instead of missing products silently", () => {
    const fixture = structuredClone(usFullPage0);
    fixture.body.results[0].nbHits = 1200;
    const parsed = fanaticalAdapter.parseListing(
      body(fixture),
      region("us"),
      fixtureEntry(fixture),
    );
    expect(parsed.rejected).toEqual([
      { productId: "slice:0-1262304000", reason: "over_cap_200_unreachable" },
    ]);
    expect(parsed.offers).toHaveLength(12);
  });

  it("reads each kind of live hit", () => {
    const parsed = fanaticalAdapter.parseListing(
      body(caCases),
      region("ca"),
      fixtureEntry(caCases),
    );
    expect(parsed.rejected).toEqual([]);
    const byId = new Map(parsed.offers.map((offer) => [offer.productId, offer]));
    expect(byId.get("game/18-wheels-of-steel-american-long-haul")).toMatchObject({
      status: "priced",
      currency: "CAD",
      initialMinor: 1099,
      finalMinor: 1099,
      discountPercent: 0,
      saleEndsAt: null,
    });
    // A discounted record's validity window end is the sale end.
    expect(byId.get("game/advent-rising")).toMatchObject({
      status: "priced",
      initialMinor: 1149,
      finalMinor: 1033,
      discountPercent: 10,
      saleEndsAt: 1796572800_000,
    });
    // Discounted with the index's "forever" window: no end is reported.
    expect(byId.get("bundle/guns-of-icarus-online-4-pack")).toMatchObject({
      status: "priced",
      initialMinor: 2196,
      finalMinor: 439,
      discountPercent: 80,
      saleEndsAt: null,
      meta: { kind: "bundle" },
    });
    expect(byId.get("game/world-of-tanks")).toMatchObject({ status: "no_price" });
    expect(byId.get("bundle/action-mystery-bundle")).toMatchObject({ status: "no_price" });
    // CAD 999 is the index's placeholder for "not sold in this currency".
    expect(byId.get("game/company-of-heroes-3-final-stand")).toMatchObject({
      status: "unavailable",
    });
    expect(byId.get("bundle/cloud-and-network-certification-elearning-bundle")).toMatchObject({
      status: "priced",
      initialMinor: 158220,
      finalMinor: 630,
      discountPercent: 99,
    });
  });

  it("rejects amounts it cannot store exactly and slugs that are not URL paths", () => {
    const fixture = structuredClone(caCases);
    const hits = fixture.body.results[0].hits as Record<string, unknown>[];
    hits[0].price = { CAD: 10.995 };
    hits[1].slug = "Bad Slug";
    hits[2].price = { CAD: 30 };
    const parsed = fanaticalAdapter.parseListing(
      body(fixture),
      region("ca"),
      fixtureEntry(fixture),
    );
    expect(parsed.rejected.map((entry) => entry.reason).sort()).toEqual([
      "bad_slug",
      "final_above_full",
      "inexact_amount",
    ]);
  });

  it("fails a response that does not match its request", () => {
    const fixture = structuredClone(usFullPage0);
    fixture.body.results.pop();
    expect(() =>
      fanaticalAdapter.parseListing(body(fixture), region("us"), fixtureEntry(fixture)),
    ).toThrow(/does not match/);
    expect(() =>
      fanaticalAdapter.parseListing(body(usFullPage0), region("gb"), fixtureEntry(usFullPage0)),
    ).toThrow(/region/);
  });

  it("builds the store's own product URL from the id", () => {
    expect(fanaticalAdapter.productUrl("game/advent-rising", "us")).toBe(
      "https://www.fanatical.com/en/game/advent-rising",
    );
    expect(fanaticalAdapter.productIdPattern.test("dlc/some-dlc-2")).toBe(true);
    expect(fanaticalAdapter.productIdPattern.test("book/a-book")).toBe(false);
    expect(fanaticalAdapter.productIdPattern.test("game/../x")).toBe(false);
  });
});

describe("fanatical classify and canary", () => {
  it("tells blocks from a lost key", () => {
    const at = (status: number, text: string) =>
      classifyFanatical({ status, location: null, body: text });
    expect(at(200, '{"results":[]}')).toBe("ok");
    expect(at(200, "<html>challenge</html>")).toBe("blocked");
    expect(at(403, "Request blocked")).toBe("blocked");
    expect(at(429, '{"message":"Too many requests"}')).toBe("blocked");
    expect(at(403, '{"message":"Invalid Application-ID or API key","status":403}')).toBe("broken");
    expect(at(400, '{"message":"bad filter","status":400}')).toBe("broken");
  });

  const now = Date.UTC(2026, 11, 3);
  const reader =
    (listing: string, at = now) =>
    async (entry: PlanEntry) => {
      if (entry.url === FANATICAL_KEY_URL)
        return JSON.stringify({ ...key, validUntil: at + 360_000 });
      expect(entry.init?.headers?.["x-algolia-api-key"]).toBe(key.key);
      return listing;
    };

  it("passes on the live on-sale page", async () => {
    const result = await fanaticalCanary(reader(body(usHotCanary)), now);
    expect(result).toMatchObject({ failures: [], storeCalls: 2, productsChecked: 100 });
  });

  it("fails on a thin page, a rejected entry or a sale that already ended", async () => {
    const thin = structuredClone(usHotCanary);
    thin.body.results[0].hits = thin.body.results[0].hits.slice(0, 10);
    expect((await fanaticalCanary(reader(body(thin)), now)).failures).toEqual([
      "only 10 priced on-sale products on page 1",
    ]);

    const lateAt = Date.UTC(2030, 0, 1);
    const late = await fanaticalCanary(reader(body(usHotCanary), lateAt), lateAt);
    expect(late.failures[0]).toMatch(/sale ended/);

    const tiny = structuredClone(usHotCanary);
    const hit = tiny.body.results[0].hits.find(
      (candidate: { available_valid_until: number }) =>
        candidate.available_valid_until < 4_102_444_800,
    )!;
    for (const other of tiny.body.results[0].hits)
      if (other !== hit) other.available_valid_until = 32_535_216_000;
    hit.fullPrice = { USD: 100 };
    hit.price = { USD: 99.99 };
    const tinyAt = hit.available_valid_until * 1000 + 1;
    const failures = (await fanaticalCanary(reader(body(tiny), tinyAt), tinyAt)).failures;
    expect(failures).toEqual([
      expect.stringMatching(new RegExp(`^${hit.type}/${hit.slug}: sale ended`)),
    ]);

    const bad = structuredClone(usHotCanary);
    (bad.body.results[0].hits[0] as Record<string, unknown>).price = { USD: 1.005 };
    expect((await fanaticalCanary(reader(body(bad)), now)).failures).toEqual([
      "1 rejected: inexact_amount",
    ]);
  });
});
