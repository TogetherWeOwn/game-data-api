import { isGameId } from "../catalog/model";
import { HttpError, json, readJsonObject } from "../http";
import {
  checkBatchOfferLimit,
  offersFor,
  readBatchGameIds,
  readOffers,
  resolveGameBatch,
  resolveGames,
} from "../offers/game";
import { ALL_REGIONS, storeName } from "../offers/stores";
import { adapterFor, DAY_MS, STALE_AFTER_MS } from "../prices/engine";
import type { ProductPrice } from "../prices/read";
import { steamAdapter } from "../prices/steam";
import type { Route, RouteContext } from "../routes";
import { xboxAdapter } from "../stores/xbox/adapter";
import { MARKETS, PLATFORMS, STORES } from "./model";
import { priceObservation, purchase } from "./purchase";

type Store = (typeof STORES)[number];
type Market = (typeof MARKETS)[number];
type Platform = (typeof PLATFORMS)[number];

const PLATFORM_EVIDENCE_MAX_AGE_MS = 30 * DAY_MS;

interface Evidence {
  store: Store;
  namespace: "app" | "product";
  product_id: string;
  market: Market;
  platform: Platform;
  observation: "listed" | "upcoming" | "delisted";
  checked_at: number;
  release_date: string | null;
  release_time: string | null;
  announcement_gid: string | null;
  announcement_publisher: string | null;
}

type Scope = { store: Store | null; market: Market | null; platform: Platform | null };

async function getGame(c: RouteContext) {
  const id = c.params.id.toLowerCase();
  if (!isGameId(id)) throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
  const game = (await resolveGames(c.db, [id])).get(id);
  if (!game) throw new HttpError(404, "game_not_found", "Game not found");
  return game;
}

function evidence(c: RouteContext, mappings: string, scope: Scope) {
  return c.db
    .prepare(`
    SELECT e.store, e.namespace, e.product_id, e.market, e.platform, e.observation,
      e.checked_at, e.release_date, e.release_time, e.announcement_gid, e.announcement_publisher
    FROM json_each(?1) AS mapping
    JOIN release_availability AS e
      ON e.store = mapping.value ->> '$.store' AND e.product_id = mapping.value ->> '$.productId'
      AND e.namespace = CASE mapping.value ->> '$.store' WHEN 'steam' THEN 'app' ELSE 'product' END
    WHERE (?2 IS NULL OR e.store = ?2) AND (?3 IS NULL OR e.market = ?3)
      AND (?4 IS NULL OR e.platform = ?4)
    ORDER BY e.store, e.product_id, e.market, e.platform
  `)
    .bind(mappings, scope.store, scope.market, scope.platform);
}

function product(row: Evidence) {
  return { store: row.store, namespace: row.namespace, id: row.product_id };
}

function platformSource(row: Evidence) {
  const source_url =
    row.store === "steam"
      ? `https://store.steampowered.com/app/${row.product_id}/`
      : xboxAdapter.productUrl(row.product_id, "us");
  return { name: storeName(row.store), url: source_url };
}

function marketSource(row: Evidence) {
  const adapter = row.store === "steam" ? steamAdapter : xboxAdapter;
  return { name: storeName(row.store), url: adapter.productUrl(row.product_id, row.market) };
}

async function platforms(c: RouteContext): Promise<Response> {
  const game = await getGame(c);
  const mappings = game.listings.filter(({ store, productId }) =>
    adapterFor(store)?.productIdPattern.test(productId),
  );
  const ids = JSON.stringify(mappings);
  const [platforms, observed] = await c.db.batch([
    evidence(c, ids, { store: null, market: null, platform: null }),
    c.db
      .prepare(`
      SELECT listing.store, listing.product_id, slug.slug, (
        SELECT p.region FROM price_current AS p
        WHERE p.store = listing.store AND p.product_id = listing.product_id
          AND p.api_sellable = 1 AND p.source_route IN ('store_api', 'scrape') AND p.status != 'unavailable'
        ORDER BY p.changed_at DESC, p.region LIMIT 1
      ) AS region
      FROM (SELECT value ->> '$.store' AS store, value ->> '$.productId' AS product_id FROM json_each(?1)) AS listing
      LEFT JOIN store_product_slug AS slug ON slug.store = listing.store AND slug.product_id = listing.product_id
    `)
      .bind(ids),
  ]);
  const rows = platforms.results as Evidence[];
  const storeListings = observed.results as {
    store: string;
    product_id: string;
    slug: string | null;
    region: string | null;
  }[];
  const distinct = new Map(
    rows.map((row) => [`${row.store}/${row.product_id}/${row.platform}`, row]),
  );
  const stores = new Map<
    string,
    { store: string; product_id: string; source: ReturnType<typeof marketSource> }
  >();
  for (const { store, product_id, slug, region } of storeListings) {
    const adapter = adapterFor(store);
    if (!region || !adapter?.regions.some(({ code }) => code === region)) continue;
    stores.set(`${store}/${product_id}`, {
      store,
      product_id,
      source: { name: storeName(store), url: adapter.productUrl(product_id, region, slug) },
    });
  }
  for (const row of [...rows].sort((a, b) => b.checked_at - a.checked_at)) {
    const key = `${row.store}/${row.product_id}`;
    if (!stores.has(key))
      stores.set(key, { store: row.store, product_id: row.product_id, source: marketSource(row) });
  }
  return json({
    data: {
      game_id: game.id,
      stores: [...stores.values()],
      platforms: [...distinct.values()].map((row) => ({
        product: product(row),
        platform: row.platform,
        source: platformSource(row),
      })),
    },
  });
}

