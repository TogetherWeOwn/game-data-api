import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HOUR_MS } from "../../../src/prices/engine";
import { getStoreHealth } from "../../../src/prices/health";
import type { EntryFetcher } from "../../../src/prices/listing";
import { handleQueue } from "../../../src/queue";
import { psnAdapter } from "../../../src/stores/psn/adapter";
import plus from "../../fixtures/psn/product-en-us-plus-catalog.json";
import { call, createAccount, migrate } from "../../helpers";

const [us] = psnAdapter.regions;
const MIN = 60_000;
let t0 = Math.ceil((Date.now() + 2 * HOUR_MS) / HOUR_MS) * HOUR_MS;
let key = "";
beforeAll(async () => {
  await migrate();
  const account = await createAccount({ plan: "pro" });
  key = account.key;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('psn', ?1, ?1)",
    ).bind(t0 - HOUR_MS),
    env.DB.prepare(
      "INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency, drop_percent, created_at, verified_at) VALUES ('psn-zero', ?1, 'https://example.test/hook', 'secret', 'chal', '', 'psn', 'us', 'USD', 10, ?2, ?2)",
    ).bind(account.keyId, t0 - HOUR_MS),
  ]);
});
beforeEach(async () => {
  t0 += 48 * HOUR_MS;
  await env.DB.prepare("DELETE FROM store_health").run();
});

let games = 0;
const nextGame = () => `UP3643-PPSA36332_00-${String((games += 1)).padStart(16, "0")}`;

type Page = typeof plus;
type Edit = (page: Page) => void;
const buy = (page: Page) =>
  page.data.productRetrieve.webctas.find((c) => c.type === "ADD_TO_CART")!;
function page(id: string, ...edits: Edit[]): Page {
  const body = structuredClone(plus);
  body.data.productRetrieve.id = id;
  for (const edit of edits) edit(body);
  return body;
}
const price =
  (fields: Record<string, unknown>): Edit =>
  (body) =>
    void Object.assign(buy(body).price, fields);
const zero = price({ discountedPrice: "$0.00", discountedValue: 0, discountText: null });

type Answer = () => Response | Promise<Response>;
const shows =
  (id: string, ...edits: Edit[]): Answer =>
  () =>
    Response.json(page(id, ...edits));
const status =
  (code: number): Answer =>
  () =>
    new Response("", { status: code });

/** Delivers one queue batch of product reads at `at`, and returns how many store calls it made. */
async function deliver(at: number, reads: [id: string, answer: Answer][], clock = () => at) {
  let calls = 0;
  const settled: string[] = [];
  const answers = new Map(
    reads.map(([id, answer]) => [psnAdapter.detailRequest(id, us).url, answer]),
  );
  const fetchEntry: EntryFetcher = async (entry) => {
    calls += 1;
    return answers.get(entry.url)!();
  };
  await handleQueue(
    {
      queue: "synthetic",
      messages: reads.map(([id]) => ({
        id: crypto.randomUUID(),
        timestamp: new Date(at),
        attempts: 1,
        body: {
          kind: "price.detail",
          store: "psn",
          region: "us",
          entry: psnAdapter.detailRequest(id, us),
          sweepAt: at,
        },
        ack: () => settled.push("ack"),
        retry: () => settled.push("retry"),
      })),
      ackAll: () => undefined,
      retryAll: () => undefined,
    } as unknown as MessageBatch<unknown>,
    env,
    { fetcher: async () => new Response(null, { status: 500 }), fetchEntry, now: clock },
  );
  return { calls, settled };
}

const health = async () => {
  const row = await getStoreHealth(env.DB, "psn");
  return row && { state: row.state, blocks: row.consecutive_blocks, until: row.blocked_until };
};
const blocked = (blocks: number, until: number) => ({ state: "blocked", blocks, until });

async function stored(id: string) {
  const { results: history } = await env.DB.prepare(
    "SELECT status, final_minor, observed_at FROM game_price_snapshot WHERE product_id = ? ORDER BY observed_at",
  )
    .bind(id)
    .all<{ status: string; final_minor: number | null; observed_at: number }>();
  const origin = `https://${crypto.randomUUID()}.test`;
  const { prices } = await (
    await call(`/v1/prices/psn/${id}?region=us`, { key, origin })
  ).json<{ prices?: { price: { finalMinor: number } | null; checkedAt: string }[] }>();
  return {
    price: prices?.[0]?.price?.finalMinor ?? null,
    checked: prices?.[0] ? Date.parse(prices[0].checkedAt) - t0 : null,
    history: history.map((row) => [row.final_minor ?? row.status, row.observed_at - t0]),
    low: await env.DB.prepare("SELECT low_minor FROM price_current WHERE product_id = ?")
      .bind(id)
      .first("low_minor"),
    alerts: await env.DB.prepare("SELECT COUNT(*) AS n FROM price_alert_drops WHERE product_id = ?")
      .bind(id)
      .first("n"),
  };
}
const FULL = { price: 1499, checked: 0, history: [[1499, 0]], low: 1499, alerts: 0 };
const NOTHING = { price: null, checked: null, history: [], low: null, alerts: 0 };

