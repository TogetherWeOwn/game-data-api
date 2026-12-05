import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { handleIngest, signIngest } from "../../src/ingest";
import { refreshListingEntry } from "../../src/prices/listing";
import type { PlanEntry } from "../../src/prices/types";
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
const target = { ...env, INGEST_KEY_ESHOP: collectorKey, INGEST_TICKET_SECRET_ESHOP: "test-eshop-tickets" };
const now = Date.now() - 60_000;
const saleEnd = new Date(now + 3_600_000).toISOString();
const direct = vi.fn(async () => { throw new Error("unexpected direct Nintendo request"); });
type Ticket = { ticket: string; entry: PlanEntry; direct?: true };

beforeAll(async () => {
  await migrate();
  await env.DB.prepare("INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('eshop', ?1, ?1, ?1, 6, 6, ?1)")
    .bind(now - 1).run();
});

let signatureOffset = 0;
async function ingest(body: Record<string, unknown>, at: number) {
  const text = JSON.stringify(body);
  const signedAt = at + signatureOffset++;
  const signature = await signIngest(collectorKey, signedAt, "eshop", text);
  const request = new Request("https://game-data-api.test/v1/ingest/eshop", {
    method: "POST",
    headers: { "X-GDA-Timestamp": String(signedAt), "X-GDA-Signature": signature },
    body: text,
  });
  const response = await handleIngest(request, target, "eshop", at, direct);
  expect(response.status).toBe(200);
  return response.json<{ result?: string; pages?: Ticket[]; backingOff?: true }>();
}

function listing(region: typeof gb, scope: "all" | "deals", at: number, documents: unknown[], sweepAt = now) {
  return refreshListingEntry(target, eshopAdapter, {
    kind: "price.listing", store: "eshop", region: region.code, sweep: scope === "all" ? "full" : "hot",
    entry: solrRequest(region, scope, 0), sweepAt, first: true,
  }, async () => Response.json({ response: { numFound: documents.length, start: 0, docs: documents } }), () => at, { requireOpenGate: true });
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
    const answer = { type: "page", ticket: page.ticket, status: 200, body: JSON.stringify({
      country, personalized: false, prices: [
        { title_id: product, sales_status: "onsale", regular_price: regular,
          discount_price: { ...regular, raw_value: "24.99", end_datetime: saleEnd } },
        { title_id: unavailable, sales_status: "not_found" },
        { title_id: unsolicited, sales_status: "onsale", regular_price: regular },
      ],
    }) };
    const result = await ingest(answer, at + 1);
    expect(result).toMatchObject({ result: "written", changes: 2 });
    expect(await ingest(answer, at + 2)).toEqual(result);
    await listing(region, "deals", at + 3, [
      { nsuid_txt: [product], price_regular_f: 39.99, price_discounted_f: 24.99, price_has_discount_b: true },
    ]);
    const { key } = await createAccount();
    const read = (id: string) => call(`/v1/prices/eshop/${id}?region=${region.code}`, { key });
    const response = await read(product);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ prices: [{
      region: region.code, status: "priced", price: { currency: region.currency, initialMinor: 3999, finalMinor: 2499 },
      provenance: { store: "eshop", storeUrl: `https://ec.nintendo.com/${country}/${lang}/titles/${product}`, fetchStep: "home_proxy", fetchedAt: new Date(at).toISOString() },
    }] });
    expect(await env.DB.prepare("SELECT sale_ends_at FROM price_current WHERE store = 'eshop' AND region = ? AND product_id = ?")
      .bind(region.code, product).first("sale_ends_at")).toBe(Date.parse(saleEnd));
    expect(await (await read(unavailable)).json()).toMatchObject({ prices: [{ status: "unavailable", price: null }] });
    expect((await read(omitted)).status).toBe(404);
    expect((await read(unsolicited)).status).toBe(404);
  }
  expect((await ingest({ type: "due" }, at + 4)).pages).toEqual([]);
  expect(direct).not.toHaveBeenCalled();
});

it("honors a Nintendo block without pausing direct listings", async () => {
  const next = now + eshopAdapter.sweepEveryMs;
  await listing(gb, "all", next, [group], next);
  await listing(de, "all", next, [group], next);
  const { pages } = await ingest({ type: "due" }, next + 1);
  expect(pages).toHaveLength(2);
  const block = await ingest({ type: "page", ticket: pages![0].ticket, status: 403, body: "" }, next + 2);
  expect(block.result).toBe("blocked");
  expect(await ingest({ type: "due" }, next + 3)).toMatchObject({ pages: [], backingOff: true });
  expect((await listing(gb, "deals", next + 4, [{ title: "Physical title" }])).result).toBe("unchanged");
});

it("keeps a newer direct confirmation when an older exact ticket is relayed late", async () => {
  const sweep = now + 2 * eshopAdapter.sweepEveryMs;
  const single = { nsuid_txt: [product], price_regular_f: 39.99 };
  await listing(gb, "all", sweep, [group, single], sweep);
  const { pages } = await ingest({ type: "due" }, sweep + 1);
  expect(pages).toHaveLength(1);
  await listing(gb, "all", sweep + 2, [single], sweep);
  const late = await ingest({ type: "page", ticket: pages![0].ticket, status: 200, body: JSON.stringify({
    country: "GB", personalized: false, prices: [
      { title_id: product, sales_status: "onsale", regular_price: { currency: "GBP", raw_value: "29.99" } },
    ],
  }) }, sweep + 3);
  expect(late).toMatchObject({ result: "unchanged", changes: 0 });
  expect(await env.DB.prepare("SELECT final_minor, fetch_step FROM price_current WHERE store = 'eshop' AND region = 'gb' AND product_id = ?")
    .bind(product).first()).toEqual({ final_minor: 3999, fetch_step: "direct" });
});
