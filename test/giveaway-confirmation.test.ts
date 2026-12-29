import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { adapterFor } from "../src/prices/engine";
import { refreshListingEntry } from "../src/prices/listing";
import { parsePriceJson } from "../src/prices/money";
import type { ListingAdapter, PlanEntry } from "../src/prices/types";
import { eaAdapter } from "../src/stores/ea/index";
import { epicAdapter } from "../src/stores/epic/adapter";
import { parseEpicFreeGames, parseEpicSearchPage } from "../src/stores/epic/parse";
import { parseSolrPage } from "../src/stores/eshop/parse";
import { ESHOP_REGIONS } from "../src/stores/eshop/plan";
import { fortunaAdapter, fortunaCanary } from "../src/stores/fortuna/adapter";
import { fortunaEntryKind } from "../src/stores/fortuna/plan";
import { gamersgateAdapter } from "../src/stores/gamersgate/adapter";
import { parseGamersgatePage } from "../src/stores/gamersgate/parse";
import { parseJoyBuggyPage } from "../src/stores/joybuggy/parse";
import { muveOffer } from "../src/stores/muve/parse";
import { call, createAccount } from "./helpers";
import {
  CONFIRMING_NUMBER,
  eaDetailBody,
  eaListBody,
  epicBody,
  literalsReadAs,
  MALFORMED_PERCENTAGES,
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

it("reads a rounded number as a finite fraction, up to the largest whole number a double holds", () => {
  for (const [literal, whole] of [
    ["99999999999999.999", 1e14],
    ["2251799813685247.1", 2 ** 51 - 1],
    ["2251799813685248.1", 2 ** 51],
    ["2251799813685249.1", 2 ** 51 + 1],
    ["4503599627370495.9", 2 ** 52],
    ["4503599627370496.1", 2 ** 52],
    ["4503599627370497.25", 2 ** 52 + 1],
    ["9007199254740990.6", 2 ** 53 - 1],
    ["9.0071992547409906e15", 2 ** 53 - 1],
  ] as const) {
    for (const [text, rounded] of [
      [literal, whole],
      [`-${literal}`, -whole],
    ] as const) {
      expect(JSON.parse(text), text).toBe(rounded);
      const read = parsePriceJson(text) as number;
      expect(Number.isFinite(read), text).toBe(true);
      expect(Number.isInteger(read), text).toBe(false);
      expect(Math.sign(read), text).toBe(Math.sign(rounded));
      expect(Math.abs(read), text).toBeGreaterThan(1e14 - 1);
    }
  }
});

const JUST_OVER_100 = `100.${"0".repeat(20)}1`;
const JUST_UNDER_100 = `99.${"9".repeat(20)}`;

it("reads a rounded number on the side of the whole number that its text is on", () => {
  for (const whole of [10, 49, 100, 1999, 1e10, 2 ** 51 - 1]) {
    const above = [`${whole}.${"0".repeat(20)}1`, `${whole}${"0".repeat(20)}1e-21`];
    const below = [`${whole - 1}.${"9".repeat(20)}`, `${whole - 1}${"9".repeat(20)}E-20`];
    for (const text of [...above, ...below]) expect(JSON.parse(text), text).toBe(whole);
    for (const text of above) {
      expect(parsePriceJson(text), text).toBeGreaterThan(whole);
      expect(parsePriceJson(`-${text}`), text).toBeLessThan(-whole);
    }
    for (const text of below) {
      expect(parsePriceJson(text), text).toBeLessThan(whole);
      expect(parsePriceJson(`-${text}`), text).toBeGreaterThan(-whole);
    }
  }
  expect(parsePriceJson("1e-400")).toBeGreaterThan(0);
  expect(parsePriceJson("-1e-400")).toBeLessThan(0);
});

const EA_GAME = "synthetic/raw-game-1";
const EA_IDS = [EA_GAME, `${EA_GAME}:standard`, `${EA_GAME}/pack`];

/** The final price of the game, edition and add-on, or undefined where EA's parser rejects one. */
function eaFinals(sale: string, percentage: string) {
  const [game, ...parts] = EA_IDS.map((id) => ({ id, sale, percentage }));
  const pages = [
    eaAdapter.parseListing(eaListBody([game]), us, eaAdapter.listingPlan(us)[0], t0),
    eaAdapter.parseDetail!(
      eaDetailBody(EA_GAME, parts),
      us,
      eaAdapter.detailRequest!(EA_GAME, us),
      t0,
    ),
  ];
  const offers = pages.flatMap((page) => page.offers);
  const rejected = pages.flatMap((page) => page.rejected.map((entry) => entry.productId));
  expect([...offers.map((offer) => offer.productId), ...rejected].sort()).toEqual(
    [...EA_IDS].sort(),
  );
  return EA_IDS.map((id) => {
    const offer = offers.find(({ productId }) => productId === id);
    return offer?.status === "priced" ? offer.finalMinor : undefined;
  });
}

it.each(MALFORMED_PERCENTAGES)("rejects EA prices with a discount of %s", (percentage) => {
  expect(eaFinals("0.00", percentage)).toEqual([undefined, undefined, undefined]);
  expect(eaFinals("9.99", percentage)).toEqual([undefined, undefined, undefined]);
});

it.each([
  ...literalsReadAs(100).exact.map((percentage) => ["0.00", percentage, 0] as const),
  ...literalsReadAs(100).rounded.map((percentage) => ["0.00", percentage, undefined] as const),
  ["0.00", "0", undefined],
  ["0.00", "99", undefined],
  ["0.00", "101", undefined],
  ["0.00", "-100.0", undefined],
  ["9.99", "50", 999],
  ["9.99", "5e1", 999],
  ["9.99", "49", 999],
  ["9.99", "51", 999],
  ["9.99", "50.00000000000000000001", 999],
  ["9.99", "48", undefined],
  ["9.99", "52", undefined],
  ["9.99", "-50", undefined],
  ["19.99", "0", 1999],
  ["0.01", "100", 1],
  ["0.01", JUST_UNDER_100, 1],
  ["0.01", JUST_OVER_100, undefined],
  ["9.99", `51.${"0".repeat(20)}1`, undefined],
  ["9.99", `48.${"9".repeat(20)}`, undefined],
] as const)("reads an EA sale of $%s with a discount of %s as %s", (sale, percentage, minor) => {
  expect(eaFinals(sale, percentage)).toEqual([minor, minor, minor]);
});

it.each(MALFORMED_PERCENTAGES)("no store gives a game away for a discount of %s", (percentage) => {
  for (const store of Object.keys(CONFIRMING_NUMBER)) {
    expect(readConfirmation(store, percentage), store).toEqual({
      offer: undefined,
      rejected: true,
    });
  }
});

const fortunaKnown = (n: number) => ({ id: `game-${n}`, title: `Game ${n}`, slug: `game-${n}` });
const fortunaEntry = (count: number): PlanEntry => ({
  key: "fortuna:us:prices:0:0",
  url: "https://api.fortuna",
  known: Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`Game ${i + 1}`, fortunaKnown(i + 1)]),
  ),
});
const jsonField = (name: string, value: string | undefined) =>
  value === undefined ? "" : `,"${name}":${value}`;