/** Another game's normal page five minutes after `at`. */
async function nextGameAfter(at: number) {
  const id = nextGame();
  const { calls } = await deliver(at + 5 * MIN, [[id, shows(id)]]);
  return { calls, price: (await stored(id)).price };
}

const ZEROS: [string, Edit][] = [
  ["with no discount", zero],
  [
    "with another discount",
    price({ discountedPrice: "$0.00", discountedValue: 0, discountText: "-50%" }),
  ],
  [
    "whose discount only contains 100%",
    price({ discountedPrice: "$0.00", discountedValue: 0, discountText: "-1100%" }),
  ],
  ["shown only as text", price({ discountedPrice: "$0.00", discountedValue: null })],
  ["with no shown price", price({ discountedPrice: null, discountedValue: 0 })],
  ["with a blank shown price", price({ discountedPrice: " ", discountedValue: 0 })],
  [
    "shown as a word that does not mean free",
    price({ discountedPrice: "Unavailable", discountedValue: 0 }),
  ],
  [
    "on a zero full price that is not marked free",
    price({ basePrice: "$0.00", basePriceValue: 0, discountedPrice: "$0.00", discountedValue: 0 }),
  ],
];

describe("an unconfirmed zero price on a PlayStation product page", () => {
  it.each(ZEROS)("keeps the known price and reads the next game, %s", async (_, edit) => {
    const id = nextGame();
    await deliver(t0, [[id, shows(id)]]);
    expect(await stored(id)).toEqual(FULL);

    const at = t0 + HOUR_MS;
    expect(await deliver(at, [[id, shows(id, edit)]])).toEqual({ calls: 1, settled: ["ack"] });
    expect(await stored(id)).toEqual(FULL);
    expect(await health()).toBeNull();
    expect(await nextGameAfter(at)).toEqual({ calls: 1, price: 1499 });
  });

  it("stores nothing for a game that had no price", async () => {
    const id = nextGame();
    await deliver(t0, [[id, shows(id, zero)]]);
    expect(await stored(id)).toEqual(NOTHING);
    expect(await nextGameAfter(t0)).toEqual({ calls: 1, price: 1499 });
  });

  it("counts the read and the refusal, and no failure", async () => {
    const day = () =>
      env.DB.prepare(
        "SELECT store_calls, rejected, failures, changes FROM price_refresh_day WHERE store = 'psn' AND day = ?",
      )
        .bind(new Date(t0).toISOString().slice(0, 10))
        .first();
    const id = nextGame();
    await deliver(t0, [[id, shows(id, zero)]]);
    expect(await day()).toEqual({ store_calls: 1, rejected: 1, failures: 0, changes: 0 });
  });

  it("reads the other games of the same batch", async () => {
    const ids = [nextGame(), nextGame(), nextGame()];
    const { calls } = await deliver(
      t0,
      ids.map((id, n) => [id, n === 1 ? shows(id, zero) : shows(id)]),
    );
    expect(calls).toBe(3);
    expect(await Promise.all(ids.map(async (id) => (await stored(id)).price))).toEqual([
      1499,
      null,
      1499,
    ]);
    expect(await health()).toBeNull();
  });

  it.each<[string, Edit[], object]>([
    [
      "sale",
      [price({ discountedPrice: "$7.49", discountedValue: 749, discountText: "-50%" })],
      {
        price: 749,
        history: [
          [1499, 0],
          [749, HOUR_MS],
        ],
        low: 749,
        alerts: 1,
      },
    ],
    ["unchanged price", [], {}],
  ])("keeps the time and history of a %s read earlier and stored later", async (_, edits, sale) => {
    const id = nextGame();
    await deliver(t0, [[id, shows(id)]]);
    const at = t0 + HOUR_MS;
    await deliver(at + 1000, [[id, shows(id, zero)]]);
    await deliver(at, [[id, shows(id, ...edits)]]);
    expect(await stored(id)).toEqual({ ...FULL, checked: HOUR_MS, ...sale });
    expect(await health()).toBeNull();
  });

  it("still stores a giveaway with a complete 100% discount", async () => {
    const id = nextGame();
    await deliver(t0, [[id, shows(id)]]);
    const free = price({ discountedPrice: "$0.00", discountedValue: 0, discountText: "-100%" });
    await deliver(t0 + HOUR_MS, [[id, shows(id, free)]]);
    expect(await stored(id)).toMatchObject({ price: 0, low: 0, alerts: 1 });
  });
});

