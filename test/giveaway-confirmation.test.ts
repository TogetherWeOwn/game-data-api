import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { adapterFor } from "../src/prices/engine";
import { refreshListingEntry } from "../src/prices/listing";
import { parsePriceJson } from "../src/prices/money";
import type { ListingAdapter } from "../src/prices/types";
import { epicAdapter } from "../src/stores/epic/adapter";
import { parseEpicFreeGames, parseEpicSearchPage } from "../src/stores/epic/parse";
import { gamersgateAdapter } from "../src/stores/gamersgate/adapter";
import { parseGamersgatePage } from "../src/stores/gamersgate/parse";
import {
  CONFIRMING_NUMBER,
  epicBody,
  literalsReadAs,
  parseRawGiveaway,
  rawGiveaway,
  steamYenBody,
  type EpicAmounts,
} from "./raw-giveaways";

const t0 = Date.parse("2026-12-02T12:00:00Z");
const us = { code: "us", currency: "USD" };
const jp = { code: "jp", currency: "JPY" };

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

/** The final price from each Epic parser, or undefined where it rejects the offer. */
function epicFinals(amounts: Omit<EpicAmounts, "id">) {
  const body = epicBody([{ id: "a".repeat(32), ...amounts }]);
  return [parseEpicSearchPage, parseEpicFreeGames].map((parse) => {
    const { offers, rejected } = parse(body, { code: "xx", currency: amounts.currency }, t0);
    expect(offers.length + rejected.length).toBe(1);
    return offers[0]?.status === "priced" ? offers[0].finalMinor : undefined;
  });
}
const FREE = [0, 0];
const REJECTED = [undefined, undefined];

it.each([
  [19999, 0],
  [10000, 6],
  [10001, 6],
  [19999, 6],
])(
  "gives away an Epic game at ¥%d with %d decimals only for the exact amount off",
  (yen, decimals) => {
    const n = BigInt(yen) * 10n ** BigInt(decimals);
    const finals = (discount: string) =>
      epicFinals({
        currency: "JPY",
        decimals,
        originalPrice: `${n}`,
        discount,
        shown: `¥${yen}`,
      });
    expect(finals(`${n}`)).toEqual(FREE);
    expect(finals(`${n - 1n}`)).toEqual(REJECTED);
    expect(finals(`${n - 1n}.99999999999999999`)).toEqual(REJECTED);
  },
);

/** The highest price Epic's parser accepts, in every currency and scale it reads. */
const EPIC_SCALES = Object.entries({
  USD: 2,
  GBP: 2,
  EUR: 2,
  BRL: 2,
  CAD: 2,
  AUD: 2,
  PLN: 2,
  JPY: 0,
}).flatMap(([currency, exponent]) =>
  [0, 1, 2, 3, 4, 5, 6].map((decimals) => ({
    currency,
    decimals,
    shown: String(100_000_000 / 10 ** exponent),
    raw: 100_000_000 * 10 ** (decimals - exponent),
  })),
);

it.each(EPIC_SCALES)(
  "reads an Epic giveaway of $raw in $currency with $decimals decimals only from exact amounts",
  ({ raw, ...scale }) => {
    const whole = String(raw);
    const { exact, rounded } = literalsReadAs(raw);
    for (const literal of [...exact, ...rounded]) {
      const expected = exact.includes(literal) ? FREE : REJECTED;
      const amountOff = { ...scale, originalPrice: whole, discount: literal };
      const fullPrice = { ...scale, originalPrice: literal, discount: whole };
      expect(epicFinals(amountOff), `amount off ${literal}`).toEqual(expected);
      expect(epicFinals(fullPrice), `full price ${literal}`).toEqual(expected);
    }
    for (const discount of [String(raw - 1), String(raw + 1)]) {
      expect(epicFinals({ ...scale, originalPrice: whole, discount })).toEqual(REJECTED);
    }
    const sale = { discountPrice: String(raw / 2), shown: String(Number(scale.shown) / 2) };
    expect(epicFinals({ ...scale, originalPrice: whole, sale })).toEqual([50_000_000, 50_000_000]);
  },
);

it.each([100_000_000, 100_000_001, 10_000_000_000])(
  "reads a Steam giveaway of a ¥%d game only from an exact list price",
  (yen) => {
    const steam = adapterFor("steam")!;
    if (steam.mode !== "batch") throw new Error("steam is a batch store");
    const read = (initial: string) =>
      steam.parseBatch(steamYenBody("730", initial, yen), ["730"], jp);
    const { exact, rounded } = literalsReadAs(yen * 100);
    for (const literal of exact) {
      expect(read(literal).offers, literal).toMatchObject([{ initialMinor: yen, finalMinor: 0 }]);
    }
    for (const literal of rounded) {
      expect(read(literal), literal).toMatchObject({
        offers: [],
        rejected: [{ productId: "730" }],
      });
    }
  },
);

