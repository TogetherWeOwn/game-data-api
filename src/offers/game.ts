import { igdbAttribution } from "../catalog/attribution";
import { isGameId } from "../catalog/model";
import type { D1Reader } from "../env";
import { HttpError } from "../http";
import { adapterFor } from "../prices/engine";
import { currencyExponent } from "../prices/money";
import { BATCH_IDS_MAX, currentPricesRead, type ProductPrice } from "../prices/read";
import { storeName } from "./stores";

export interface Listing {
  store: string;
  productId: string;
  /** Read only this region of the product (deals hydrate exactly the rows they selected). */
  region?: string;
}

const listingKey = (store: string, productId: string) => `${store}\u0000${productId}`;

/** Statements per readOffers batch (a store's read is never split, so one may exceed it). */
const BATCH_STATEMENTS = 32;

/**
 * Current resellable prices (`api_sellable`) for store products, keyed by listingKey: the
 * stores' readCurrentPrices statements packed into as few D1 batches as BATCH_STATEMENTS allows. Products of stores without a price adapter,
 * ids the adapter would reject and stores that do not price the region are skipped. Per store,
 * the regions read are `region`, else the listings' own regions, else all the store prices.
 */
export async function readOffers(
  env: { DB: D1Reader },
  listings: readonly Listing[],
  region: string | null,
  now: number,
  windows = true,
): Promise<Map<string, ProductPrice[]>> {
  const byStore = new Map<string, { ids: Set<string>; regions: Set<string>; pairs: [string, string][] | null }>();
  for (const listing of listings) {
    const adapter = adapterFor(listing.store);
    if (adapter === null || !adapter.productIdPattern.test(listing.productId)) continue;
    const wanted = region ?? listing.region ?? null;
    const regions = wanted === null ? adapter.regions.map((candidate) => candidate.code) : [wanted];
    if (!regions.every((code) => adapter.regions.some((candidate) => candidate.code === code))) continue;
    const entry = byStore.get(listing.store) ?? { ids: new Set<string>(), regions: new Set<string>(), pairs: [] };
    byStore.set(listing.store, entry);
    entry.ids.add(listing.productId);
    for (const code of regions) entry.regions.add(code);
    // Listings without their own region read every region asked for, so no pair filter applies.
    if (region === null && listing.region !== undefined) entry.pairs?.push([listing.productId, listing.region]);
    else entry.pairs = null;
  }
  const reads = [...byStore].map(([store, { ids, regions, pairs }]) =>
    [store, currentPricesRead(env, adapterFor(store)!, [...ids], [...regions], now, true, pairs ?? undefined, windows)] as const);
  // Stores share a batch up to BATCH_STATEMENTS statements: one D1 round trip for a usual page
  // instead of one queued request per store, while a game with many listings (history across
  // every region) still splits into batches that each stay well inside D1's time limit.
  const groups: (typeof reads)[] = [];
  let size = Infinity;
  for (const entry of reads) {
    if (size + entry[1].statements.length > BATCH_STATEMENTS) {
      groups.push([]);
      size = 0;
    }
    groups.at(-1)!.push(entry);
    size += entry[1].statements.length;
  }
  const parsed = await Promise.all(groups.map(async (group) => {
    const results = await env.DB.batch(group.flatMap(([, read]) => read.statements));
    let offset = 0;
    return group.map(([store, read]) => {
      const prices = read.parse(results.slice(offset, offset + read.statements.length));
      offset += read.statements.length;
      return [store, prices] as const;
    });
  }));
  // Filled in store order, whichever batch finished first.
  const offers = new Map<string, ProductPrice[]>();
  for (const [store, prices] of parsed.flat()) {
    for (const [productId, list] of prices) offers.set(listingKey(store, productId), list);
  }
  return offers;
}

export function offersFor(offers: Map<string, ProductPrice[]>, store: string, productId: string): ProductPrice[] {
  return offers.get(listingKey(store, productId)) ?? [];
}

/** One store product's price in one region, with the store's name and its own product page. */
export function offerView(store: string, productId: string, price: ProductPrice) {
  return { store, storeName: storeName(store), productId, storeUrl: price.provenance.storeUrl, ...price };
}
type Offer = ReturnType<typeof offerView>;

