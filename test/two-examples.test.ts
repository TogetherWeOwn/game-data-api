import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { call, createAccount, migrate } from "./helpers";
import examples from "./fixtures/two/examples.json";

interface Offer {
  store: string;
  productId: string;
  region: string;
  status: string;
  price: { currency: string; finalMinor: number } | null;
  checkedAt: string | null;
  edition?: string | null;
  platform?: string | null;
}

type Expected = (typeof examples.match)[number]["expected"];

const ms = (iso: string) => Date.parse(iso);
let key = "";

function quoteRows(
  store: string,
  productId: string,
  region: string,
  currency: string,
  quote: { status: string; initialMinor: number | null; finalMinor: number | null },
  changedAt: number,
  saleEndsAt: number | null,
) {
  const discount =
    quote.initialMinor && quote.finalMinor !== null
      ? Math.round(100 - (quote.finalMinor * 100) / quote.initialMinor)
      : quote.finalMinor === null
        ? null
        : 0;
  const cur = quote.status === "priced" ? currency : null;
  return [
    env.DB.prepare(
      `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
         final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'two', 'store_api', 'direct', 1, 'two-examples')`,
    ).bind(
      store,
      productId,
      region,
      changedAt,
      quote.status,
      cur,
      quote.initialMinor,
      quote.finalMinor,
      discount,
    ),
    env.DB.prepare(
      `INSERT INTO price_current (store, product_id, region, status, currency, initial_minor, final_minor,
         discount_percent, state_key, changed_at, sale_ends_at, source_route, fetch_step, api_sellable, source_ref,
         first_seen_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'two', ?9, ?10, 'store_api', 'direct', 1, 'two-examples', ?9)`,
    ).bind(
      store,
      productId,
      region,
      quote.status,
      cur,
      quote.initialMinor,
      quote.finalMinor,
      discount,
      changedAt,
      saleEndsAt,
    ),
  ];
}

beforeAll(async () => {
  await migrate();
  key = (await createAccount({ name: "TWO examples", plan: "internal" })).key;
  const [first] = examples.alert.updates;
  await env.DB.batch([
    ...examples.games.map((game) =>
      env.DB.prepare(
        `INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
         VALUES (?1, ?2, ?3, lower(?3), 'igdb', '{}')`,
      ).bind(game.id, game.slug, game.name),
    ),
    ...[...examples.match, examples.alert].map((selection) =>
      env.DB.prepare(
        "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES (?1, ?2, ?3)",
      ).bind(selection.store, selection.productId, selection.gameId),
    ),
    ...examples.match.flatMap((selection) =>
      quoteRows(
        selection.store,
        selection.productId,
        selection.region,
        selection.currency,
        selection.quote,
        ms(selection.quote.changedAt),
        selection.quote.saleEndsAt === null ? null : ms(selection.quote.saleEndsAt),
      ),
    ),
    ...quoteRows(
      examples.alert.store,
      examples.alert.productId,
      examples.alert.region,
      examples.alert.currency,
      first.quote,
      ms(first.observedAt),
      null,
    ),
  ]);
});

afterEach(() => {
  vi.useRealTimers();
});

/** Each read gets its own origin, so the read cache never answers for another clock. */
async function read<T>(path: string, at: string | number) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(typeof at === "string" ? ms(at) : at);
  const response = await call(path, { key, origin: `https://${crypto.randomUUID()}.test` });
  return { status: response.status, body: await response.json<T>() };
}

const gamePrices = (gameId: string, region: string, at: string | number) =>
  read<{ data: { id: string; offers: Offer[] } }>(
    `/v1/games/${gameId}/prices?region=${region}`,
    at,
  );

/** The consumer reading in README.md: one label per selection. */
function priceState(offer: Offer) {
  if (offer.status === "stale") return "expired";
  if (offer.status !== "priced" || offer.price === null) return "missing";
  return offer.price.finalMinor === 0 ? "free" : "priced";
}

function selected(
  offers: Offer[],
  selection: { store: string; productId: string; region: string },
) {
  const matches = offers.filter(
    (offer) =>
      offer.store === selection.store &&
      offer.productId === selection.productId &&
      offer.region === selection.region,
  );
  expect(matches).toHaveLength(1);
  return matches[0];
}

function served(gameId: string, offer: Offer, currency: string) {
  return {
    gameId,
    store: offer.store,
    productId: offer.productId,
    region: offer.region,
    currency: offer.price?.currency ?? currency,
    state: priceState(offer),
    status: offer.status,
    finalMinor: offer.price?.finalMinor ?? null,
    checkedAt: offer.checkedAt,
  };
}

