import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import type { WorkerEnv } from "../../src/env";
import { handleIngest, signIngest } from "../../src/ingest";
import { recordBlock } from "../../src/prices/health";
import { refreshListingEntry } from "../../src/prices/listing";
import { priceHealth } from "../../src/prices/overview";
import type { PlanEntry } from "../../src/prices/types";
import { handleQueue } from "../../src/queue";
import { eshopAdapter } from "../../src/stores/eshop/adapter";
import { ESHOP_REGIONS, solrRequest } from "../../src/stores/eshop/plan";
import { call, createAccount, migrate } from "../helpers";

const gb = ESHOP_REGIONS[2];
const de = ESHOP_REGIONS[3];
const product = "70010000000001";
const unavailable = "70010000000002";
const omitted = "70010000000003";
const unsolicited = "70010000000999";
const ids = Array.from({ length: 60 }, (_, i) => `700100000${String(i + 1).padStart(5, "0")}`);
const collectorKey = "test-eshop-collector";
const target: WorkerEnv = {
  ...env,
  ESHOP_PRICE_INGEST: "on",
  INGEST_KEY_ESHOP: collectorKey,
  INGEST_TICKET_SECRET_ESHOP: "test-eshop-tickets",
};
const now = Date.now() - 60_000;
const saleEnd = new Date(now + 3_600_000).toISOString();
const direct = vi.fn(async () => {
  throw new Error("unexpected direct Nintendo request");
});
type Ticket = { ticket: string; entry: PlanEntry; direct?: true };

beforeAll(async () => {
  await migrate();
  await env.DB.prepare(
    "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('eshop', ?1, ?1, ?1, 6, 6, ?1)",
  )
    .bind(now - 1)
    .run();
});

let signatureOffset = 0;
async function ingest(body: Record<string, unknown>, at: number, status = 200, worker = target) {
  const text = JSON.stringify(body);
  const signedAt = at + signatureOffset++;
  const signature = await signIngest(collectorKey, signedAt, "eshop", text);
  const request = new Request("https://game-data-api.test/v1/ingest/eshop", {
    method: "POST",
    headers: { "X-GDA-Timestamp": String(signedAt), "X-GDA-Signature": signature },
    body: text,
  });
  const response = await handleIngest(request, worker, "eshop", at, direct);
  expect(response.status).toBe(status);
  return response.json<{ result?: string; pages?: Ticket[]; backingOff?: true }>();
}

function listing(
  region: typeof gb,
  scope: "all" | "deals",
  at: number,
  documents: unknown[],
  sweepAt = now,
) {
  return refreshListingEntry(
    target,
    eshopAdapter,
    {
      kind: "price.listing",
      store: "eshop",
      region: region.code,
      sweep: scope === "all" ? "full" : "hot",
      entry: solrRequest(region, scope, 0),
      sweepAt,
      first: true,
    },
    async () =>
      Response.json({ response: { numFound: documents.length, start: 0, docs: documents } }),
    () => at,
    { requireOpenGate: true },
  );
}

const group = { nsuid_txt: [product, ...ids], type: "GAME", price_regular_f: 72.48 };