/** Without a sale price or a rate, the record leaves that field out. */
const fortunaRecord = (n: number, sale?: string, rate?: string, base = "19.99") =>
  `{"product_title":"Game ${n}","base_srp":${base},"currency_code":"USD"${jsonField("discounted_srp", sale)}${jsonField("discount_rate", rate)}}`;

/** The final price from the batch, or undefined where the batch rejects the record. */
function fortunaBatchFinal(record: string) {
  const batch = fortunaAdapter.parseListing(`[${record}]`, us, fortunaEntry(1), t0);
  expect(batch.offers.length + batch.rejected.length).toBe(1);
  const [offer] = batch.offers;
  return offer?.status === "priced" ? offer.finalMinor : undefined;
}

/** What the canary reports when the batch has the game at $4.99 and its own page has this record. */
async function fortunaProductReport(record: string) {
  const hit = { title: "Game 1", slug: "game-1", product_category: "base_game", in_stock: true };
  const { failures } = await fortunaCanary(async ({ key }) => {
    const { kind } = fortunaEntryKind(key);
    if (kind === "index") return JSON.stringify({ hits: [hit], page: 0, nbPages: 1, nbHits: 1 });
    return kind === "prices" ? `[${fortunaRecord(1, "4.99", "75")}]` : record;
  });
  return failures.filter((failure) => failure.startsWith("game-1"));
}

