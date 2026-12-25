import { igdbAttribution } from "../catalog/attribution";
import { isGameId } from "../catalog/model";
import type { D1Reader } from "../env";
import { HttpError } from "../http";
import { adapterFor } from "../prices/engine";
import { currencyExponent } from "../prices/money";
import { BATCH_IDS_MAX, currentPricesRead, type ProductPrice } from "../prices/read";
import { isRecord } from "../stores/shared";
import { storeName } from "./stores";

export interface Listing {
  store: string;
  productId: string;
  region?: string;
}

const listingKey = (store: string, productId: string) => `${store}\u0000${productId}`;

const BATCH_STATEMENTS = 32;

export async function readOffers(
  env: { DB: D1Reader },
  listings: readonly Listing[],
  region: string | null,
  now: number,
  windows = true,
): Promise<Map<string, ProductPrice[]>> {
  const byStore = new Map<
    string,
    { ids: Set<string>; regions: Set<string>; pairs: [string, string][] | null }
  >();
  for (const listing of listings) {
    const adapter = adapterFor(listing.store);
    if (adapter === null || !adapter.productIdPattern.test(listing.productId)) continue;
    const wanted = region ?? listing.region ?? null;
    const regions = wanted === null ? adapter.regions.map((candidate) => candidate.code) : [wanted];
    if (!regions.every((code) => adapter.regions.some((candidate) => candidate.code === code)))
      continue;
    const entry = byStore.get(listing.store) ?? {
      ids: new Set<string>(),
      regions: new Set<string>(),
      pairs: [],
    };
    byStore.set(listing.store, entry);
    entry.ids.add(listing.productId);
    for (const code of regions) entry.regions.add(code);
    if (region === null && listing.region !== undefined)
      entry.pairs?.push([listing.productId, listing.region]);
    else entry.pairs = null;
  }
  const reads = [...byStore].map(
    ([store, { ids, regions, pairs }]) =>
      [
        store,
        currentPricesRead(
          env,
          adapterFor(store)!,
          [...ids],
          [...regions],
          now,
          "omit",
          pairs ?? undefined,
          windows,
        ),
      ] as const,
  );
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
  const parsed = await Promise.all(
    groups.map(async (group) => {
      const results = await env.DB.batch(group.flatMap(([, read]) => read.statements));
      let offset = 0;
      return group.map(([store, read]) => {
        const prices = read.parse(results.slice(offset, offset + read.statements.length));
        offset += read.statements.length;
        return [store, prices] as const;
      });
    }),
  );
  const offers = new Map<string, ProductPrice[]>();
  for (const [store, prices] of parsed.flat()) {
    for (const [productId, list] of prices) offers.set(listingKey(store, productId), list);
  }
  return offers;
}

export function offersFor(
  offers: Map<string, ProductPrice[]>,
  store: string,
  productId: string,
): ProductPrice[] {
  return offers.get(listingKey(store, productId)) ?? [];
}

/** The edition and platform a game's catalog entry supplies for one of its offers; null is unknown. */
export interface OfferIdentity {
  edition: string | null;
  platform: string | null;
}

const identityKey = (store: string, productId: string, region: string) =>
  `${store}\u0000${productId}\u0000${region}`;

const isLabel = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && value !== "");

/** Reads `display_metadata.offer_identity`. Malformed or conflicting entries leave the offer unlabelled. */
function parseIdentities(json: string | null): Map<string, OfferIdentity | null> {
  const identities = new Map<string, OfferIdentity | null>();
  const entries: unknown = json === null ? null : JSON.parse(json);
  if (!Array.isArray(entries)) return identities;
  for (const entry of entries) {
    if (!isRecord(entry)) continue;
    const { store, productId, region, edition, platform } = entry;
    if (typeof store !== "string" || typeof productId !== "string" || typeof region !== "string")
      continue;
    if (!isLabel(edition) || !isLabel(platform)) continue;
    const key = identityKey(store, productId, region);
    const previous = identities.get(key);
    identities.set(
      key,
      previous === undefined || (previous?.edition === edition && previous.platform === platform)
        ? { edition, platform }
        : null,
    );
  }
  return identities;
}