it("stages one distinct batch per regional full sweep and serves only exact attributed offers", async () => {
  await listing(gb, "deals", now, [group]);
  expect((await ingest({ type: "due" }, now + 1)).pages).toEqual([]);
  for (const region of [gb, de]) {
    await listing(region, "all", now + 2, [group, group]);
    await listing(region, "all", now + 3, [{ ...group, nsuid_txt: [unsolicited, omitted] }]);
  }
  const at = now + 4;
  const due = await ingest({ type: "due" }, at);
  expect(due.pages).toHaveLength(2);
  for (const page of due.pages!) {
    expect(page.direct).toBeUndefined();
    const url = new URL(page.entry.url);
    const country = url.searchParams.get("country");
    const region = country === "GB" ? gb : de;
    const lang = country === "GB" ? "en" : "de";
    expect(url.origin + url.pathname).toBe("https://api.ec.nintendo.com/v1/price");
    expect(url.searchParams.get("lang")).toBe(lang);
    expect(url.searchParams.get("ids")?.split(",")).toEqual(ids.slice(0, 50));
    const regular = { currency: region.currency, raw_value: "39.99" };
    const observedAt = at + 2;
    const body = JSON.stringify({
      country,
      personalized: false,
      prices: [
        {
          title_id: product,
          sales_status: "onsale",
          regular_price: regular,
          discount_price: {
            ...regular,
            raw_value: "24.99",
            start_datetime: new Date(at + 1).toISOString(),
            end_datetime: saleEnd,
          },
        },
        { title_id: unavailable, sales_status: "not_found" },
        { title_id: unsolicited, sales_status: "onsale", regular_price: regular },
      ],
    });
    const answer = {
      type: "page",
      ticket: page.ticket,
      status: 200,
      observedAt,
      body: region === de ? `<html><body><pre>${body}</pre></body></html>` : body,
    };
    await ingest({ ...answer, observedAt: at - 1 }, at + 3, 400);
    await ingest({ ...answer, observedAt: at + 4 }, at + 3, 400);
    const result = await ingest(answer, at + 3);
    expect(result).toMatchObject({ result: "written", changes: 2 });
    expect(await ingest(answer, at + 4)).toEqual(result);
    await listing(region, "deals", at + 5, [
      {
        nsuid_txt: [product],
        price_regular_f: 39.99,
        price_discounted_f: 24.99,
        price_has_discount_b: true,
      },
    ]);
    const { key } = await createAccount();
    const read = (id: string) => call(`/v1/prices/eshop/${id}?region=${region.code}`, { key });
    const response = await read(product);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      prices: [
        {
          region: region.code,
          status: "priced",
          price: { currency: region.currency, initialMinor: 3999, finalMinor: 2499 },
          provenance: {
            store: "eshop",
            storeUrl: `https://ec.nintendo.com/${country}/${lang}/titles/${product}`,
            fetchStep: "home_proxy",
            fetchedAt: new Date(observedAt).toISOString(),
          },
        },
      ],
    });
    expect(
      await env.DB.prepare(
        "SELECT sale_ends_at FROM price_current WHERE store = 'eshop' AND region = ? AND product_id = ?",
      )
        .bind(region.code, product)
        .first("sale_ends_at"),
    ).toBe(Date.parse(saleEnd));
    expect(await (await read(unavailable)).json()).toMatchObject({
      prices: [{ status: "unavailable", price: null }],
    });
    expect((await read(omitted)).status).toBe(404);
    expect((await read(unsolicited)).status).toBe(404);
  }
  expect((await ingest({ type: "due" }, at + 4)).pages).toEqual([]);
  expect(direct).not.toHaveBeenCalled();
});

it("keeps back-off independent between the direct listing and the exact price API", async () => {
  const next = now + eshopAdapter.sweepEveryMs;
  await listing(gb, "all", next, [group], next);
  await listing(de, "all", next, [group], next);
  await recordBlock(env.DB, "eshop", "http_429", next);
  const { pages } = await ingest({ type: "due" }, next + 1);
  expect(pages).toHaveLength(2);
  const relayAt = next + 2;
  const block = await ingest(
    { type: "page", ticket: pages![0].ticket, status: 403, body: "", observedAt: relayAt },
    relayAt,
  );
  expect(block.result).toBe("blocked");
  expect(await ingest({ type: "due" }, next + 3)).toMatchObject({ pages: [], backingOff: true });
  expect(
    await env.DB.prepare("SELECT blocked_until FROM store_health WHERE store = 'eshop'").first(
      "blocked_until",
    ),
  ).toBe(next + 15 * 60_000);
  expect(
    (await listing(gb, "deals", next + 15 * 60_000, [{ title: "Physical title" }])).result,
  ).toBe("unchanged");
});

it("records an older exact ticket relayed late without displacing a newer direct confirmation", async () => {
  const sweep = now + 2 * eshopAdapter.sweepEveryMs;
  const single = { nsuid_txt: [product], price_regular_f: 39.99 };
  await listing(gb, "all", sweep, [group, single], sweep);
  const { pages } = await ingest({ type: "due" }, sweep + 1);
  expect(pages).toHaveLength(1);
  await listing(gb, "all", sweep + 3, [single], sweep);
  const late = await ingest(
    {
      type: "page",
      ticket: pages![0].ticket,
      status: 200,
      observedAt: sweep + 2,
      body: JSON.stringify({
        country: "GB",
        personalized: false,
        prices: [
          {
            title_id: product,
            sales_status: "onsale",
            regular_price: { currency: "GBP", raw_value: "29.99" },
          },
        ],
      }),
    },
    sweep + 4,
  );
  expect(late).toMatchObject({ result: "written", changes: 2 });
  expect(
    await env.DB.prepare(
      "SELECT final_minor, fetch_step, changed_at FROM price_current WHERE store = 'eshop' AND region = 'gb' AND product_id = ?",
    )
      .bind(product)
      .first(),
  ).toEqual({ final_minor: 3999, fetch_step: "direct", changed_at: sweep + 3 });
  const { results: history } = await env.DB.prepare(
    "SELECT observed_at, final_minor, fetch_step FROM game_price_snapshot WHERE store = 'eshop' AND region = 'gb' AND product_id = ? AND observed_at >= ? ORDER BY observed_at",
  )
    .bind(product, sweep)
    .all();
  expect(history).toEqual([
    { observed_at: sweep, final_minor: 3999, fetch_step: "direct" },
    { observed_at: sweep + 2, final_minor: 2999, fetch_step: "home_proxy" },
    { observed_at: sweep + 3, final_minor: 3999, fetch_step: "direct" },
  ]);
});