const FORTUNA_READS: [sale: string | undefined, rate: string | undefined, final?: number][] = [
  // No sale: the store sends a rate of 0 and a null sale price.
  ["null", "0", 1999],
  ["null", "-0", 1999],
  ["null", "0e5", 1999],
  ["null", "null", 1999],
  ["null", undefined, 1999],
  [undefined, undefined, 1999],
  ["19.99", "0", 1999],
  // A sale price that the rate does not explain.
  ["9.99", "0"],
  ["9.99", "null"],
  ["9.99", undefined],
  ["0", "0"],
  ["0", undefined],
  ["9.99", "1e-400"],
  ["9.99", "10"],
  ["9.99", "100"],
  ["0.01", "50"],
  ["null", "50"],
  [undefined, "50"],
  ['"9.99"', "50"],
  // A rate that is not a number from 0 to 100.
  ...['"bad"', '"50"', '""', "true", "false", "[50]", "{}"].flatMap((rate) =>
    ["9.99", "0", "null"].map((sale): [string, string] => [sale, rate]),
  ),
  ["9.99", "-50"],
  ["null", "-50"],
  ["null", "-1e-400"],
  ["9.99", "1e400"],
  ["0.01", JUST_OVER_100],
  ["0.01", `1.${"0".repeat(22)}1e2`],
  ["0.01", "100.00000000000001"],
  ["0.01", "101"],
  ["0", JUST_OVER_100],
  ["0", JUST_UNDER_100],
  // Sales and giveaways.
  ["9.99", "50", 999],
  ["9.99", "5e1", 999],
  ["9.99", `50.${"0".repeat(20)}1`, 999],
  ["9.99", `49.${"9".repeat(20)}`, 999],
  ["9.995", "50", 1000],
  ["17.991", "10", 1799],
  ["0.01", "99.95", 1],
  ["0.01", JUST_UNDER_100, 1],
  ["0", "100", 0],
  ["0", "1e2", 0],
];

it.each(FORTUNA_READS)(
  "reads a Fortuna sale price of %s with a rate of %s as %s",
  async (sale, rate, final) => {
    const record = fortunaRecord(1, sale, rate);
    expect(fortunaBatchFinal(record)).toBe(final);
    expect(await fortunaProductReport(record)).toEqual([
      final === undefined
        ? expect.stringMatching(/^game-1 product price: /)
        : `game-1: batch 499/1999, product ${final}/1999`,
    ]);
  },
);

/**
 * A sale price may be a percentage point or a cent away from its rate, whichever is more. Each pair
 * here is on a limit or next to it, and most neighbors are the same double.
 */
