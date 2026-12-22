import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { adapterFor } from "../src/prices/engine";
import { refreshListingEntry } from "../src/prices/listing";
import { gamersgateAdapter } from "../src/stores/gamersgate/adapter";
import { parseGamersgatePage } from "../src/stores/gamersgate/parse";
import { CONFIRMING_NUMBER, literalsReadAs, parseRawGiveaway, rawGiveaway } from "./raw-giveaways";

const t0 = Date.parse("2026-12-02T12:00:00Z");
const us = { code: "us", currency: "USD" };

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: t0 });
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterAll(() => {
  vi.useRealTimers();
});

const CASES = Object.entries(CONFIRMING_NUMBER).flatMap(([store, whole]) =>
  Object.entries(literalsReadAs(whole)).flatMap(([kind, literals]) =>
    literals.map((literal) => ({ store, whole, kind, literal })),
  ),
);

function readConfirmation(store: string, confirmation: string) {
  const { id } = rawGiveaway(store, 1);
  const { offers, rejected } = parseRawGiveaway(adapterFor(store)!, id, "0", t0, confirmation);
  return {
    offer: offers.find((offer) => offer.productId === id),
    rejected: rejected.some((entry) => entry.productId === id),
  };
}

it.each(CASES.filter(({ kind }) => kind === "exact"))(
  "$store gives a game away when the confirming number is $literal",
  ({ store, whole, literal }) => {
    expect(JSON.parse(literal)).toBe(whole);
    expect(readConfirmation(store, literal).offer).toMatchObject({
      status: "priced",
      initialMinor: 1999,
      finalMinor: 0,
      discountPercent: 100,
    });
  },
);

it.each(CASES.filter(({ kind }) => kind === "rounded"))(
  "$store does not give a game away when the confirming number is $literal",
  ({ store, whole, literal }) => {
    expect(JSON.parse(literal)).toBe(whole);
    expect(readConfirmation(store, literal)).toEqual({ offer: undefined, rejected: true });
  },
);

it("rejects an Epic giveaway whose full price only rounds to the amount off", () => {
  const { id, body } = rawGiveaway("epic", 1);
  const entry = { key: "epic:us:full:editions:0", url: "https://store.epicgames.com/graphql" };
  const epic = adapterFor("epic")!;
  if (epic.mode !== "listing") throw new Error("epic is a listing store");
  for (const literal of literalsReadAs(1999).rounded) {
    const edited = body.replace('"originalPrice":1999', `"originalPrice":${literal}`);
    expect(edited).not.toBe(body);
    const { offers, rejected } = epic.parseListing(edited, us, entry, t0);
    expect({ offers, rejected: rejected.map((r) => r.productId) }, literal).toEqual({
      offers: [],
      rejected: [id],
    });
  }
});

const gamersgateItem = (id: number, percent: string, now = "0.00", more = "") =>
  `{"id":${id},"name":"Test","raw_price":"${now}","price":"$ ${now}","baseprice":"$ 9.99","discount_percent":${percent},"currency_code":"USD"${more}}`;
const gamersgatePage = (...items: string[]) =>
  `{"page_number":"1","number_of_pages":1,"catalog":[${items.join(",")}]}`;

it.each([
  ["99.99999999999999999", undefined],
  ["100.000000000000001", undefined],
  ["1.00000000000000001e2", undefined],
  ["99", undefined],
  ["101", undefined],
  ["100", 0],
  ["1e2", 0],
])("reads a GamersGate page with discount_percent %s as final price %s", (percent, finalMinor) => {
  const { offers } = parseGamersgatePage(gamersgatePage(gamersgateItem(12345, percent)), us);
  expect(offers[0]).toEqual(
    finalMinor === undefined ? undefined : expect.objectContaining({ finalMinor }),
  );
});

it("keeps paid prices whose numbers are written with more digits than a double holds", () => {
  const ubisoft = adapterFor("ubisoft")!;
  if (ubisoft.mode !== "listing") throw new Error("ubisoft is a listing store");
  const hit = (n: number, price: string, base: string, percent: string) =>
    `{"id":"${String(n).padStart(24, "0")}","name":"Game","product_type":"Games","availability":1,"rank":12345678901234567890,"score":4.99999999999999999999,"price":{"EUR":${price}},"default_price":{"EUR":${base}},"promotion_percentage":${percent}}`;
  const hits = [
    hit(1, "9.9900000000000002131628207280300557613372802734375", "19.989999999999998", "50"),
    hit(2, "10.00000000000000000001", "19.99999999999999999999", "50.00000000000000000001"),
    hit(3, "9.99", "9.99", "0"),
  ];
  const { offers, rejected } = ubisoft.parseListing(
    `{"nbHits":3,"hits":[${hits.join(",")}]}`,
    { code: "fr", currency: "EUR" },
    { key: "ubisoft:fr:games", url: "https://store.ubisoft.com" },
  );
  expect(rejected).toEqual([]);
  expect(offers).toMatchObject([
    { initialMinor: 1999, finalMinor: 999, discountPercent: 50 },
    { initialMinor: 2000, finalMinor: 1000, discountPercent: 50 },
    { initialMinor: 999, finalMinor: 999, discountPercent: 0 },
  ]);
});

it("stores a confirmed giveaway but keeps the paid price when 100% is only rounded", async () => {
  const read = (body: string, at: number) =>
    refreshListingEntry(
      env,
      gamersgateAdapter,
      {
        kind: "price.listing",
        store: "gamersgate",
        region: "us",
        entry: gamersgateAdapter.listingPlan(us)[0],
        sweep: "full",
        sweepAt: at,
        first: true,
      },
      async () => new Response(body),
      () => at,
    );
  const sold = [1, 2, 3, 4, 5, 6, 7].map((id) => gamersgateItem(id, "50", "4.99"));
  await read(gamersgatePage(...sold), t0);
  await read(
    gamersgatePage(
      gamersgateItem(1, "1e2"),
      gamersgateItem(2, "99.99999999999999999"),
      ...sold.slice(2),
    ),
    t0 + 60_000,
  );
  const { results } = await env.DB.prepare(
    "SELECT product_id, final_minor, low_minor FROM price_current WHERE store = 'gamersgate' AND product_id IN ('1', '2', '3') ORDER BY product_id",
  ).all();
  expect(results).toEqual([
    { product_id: "1", final_minor: 0, low_minor: 0 },
    { product_id: "2", final_minor: 499, low_minor: 499 },
    { product_id: "3", final_minor: 499, low_minor: 499 },
  ]);
  const { results: zeros } = await env.DB.prepare(
    "SELECT product_id FROM game_price_snapshot WHERE store = 'gamersgate' AND final_minor = 0",
  ).all();
  expect(zeros).toEqual([{ product_id: "1" }]);
});