const want = (
  selection: { gameId: string; store: string; productId: string; region: string; currency: string },
  expected: Omit<Expected, "expiresAt">,
) => ({
  gameId: selection.gameId,
  store: selection.store,
  productId: selection.productId,
  region: selection.region,
  currency: selection.currency,
  state: expected.state,
  status: expected.status,
  finalMinor: expected.finalMinor,
  checkedAt: expected.checkedAt,
});

describe("Drift Vale A-E at one US store at noon UTC", () => {
  it("gives every selection its own edition and platform", () => {
    const keys = examples.match.map((s) => `${s.gameId} ${s.edition} ${s.platform}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(new Set(examples.match.map((s) => s.productId)).size).toBe(examples.match.length);
  });

  it.each(examples.match)("case $case serves the expected record", async (selection) => {
    const { status, body } = await gamePrices(
      selection.gameId,
      selection.region,
      selection.observedAt,
    );
    expect(status).toBe(200);
    expect(body.data.id).toBe(selection.gameId);
    const offer = selected(body.data.offers, selection);
    expect(served(body.data.id, offer, selection.currency)).toEqual(
      want(selection, selection.expected),
    );
  });

  it.each(examples.match)("case $case stops being current at its expiry", async (selection) => {
    const expiresAt = ms(selection.expected.expiresAt);
    const before = await gamePrices(selection.gameId, selection.region, expiresAt - 1);
    const after = await gamePrices(selection.gameId, selection.region, expiresAt);
    expect(priceState(selected(before.body.data.offers, selection))).not.toBe("expired");
    expect(priceState(selected(after.body.data.offers, selection))).toBe("expired");
    expect(selected(after.body.data.offers, selection).price).toBeNull();
  });

  it("keeps free, missing and expired as three distinct responses", async () => {
    const { body } = await gamePrices(examples.match[0].gameId, "us", examples.observedAt);
    const outputs = ["A", "C", "D"].map((name) => {
      const offer = selected(
        body.data.offers,
        examples.match.find((s) => s.case === name)!,
      );
      return JSON.stringify({ status: offer.status, price: offer.price });
    });
    expect(new Set(outputs).size).toBe(3);
  });

  it("never mixes the namesake title with Drift Vale", async () => {
    const [drift, namesake] = examples.games;
    const productsOf = (cases: string[]) =>
      examples.match
        .filter((s) => cases.includes(s.case))
        .map((s) => s.productId)
        .sort();
    const products = async (gameId: string) =>
      (await gamePrices(gameId, "us", examples.observedAt)).body.data.offers
        .map((offer) => offer.productId)
        .sort();
    const search = await read<{ data: { id: string; display: { name: string } }[] }>(
      `/v1/games?q=${encodeURIComponent(drift.name)}`,
      examples.observedAt,
    );
    expect(search.body.data.map((game) => [game.id, game.display.name]).sort()).toEqual(
      [drift, namesake].map((game) => [game.id, game.name]).sort(),
    );
    const caseE = examples.match.find((s) => s.case === "E")!;
    const chosen = caseE.gameId;
    expect(await products(chosen)).toEqual(productsOf(["E"]));
    expect(await products(drift.id)).toEqual(productsOf(["A", "B", "C", "D"]));
  });
});

describe("US Steam alert example", () => {
  const { alert, missingAppId } = examples;
  const path = `/v1/prices/${alert.store}/${alert.productId}`;

  it("serves $24 before the threshold, then $20 at it, with both timestamps in history", async () => {
    const [before, atThreshold] = alert.updates;
    const lookup = await read<{ data: { id: string } }>(
      `/v1/games/external/${alert.store}/${alert.productId}`,
      before.observedAt,
    );
    expect(lookup.status).toBe(200);
    expect(lookup.body.data.id).toBe(alert.gameId);

    const first = await gamePrices(alert.gameId, alert.region, before.observedAt);
    const firstOffer = selected(first.body.data.offers, alert);
    expect(served(first.body.data.id, firstOffer, alert.currency)).toEqual(
      want(alert, before.expected),
    );
    expect(firstOffer.price!.finalMinor).toBeGreaterThan(alert.thresholdMinor);

    const at = ms(atThreshold.observedAt);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
           final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
         VALUES (?1, ?2, ?3, ?4, 'priced', ?5, ?6, ?7, 17, 'two-2', 'store_api', 'direct', 1, 'two-examples')`,
      ).bind(
        alert.store,
        alert.productId,
        alert.region,
        at,
        alert.currency,
        atThreshold.quote.initialMinor,
        atThreshold.quote.finalMinor,
      ),
      env.DB.prepare(
        `UPDATE price_current SET final_minor = ?4, discount_percent = 17, state_key = 'two-2', changed_at = ?5
         WHERE store = ?1 AND product_id = ?2 AND region = ?3`,
      ).bind(alert.store, alert.productId, alert.region, atThreshold.quote.finalMinor, at),
    ]);

    const second = await gamePrices(alert.gameId, alert.region, atThreshold.observedAt);
    const secondOffer = selected(second.body.data.offers, alert);
    expect(served(second.body.data.id, secondOffer, alert.currency)).toEqual(
      want(alert, atThreshold.expected),
    );
    expect(secondOffer.price!.finalMinor).toBeLessThanOrEqual(alert.thresholdMinor);

    const expiry = await gamePrices(alert.gameId, alert.region, ms(atThreshold.expected.expiresAt));
    expect(priceState(selected(expiry.body.data.offers, alert))).toBe("expired");

    const history = await read<{
      changes: { observedAt: string; price: { finalMinor: number } }[];
    }>(`${path}/history?region=${alert.region}`, atThreshold.observedAt);
    expect(history.body.changes.map((c) => [c.observedAt, c.price.finalMinor])).toEqual(
      [...alert.updates].reverse().map((u) => [u.observedAt, u.expected.finalMinor]),
    );
  });

  it("answers a missing Steam app ID with not found, never a price", async () => {
    const { expected } = missingAppId;
    const lookup = await read<{ error: { code: string } }>(
      `/v1/games/external/${missingAppId.store}/${missingAppId.productId}`,
      missingAppId.observedAt,
    );
    const price = await read<{ error: { code: string } }>(
      `/v1/prices/${missingAppId.store}/${missingAppId.productId}?region=${missingAppId.region}`,
      missingAppId.observedAt,
    );
    expect({ status: lookup.status, error: lookup.body.error.code }).toEqual(expected.catalog);
    expect({ status: price.status, error: price.body.error.code }).toEqual(expected.price);
  });
});