const FORTUNA_LIMITS: [base: string, sale: string, rate: string, final?: number][] = [
  // $20 at 98.95% is 21 cents, which is 20 cents over the sale price.
  ["20", "0.01", "98.95", 1],
  ["20", "0.01", "9.895e1", 1],
  ["20", "0.01", `98.95${"0".repeat(20)}1`, 1],
  ["20", "0.01", "98.94999999999999999999"],
  ["20", "0.01", "9.894999999999999999999e1"],
  ["20", "0.01", "9894999999999999999999E-20"],
  ["20", "0.01", "98.94"],
  // $1 is 95% off $20, so both limits are whole.
  ["20", "1", "94", 100],
  ["20", "1", "9.4E+1", 100],
  ["20", "1", `94.${"0".repeat(20)}1`, 100],
  ["20", "1", `93.${"9".repeat(20)}`],
  ["20", "1", `93${"9".repeat(20)}e-20`],
  ["20", "1", "95", 100],
  ["20", "1", "96", 100],
  ["20", "1", `95.${"9".repeat(20)}`, 100],
  ["20", "1", `96.${"0".repeat(20)}1`],
  ["20", "1", `0.96${"0".repeat(20)}1e2`],
  // Below $1 a cent is more than a point, and the limits repeat without end.
  ["0.49", "0.33", "30.61224489795918367346"],
  ["0.49", "0.33", "30.61224489795918367347", 33],
  ["0.49", "0.33", "34.69387755102040816326", 33],
  ["0.49", "0.33", "34.69387755102040816327"],
  ["0.99", "0.5", "48.48484848484848484848"],
  ["0.99", "0.5", "48.48484848484848484849", 50],
  // At $1 a cent is a point.
  ["1", "0.5", `48.${"9".repeat(20)}`],
  ["1", "0.5", "49", 50],
  ["1", "0.5", "51", 50],
  ["1", "0.5", `51.${"0".repeat(20)}1`],
  ["1.01", "0.5", "49.49504950495049504950"],
  ["1.01", "0.5", "49.49504950495049504951", 50],
  // A tiny rate is still over 0, and a price a point below the list price is on the limit.
  ["20", "19.8", "1e-999999999", 1980],
  ["20", "19.79", "1e-999999999"],
];

it.each(FORTUNA_LIMITS)(
  "reads a $%s Fortuna game at %s with a rate of %s as %s",
  async (base, sale, rate, final) => {
    const record = fortunaRecord(1, sale, rate, base);
    expect(fortunaBatchFinal(record)).toBe(final);
    expect(await fortunaProductReport(record)).toEqual([
      final === undefined
        ? "game-1 product price: discount_mismatch"
        : `game-1: batch 499/1999, product ${final}/${Math.round(Number(base) * 100)}`,
    ]);
  },
);

/** The final price of a $20 game, or undefined where the store's parser rejects it. */
function twentyDollarFinal(store: string, cents: number, percentage: string) {
  const { id } = rawGiveaway(store, 1);
  const dollars = (cents / 100).toFixed(2);
  const sale = store === "steam" || store === "psn" ? String(cents) : dollars;
  const { offers } = parseRawGiveaway(adapterFor(store)!, id, sale, t0, percentage, (body) =>
    body
      .replace('"rawDiscountAmount":19.99', `"rawDiscountAmount":${(2000 - cents) / 100}`)
      .replaceAll("19.99", "20.00")
      .replaceAll("1999", "2000")
      .replaceAll("$0.00", `$${dollars}`)
      .replace("-100%", `-${percentage}%`),
  );
  const offer = offers.find(({ productId }) => productId === id);
  return offer?.status === "priced" ? offer.finalMinor : undefined;
}

it.each([
  // $18 is exactly 10% off.
  ["steam", 1800, ["9", "10", "11"], ["8", "12"]],
  // $8.50 is 57.5% off, which rounds to 58.
  ...["psn", "ea", "ubisoft", "battlenet"].map(
    (store) => [store, 850, ["57", "58", "59"], ["56", "60"]] as const,
  ),
  ...["ea", "ubisoft", "battlenet"].flatMap((store) => [
    [store, 1960, ["1", "2", "3"], ["0.9999999999999999", `0.${"9".repeat(20)}`]] as const,
    [store, 1980, ["1", "2"], ["-1e-20", "-1e-400"]] as const,
  ]),
] as const)(
  "%s takes %i cents for a 20 dollar game with a discount of %j but not %j",
  (store, cents, accepted, refused) => {
    for (const percentage of accepted)
      expect(twentyDollarFinal(store, cents, percentage), percentage).toBe(cents);
    for (const percentage of refused)
      expect(twentyDollarFinal(store, cents, percentage), percentage).toBeUndefined();
  },
);