function scopedValue<T extends string>(url: URL, name: string, values: readonly T[]): T | null {
  const [value, ...extra] = url.searchParams.getAll(name);
  if (value === undefined) return null;
  if (extra.length > 0 || !values.includes(value as T)) {
    throw new HttpError(400, `invalid_${name}`, `${name} must be one of ${values.join(", ")}`);
  }
  return value as T;
}

function status(row: Evidence, observed: ReturnType<typeof priceObservation>, now: number) {
  if (row.observation === "delisted") {
    return observed?.status === "available" &&
      Date.parse(observed.last_observed_at) > row.checked_at
      ? "unknown"
      : "delisted";
  }
  if (row.observation === "upcoming") {
    const release =
      row.announcement_gid === null && row.release_time !== null
        ? Date.parse(row.release_time)
        : Infinity;
    return now < release && now - row.checked_at <= STALE_AFTER_MS ? "upcoming" : "unknown";
  }
  return observed?.status === "available" && now - row.checked_at <= PLATFORM_EVIDENCE_MAX_AGE_MS
    ? "available"
    : "unknown";
}

function availabilityView(row: Evidence, price: ProductPrice | undefined, now: number) {
  const source = marketSource(row);
  const dateSource =
    row.announcement_gid === null
      ? { kind: "store", ...source }
      : {
          kind: "publisher_announcement",
          name: row.announcement_publisher,
          url: `https://steamcommunity.com/games/${row.product_id}/announcements/detail/${row.announcement_gid}`,
        };
  const release =
    row.release_date !== null
      ? { date: row.release_date, source: dateSource }
      : row.release_time !== null
        ? { time: row.release_time, source: dateSource }
        : null;
  const observed = priceObservation(row.store, price);
  const releaseStatus = status(row, observed, now);
  const checkedAt = new Date(row.checked_at).toISOString();
  const purchaseStatus =
    observed?.status === "not_sold" || releaseStatus === "delisted"
      ? "not_sold"
      : releaseStatus === "available"
        ? "available"
        : "unknown";
  const purchaseEvidence =
    observed &&
    ((observed.status === "not_sold" && releaseStatus !== "delisted") ||
      (observed.last_observed_at >= checkedAt &&
        (releaseStatus !== "delisted" || observed.status === "not_sold")))
      ? observed
      : purchase("unknown", checkedAt, source);
  return {
    product: product(row),
    market: row.market,
    platform: row.platform,
    status: releaseStatus,
    checked_at: checkedAt,
    source,
    release,
    purchase: { ...purchaseEvidence, status: purchaseStatus },
  };
}

async function availability(c: RouteContext): Promise<Response> {
  const scope = {
    store: scopedValue(c.url, "store", STORES),
    market: scopedValue(c.url, "market", MARKETS),
    platform: scopedValue(c.url, "platform", PLATFORMS),
  };
  const game = await getGame(c);
  const mappings = game.listings.filter(({ store }) => store === "steam" || store === "xbox");
  const { results: rows } = await evidence(c, JSON.stringify(mappings), scope).all<Evidence>();
  const now = Date.now();
  const listings = new Map(
    rows.map(({ store, product_id, market }) => [
      `${store}/${product_id}/${market}`,
      { store, productId: product_id, region: market },
    ]),
  );
  const offers = await readOffers({ DB: c.db }, [...listings.values()], null, now, false);
  return json({
    data: {
      game_id: game.id,
      coverage: rows.length === 0 ? "unknown" : "observed",
      ...scope,
      availability: rows.map((row) =>
        availabilityView(
          row,
          offersFor(offers, row.store, row.product_id).find(({ region }) => region === row.market),
          now,
        ),
      ),
    },
  });
}

async function batchAvailability(c: RouteContext): Promise<Response> {
  const body = await readJsonObject(c.request);
  const requested = readBatchGameIds(body.ids);
  const market = body.market;
  if (typeof market !== "string" || !ALL_REGIONS.has(market)) {
    throw new HttpError(400, "invalid_region", "market must be one supported store region");
  }
  const { games, unique } = await resolveGameBatch(c.db, requested);
  const offers = await readOffers(
    { DB: c.db },
    unique.flatMap((game) => game.listings),
    market,
    Date.now(),
    false,
  );
  const views = new Map(
    unique.map((game) => [
      game.id,
      game.listings.flatMap(({ store, productId }) =>
        offersFor(offers, store, productId).flatMap((offer) => {
          const observed = priceObservation(store, offer);
          return observed ? [{ store, product_id: productId, ...observed }] : [];
        }),
      ),
    ]),
  );
  checkBatchOfferLimit(games, market, (id) => views.get(id)!.length);
  return json({
    market,
    items: requested.map((id) => {
      const game = games.get(id);
      return game
        ? { id, game_id: game.id, availability: views.get(game.id)! }
        : {
            id,
            game_id: null,
            availability: [],
            error: isGameId(id) ? "game_not_found" : "invalid_game_id",
          };
    }),
  });
}

export const availabilityRoutes: Route[] = [
  {
    method: "GET",
    pattern: "/v1/games/:id/platforms",
    auth: "key",
    replicaRead: true,
    handler: platforms,
  },
  {
    method: "GET",
    pattern: "/v1/games/:id/availability",
    auth: "key",
    replicaRead: true,
    entitlement: "regional_availability",
    handler: availability,
  },
  {
    method: "POST",
    pattern: "/v1/games/availability",
    auth: "key",
    replicaRead: true,
    entitlement: "regional_availability",
    handler: batchAvailability,
  },
];