/** Per region and currency: the cheapest current offer and the lowest price any offer has had. */
function summarize(offers: readonly Offer[]) {
  const groups = new Map<string, {
    region: string;
    currency: string;
    exponent: number | null;
    lowest: (Pick<Offer, "store" | "productId" | "fetched_at" | "checked_ago_seconds"> & {
      finalMinor: number; initialMinor: number | null; discountPercent: number | null;
    }) | null;
    historicalLow: { store: string; productId: string; finalMinor: number; since: string | null } | null;
  }>();
  const unknownLow = new Set<string>();
  for (const offer of offers) {
    const currency = offer.price?.currency ?? offer.lows?.currency ?? null;
    if (currency === null) continue;
    const key = `${offer.region}\u0000${currency}`;
    const group = groups.get(key) ?? { region: offer.region, currency, exponent: currencyExponent(currency), lowest: null, historicalLow: null };
    groups.set(key, group);
    const final = offer.status === "priced" ? offer.price?.finalMinor ?? null : null;
    if (final !== null && offer.price?.currency === currency && (group.lowest === null || final < group.lowest.finalMinor)) {
      group.lowest = {
        store: offer.store, productId: offer.productId, finalMinor: final,
        initialMinor: offer.price.initialMinor, discountPercent: offer.price.discountPercent,
        fetched_at: offer.fetched_at, checked_ago_seconds: offer.checked_ago_seconds,
      };
    }
    if (offer.lows?.currency !== currency) continue;
    const low = offer.lows.allTime;
    // An offer with lows but no all-time low (withheld or unknown) makes the group's unknown too:
    // the lowest of the rest could sit above a price this offer had.
    if (low === null) unknownLow.add(key);
    else if (group.historicalLow === null || low.finalMinor < group.historicalLow.finalMinor) {
      group.historicalLow = { store: offer.store, productId: offer.productId, finalMinor: low.finalMinor, since: low.since };
    }
  }
  for (const key of unknownLow) groups.get(key)!.historicalLow = null;
  return [...groups.values()].sort((a, b) => (a.region === b.region ? (a.currency < b.currency ? -1 : 1) : a.region < b.region ? -1 : 1));
}

export interface ResolvedGame {
  id: string;
  /** Whether IGDB maps this game: its responses then carry the IGDB credit. */
  igdb: boolean;
  igdbGameUrl: string | null;
  listings: Listing[];
}

interface MappingRow {
  requested: string | null;
  id: string;
  igdb_game_url: string | null;
  provider: string | null;
  external_id: string | null;
}

/** Longer merge chains are treated as broken, as in src/stores/catalog-map.ts. */
const MAX_MERGE_HOPS = 32;

/**
 * Requested catalog ids to their game and store mappings, in one statement. A merged id follows
 * merged_into to the game that was not merged, and the mappings of every record merged into that
 * game (at any depth) count as its own. Each step is an index lookup: games PK going up the
 * chain, games_merged_into coming down, game_external_ids_game for the mappings.
 */
export async function resolveGames(db: D1Reader, ids: readonly string[]): Promise<Map<string, ResolvedGame>> {
  // Keep the resolved requests separate from the mappings in the result. Joining them would
  // duplicate all of a game's mappings for each requested alias.
  // Carry the attribution from the terminal lookup to avoid rereading each game.
  const { results } = await db.prepare(
    `WITH RECURSIVE chain(requested, id, merged_into, igdb_game_url, hops) AS (
       SELECT g.id, g.id, g.merged_into,
         CASE WHEN g.merged_into IS NULL THEN g.display_metadata ->> '$.igdb_game_url' END, 0
       FROM json_each(?1) AS ids CROSS JOIN games AS g ON g.id = ids.value
       UNION ALL
       SELECT chain.requested, g.id, g.merged_into,
         CASE WHEN g.merged_into IS NULL THEN g.display_metadata ->> '$.igdb_game_url' END, chain.hops + 1
       FROM chain JOIN games AS g ON g.id = chain.merged_into WHERE chain.hops < ${MAX_MERGE_HOPS}),
     req AS MATERIALIZED (
       SELECT requested, id, igdb_game_url FROM chain WHERE merged_into IS NULL),
     terminal AS MATERIALIZED (SELECT DISTINCT id FROM req),
     members(id, member, hops) AS (
       SELECT id, id, 0 FROM terminal
       UNION ALL
       SELECT members.id, g.id, members.hops + 1 FROM members JOIN games AS g ON g.merged_into = members.member
       WHERE members.hops < ${MAX_MERGE_HOPS})
     SELECT id, requested, igdb_game_url, NULL AS provider, NULL AS external_id FROM req
     UNION ALL
     SELECT id, NULL, NULL, provider, external_id FROM (
       SELECT members.id AS id, x.provider, x.external_id
       FROM members CROSS JOIN game_external_ids AS x ON x.game_id = members.member
       ORDER BY members.id, x.provider, x.external_id
     )`,
  ).bind(JSON.stringify(ids)).all<MappingRow>();
  const byId = new Map<string, ResolvedGame>();
  const resolvedIds = new Map<string, string>();
  for (const row of results) {
    if (row.requested !== null) {
      resolvedIds.set(row.requested, row.id);
      if (!byId.has(row.id)) byId.set(row.id, { id: row.id, igdb: false, igdbGameUrl: row.igdb_game_url, listings: [] });
      continue;
    }
    const game = byId.get(row.id)!;
    if (row.provider === "igdb") game.igdb = true;
    else if (row.provider !== null && row.external_id !== null) game.listings.push({ store: row.provider, productId: row.external_id });
  }
  const games = new Map<string, ResolvedGame>();
  for (const requested of ids) {
    const id = resolvedIds.get(requested);
    if (id !== undefined) games.set(requested, byId.get(id)!);
  }
  return games;
}