it("keeps cheap Fortuna sales whose shown price is a rounded cent away from the rate", () => {
  const read = (base: string, sale: string, rate: string) =>
    fortunaBatchFinal(
      `{"product_title":"Game 1","base_srp":${base},"discounted_srp":${sale},"discount_rate":${rate},"currency_code":"USD"}`,
    );
  expect(read("0.49", "0.3283", "33")).toBe(33);
  expect(read("0.49", "0.32", "33")).toBe(32);
  expect(read("0.49", "0.3", "33")).toBeUndefined();
});

/** The final price of a €19.99 game from Ubisoft, or undefined where its parser rejects it. */
function ubisoftFinal(sale: string, percentage?: string) {
  const ubisoft = adapterFor("ubisoft")!;
  if (ubisoft.mode !== "listing") throw new Error("ubisoft is a listing store");
  const { offers } = ubisoft.parseListing(
    `{"nbHits":1,"hits":[{"id":"${"a".repeat(24)}","name":"Game","product_type":"Games","availability":1,"price":{"EUR":${sale}},"default_price":{"EUR":19.99}${jsonField("promotion_percentage", percentage)}}]}`,
    { code: "fr", currency: "EUR" },
    { key: "ubisoft:fr:games", url: "https://store.ubisoft.com" },
    t0,
  );
  return offers[0]?.status === "priced" ? offers[0].finalMinor : undefined;
}

it.each([
  // Ubisoft sends "" for a game that has no promotion.
  ["19.99", '""', 1999],
  ["19.99", "null", 1999],
  ["19.99", undefined, 1999],
  ["9.99", "50", 999],
  ["0.01", "100", 1],
  ["0.01", JUST_UNDER_100, 1],
  ["0.01", JUST_OVER_100, undefined],
  ["9.99", '"bad"', undefined],
  ["9.99", '"50"', undefined],
  ["9.99", "true", undefined],
  ["9.99", "[50]", undefined],
  ["19.99", '"bad"', undefined],
] as const)("reads a Ubisoft price of %s with a percentage of %s as %s", (sale, percent, final) => {
  expect(ubisoftFinal(sale, percent)).toBe(final);
});

it("rejects a one-cent Battle.net sale whose discount is just over 100%", () => {
  const battlenet = adapterFor("battlenet")!;
  if (battlenet.mode !== "listing") throw new Error("battlenet is a listing store");
  const final = (percentage: string) => {
    const [offer] = battlenet.parseListing(
      rawGiveaway("battlenet", 1, percentage).body.replace(
        '"rawDiscountAmount":19.99,"raw":0',
        '"rawDiscountAmount":19.98,"raw":0.01',
      ),
      us,
      {
        key: "battlenet|family|US|diablo-iv",
        url: "https://us.shop.battle.net/en-us/family/diablo-iv",
      },
      t0,
    ).offers;
    return offer?.status === "priced" ? offer.finalMinor : undefined;
  };
  expect(final("100")).toBe(1);
  expect(final(JUST_UNDER_100)).toBe(1);
  expect(final(JUST_OVER_100)).toBeUndefined();
});

const SALE_FLAGS: [sale: string | undefined, flag: string | undefined, final?: number][] = [
  ["9.99", "true", 999],
  ["null", "false", 1999],
  [undefined, "false", 1999],
  [undefined, undefined, 1999],
  ["null", "null", 1999],
  ["9.99", "false", 1999],
  ["9.99", undefined],
  ["9.99", "null"],
  ...['"bad"', '"true"', '"false"', "1", "0", "{}"].flatMap((flag) =>
    ["9.99", "null"].map((sale): [string, string] => [sale, flag]),
  ),
];