export function offerView(
  store: string,
  productId: string,
  price: ProductPrice,
  identity?: OfferIdentity,
) {
  return {
    store,
    storeName: storeName(store),
    productId,
    ...identity,
    storeUrl: price.provenance.storeUrl,
    ...price,
  };
}
type Offer = ReturnType<typeof offerView>;

function summarize(offers: readonly Offer[]) {
  const groups = new Map<
    string,
    {
      region: string;
      currency: string;
      exponent: number | null;
      lowest:
        | (Pick<Offer, "store" | "productId" | "fetched_at" | "checked_ago_seconds"> & {
            finalMinor: number;
            initialMinor: number | null;
            discountPercent: number | null;
          })
        | null;
      historicalLow: {
        store: string;
        productId: string;
        finalMinor: number;
        since: string | null;
      } | null;
    }
  >();
  const unknownLow = new Set<string>();
  for (const offer of offers) {
    const currency = offer.price?.currency ?? offer.lows?.currency ?? null;
    if (currency === null) continue;
    const key = `${offer.region}\u0000${currency}`;
    const group = groups.get(key) ?? {
      region: offer.region,
      currency,
      exponent: currencyExponent(currency),
      lowest: null,
      historicalLow: null,
    };
    groups.set(key, group);
    const final = offer.status === "priced" ? (offer.price?.finalMinor ?? null) : null;
    if (
      final !== null &&
      offer.price?.currency === currency &&
      (group.lowest === null || final < group.lowest.finalMinor)
    ) {
      group.lowest = {
        store: offer.store,
        productId: offer.productId,
        finalMinor: final,
        initialMinor: offer.price.initialMinor,
        discountPercent: offer.price.discountPercent,
        fetched_at: offer.fetched_at,
        checked_ago_seconds: offer.checked_ago_seconds,
      };
    }
    if (offer.lows?.currency !== currency) continue;
    const low = offer.lows.allTime;
    if (low === null) unknownLow.add(key);
    else if (group.historicalLow === null || low.finalMinor < group.historicalLow.finalMinor) {
      group.historicalLow = {
        store: offer.store,
        productId: offer.productId,
        finalMinor: low.finalMinor,
        since: low.since,
      };
    }
  }
  for (const key of unknownLow) groups.get(key)!.historicalLow = null;
  return [...groups.values()].sort((a, b) =>
    a.region === b.region ? (a.currency < b.currency ? -1 : 1) : a.region < b.region ? -1 : 1,
  );
}

export interface ResolvedGame {
  id: string;
  igdb: boolean;
  igdbGameUrl: string | null;
  listings: Listing[];
  identities: Map<string, OfferIdentity | null>;
}

interface MappingRow {
  requested: string | null;
  id: string;
  igdb_game_url: string | null;
  offer_identity: string | null;
  provider: string | null;
  external_id: string | null;
}

const MAX_MERGE_HOPS = 32;