it("keeps a previously confirmed requested ID when a later Nintendo response omits it", async () => {
  const sweep = now + 3 * eshopAdapter.sweepEveryMs;
  const confirmation = () =>
    env.DB.prepare(
      "SELECT json_extract(confirmed, ?) AS observed_at FROM price_check WHERE store = 'eshop' AND region = 'gb' AND check_key = 'eshop:exact:gb'",
    )
      .bind(`$."${unavailable}"`)
      .first<number>("observed_at");
  const previous = await confirmation();
  expect(previous).toBe(now + 6);
  await listing(gb, "all", sweep, [group], sweep);
  const { pages } = await ingest({ type: "due" }, sweep + 1);
  expect(pages).toHaveLength(1);
  await ingest(
    {
      type: "page",
      ticket: pages![0].ticket,
      status: 200,
      observedAt: sweep + 2,
      body: JSON.stringify({
        country: "GB",
        personalized: false,
        prices: [{ title_id: omitted, sales_status: "not_found" }],
      }),
    },
    sweep + 3,
  );
  expect(await confirmation()).toBe(previous);
  expect((await priceHealth(env, sweep + 3)).eshop.last_success_at).toBe(
    new Date(sweep).toISOString(),
  );
});

it("refuses exact ingest and queues no work when the protected deploy has switched it off", async () => {
  const worker: WorkerEnv = { ...target, ESHOP_PRICE_INGEST: "off" };
  const sweep = now + 4 * eshopAdapter.sweepEveryMs;
  await refreshListingEntry(
    worker,
    eshopAdapter,
    {
      kind: "price.listing",
      store: "eshop",
      region: gb.code,
      sweep: "full",
      entry: solrRequest(gb, "all", 0),
      sweepAt: sweep,
      first: true,
    },
    async () => Response.json({ response: { numFound: 1, start: 0, docs: [group] } }),
    () => sweep,
    { requireOpenGate: true },
  );
  await ingest({ type: "due" }, sweep + 1, 403, worker);
  expect(
    await env.DB.prepare("SELECT name FROM ingest_followup WHERE store = 'eshop' AND sweep_at = ?")
      .bind(sweep)
      .first("name"),
  ).toBeNull();
});

it("records every deferred ID a 50-ID batch leaves out, in the reservation and in the batch log", async () => {
  const sweep = now + 5 * eshopAdapter.sweepEveryMs;
  const deferred = Array.from(
    { length: 120 },
    (_, i) => `700100001${String(i + 1).padStart(5, "0")}`,
  );
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await listing(gb, "all", sweep, [{ ...group, nsuid_txt: [...deferred].reverse() }], sweep);
    const reservation = await env.DB.prepare(
      "SELECT json_extract(job, '$.candidates') AS candidates, json_extract(job, '$.entry.url') AS url FROM ingest_followup WHERE store = 'eshop' AND region = 'gb' AND sweep_at = ?",
    )
      .bind(sweep)
      .first<{ candidates: number; url: string }>();
    const batch = new URL(reservation!.url).searchParams.get("ids")!.split(",");
    expect(batch).toEqual(deferred.slice(0, 50));
    expect(reservation!.candidates).toBe(120);
    expect(reservation!.candidates - batch.length).toBe(70);

    const { pages } = await ingest({ type: "due" }, sweep + 1);
    expect(pages).toHaveLength(1);
    expect(new URL(pages![0].entry.url).searchParams.get("ids")?.split(",")).toEqual(batch);
    expect(log).toHaveBeenCalledWith({
      event: "price_home_batch_planned",
      store: "eshop",
      region: "gb",
      sweepAt: sweep,
      candidates: 120,
    });
  } finally {
    log.mockRestore();
  }
});