it.each(SALE_FLAGS)(
  "reads an eShop, a JoyBuggy and a Muve sale price of %s with a sale flag of %s as %s",
  (sale, flag, final) => {
    const gb = ESHOP_REGIONS.find(({ code }) => code === "gb")!;
    const solr = parseSolrPage(
      `{"response":{"numFound":1,"start":0,"docs":[{"nsuid_txt":["70010000000126"],"title":"Game","type":"GAME","price_regular_f":19.99${jsonField("price_discounted_f", sale)}${jsonField("price_has_discount_b", flag)}}]}}`,
      gb,
    );
    const joybuggy = parseJoyBuggyPage(
      `[{"productId":"6a75218efed33f4e18c89a43","title":"Game","region":"GLBL","price":19.99${jsonField("salePrice", sale)}${jsonField("isSaleActive", flag)}}]`,
      us,
    );
    for (const { offers, rejected } of [solr, joybuggy]) {
      expect(offers.length + rejected.length).toBe(1);
      const offer = offers.find(({ status }) => status === "priced");
      expect(offer?.status === "priced" ? offer.finalMinor : undefined).toBe(final);
    }
    // Muve sends its prices as text.
    const special = sale === "9.99" ? '"9.99"' : sale;
    const muve = muveOffer(
      JSON.parse(
        `{"price":"19.99"${jsonField("special_price", special)}${jsonField("has_special_price", flag)}}`,
      ) as Record<string, unknown>,
      { id: "1" },
      us,
    );
    expect(typeof muve === "string" ? undefined : muve.finalMinor).toBe(final);
  },
);

it.each(MALFORMED_PERCENTAGES)(
  "rejects a paid Fortuna or Ubisoft sale with a discount of %s",
  (percentage) => {
    const fortuna = fortunaAdapter.parseListing(
      `[${fortunaRecord(1, "4.99", percentage)}]`,
      us,
      fortunaEntry(1),
      t0,
    );
    expect(fortuna).toMatchObject({ offers: [], rejected: [{ productId: "game-1" }] });

    const { id, body } = rawGiveaway("ubisoft", 1, percentage);
    const ubisoft = adapterFor("ubisoft")!;
    if (ubisoft.mode !== "listing") throw new Error("ubisoft is a listing store");
    const paid = body.replace('"price":{"EUR":0}', '"price":{"EUR":9.99}');
    expect(paid).not.toBe(body);
    const { rejected } = ubisoft.parseListing(
      paid,
      { code: "fr", currency: "EUR" },
      { key: "ubisoft:fr:games", url: "https://store.ubisoft.com" },
      t0,
    );
    expect(rejected.map((entry) => entry.productId)).toEqual([id]);
  },
);

