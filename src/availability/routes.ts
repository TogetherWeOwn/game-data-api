import { isGameId } from "../catalog/routes";
import { HttpError, json } from "../http";
import { offersFor, readOffers, resolveGames } from "../offers/game";
import { storeName } from "../offers/stores";
import { DAY_MS, STALE_AFTER_MS } from "../prices/engine";
import type { ProductPrice } from "../prices/read";
import { steamAdapter } from "../prices/steam";
import type { Route, RouteContext } from "../routes";
import { xboxAdapter } from "../stores/xbox/adapter";
import { MARKETS, PLATFORMS, STORES } from "./model";

type Store = (typeof STORES)[number];
type Market = (typeof MARKETS)[number];
type Platform = (typeof PLATFORMS)[number];

// Price refreshes confirm purchase for the product. Platform evidence is reviewed separately.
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

async function evidence(c: RouteContext, scope: Scope) {
  const id = c.params.id.toLowerCase();
  if (!isGameId(id)) throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
  const game = (await resolveGames(c.db, [id])).get(id);
  if (!game) throw new HttpError(404, "game_not_found", "Game not found");
  const mappings = game.listings.filter(({ store }) => store === "steam" || store === "xbox");
  const { results } = await c.db.prepare(`
    SELECT e.store, e.namespace, e.product_id, e.market, e.platform, e.observation,
      e.checked_at, e.release_date, e.release_time, e.announcement_gid, e.announcement_publisher
    FROM json_each(?1) AS mapping
    JOIN release_availability AS e
      ON e.store = mapping.value ->> '$.store' AND e.product_id = mapping.value ->> '$.productId'
      AND e.namespace = CASE mapping.value ->> '$.store' WHEN 'steam' THEN 'app' ELSE 'product' END
    WHERE (?2 IS NULL OR e.store = ?2) AND (?3 IS NULL OR e.market = ?3)
      AND (?4 IS NULL OR e.platform = ?4)
    ORDER BY e.store, e.product_id, e.market, e.platform
  `).bind(JSON.stringify(mappings), scope.store, scope.market, scope.platform).all<Evidence>();
  return { game_id: game.id, rows: results };
}

function product(row: Evidence) {
  return { store: row.store, namespace: row.namespace, id: row.product_id };
}

function platformSource(row: Evidence) {
  const source_url = row.store === "steam"
    ? `https://store.steampowered.com/app/${row.product_id}/`
    : xboxAdapter.productUrl(row.product_id, "us");
  return { name: storeName(row.store), url: source_url };
}

async function platforms(c: RouteContext): Promise<Response> {
  const { game_id, rows } = await evidence(c, { store: null, market: null, platform: null });
  const distinct = new Map(rows.map((row) => [`${row.store}/${row.product_id}/${row.platform}`, row]));
  return json({ data: {
    game_id,
    platforms: [...distinct.values()].map((row) => ({
      product: product(row), platform: row.platform, source: platformSource(row),
    })),
  } });
}

function scopedValue<T extends string>(url: URL, name: string, values: readonly T[]): T | null {
  const [value, ...extra] = url.searchParams.getAll(name);
  if (value === undefined) return null;
  if (extra.length > 0 || !values.includes(value as T)) {
    throw new HttpError(400, `invalid_${name}`, `${name} must be one of ${values.join(", ")}`);
  }
  return value as T;
}

function status(row: Evidence, price: ProductPrice | undefined, now: number) {
  const priced = price?.status === "priced" && price.price?.finalMinor != null &&
    price.provenance.route !== "affiliate_feed";
  if (row.observation === "delisted") {
    // A newer purchase observation contradicts the removal, but does not identify a re-listed platform.
    return priced && price.checkedAt !== null && Date.parse(price.checkedAt) > row.checked_at ? "unknown" : "delisted";
  }
  if (row.observation === "upcoming") {
    // A date-only observation has no instant. Announcements never control storefront state.
    const release = row.announcement_gid === null && row.release_time !== null
      ? Date.parse(row.release_time) : Infinity;
    return now < release && now - row.checked_at <= STALE_AFTER_MS ? "upcoming" : "unknown";
  }
  return priced && now - row.checked_at <= PLATFORM_EVIDENCE_MAX_AGE_MS ? "available" : "unknown";
}

function availabilityView(row: Evidence, price: ProductPrice | undefined, now: number) {
  const adapter = row.store === "steam" ? steamAdapter : xboxAdapter;
  const source = { name: storeName(row.store), url: adapter.productUrl(row.product_id, row.market) };
  const dateSource = row.announcement_gid === null ? { kind: "store", ...source } : {
    kind: "publisher_announcement",
    name: row.announcement_publisher,
    url: `https://steamcommunity.com/games/${row.product_id}/announcements/detail/${row.announcement_gid}`,
  };
  const release = row.release_date !== null ? { date: row.release_date, source: dateSource }
    : row.release_time !== null ? { time: row.release_time, source: dateSource } : null;
  return {
    product: product(row), market: row.market, platform: row.platform,
    status: status(row, price, now), checked_at: new Date(row.checked_at).toISOString(),
    source, release,
  };
}

async function availability(c: RouteContext): Promise<Response> {
  const scope = {
    store: scopedValue(c.url, "store", STORES),
    market: scopedValue(c.url, "market", MARKETS),
    platform: scopedValue(c.url, "platform", PLATFORMS),
  };
  const { game_id, rows } = await evidence(c, scope);
  const now = Date.now();
  const listings = new Map(rows.map(({ store, product_id, market }) =>
    [`${store}/${product_id}/${market}`, { store, productId: product_id, region: market }]));
  const offers = await readOffers({ DB: c.db }, [...listings.values()], null, now, false);
  return json({ data: {
    game_id, coverage: rows.length === 0 ? "unknown" : "observed", ...scope,
    availability: rows.map((row) => availabilityView(row,
      offersFor(offers, row.store, row.product_id).find(({ region }) => region === row.market), now)),
  } });
}

export const availabilityRoutes: Route[] = [
  { method: "GET", pattern: "/v1/games/:id/platforms", auth: "key", replicaRead: true, handler: platforms },
  {
    method: "GET", pattern: "/v1/games/:id/availability", auth: "key", replicaRead: true,
    entitlement: "regional_availability", handler: availability,
  },
];