/** One queue delivery of a first page Nintendo answered at `at`. Call order is commit order. */
async function deliver(region: typeof gb, scope: "all" | "deals", at: number, docs: unknown[]) {
  const ack = vi.fn();
  const body = {
    kind: "price.listing",
    store: "eshop",
    region: region.code,
    sweep: scope === "all" ? "full" : "hot",
    entry: solrRequest(region, scope, 0),
    sweepAt: at,
    first: true,
  };
  await handleQueue(
    {
      queue: "test",
      messages: [{ id: "test", body, attempts: 1, ack, retry: vi.fn() }],
    } as unknown as MessageBatch,
    target,
    {
      fetcher: direct,
      now: () => at,
      fetchEntry: async () =>
        Response.json({ response: { numFound: docs.length, start: 0, docs } }),
    },
  );
  expect(ack).toHaveBeenCalledOnce();
}

const doc = (nsuid: string, discounted?: number) => ({
  nsuid_txt: [nsuid],
  type: "GAME",
  price_regular_f: 20,
  price_discounted_f: discounted,
  price_has_discount_b: discounted !== undefined,
});

const storedPrice = (region: typeof gb, nsuid: string) =>
  env.DB.prepare(
    "SELECT final_minor FROM price_current WHERE store = 'eshop' AND region = ? AND product_id = ?",
  )
    .bind(region.code, nsuid)
    .first<number>("final_minor");

it("lets a late listing read change a price only when no newer read of another feed confirmed it", async () => {
  const id = "70010000200001";
  const other = doc("70010000200002", 10);
  for (const region of [gb, de]) {
    let at = now + 6 * eshopAdapter.sweepEveryMs;
    await deliver(region, "deals", at, [doc(id, 10)]);
    await deliver(region, "deals", at + 2, [doc(id, 10)]);
    await deliver(region, "all", at + 1, [doc(id)]);
    expect(await storedPrice(region, id)).toBe(1000);

    await deliver(region, "deals", at + 4, [other]);
    await deliver(region, "all", at + 3, [doc(id)]);
    expect(await storedPrice(region, id)).toBe(2000);

    at += eshopAdapter.sweepEveryMs;
    await deliver(region, "all", at + 1, [doc(id)]);
    await deliver(region, "deals", at, [doc(id, 10)]);
    expect(await storedPrice(region, id)).toBe(2000);

    await deliver(region, "deals", at + 2, [doc(id, 10)]);
    expect(await storedPrice(region, id)).toBe(1000);
  }
});

it("keeps a newer exact price when an older listing read commits late", async () => {
  const id = "70010000230001";
  const at = now + 10 * eshopAdapter.sweepEveryMs;
  await deliver(gb, "all", at, [
    doc(id),
    { ...doc(id), nsuid_txt: [id, "70010000230002"] },
    ...Array.from({ length: 4 }, (_, i) => doc(`7001000024000${i}`)),
  ]);
  const { pages } = await ingest({ type: "due" }, at + 1);
  expect(pages).toHaveLength(1);
  const exact = {
    title_id: id,
    sales_status: "onsale",
    regular_price: { currency: "GBP", raw_value: "20.00" },
  };
  await ingest(
    {
      type: "page",
      ticket: pages![0].ticket,
      status: 200,
      observedAt: at + 3,
      body: JSON.stringify({ country: "GB", personalized: false, prices: [exact] }),
    },
    at + 4,
  );
  await deliver(gb, "deals", at + 2, [doc(id, 10)]);
  expect(await storedPrice(gb, id)).toBe(2000);
});

/** What customers read for one product, plus the price drops its alert rule recorded. */
async function published(region: typeof gb, nsuid: string, key: string) {
  type Price = { price: { finalMinor: number }; checkedAt: string };
  const read = async <T>(path: string) => {
    const response = await call(`/v1/prices/eshop/${nsuid}${path}?region=${region.code}`, { key });
    expect(response.status).toBe(200);
    return response.json<T>();
  };
  const { prices } = await read<{ prices: Price[] }>("");
  const { changes } = await read<{ changes: Price[] }>("/history");
  const { results: drops } = await env.DB.prepare(
    "SELECT final_minor FROM price_alert_drops WHERE store = 'eshop' AND region = ? AND product_id = ?",
  )
    .bind(region.code, nsuid)
    .all<{ final_minor: number }>();
  return {
    price: prices[0].price.finalMinor,
    checkedAt: Date.parse(prices[0].checkedAt),
    history: changes.map((change) => change.price.finalMinor),
    drops: drops.map((drop) => drop.final_minor),
  };
}