export function readBatchGameIds(ids: unknown): string[] {
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
    throw new HttpError(400, "ids_required", "ids must be an array of catalog game IDs");
  }
  const requested = [...new Set(ids.map((id: string) => id.trim().toLowerCase()))];
  if (requested.length === 0) throw new HttpError(400, "ids_required", "ids must list at least one game ID");
  if (requested.length > BATCH_IDS_MAX) {
    throw new HttpError(400, "too_many_ids", `ids accepts at most ${BATCH_IDS_MAX} distinct game IDs`);
  }
  return requested;
}

/** Aliases share a read. Each alias repeats its game's offers in the response budget. */
export async function resolveGameBatch(db: D1Reader, requested: string[], region: string) {
  const valid = requested.filter(isGameId);
  const games = valid.length === 0 ? new Map<string, ResolvedGame>() : await resolveGames(db, valid);
  const unique = [...new Map([...games.values()].map((game) => [game.id, game])).values()];
  const offerCount = [...games.values()].reduce((sum, game) => sum + game.listings.filter(({ store }) =>
    adapterFor(store)?.regions.some((candidate) => candidate.code === region) === true).length, 0);
  if (offerCount > 3_000) {
    throw new HttpError(400, "too_many_offers", `These games have more than 3000 store offers in ${region}; split the lookup`);
  }
  return { games, unique };
}

const statusRank = (status: string) => (status === "priced" ? 0 : 1);

/**
 * A game's offers, per region: priced first, then by currency and final price. Only the catalog id and its store products and prices. No IGDB field beyond
 * the credit (IGDB no-resale rule, legal doc).
 */
export function gamePrices(game: ResolvedGame, offers: Map<string, ProductPrice[]>) {
  const list: Offer[] = [];
  for (const { store, productId } of game.listings) {
    for (const price of offersFor(offers, store, productId)) list.push(offerView(store, productId, price));
  }
  list.sort((a, b) =>
    a.region !== b.region ? (a.region < b.region ? -1 : 1)
      : statusRank(a.status) - statusRank(b.status)
        || (a.price?.currency === b.price?.currency ? 0 : (a.price?.currency ?? "").localeCompare(b.price?.currency ?? ""))
        || (a.price?.finalMinor ?? Number.MAX_SAFE_INTEGER) - (b.price?.finalMinor ?? Number.MAX_SAFE_INTEGER)
        || (a.store < b.store ? -1 : a.store > b.store ? 1 : 0));
  const attribution = game.igdb ? igdbAttribution(game.igdbGameUrl) : undefined;
  return {
    id: game.id,
    igdb_url: attribution?.game_url,
    attribution,
    offers: list,
    summary: summarize(list),
  };
}

/** Prices for every resolved game in one pass: all their store products read together. */
export async function pricesForGames(env: { DB: D1Reader }, games: readonly ResolvedGame[], region: string | null, now: number, windows = true) {
  const offers = await readOffers(env, games.flatMap((game) => game.listings), region, now, windows);
  return games.map((game) => gamePrices(game, offers));
}
