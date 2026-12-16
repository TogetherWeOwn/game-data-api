import { steamCheckKeys } from "./heat";
import type { ApplyInput } from "./refresh";
import type { Offer, StoreAdapter } from "./types";

// Temporary rollout capture (migration 0052): the statements that record one committed reading, run in the
// same D1 batch as its prices, so a reading is captured exactly when it commits. Offers are split into parts
// to keep each bound value far below D1's limit. A repeat delivery inserts nothing. A build without these statements
// commits readings that leave no gap in seq; `node scripts/alert-recovery.mjs marks` lists them.
// The capture stops for good at CAPTURE_ROWS rows, so its writes and storage are bounded however long it stays
// deployed. A reading's first part needs room under the cap and its other parts need its first, so a reading is
// kept whole or not at all.
export const CAPTURE_ROWS = 20_000;
const ROOM = `(?6 = 0 AND (SELECT COALESCE(MAX(seq), 0) FROM price_input_capture) < ${CAPTURE_ROWS}
  OR ?6 > 0 AND EXISTS (SELECT 1 FROM price_input_capture
    WHERE store = ?1 AND region = ?2 AND check_key = ?3 AND fetched_at = ?4 AND body_hash = ?5 AND part = 0))`;
const CAPTURE_SQL = `INSERT INTO price_input_capture (store, region, check_key, fetched_at, body_hash, part, reading)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE ${ROOM} AND NOT EXISTS (SELECT 1 FROM price_input_capture
    WHERE store = ?1 AND region = ?2 AND check_key = ?3 AND fetched_at = ?4 AND body_hash = ?5 AND part = ?6)`;
const PART_OFFERS = 500;
// A listing reading's page guard and signal match read listing_signal, which the rebuild does not hold. Part 0 of
// such a reading also records those rows as the batch leaves them: the page-read update after the guard never
// changes a row's verdict, so the replay restores these rows and reaches the same verdict.
const SIGNALS_SQL = `INSERT INTO price_input_capture (store, region, check_key, fetched_at, body_hash, part, reading)
  SELECT ?1, ?2, ?3, ?4, ?5, ?6, json_set(?7, '$.signals', (
    SELECT json_group_array(json_array(s.product_id, s.signal_key, s.read_at, s.signal_since)) FROM listing_signal s
    WHERE s.store = ?1 AND s.region = ?2 AND s.product_id IN (SELECT value FROM json_each(?8))))
  WHERE ${ROOM} AND NOT EXISTS (SELECT 1 FROM price_input_capture
    WHERE store = ?1 AND region = ?2 AND check_key = ?3 AND fetched_at = ?4 AND body_hash = ?5 AND part = ?6)`;

function publicOffer(offer: Offer) {
  const price = { ...offer };
  delete price.meta;
  return price;
}

// The caller's cross-check keys, as the Steam rule when they follow it, else once when every product shares them.
function crossCheckKeys(adapter: StoreAdapter, input: ApplyInput, ids: string[]) {
  const keys = input.crossCheckKeys;
  if (keys === undefined) return undefined;
  const same = (a: string[], b: string[]) =>
    a.length === b.length && a.every((key, index) => key === b[index]);
  const steam = (id: string) => steamCheckKeys(id).filter((key) => key !== input.checkKey);
  if (adapter.store === "steam" && ids.every((id) => same(keys(id), steam(id)))) return "steam";
  const first = ids.length > 0 ? keys(ids[0]) : [];
  if (ids.every((id) => same(keys(id), first))) return { all: first };
  return { byId: Object.fromEntries(ids.map((id) => [id, keys(id)])) };
}

export function captureStatements(
  db: D1Database,
  adapter: StoreAdapter,
  input: ApplyInput,
): D1PreparedStatement[] {
  const capture = db.prepare(CAPTURE_SQL);
  const bind = (part: number, reading: unknown) =>
    capture.bind(
      adapter.store,
      input.region,
      input.checkKey,
      input.fetchedAt,
      input.bodyHash,
      part,
      JSON.stringify(reading),
    );
  const reader = { route: adapter.route, fetchStep: adapter.priceFetchStep ?? adapter.fetchStep };
  // A restricted or affiliate reading keeps only its reader, check, time and body hash: no prices.
  if (!adapter.apiSellable || adapter.route === "affiliate_feed")
    return [bind(0, { private: true, ...reader })];
  const ids = [
    ...new Set([
      ...input.offers.map((offer) => offer.productId),
      ...(input.confirmedIds ?? []),
      ...input.unconfirmedIds,
    ]),
  ];
  const signals = input.pageReadAt !== undefined || input.confirmedSignalKeys !== undefined;
  const parts: Offer[][] = [];
  for (let start = 0; start === 0 || start < input.offers.length; start += PART_OFFERS)
    parts.push(input.offers.slice(start, start + PART_OFFERS).map(publicOffer));
  return parts.map((offers, part) => {
    if (part > 0) return bind(part, { offers });
    const reading = {
      ...reader,
      parts: parts.length,
      offers,
      unconfirmedIds: input.unconfirmedIds,
      confirmedIds: input.confirmedIds,
      recordCheck: input.recordCheck,
      pageReadAt: input.pageReadAt,
      pageProductUuid: input.pageProductUuid,
      confirmedSignalKeys: input.confirmedSignalKeys,
      requireOpenGate: input.requireOpenGate,
      conditionalArchive: input.conditionalArchive,
      observationFetchStep: input.observationFetchStep,
      notModifiedReads: input.notModifiedReads,
      crossCheckKeys: crossCheckKeys(adapter, input, ids),
      extraStatements: (input.before?.length ?? 0) + (input.after?.length ?? 0),
    };
    if (!signals) return bind(0, reading);
    return db
      .prepare(SIGNALS_SQL)
      .bind(
        adapter.store,
        input.region,
        input.checkKey,
        input.fetchedAt,
        input.bodyHash,
        0,
        JSON.stringify(reading),
        JSON.stringify(ids),
      );
  });
}