const storeState = () =>
  env.DB.prepare("SELECT state FROM store_health WHERE store = 'eshop'").first<string>("state");

it("leaves only the disputed price alone when a small page lists one product at two prices", async () => {
  const { key, keyId } = await createAccount({ plan: "business" });
  let at = now + 12 * eshopAdapter.sweepEveryMs;
  let next = 70010000210001;
  for (const region of [gb, de]) {
    await env.DB.prepare(
      `INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency, drop_percent, created_at, verified_at)
       VALUES (?1, ?2, 'https://hooks.example.com/price', 'secret', 'challenge', '', 'eshop', ?1, ?3, 10, 0, 0)`,
    )
      .bind(region.code, keyId, region.currency)
      .run();
    for (const [first, second] of [
      [10, undefined],
      [undefined, 10],
    ]) {
      const disputed = String(next++);
      const neighbor = String(next++);
      await deliver(region, "all", at, [doc(disputed), doc(neighbor)]);
      for (const read of [1, 2])
        await deliver(region, "all", at + read, [
          doc(disputed, first),
          doc(disputed, second),
          doc(neighbor, 10),
        ]);
      expect(await published(region, disputed, key)).toEqual({
        price: 2000,
        checkedAt: at,
        history: [2000],
        drops: [],
      });
      expect(await published(region, neighbor, key)).toEqual({
        price: 1000,
        checkedAt: at + 2,
        history: [1000, 2000],
        drops: [1000],
      });
      expect(await storeState()).not.toBe("blocked");

      await deliver(region, "all", at + 3, [doc(disputed, 10), doc(disputed, 10)]);
      expect(await storedPrice(region, disputed)).toBe(1000);
      at += 10;
    }
  }
});

it("never blocks the store for a page that holds only disputed prices", async () => {
  const { key } = await createAccount({ plan: "business" });
  const at = now + 13 * eshopAdapter.sweepEveryMs;
  const disputed = "70010000220001";
  for (const region of [gb, de]) {
    await deliver(region, "all", at, [doc(disputed)]);
    for (const read of [1, 2]) {
      await deliver(region, "all", at + read, [doc(disputed, 10), doc(disputed)]);
      expect(await storeState()).not.toBe("blocked");
    }
    expect(await published(region, disputed, key)).toEqual({
      price: 2000,
      checkedAt: at,
      history: [2000],
      drops: [],
    });
  }
});

it("counts repeated and disputed documents as parsed when a page also holds a malformed one", async () => {
  const [id, neighbor, other, broken] = [1, 2, 3, 4].map((i) => `7001000024001${i}`);
  const malformed = { ...doc(broken), price_regular_f: "20" };
  let at = now + 14 * eshopAdapter.sweepEveryMs;
  for (const region of [gb, de])
    for (const repeat of [doc(id), doc(id, 10)]) {
      await deliver(region, "all", at, [doc(id), doc(neighbor), doc(other)]);
      await deliver(region, "all", at + 1, [
        repeat,
        doc(id),
        doc(neighbor, 10),
        doc(other),
        malformed,
      ]);
      expect(await storeState()).not.toBe("blocked");
      expect(await storedPrice(region, id)).toBe(2000);
      expect(await storedPrice(region, neighbor)).toBe(1000);
      at += eshopAdapter.sweepEveryMs;
    }
});

it("still blocks a malformed page when it also holds a disputed price", async () => {
  const disputed = "70010000230011";
  const valid = "70010000230012";
  const malformed = { ...doc("70010000230013"), price_regular_f: "20" };
  let at = now + 18 * eshopAdapter.sweepEveryMs;
  for (const region of [gb, de]) {
    await deliver(region, "all", at, [doc(disputed), doc(valid)]);
    expect(await storeState()).not.toBe("blocked");
    await deliver(region, "all", at + 1, [
      doc(disputed, 10),
      doc(disputed),
      doc(valid, 10),
      malformed,
    ]);
    expect(await storeState()).toBe("blocked");
    expect(await storedPrice(region, disputed)).toBe(2000);
    expect(await storedPrice(region, valid)).toBe(2000);
    at += eshopAdapter.sweepEveryMs;
  }
});