export async function resolveGames(
  db: D1Reader,
  ids: readonly string[],
): Promise<Map<string, ResolvedGame>> {
  const { results } = await db
    .prepare(
      `WITH RECURSIVE chain(requested, id, merged_into, metadata, hops) AS (
       SELECT g.id, g.id, g.merged_into, CASE WHEN g.merged_into IS NULL THEN g.display_metadata END, 0
       FROM json_each(?1) AS ids CROSS JOIN games AS g ON g.id = ids.value
       UNION ALL
       SELECT chain.requested, g.id, g.merged_into,
         CASE WHEN g.merged_into IS NULL THEN g.display_metadata END, chain.hops + 1
       FROM chain JOIN games AS g ON g.id = chain.merged_into WHERE chain.hops < ${MAX_MERGE_HOPS}),
     req AS MATERIALIZED (
       SELECT requested, id, metadata ->> '$.igdb_game_url' AS igdb_game_url,
         metadata -> '$.offer_identity' AS offer_identity
       FROM chain WHERE merged_into IS NULL),
     terminal AS MATERIALIZED (SELECT DISTINCT id FROM req),
     members(id, member, hops) AS (
       SELECT id, id, 0 FROM terminal
       UNION ALL
       SELECT members.id, g.id, members.hops + 1 FROM members JOIN games AS g ON g.merged_into = members.member
       WHERE members.hops < ${MAX_MERGE_HOPS})
     SELECT id, requested, igdb_game_url, offer_identity, NULL AS provider, NULL AS external_id
     FROM req
     UNION ALL
     SELECT id, NULL, NULL, NULL, provider, external_id FROM (
       SELECT members.id AS id, x.provider, x.external_id
       FROM members CROSS JOIN game_external_ids AS x ON x.game_id = members.member
       ORDER BY members.id, x.provider, x.external_id
     )`,
    )
    .bind(JSON.stringify(ids))
    .all<MappingRow>();
  const byId = new Map<string, ResolvedGame>();
  const resolvedIds = new Map<string, string>();
  for (const row of results) {
    if (row.requested !== null) {
      resolvedIds.set(row.requested, row.id);
      if (!byId.has(row.id))
        byId.set(row.id, {
          id: row.id,
          igdb: false,
          igdbGameUrl: row.igdb_game_url,
          listings: [],
          identities: parseIdentities(row.offer_identity),
        });
      continue;
    }
    const game = byId.get(row.id)!;
    if (row.provider === "igdb") game.igdb = true;
    else if (row.provider !== null && row.external_id !== null)
      game.listings.push({ store: row.provider, productId: row.external_id });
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
  if (requested.length === 0)
    throw new HttpError(400, "ids_required", "ids must list at least one game ID");
  if (requested.length > BATCH_IDS_MAX) {
    throw new HttpError(
      400,
      "too_many_ids",
      `ids accepts at most ${BATCH_IDS_MAX} distinct game IDs`,
    );
  }
  return requested;
}

export async function resolveGameBatch(db: D1Reader, requested: string[], region: string) {
  const valid = requested.filter(isGameId);
  const games =
    valid.length === 0 ? new Map<string, ResolvedGame>() : await resolveGames(db, valid);
  const unique = [...new Map([...games.values()].map((game) => [game.id, game])).values()];
  const offerCount = [...games.values()].reduce(
    (sum, game) =>
      sum +
      game.listings.filter(
        ({ store }) =>
          adapterFor(store)?.regions.some((candidate) => candidate.code === region) === true,
      ).length,
    0,
  );
  if (offerCount > 3_000) {
    throw new HttpError(
      400,
      "too_many_offers",
      `These games have more than 3000 store offers in ${region}; split the lookup`,
    );
  }
  return { games, unique };
}

const statusRank = (status: string) => (status === "priced" ? 0 : 1);

/** No IGDB field beyond the credit (IGDB no-resale rule, legal doc). */
export function gamePrices(game: ResolvedGame, offers: Map<string, ProductPrice[]>) {
  const list: Offer[] = [];
  for (const { store, productId } of game.listings) {
    for (const price of offersFor(offers, store, productId)) {
      const identity = game.identities.get(identityKey(store, productId, price.region));
      list.push(offerView(store, productId, price, identity ?? undefined));
    }
  }
  list.sort((a, b) =>
    a.region !== b.region
      ? a.region < b.region
        ? -1
        : 1
      : statusRank(a.status) - statusRank(b.status) ||
        (a.price?.currency === b.price?.currency
          ? 0
          : (a.price?.currency ?? "").localeCompare(b.price?.currency ?? "")) ||
        (a.price?.finalMinor ?? Number.MAX_SAFE_INTEGER) -
          (b.price?.finalMinor ?? Number.MAX_SAFE_INTEGER) ||
        (a.store < b.store ? -1 : a.store > b.store ? 1 : 0),
  );
  const attribution = game.igdb ? igdbAttribution(game.igdbGameUrl) : undefined;
  return {
    id: game.id,
    igdb_url: attribution?.game_url,
    attribution,
    offers: list,
    summary: summarize(list),
  };
}

export async function pricesForGames(
  env: { DB: D1Reader },
  games: readonly ResolvedGame[],
  region: string | null,
  now: number,
  windows = true,
) {
  const offers = await readOffers(
    env,
    games.flatMap((game) => game.listings),
    region,
    now,
    windows,
  );
  return games.map((game) => gamePrices(game, offers));
}