it("never reads a rounded number as whole, up to the largest whole number a double holds", () => {
  for (const [literal, whole] of [
    ["99999999999999.999", 1e14],
    ["2251799813685249.1", 2 ** 51 + 1],
    ["4503599627370497.25", 2 ** 52 + 1],
    ["9007199254740990.6", 2 ** 53 - 1],
    ["9.0071992547409906e15", 2 ** 53 - 1],
  ] as const) {
    expect(JSON.parse(literal), literal).toBe(whole);
    expect(Number.isInteger(parsePriceJson(literal)), literal).toBe(false);
  }
});

it("leaves long ids, timestamps and fractions as JSON.parse reads them", () => {
  const text =
    '{"id":12345678901234567890,"max":9007199254740991,"next":9007199254740993,"at":1766361600123,"exact":1766361600123.000,"power":1.766361600123e12,"seconds":1766361600.123456,"score":0.8234567890123456,"huge":1.5e300,"version":"1.0000000000000000001"}';
  expect(parsePriceJson(text)).toEqual(JSON.parse(text));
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

async function readPage(adapter: ListingAdapter, region: typeof us, body: string, at: number) {
  vi.setSystemTime(at);
  await refreshListingEntry(
    env,
    adapter,
    {
      kind: "price.listing",
      store: adapter.store,
      region: region.code,
      entry: adapter.listingPlan(region)[0],
      sweep: "full",
      sweepAt: at,
      first: true,
    },
    async () => new Response(body),
    () => at,
  );
}

async function storedPrices(store: string, ids: string[]) {
  const { results: current } = await env.DB.prepare(
    "SELECT product_id, final_minor, low_minor FROM price_current WHERE store = ?1 AND product_id IN (SELECT value FROM json_each(?2)) ORDER BY product_id",
  )
    .bind(store, JSON.stringify(ids))
    .all();
  const { results: zeros } = await env.DB.prepare(
    "SELECT product_id FROM game_price_snapshot WHERE store = ?1 AND final_minor = 0",
  )
    .bind(store)
    .all();
  return { current, zeros };
}

it("stores a confirmed giveaway but keeps the paid price when 100% is only rounded", async () => {
  const sold = [1, 2, 3, 4, 5, 6, 7].map((id) => gamersgateItem(id, "50", "4.99"));
  await readPage(gamersgateAdapter, us, gamersgatePage(...sold), t0);
  await readPage(
    gamersgateAdapter,
    us,
    gamersgatePage(
      gamersgateItem(1, "1e2"),
      gamersgateItem(2, "99.99999999999999999"),
      ...sold.slice(2),
    ),
    t0 + 60_000,
  );
  expect(await storedPrices("gamersgate", ["1", "2", "3"])).toEqual({
    current: [
      { product_id: "1", final_minor: 0, low_minor: 0 },
      { product_id: "2", final_minor: 499, low_minor: 499 },
      { product_id: "3", final_minor: 499, low_minor: 499 },
    ],
    zeros: [{ product_id: "1" }],
  });
});

it("stores an exact Epic giveaway but keeps the paid price when its amounts are only rounded", async () => {
  const id = (n: number) => String(n).padStart(32, "0");
  const offer = (n: number) => ({
    id: id(n),
    currency: "JPY",
    decimals: 6,
    originalPrice: "10001000000",
    shown: "¥10001",
  });
  const sale = { discountPrice: "5000000000", shown: "¥5000" };
  // The page needs enough readable offers for the engine to accept it.
  const sold = Array.from({ length: 12 }, (_, i) => ({ ...offer(i + 1), sale }));
  await readPage(epicAdapter, jp, epicBody(sold), t0 + 120_000);
  await readPage(
    epicAdapter,
    jp,
    epicBody([
      { ...offer(1), discount: "1.0001e10" },
      { ...offer(2), discount: "10000999999.99999999999999999" },
      { ...offer(3), originalPrice: "10001000000.0000001", discount: "10001000000" },
      ...sold.slice(3),
    ]),
    t0 + 180_000,
  );
  expect(await storedPrices("epic", [1, 2, 3, 4].map(id))).toEqual({
    current: [
      { product_id: id(1), final_minor: 0, low_minor: 0 },
      { product_id: id(2), final_minor: 5000, low_minor: 5000 },
      { product_id: id(3), final_minor: 5000, low_minor: 5000 },
      { product_id: id(4), final_minor: 5000, low_minor: 5000 },
    ],
    zeros: [{ product_id: id(1) }],
  });
});