it("rejects a cut-off Ubisoft page whose count of games is only rounded", () => {
  const { region, body } = rawGiveaway("ubisoft", 1);
  const ubisoft = adapterFor("ubisoft")!;
  if (ubisoft.mode !== "listing") throw new Error("ubisoft is a listing store");
  const read = (count: string) =>
    ubisoft.parseListing(
      body.replace('"nbHits":2', `"nbHits":${count}`),
      region,
      { key: "ubisoft:fr:games", url: "https://store.ubisoft.com" },
      t0,
    );
  expect(read("2").offers).toHaveLength(2);
  expect(() => read("4503599627370496.1")).toThrow("slice_over_cap");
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

async function readPage(
  adapter: ListingAdapter,
  region: typeof us,
  body: string,
  at: number,
  entry = adapter.listingPlan(region)[0],
) {
  vi.setSystemTime(at);
  await refreshListingEntry(
    env,
    adapter,
    {
      kind: "price.listing",
      store: adapter.store,
      region: region.code,
      entry,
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

/** The final prices that the price, deals and MCP endpoints show for these products. */
async function publishedPrices(store: string, games: Record<string, string>, key: string) {
  // Reading a page unlinks the synthetic products, because every one has the same title.
  await env.DB.batch(
    Object.entries(games).map(([productId, gameId]) =>
      env.DB.prepare(
        "INSERT OR REPLACE INTO game_external_ids (provider, external_id, game_id) VALUES (?1, ?2, ?3)",
      ).bind(store, productId, gameId),
    ),
  );
  const origin = `https://${crypto.randomUUID()}.test`;
  const json = async <T>(response: Response) => {
    expect(response.status).toBe(200);
    return response.json<T>();
  };
  type Items = { items: { productId: string; price: { finalMinor: number } }[] };
  const finals = ({ items }: Items) =>
    Object.fromEntries(
      items
        .filter(({ productId }) => productId in games)
        .map(({ productId, price }) => [productId, price.finalMinor]),
    );

  const prices: Record<string, number | undefined> = {};
  for (const [productId, gameId] of Object.entries(games)) {
    const { data } = await json<{ data: { offers: Items["items"] } }>(
      await call(`/v1/games/${gameId}/prices?region=us`, { key, origin }),
    );
    prices[productId] = data.offers[0]?.price?.finalMinor;
  }
  const deals = await json<Items>(
    await call(`/v1/deals?store=${store}&region=us&limit=50`, { key, origin }),
  );
  const mcp = await json<{ result: { content: { text: string }[] } }>(
    await call("/mcp", {
      method: "POST",
      key,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_deals", arguments: { store, region: "us", limit: 50 } },
      }),
    }),
  );
  return {
    prices,
    deals: finals(deals),
    mcp: finals(JSON.parse(mcp.result.content[0].text) as Items),
  };
}

/** Adds a game for each product and asks for an alert on any drop of 50% in the store. */
async function watchStore(store: string, productIds: string[], prefix: string) {
  const { key, keyId } = await createAccount({ name: `Watch ${store}`, plan: "pro" });
  const at = Date.now();
  const games = Object.fromEntries(
    productIds.map((id, i) => [id, `${prefix}-0000-4000-8000-${String(i + 1).padStart(12, "0")}`]),
  );
  await env.DB.batch([
    ...Object.values(games).map((gameId, i) =>
      env.DB.prepare(
        "INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata) VALUES (?1, ?2, 'Game', 'game', 'igdb', '{}')",
      ).bind(gameId, `${store}-malformed-${i}`),
    ),
    env.DB.prepare(
      "INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency, drop_percent, created_at, verified_at) VALUES (?1, ?2, 'https://example.test/hook', 'secret', 'chal', '', ?3, 'us', 'USD', 50, ?4, ?4)",
    ).bind(`alert-${store}`, keyId, store, at),
  ]);
  return { games, key };
}

async function droppedTo(store: string) {
  const { results } = await env.DB.prepare(
    "SELECT product_id, final_minor FROM price_alert_drops WHERE store = ?1 ORDER BY product_id",
  )
    .bind(store)
    .all();
  return results;
}

it("keeps a paid EA price, its low and its alerts when a giveaway or sale has a malformed discount", async () => {
  const start = t0 + 240_000;
  vi.setSystemTime(start);
  const game = (n: number) => `synthetic/raw-game-${n}`;
  const paid = (id: string) => ({ id, sale: "4.99", percentage: "75" });
  const free = (id: string, percentage: string) => ({ id, sale: "0.00", percentage });
  const parts = [":free", ":malformed", ":negative", "/pack"].map((part) => game(30) + part);
  const detail = eaAdapter.detailRequest!(game(30), us);
  // Each page needs enough readable prices for the engine to accept it.
  const listed = Array.from({ length: 20 }, (_, i) => game(i + 1));
  const others = Array.from({ length: 14 }, (_, i) => paid(`${game(30)}:other-${i}`));
  const { games, key } = await watchStore("ea", [...listed.slice(0, 6), ...parts], "ea000000");

  await readPage(eaAdapter, us, eaListBody(listed.map(paid)), start);
  await readPage(
    eaAdapter,
    us,
    eaDetailBody(game(30), [...parts.map(paid), ...others]),
    start,
    detail,
  );
  const kept = Object.fromEntries(Object.keys(games).map((id) => [id, 499]));
  expect(await publishedPrices("ea", games, key)).toEqual({ prices: kept, deals: kept, mcp: kept });

  await readPage(
    eaAdapter,
    us,
    eaListBody([
      free(game(1), "1e2"),
      free(game(2), "4503599627370496.1"),
      free(game(3), "-4.5035996273704961e15"),
      { id: game(4), sale: "9.99", percentage: "9007199254740990.6" },
      ...listed.slice(4).map(paid),
    ]),
    start + 60_000,
  );
  await readPage(
    eaAdapter,
    us,
    eaDetailBody(game(30), [
      free(parts[0], "100"),
      free(parts[1], "4503599627370496.1"),
      free(parts[2], "-4503599627370496.1"),
      free(parts[3], "4.5035996273704961e15"),
      ...others,
    ]),
    start + 60_000,
    detail,
  );

  const given = [game(1), parts[0]];
  const finals = { ...kept, ...Object.fromEntries(given.map((id) => [id, 0])) };
  const { current, zeros } = await storedPrices("ea", Object.keys(games));
  expect(current).toEqual(
    Object.keys(games)
      .sort()
      .map((id) => ({ product_id: id, final_minor: finals[id], low_minor: finals[id] })),
  );
  expect(zeros.map((row) => row.product_id).sort()).toEqual([...given].sort());
  expect(await droppedTo("ea")).toEqual(
    [...given].sort().map((id) => ({ product_id: id, final_minor: 0 })),
  );
  expect(await publishedPrices("ea", games, key)).toEqual({
    prices: finals,
    deals: finals,
    mcp: finals,
  });
});

it("keeps a paid Fortuna price, its low and its alerts when a discount is malformed", async () => {
  const start = t0 + 360_000;
  vi.setSystemTime(start);
  const refused = [
    ["0.01", JUST_OVER_100],
    ["9.99", '"bad"'],
    ["9.99", undefined],
    ["9.99", "0"],
    ["9.99", "1e-400"],
    ["0", "-100"],
    ["4.99", "4503599627370496.1"],
    ["0.01", "98.94999999999999999999", "20"],
    ["1", `96.${"0".repeat(20)}1`, "20"],
  ] as const;
  const accepted = [
    { sale: "0", rate: "100", final: 0, low: 0 },
    { sale: "9.99", rate: "50", final: 999, low: 499 },
    { sale: "null", rate: "0", final: 1999, low: 499 },
    { sale: "1", rate: "94", base: "20", final: 100, low: 100 },
    { sale: "1", rate: "96", base: "20", final: 100, low: 100 },
  ];
  const ids = [...accepted, ...refused].map((_, i) => `game-${i + 1}`);
  const { games, key } = await watchStore("fortuna", ids, "f0000000");
  // The page needs enough readable prices for the engine to accept it.
  const sold = Array.from({ length: 50 }, (_, i) => fortunaRecord(i + 1, "4.99", "75"));
  await readPage(fortunaAdapter, us, `[${sold.join(",")}]`, start, fortunaEntry(50));
  const kept = Object.fromEntries(ids.map((id) => [id, 499]));
  expect(await publishedPrices("fortuna", games, key)).toEqual({
    prices: kept,
    deals: kept,
    mcp: kept,
  });

  await readPage(
    fortunaAdapter,
    us,
    `[${[
      ...accepted.map(({ sale, rate, base }, i) => fortunaRecord(i + 1, sale, rate, base)),
      ...refused.map(([sale, rate, base], i) =>
        fortunaRecord(accepted.length + i + 1, sale, rate, base),
      ),
      ...sold.slice(ids.length),
    ].join(",")}]`,
    start + 60_000,
    fortunaEntry(50),
  );
  const { current, zeros } = await storedPrices("fortuna", ids);
  expect(current).toEqual(
    ids
      .map((id, i) => ({
        product_id: id,
        final_minor: accepted[i]?.final ?? 499,
        low_minor: accepted[i]?.low ?? 499,
      }))
      .sort((a, b) => (a.product_id < b.product_id ? -1 : 1)),
  );
  expect(zeros).toEqual([{ product_id: "game-1" }]);
  expect(await droppedTo("fortuna")).toEqual([
    { product_id: "game-1", final_minor: 0 },
    { product_id: "game-4", final_minor: 100 },
    { product_id: "game-5", final_minor: 100 },
  ]);
  const prices = {
    ...kept,
    "game-1": 0,
    "game-2": 999,
    "game-3": 1999,
    "game-4": 100,
    "game-5": 100,
  };
  // A full price is no deal.
  const deals = Object.fromEntries(Object.entries(prices).filter(([id]) => id !== "game-3"));
  expect(await publishedPrices("fortuna", games, key)).toEqual({ prices, deals, mcp: deals });
});