describe("supplied offer identity", () => {
  const selections = [...examples.match, examples.alert];
  const labels = (offer: Offer) => ({ edition: offer.edition, platform: offer.platform });
  const readAll = () =>
    Promise.all(
      selections.map(async (selection) => {
        const { body } = await gamePrices(selection.gameId, selection.region, examples.observedAt);
        return selected(body.data.offers, selection);
      }),
    );
  const catalog = () =>
    Promise.all(
      examples.games.map(
        async (game) => (await read(`/v1/games/${game.id}?view=display`, examples.observedAt)).body,
      ),
    );

  it("labels each selection by its own game, store, product and region only", async () => {
    for (const offer of await readAll()) {
      expect(offer).not.toHaveProperty("edition");
      expect(offer).not.toHaveProperty("platform");
    }
    const catalogBefore = await catalog();

    const [drift, , kestrel] = examples.games;
    const caseA = examples.match.find((s) => s.case === "A")!;
    const caseB = examples.match.find((s) => s.case === "B")!;
    const supplied = Map.groupBy(
      selections.map(({ gameId, store, productId, region, edition, platform }) => ({
        gameId,
        entry: { store, productId, region, edition, platform },
      })),
      ({ gameId }) => gameId,
    );
    // Decoys: case A's product under another game, and case B's product in another region.
    supplied.get(kestrel.id)!.push({
      gameId: kestrel.id,
      entry: { ...caseA, edition: "deluxe", platform: "console" },
    });
    supplied.get(drift.id)!.push({
      gameId: drift.id,
      entry: { ...caseB, region: "gb", edition: "standard", platform: "console" },
    });
    await env.DB.batch(
      [...supplied].map(([gameId, entries]) =>
        env.DB.prepare(
          "UPDATE games SET display_metadata = json_set(display_metadata, '$.offer_identity', json(?2)) WHERE id = ?1",
        ).bind(
          gameId,
          JSON.stringify(
            entries.map(({ entry }) => ({
              store: entry.store,
              productId: entry.productId,
              region: entry.region,
              edition: entry.edition,
              platform: entry.platform,
            })),
          ),
        ),
      ),
    );

    const offers = await readAll();
    expect(offers.map(labels)).toEqual(
      selections.map(({ edition, platform }) => ({ edition, platform })),
    );
    expect(await catalog()).toEqual(catalogBefore);
  });
});