describe("a PlayStation product page that is not proven to be sound", () => {
  const product =
    (fields: Record<string, unknown>): Edit =>
    (body) =>
      void Object.assign(body.data.productRetrieve, fields);
  // Each page also has the unconfirmed zero price, so only the named fault can block the store.
  it.each<[string, Edit]>([
    ["is of another product", product({ id: "UP3643-PPSA36332_00-OTHERGAME0000000" })],
    ["has no title", product({ name: null })],
    ["has no list of offers", product({ webctas: null })],
    ["reports errors", (body) => void Object.assign(body, { errors: [{ message: "partial" }] })],
    ["has an unknown offer", (body) => void (body.data.productRetrieve.webctas[0].type = "NEW")],
    ["sells only with a subscription", price({ isTiedToSubscription: true })],
    ["is in another currency", price({ currencyCode: "CAD" })],
    ["has no readable full price", price({ basePrice: null, basePriceValue: null })],
    ["shows a full price that contradicts its amount", price({ basePriceValue: 999 })],
    ["shows a price that contradicts the zero", price({ discountedPrice: "$14.99" })],
    ["shows the zero in another currency", price({ discountedPrice: "R$0.00" })],
    ["shows the zero as a number", price({ discountedPrice: 0 })],
    ["is marked free with a full price", price({ isFree: true })],
    // \d matches only 0 to 9, not the digits of another script.
    ["shows full-width digits beside the zero", price({ discountedPrice: "$７.４９" })],
    ["shows Arabic digits beside the zero", price({ discountedPrice: "$٧.٤٩" })],
    ["shows an amount without digits beside the zero", price({ discountedPrice: "$--" })],
    ["shows a full price that its amount contradicts", price({ basePrice: "$７.４９" })],
    [
      "shows a price that its amount contradicts",
      price({ discountedPrice: "$７.４９", discountedValue: 1499 }),
    ],
    [
      "is marked free beside a price",
      price({
        isFree: true,
        basePrice: "$７.４９",
        basePriceValue: 0,
        discountedPrice: "$７.４９",
      }),
    ],
  ])("blocks the store when it %s", async (_, fault) => {
    const id = nextGame();
    await deliver(t0, [[id, shows(id, zero, fault)]]);
    expect(await stored(id)).toEqual(NOTHING);
    expect(await health()).toEqual(blocked(1, t0 + 15 * MIN));
    expect(await nextGameAfter(t0)).toEqual({ calls: 0, price: null });
  });

  it.each<[string, Answer]>([
    ["a challenge", () => new Response("<html>Access Denied captcha</html>")],
    ["a 403", status(403)],
    ["a 429", status(429)],
    ["a 503", status(503)],
    ["a timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
  ])("blocks the store on %s", async (_, answer) => {
    await deliver(t0, [[nextGame(), answer]]);
    expect(await health()).toEqual(blocked(1, t0 + 15 * MIN));
    expect(await nextGameAfter(t0)).toEqual({ calls: 0, price: null });
  });
});

it("stores a PlayStation price that shows its amount in full-width digits", async () => {
  const id = nextGame();
  const fullWidth = price({ basePrice: "$１４.９９", discountedPrice: "$１４.９９" });
  await deliver(t0, [[id, shows(id, fullWidth)]]);
  expect(await stored(id)).toEqual(FULL);
  expect(await nextGameAfter(t0)).toEqual({ calls: 1, price: 1499 });
});

describe("the PlayStation back-off around an unconfirmed zero price", () => {
  it("is neither ended nor made longer by it", async () => {
    await deliver(t0, [[nextGame(), status(503)]]);
    const retry = t0 + 15 * MIN;
    const id = nextGame();
    expect(await deliver(retry, [[id, shows(id, zero)]])).toMatchObject({ calls: 1 });
    expect(await health()).toEqual(blocked(1, retry));
    // The next real failure is still the second in a row.
    await deliver(retry + MIN, [[nextGame(), status(503)]]);
    expect(await health()).toEqual(blocked(2, retry + MIN + HOUR_MS));
  });

  it("ends with the next readable price", async () => {
    await deliver(t0, [[nextGame(), status(503)]]);
    const [refused, good] = [nextGame(), nextGame()];
    await deliver(t0 + 15 * MIN, [[refused, shows(refused, zero)]]);
    await deliver(t0 + 16 * MIN, [[good, shows(good)]]);
    expect(await health()).toEqual({ state: "ok", blocks: 0, until: null });
  });

  it.each(["before", "after"])("counts an outage once when it lands %s it", async (order) => {
    const id = nextGame();
    const gates = { zero: Promise.withResolvers<void>(), outage: Promise.withResolvers<void>() };
    const calls = { zero: Promise.withResolvers<void>(), outage: Promise.withResolvers<void>() };
    let now = t0;
    const held =
      (name: "zero" | "outage", answer: Answer): Answer =>
      async () => {
        calls[name].resolve();
        await gates[name].promise;
        return answer();
      };
    // Two consumers, both past the back-off check before either answer arrives.
    const reads = {
      zero: deliver(t0, [[id, held("zero", shows(id, zero))]], () => now),
      outage: deliver(t0, [[nextGame(), held("outage", status(503))]], () => now),
    };
    await Promise.all([calls.zero.promise, calls.outage.promise]);
    const steps =
      order === "before" ? (["outage", "zero"] as const) : (["zero", "outage"] as const);
    let failedAt = 0;
    for (const [n, name] of steps.entries()) {
      now = t0 + (n + 1) * 1000;
      if (name === "outage") failedAt = now;
      gates[name].resolve();
      await reads[name];
    }
    expect(await health()).toEqual(blocked(1, failedAt + 15 * MIN));
    expect(await stored(id)).toEqual(NOTHING);
  });
});
