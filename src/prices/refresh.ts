import { notifyPriceDrop, priceDropAt } from "../alerts/outbox";
import type { WorkerEnv } from "../env";
import { archiveConfirmation } from "./archive";
import { challengeSignal, isBlockStatus, isLoginUrl } from "./block-signals";
import { readConditionalGet, type Validators } from "./conditional";
import { bucketCheckKey, sha256Hex, stateKey, utcDay } from "./engine";
import { getStoreHealth, isBackingOff, recordBlock, recordRecovery } from "./health";
import { isSteamOpeningRefresh, productCheckKeys, STEAM_OPENING_BUCKET } from "./heat";
import { countRejections } from "./log-reasons";
import {
  FetchFailure,
  MissingRelayBody,
  type BatchAdapter,
  type FetchStep,
  type Offer,
  type PriceRefreshMessage,
  type StoreAdapter,
} from "./types";

export type Fetcher = (url: string, conditional?: Validators) => Promise<Response>;

const FETCH_TIMEOUT_MS = 20_000;
const MIN_PARSE_RATE = 0.8;
const USER_AGENT = "Mozilla/5.0 (compatible; GameDataAPI/0.1; price refresh)";

export const MAX_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_BATCH_READ_BYTES = 2 * 1024 * 1024;
export const MAX_BUCKET_BYTES = 8 * 1024 * 1024;

const JSON_FORBIDDEN_CONTROL = /[\u0000-\u0008\u000B\u000E-\u001F]/;
export const MAX_JSON_DEPTH = 64;

export function nestsDeeperThan(text: string, max: number): boolean {
  let depth = 0;
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (inString) {
      if (code === 0x5c) index += 1;
      else if (code === 0x22) inString = false;
    } else if (code === 0x22) {
      inString = true;
    } else if (code === 0x7b || code === 0x5b) {
      depth += 1;
      if (depth > max) return true;
    } else if (code === 0x7d || code === 0x5d) {
      depth -= 1;
    }
  }
  return false;
}

export const defaultFetcher: Fetcher = (url, conditional) =>
  fetch(url, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT, ...conditional },
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

export async function readBounded(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get("Content-Length") ?? "0");
  if (declared > limit) {
    await response.body?.cancel();
    throw new FetchFailure("body_too_large", false);
  }
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  let bytes = new Uint8Array(Math.min(limit, 64 * 1024));
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (total + value.byteLength > limit) {
      await reader.cancel();
      throw new FetchFailure("body_too_large", false);
    }
    if (total + value.byteLength > bytes.byteLength) {
      const grown = new Uint8Array(
        Math.min(limit, Math.max(bytes.byteLength * 2, total + value.byteLength)),
      );
      grown.set(bytes.subarray(0, total));
      bytes = grown;
    }
    bytes.set(value, total);
    total += value.byteLength;
  }
  return new TextDecoder().decode(bytes.subarray(0, total));
}

export async function fetchStoreResponse(get: () => Promise<Response>): Promise<Response> {
  try {
    return await get();
  } catch (error) {
    if (error instanceof MissingRelayBody) {
      throw error;
    }
    throw new FetchFailure(
      error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network",
      true,
    );
  }
}

export async function fetchStoreBody(
  fetcher: Fetcher,
  url: string,
  limit: number = MAX_BODY_BYTES,
): Promise<string> {
  return readStoreJson(await fetchStoreResponse(() => fetcher(url)), limit, url);
}

export async function readStoreJson(
  response: Response,
  limit: number,
  url: string,
): Promise<string> {
  if (response.status !== 200) {
    await response.body?.cancel();
    const redirect = response.status >= 300 && response.status < 400;
    const blocked = isBlockStatus(response.status) || response.status >= 500 || redirect;
    const signal =
      redirect && isLoginUrl(response.headers.get("Location"), url)
        ? "login_redirect"
        : `http_${response.status}`;
    throw new FetchFailure(signal, blocked);
  }
  let body: string;
  try {
    body = await readBounded(response, limit);
  } catch (error) {
    throw error instanceof FetchFailure ? error : new FetchFailure("body_read_error", true);
  }
  const challenge = challengeSignal(response.headers, body);
  if (challenge !== null) throw new FetchFailure(challenge, true);
  if (
    !body.trimStart().startsWith("{") ||
    JSON_FORBIDDEN_CONTROL.test(body) ||
    nestsDeeperThan(body, MAX_JSON_DEPTH)
  ) {
    throw new FetchFailure("non_json_body", true);
  }
  return body;
}

export interface RefreshOutcome {
  result: "skipped_backoff" | "unchanged" | "written" | "blocked";
  storeCalls: number;
  productsChecked: number;
  changes: number;
  rejected: number;
  priceRowsWritten: number;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size));
  }
  return chunks;
}

export class CanaryGateClosed extends Error {
  constructor(store: string) {
    super(`canary_gate_closed: ${store} committed nothing`);
    this.name = "CanaryGateClosed";
  }
}

// json() of a non-JSON value raises an error, and it is evaluated only for the row the WHERE clause keeps.
const GATE_OPEN_SQL = `SELECT json('canary_gate_closed:' || c.store) FROM (SELECT ?1 AS store) AS c
  WHERE NOT EXISTS (SELECT 1 FROM store_canary WHERE store = c.store AND enabled_at IS NOT NULL)`;

// One group of offers that one store call returned at ?4 to check ?9, whose last call answered at ?14. ?15, when set,
// lists product IDs handled as late readings.
const INCOMING = `incoming AS (
  SELECT value->>'productId' AS product_id, value->>'status' AS status, value->>'currency' AS currency,
    value->>'initialMinor' AS initial_minor, value->>'finalMinor' AS final_minor,
    value->>'discountPercent' AS discount_percent, CAST(value->>'saleEndsAt' AS INTEGER) AS sale_end,
    value->>'stateKey' AS base_key, value->>'keepSaleEnd' AS keep_sale_end,
    value->>'memberProgram' AS member_program, value->>'memberMinor' AS member_minor,
    value->>'memberEnds' AS member_ends, value->>'keepMember' AS keep_member,
    COALESCE(value->'otherCheckKeys', ?11) AS other_check_keys
  FROM json_each(CASE WHEN EXISTS (
    SELECT 1 FROM price_check WHERE store = ?2 AND region = ?3 AND check_key = ?9 AND last_success_at >= ?14
  ) THEN '[]' ELSE ?1 END)
  WHERE ?15 IS NULL OR value->>'productId' NOT IN (SELECT value FROM json_each(?15))
)`;

// Reads of one check can overlap and commit in any order. An answer older than the one this check already
// confirmed for the product writes nothing.
const OWN_CHECK = `own_check AS MATERIALIZED (
  SELECT confirmed FROM price_check WHERE store = ?2 AND region = ?3 AND check_key = ?9 AND checked_at >= ?4
)`;
const NOT_SUPERSEDED = `NOT EXISTS (
  SELECT 1 FROM own_check WHERE json_extract(confirmed, '$."' || i.product_id || '"') >= ?4
)`;

// Public prices: the only ones in price_current, lows, alerts and public history. A private or affiliate-feed
// reading is kept as a private point (PRIVATE_POINT_SQL) and never orders or confirms a public one.
const isPublic = (alias: string) =>
  `${alias}.api_sellable = 1 AND ${alias}.source_route != 'affiliate_feed'`;
// The newest public snapshot of the offer `i` at or before (<=) or after (>) ?4.
const publicAt = (
  op: "<=" | ">",
  pick: "MAX" | "MIN",
) => `(SELECT ${pick}(observed_at) FROM game_price_snapshot g
      WHERE g.store = ?2 AND g.region = ?3 AND g.product_id = i.product_id AND g.observed_at ${op} ?4
        AND ${isPublic("g")})`;

// Other readers' checks that may have succeeded at or after ?4: the keys an offer names, or with ?16 every non-bucket
// key. Their source and previous success are unknown (NULL) unless written by the read that set last_success_at, and
// when that read overlapped an earlier one.
const known = (column: string) =>
  `CASE WHEN source_read_at = last_success_at THEN ${column} END AS ${column}`;
const LATER_CHECKS = `later_checks AS MATERIALIZED (
  SELECT check_key, confirmed, last_success_at, ${["previous_success_at", "previous_read", "source_ref", "source_route", "fetch_step", "api_sellable"].map(known).join(", ")}
  FROM price_check
  WHERE store = ?2 AND region = ?3 AND check_key != ?9 AND checked_at >= ?4
    AND api_sellable IS NOT 0 AND source_route IS NOT 'affiliate_feed'
    AND (check_key IN (SELECT value FROM json_each(?11)) OR (?16 AND check_key NOT LIKE 'bucket:%'))
)`;

const otherReader = (
  offer: string,
) => `(later.check_key IN (SELECT value FROM json_each(${offer}.other_check_keys))
    OR (?16 AND later.check_key NOT LIKE 'bucket:%'))`;

const confirmedAt = (map: string, offer: string) =>
  `json_extract(${map}, '$."' || ${offer}.product_id || '"')`;
const previousAt = (offer: string) =>
  confirmedAt("json_extract(later.previous_read, '$.confirmed')", offer);
// Another reader confirmed the product at or after ?4, in its last read or the read before it.
const confirmedSince = (offer: string) =>
  `(${confirmedAt("later.confirmed", offer)} >= ?4 OR ${previousAt(offer)} >= ?4)`;
// The first answer of the other reader's read before its last. Every answer of a read with a known source came after
// all earlier ones, so a confirmation at or after a read's first answer is that read's own.
const PREVIOUS_FIRST_AT = "later.previous_read ->> 'firstAt'";
// The recorded source of the other reader's read that answered at `at`: its last read or the one before, else NULL.
const readSource = (at: string) =>
  [
    ["sourceRef", "source_ref"],
    ["route", "source_route"],
    ["fetchStep", "fetch_step"],
    ["apiSellable", "api_sellable"],
  ]
    .map(
      ([field, column]) => `CASE WHEN later.last_success_at <= ${at} THEN later.${column}
        WHEN ${PREVIOUS_FIRST_AT} <= ${at} THEN later.previous_read ->> '${field}' END AS ${column}`,
    )
    .join(", ");

// The price in effect before the reading is `c`: the state an offer is compared with and inherits from.
const PRIOR_STATE = `c.state_key AS previous_key, c.sale_ends_at AS previous_sale_end,
    c.member_program AS previous_member_program, c.member_price_minor AS previous_member_minor,
    c.member_price_ends_at AS previous_member_ends,
    i.keep_sale_end AND c.status = 'priced' AND c.currency = i.currency
      AND c.initial_minor = i.initial_minor AND c.final_minor = i.final_minor
      AND c.final_minor < c.initial_minor
      AND c.sale_ends_at IS NOT NULL AND (c.sale_ends_at > ?4 OR ?13) AS inherit_sale_end,
    i.keep_member AND c.status = 'priced' AND c.currency = i.currency AND c.member_program IS NOT NULL
      AND (c.member_price_ends_at IS NULL OR c.member_price_ends_at > ?4)
      AND c.member_price_minor < i.final_minor AS inherit_member`;

const resolvedState = (carried: string) => `resolved AS (
  SELECT product_id, status, currency, initial_minor, final_minor, discount_percent, base_key, previous_key,
    other_check_keys, ${carried},
    CASE WHEN inherit_sale_end THEN previous_sale_end ELSE sale_end END AS sale_ends_at,
    CASE WHEN inherit_member THEN previous_member_program ELSE member_program END AS member_program,
    CASE WHEN inherit_member THEN previous_member_minor ELSE member_minor END AS member_price_minor,
    CASE WHEN inherit_member THEN previous_member_ends ELSE member_ends END AS member_price_ends_at
  FROM eligible
), keyed AS (
  SELECT *, base_key || COALESCE(sale_ends_at, '') || CASE WHEN member_program IS NULL THEN '' ELSE
    '|member:' || member_program || ':' || member_price_minor || ':' || COALESCE(member_price_ends_at, '') END AS state_key
  FROM resolved
)`;

const PAGE_GUARD = `(?10 IS NULL OR NOT EXISTS (
      SELECT 1 FROM listing_signal WHERE store = ?2 AND region = ?3 AND product_id = i.product_id
        AND (read_at > ?10 OR (
          ?12 IS NOT NULL AND signal_key GLOB 'uuid:*' AND signal_key NOT GLOB ('uuid:' || ?12 || '|*')
        ))
    ))`;

// A reading is late when the stored price changed after it or at its instant from another source, or another
// reader confirmed the product at or after its instant. A late change aborts the batch (json() of a non-JSON
// value raises) so applyOffers can record it in time order or as a point; a late reading that matches the
// price in effect writes nothing. A second reading of one instant from the same source is the first one again.
const SNAPSHOT_SQL = `WITH ${INCOMING}, ${OWN_CHECK}, ${LATER_CHECKS}, eligible AS (
  SELECT i.*, ${PRIOR_STATE}, c.changed_at > ?4 AS late_order, c.changed_at = ?4 AS same_instant,
    NOT (${isPublic("c")}) AS private_current
  FROM incoming i LEFT JOIN price_current c ON c.store = ?2 AND c.region = ?3 AND c.product_id = i.product_id
  WHERE c.changed_at IS NULL OR c.changed_at != ?4 OR c.source_ref IS NOT ?8
), ${resolvedState("late_order, same_instant, private_current")}, changed AS (
  SELECT *, CASE WHEN late_order OR same_instant OR private_current THEN 1 WHEN previous_key IS state_key THEN 0
    ELSE EXISTS (
      SELECT 1 FROM later_checks AS later WHERE ${otherReader("i")} AND ${confirmedSince("i")}
    ) END AS late
  FROM keyed i
  WHERE CASE WHEN late_order OR private_current OR previous_key IS NOT state_key THEN ${NOT_SUPERSEDED} END
    AND ${PAGE_GUARD}
)
INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
  final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref,
  member_program, member_price_minor, member_price_ends_at)
SELECT ?2, product_id, ?3, ?4, status, currency, initial_minor, final_minor, discount_percent, sale_ends_at,
  CASE WHEN late THEN json('late_price_reading') ELSE state_key END, ?5, ?6, ?7, ?8, member_program,
  member_price_minor, member_price_ends_at
FROM changed
RETURNING product_id`;

// A private or affiliate-feed reading, bound like SNAPSHOT_SQL up to ?15: kept as a point of its reader ?9
// when it differs from that reader's private point in effect at ?4. Points are keyed by reader, so a public
// snapshot of the same instant never collides with it. It never touches price_current, lows, alerts or
// public history, and a replay or an unchanged private price writes nothing.
const PRIVATE_POINT_SQL = `WITH ${INCOMING}, ${OWN_CHECK}, eligible AS (
  SELECT i.*, ${PRIOR_STATE}
  FROM incoming i LEFT JOIN price_point c
    ON c.store = ?2 AND c.region = ?3 AND c.product_id = i.product_id AND c.check_key = ?9
    AND c.observed_at = (SELECT MAX(p.observed_at) FROM price_point p
      WHERE p.store = ?2 AND p.region = ?3 AND p.product_id = i.product_id AND p.check_key = ?9
        AND p.observed_at <= ?4 AND NOT (${isPublic("p")}))
    AND NOT (${isPublic("c")})
), ${resolvedState("0 AS late")}
INSERT INTO price_point (store, region, product_id, observed_at, status, currency, initial_minor, final_minor,
  discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref, check_key,
  conflict, member_program, member_price_minor, member_price_ends_at)
SELECT ?2, ?3, product_id, ?4, status, currency, initial_minor, final_minor, discount_percent, sale_ends_at,
  state_key, ?5, ?6, ?7, ?8, ?9, 0, member_program, member_price_minor, member_price_ends_at
FROM keyed i
WHERE CASE WHEN previous_key IS NOT state_key THEN ${NOT_SUPERSEDED} END AND ${PAGE_GUARD}
ON CONFLICT DO NOTHING
RETURNING product_id`;

// Each other reader's first confirmation of the offer `i` after ?4: from the read before its last when that read
// confirmed the product after ?4, else from its last read. It is complete when that read set the confirmation and no
// read before it answered after ?4 (or it never confirmed the product after ?4), so no earlier confirmation was lost.
const FIRSTS = `(
  SELECT CASE WHEN pa > ?4 THEN pa ELSE la END AS at, ${readSource("CASE WHEN pa > ?4 THEN pa ELSE la END")},
    COALESCE(CASE WHEN pa > ?4 THEN ${PREVIOUS_FIRST_AT} <= pa AND later.previous_read ->> 'previousSuccessAt' < ?4
      ELSE later.last_success_at <= la AND (later.previous_success_at < ?4 OR (later.previous_read IS NOT NULL
        AND (pa IS NULL OR pa <= ?4))) END, 0) AS complete
  FROM (SELECT later.*, ${confirmedAt("later.confirmed", "i")} AS la, ${previousAt("i")} AS pa
    FROM later_checks AS later WHERE ${otherReader("i")}) AS later
  WHERE la > ?4 OR pa > ?4
)`;

// The late readings of one group that SNAPSHOT_SQL cannot place, bound like it: each offer against the snapshot in
// effect at ?4, the next snapshot after it, the earliest later confirmation by another reader before that, and whether
// another reader confirmed the product at ?4 itself. An offer that matches the current price needs no decision.
const LATE_SQL = `WITH ${INCOMING}, ${OWN_CHECK}, ${LATER_CHECKS}, eligible AS (
  SELECT i.*, ${PRIOR_STATE}, cur.changed_at AS current_at,
    cur.state_key AS current_key, cur.changed_at > ?4 AS late_order,
    NOT (${isPublic("cur")}) OR EXISTS (SELECT 1 FROM game_price_snapshot g WHERE g.store = ?2 AND g.region = ?3
      AND g.product_id = i.product_id AND g.observed_at = ?4 AND NOT (${isPublic("g")})) AS private_current
  FROM (SELECT i.*, ${publicAt("<=", "MAX")} AS prior_at, ${publicAt(">", "MIN")} AS next_at FROM incoming i) i
  LEFT JOIN game_price_snapshot c ON c.store = ?2 AND c.region = ?3 AND c.product_id = i.product_id
    AND c.observed_at = i.prior_at
  LEFT JOIN price_current cur ON cur.store = ?2 AND cur.region = ?3 AND cur.product_id = i.product_id
  WHERE cur.changed_at IS NULL OR cur.changed_at != ?4 OR cur.source_ref IS NOT ?8
), ${resolvedState("prior_at, next_at, current_at, current_key, late_order, private_current")}
SELECT i.product_id, i.status, i.currency, i.initial_minor, i.final_minor, i.discount_percent, i.sale_ends_at,
  i.state_key, i.member_program, i.member_price_minor, i.member_price_ends_at, i.previous_key, i.prior_at,
  i.next_at, i.current_at, i.current_key, i.late_order,
  i.private_current,
  (SELECT state_key FROM game_price_snapshot
    WHERE store = ?2 AND region = ?3 AND product_id = i.product_id AND observed_at = i.next_at) AS next_key,
  (SELECT json_object('at', at, 'sourceRef', source_ref, 'route', source_route, 'fetchStep', fetch_step,
      'apiSellable', api_sellable)
    FROM ${FIRSTS} AS f WHERE f.complete
      AND (i.next_at IS NULL OR f.at < i.next_at) ORDER BY f.at LIMIT 1) AS confirmation,
  (SELECT json_group_array(json_object('checkKey', check_key, 'sourceRef', source_ref, 'route', source_route,
      'fetchStep', fetch_step, 'apiSellable', api_sellable))
    FROM (SELECT later.check_key, ${readSource("?4")}
      FROM later_checks AS later WHERE ${otherReader("i")}
        AND (${confirmedAt("later.confirmed", "i")} = ?4 OR ${previousAt("i")} = ?4))) AS same_instant,
  EXISTS (SELECT 1 FROM ${FIRSTS} AS f WHERE NOT f.complete) AS reread
FROM keyed i
WHERE CASE WHEN i.late_order OR i.private_current OR i.previous_key IS NOT i.state_key
    OR i.current_key IS NOT i.state_key THEN ${NOT_SUPERSEDED} END
  AND ${PAGE_GUARD} AND (i.late_order OR i.private_current OR i.current_at = ?4 OR EXISTS (
  SELECT 1 FROM later_checks AS later WHERE ${otherReader("i")} AND ${confirmedSince("i")}
))`;

const NEW_PRICED = "excluded.status = 'priced'";
const LOW_RESET =
  "(price_current.low_currency IS NULL OR price_current.low_currency != excluded.currency)";
const SAME_FINAL_BEFORE = `(price_current.status = 'priced' AND price_current.currency = excluded.currency
  AND price_current.final_minor = excluded.final_minor)`;

// What a private reading stored before this code: its current row is rebuilt from the newest public snapshot
// (the price_current_public_dates trigger of 0052 then dates its low and first sighting from public snapshots),
// and its snapshots move unchanged to price_point (no reader was recorded, so the check key is empty). Only a
// public reading that meets such a row, or such a snapshot at its own instant, runs these, before its own
// statements.
const PRIVATE_SNAPSHOTS_SQL = `INSERT INTO price_point (store, region, product_id, observed_at, status, currency,
  initial_minor, final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable,
  source_ref, check_key, conflict, member_program, member_price_minor, member_price_ends_at)
SELECT store, region, product_id, observed_at, status, currency, initial_minor, final_minor, discount_percent,
  sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref, '', 0, member_program,
  member_price_minor, member_price_ends_at
FROM game_price_snapshot g WHERE g.store = ?1 AND g.region = ?2 AND g.product_id = ?3 AND NOT (${isPublic("g")})
ON CONFLICT DO NOTHING`;
const DROP_PRIVATE_SNAPSHOTS_SQL = `DELETE FROM game_price_snapshot
WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND NOT (${isPublic("game_price_snapshot")})`;
const PUBLIC_CURRENT_SQL = `UPDATE price_current SET (changed_at, status, currency, initial_minor, final_minor,
  discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref, member_program,
  member_price_minor, member_price_ends_at) = (SELECT observed_at, status, currency, initial_minor, final_minor,
    discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref, member_program,
    member_price_minor, member_price_ends_at FROM game_price_snapshot g
    WHERE g.store = ?1 AND g.region = ?2 AND g.product_id = ?3 AND ${isPublic("g")}
    ORDER BY g.observed_at DESC LIMIT 1)
WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND NOT (${isPublic("price_current")})
  AND EXISTS (SELECT 1 FROM game_price_snapshot g
    WHERE g.store = ?1 AND g.region = ?2 AND g.product_id = ?3 AND ${isPublic("g")})`;
// With no public price at all, the public reading is the product's first.
const PRIVATE_CURRENT_SQL = `DELETE FROM price_current
WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND NOT (${isPublic("price_current")})`;

const currentSql = (
  stored: string,
  replaces: string,
) => `INSERT INTO price_current (store, product_id, region, changed_at, status, currency, initial_minor,
  final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref,
  first_seen_at, low_currency, low_minor, low_since, member_program, member_price_minor, member_price_ends_at)
SELECT s.store, s.product_id, s.region, s.observed_at, s.status, s.currency, s.initial_minor, s.final_minor,
  s.discount_percent, s.sale_ends_at, s.state_key, s.source_route, s.fetch_step, s.api_sellable, s.source_ref,
  s.observed_at, CASE WHEN s.status = 'priced' THEN s.currency END, CASE WHEN s.status = 'priced' THEN s.final_minor END,
  CASE WHEN s.status = 'priced' THEN s.observed_at END, s.member_program, s.member_price_minor, s.member_price_ends_at
FROM json_each(?1) AS ids
CROSS JOIN ${stored} s ON s.store = ?2 AND s.region = ?3 AND s.product_id = ids.value AND s.observed_at = ?4
WHERE s.source_ref = ?5
ON CONFLICT (store, product_id, region) DO UPDATE SET
  changed_at = excluded.changed_at, status = excluded.status, currency = excluded.currency,
  initial_minor = excluded.initial_minor, final_minor = excluded.final_minor,
  discount_percent = excluded.discount_percent, sale_ends_at = excluded.sale_ends_at,
  state_key = excluded.state_key, source_route = excluded.source_route, fetch_step = excluded.fetch_step,
  api_sellable = excluded.api_sellable, source_ref = excluded.source_ref,
  member_program = excluded.member_program, member_price_minor = excluded.member_price_minor,
  member_price_ends_at = excluded.member_price_ends_at,
  low_currency = CASE WHEN ${NEW_PRICED} AND (${LOW_RESET} OR excluded.final_minor < price_current.low_minor)
    THEN excluded.currency ELSE price_current.low_currency END,
  low_minor = CASE WHEN ${NEW_PRICED} AND (${LOW_RESET} OR excluded.final_minor < price_current.low_minor)
    THEN excluded.final_minor ELSE price_current.low_minor END,
  low_since = CASE WHEN ${NEW_PRICED} AND (${LOW_RESET} OR excluded.final_minor < price_current.low_minor
      OR (excluded.final_minor = price_current.low_minor AND NOT ${SAME_FINAL_BEFORE}))
    THEN excluded.changed_at ELSE price_current.low_since END
WHERE price_current.state_key != excluded.state_key AND price_current.changed_at < excluded.changed_at${replaces}`;
const CURRENT_SQL = currentSql("game_price_snapshot", "");
// A price we may not resell is current only while the product has no public price: internal keys get its amount and
// other keys its store link. The first public reading removes it (PRIVATE_CURRENT_SQL), and its points stay.
const UNSELLABLE_CURRENT_SQL = currentSql("price_point", " AND price_current.api_sellable = 0");

// SQLite rewrites the entry of every index with a column in SET, even when the value is equal. For a change that leaves
// the price as it was, this sets no indexed column but changed_at, and CURRENT_SQL then finds the row already current.
// changes() counts what SNAPSHOT_SQL just stored in the same batch, so a group without changes looks nothing up.
const SALE_END_SQL = `UPDATE price_current SET (changed_at, initial_minor, sale_ends_at, state_key, source_route,
  fetch_step, source_ref, member_program, member_price_minor, member_price_ends_at) = (
    SELECT s.observed_at, s.initial_minor, s.sale_ends_at, s.state_key, s.source_route, s.fetch_step, s.source_ref,
      s.member_program, s.member_price_minor, s.member_price_ends_at
    FROM game_price_snapshot s
    WHERE s.store = ?2 AND s.product_id = price_current.product_id AND s.region = ?3 AND s.observed_at = ?4)
WHERE store = ?2 AND region = ?3
  AND product_id IN (SELECT value FROM json_each(CASE WHEN changes() > 0 THEN ?1 ELSE '[]' END))
  AND status = 'priced' AND changed_at < ?4 AND EXISTS (
    SELECT 1 FROM game_price_snapshot s
    WHERE s.store = ?2 AND s.product_id = price_current.product_id AND s.region = ?3 AND s.observed_at = ?4
      AND s.source_ref = ?5 AND s.state_key != price_current.state_key
      AND s.status = 'priced' AND s.currency = price_current.currency AND s.final_minor = price_current.final_minor
      AND s.discount_percent = price_current.discount_percent AND s.api_sellable = price_current.api_sellable
      AND s.currency = price_current.low_currency AND s.final_minor >= price_current.low_minor)`;

const MERGE_REJECTED_CONFIRMATIONS = `(confirmed, confirmed_count) = (
    SELECT json_group_object(id, at), COUNT(*) FROM (
      SELECT id, at FROM fresh
      UNION ALL
      SELECT rejected.value, json_extract(price_check.confirmed, '$."' || rejected.value || '"')
      FROM json_each(?9) AS rejected
      WHERE json_extract(price_check.confirmed, '$."' || rejected.value || '"') <= ?4
    )
  )`;

// ?4 is the first answer's time and ?8 the last one's. ?7 maps products to their own answer's time if those differ.
// Reads of one bucket can overlap and commit in any order. `stored` has a row only if one of its confirmations is later
// than ?4, and `fresh` then keeps the later time of each product.
// ?11 to ?14 are the source of this read. It is recorded as known only when every answer of this read came after all
// earlier ones, and previous_success_at is then the time of the last of those.
const checkSuccessSql = (hasRejections: boolean, matchSignals: boolean) => `
WITH stored(confirmed) AS MATERIALIZED (
  SELECT confirmed FROM price_check WHERE store = ?1 AND region = ?2 AND check_key = ?3 AND checked_at > ?4
    AND last_success_at < ?8 AND EXISTS (SELECT 1 FROM json_each(confirmed) AS later WHERE later.value > ?4)
), fresh(id, at) AS (
  SELECT value, MAX(COALESCE(?7 ->> candidate.value, CAST(?4 AS INTEGER)), COALESCE((SELECT confirmed FROM stored) ->> candidate.value, 0))
  FROM json_each(?6) AS candidate
  ${
    matchSignals
      ? `WHERE EXISTS (
    SELECT 1 FROM listing_signal AS signal WHERE signal.store = ?1 AND signal.region = ?2
      AND signal.product_id = candidate.value AND signal.read_at >= signal.signal_since
      AND signal.signal_key = (?10 ->> candidate.value)
  )`
      : ""
  }
  UNION ALL
  SELECT later.key, later.value FROM stored CROSS JOIN json_each(stored.confirmed) AS later
  WHERE later.value > ?4 AND later.key NOT IN (SELECT value FROM json_each(?6))
)
INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, body_hash, confirmed,
  confirmed_count, last_error, source_ref, source_route, fetch_step, api_sellable, previous_success_at,
  source_read_at)
SELECT ?1, ?2, ?3, ?8, ?4, ?5, json_group_object(id, at), COUNT(*), NULL, ?11, ?12, ?13, ?14, 0, ?4
FROM fresh WHERE true
ON CONFLICT (store, region, check_key) DO UPDATE SET
  checked_at = MAX(price_check.checked_at, ?8),
  last_success_at = MAX(COALESCE(price_check.last_success_at, ?4), ?4), body_hash = ?5,
  source_ref = ?11, source_route = ?12, fetch_step = ?13, api_sellable = ?14,
  source_read_at = CASE WHEN price_check.checked_at < ?4 THEN ?4 END,
  previous_success_at = COALESCE(CASE WHEN price_check.last_success_at IS NULL THEN 0
    WHEN price_check.last_error IS NULL THEN price_check.checked_at
    ELSE (SELECT MAX(value) FROM json_each(price_check.confirmed)) END, price_check.last_success_at, 0),
  previous_read = json_object('confirmed', json(price_check.confirmed), ${[
    ["firstAt", "last_success_at"],
    ["sourceRef", "source_ref"],
    ["route", "source_route"],
    ["fetchStep", "fetch_step"],
    ["apiSellable", "api_sellable"],
    ["previousSuccessAt", "previous_success_at"],
  ]
    .map(
      ([field, column]) =>
        `'${field}', CASE WHEN price_check.source_read_at = price_check.last_success_at THEN price_check.${column} END`,
    )
    .join(", ")}),
  ${hasRejections ? MERGE_REJECTED_CONFIRMATIONS : "confirmed = excluded.confirmed, confirmed_count = excluded.confirmed_count"},
  last_error = CASE WHEN price_check.checked_at > ?8 THEN price_check.last_error ELSE NULL END
WHERE price_check.last_success_at IS NULL OR price_check.last_success_at < ?8
${matchSignals ? "RETURNING confirmed" : ""}`;

const CHECK_FAILURE_SQL = `
INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, body_hash, last_error)
VALUES (?1, ?2, ?3, ?4, NULL, NULL, ?5)
ON CONFLICT (store, region, check_key) DO UPDATE SET
  checked_at = ?4, last_error = ?5
WHERE ?4 > price_check.checked_at OR (?4 = price_check.checked_at AND ?5 IS NOT price_check.last_error)`;

export interface DayCounters {
  storeCalls: number;
  productsChecked: number;
  unchangedBodies: number;
  changes: number;
  rejected: number;
  failures: number;
  priceRowsWritten: number;
  checkRowsWritten: number;
  bookkeepingBatches: number;
  notModifiedReads?: number;
}

function refreshDayStatement(
  db: D1Database,
  day: string,
  store: string,
  region: string,
  counters: DayCounters,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO price_refresh_day (day, store, region, store_calls, products_checked, unchanged_bodies,
         changes, rejected, failures, price_rows_written, bookkeeping_batches, check_rows_written, counter_rows_saved,
         not_modified_reads)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?11 - 1, ?13)
       ON CONFLICT (day, store, region) DO UPDATE SET
         store_calls = store_calls + ?4, products_checked = products_checked + ?5,
         unchanged_bodies = unchanged_bodies + ?6, changes = changes + ?7, rejected = rejected + ?8,
         failures = failures + ?9, price_rows_written = price_rows_written + ?10,
         bookkeeping_batches = bookkeeping_batches + ?11, check_rows_written = check_rows_written + ?12,
         counter_rows_saved = counter_rows_saved + excluded.counter_rows_saved,
         not_modified_reads = not_modified_reads + ?13`,
    )
    .bind(
      day,
      store,
      region,
      counters.storeCalls,
      counters.productsChecked,
      counters.unchangedBodies,
      counters.changes,
      counters.rejected,
      counters.failures,
      counters.priceRowsWritten,
      counters.bookkeepingBatches,
      counters.checkRowsWritten,
      counters.notModifiedReads ?? 0,
    );
}

export function addRefreshDay(
  db: D1Database,
  day: string,
  store: string,
  region: string,
  counters: DayCounters,
): Promise<D1Result> {
  return refreshDayStatement(db, day, store, region, counters).run();
}

export type RecordRefreshDay = (
  day: string,
  store: string,
  region: string,
  counters: DayCounters,
) => Promise<unknown>;

export function collectRefreshDays(db: D1Database) {
  const pending = new Map<
    string,
    { day: string; store: string; region: string; counters: DayCounters }
  >();
  const record: RecordRefreshDay = (day, store, region, counters) => {
    const key = JSON.stringify([day, store, region]);
    const entry = pending.get(key);
    if (entry === undefined) pending.set(key, { day, store, region, counters: { ...counters } });
    else
      for (const field of Object.keys(counters) as (keyof DayCounters)[])
        entry.counters[field] = (entry.counters[field] ?? 0) + (counters[field] ?? 0);
    return Promise.resolve();
  };
  return {
    record,
    pending: () => [...pending.values()],
    /** Never retried: these upserts add, and D1 does not say whether a failed batch was applied. */
    async flush() {
      if (pending.size === 0) return;
      await db.batch(
        [...pending.values()].map(({ day, store, region, counters }) =>
          refreshDayStatement(db, day, store, region, counters),
        ),
      );
    },
  };
}

/**
 * Whether a request went through the keyed Steam Web API (api.steampowered.com or any
 * steam-api.com host such as partner.steam-api.com, or a `key` parameter to a Steam host). Prices read that way are never resold (legal doc, Steam limit 6), so
 * the engine refuses to store them at all: they never reach D1, the R2 raw archive or the API.
 */
export function isKeyedSteamWebApi(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  const within = (domain: string) => host === domain || host.endsWith(`.${domain}`);
  if (host === "api.steampowered.com" || within("steam-api.com")) return true;
  const steamHost = within("steampowered.com") || within("steamcommunity.com");
  return steamHost && [...parsed.searchParams.keys()].some((name) => name.toLowerCase() === "key");
}

export class KeyedSteamWebApiRead extends Error {
  constructor(store: string) {
    super(`${store}: refusing to store prices read through the keyed Steam Web API`);
  }
}

function snapshotOffer(offer: Offer, otherCheckKeys?: string[]) {
  const priced = offer.status === "priced" ? offer : null;
  return {
    productId: offer.productId,
    status: offer.status,
    currency: priced?.currency,
    initialMinor: priced?.initialMinor,
    finalMinor: priced?.finalMinor,
    discountPercent: priced?.discountPercent,
    saleEndsAt: priced?.saleEndsAt,
    stateKey:
      priced === null ? stateKey(offer) : stateKey({ ...priced, saleEndsAt: null, member: null }),
    keepSaleEnd: priced !== null && priced.saleEndsAt === undefined,
    memberProgram: priced?.member?.program,
    memberMinor: priced?.member?.priceMinor,
    memberEnds: priced?.member?.endsAt,
    keepMember: priced !== null && priced.member === undefined,
    otherCheckKeys,
  };
}

// Every group compiles its own statements, so few large groups keep a full page cheap. Its JSON must stay under D1's 2 MB.
const PRICE_GROUP_SIZE = 1000;

function priceGroups(offers: readonly Offer[]): Offer[][] {
  const groups: Offer[][] = [];
  let group = new Map<string, Offer>();
  for (const offer of offers) {
    if (group.size === PRICE_GROUP_SIZE || group.has(offer.productId)) {
      groups.push([...group.values()]);
      group = new Map();
    }
    group.set(offer.productId, offer);
  }
  if (group.size > 0) groups.push([...group.values()]);
  return groups;
}

interface LateRow {
  product_id: string;
  status: Offer["status"];
  currency: string | null;
  initial_minor: number | null;
  final_minor: number | null;
  discount_percent: number | null;
  sale_ends_at: number | null;
  state_key: string;
  member_program: string | null;
  member_price_minor: number | null;
  member_price_ends_at: number | null;
  previous_key: string | null;
  prior_at: number | null;
  next_at: number | null;
  next_key: string | null;
  current_at: number | null;
  current_key: string | null;
  late_order: number | null;
  private_current: number | null;
  confirmation: string | null;
  same_instant: string;
  reread: number;
}

/** Another reader's confirmation at the reading's instant, with the source of that read when recorded. */
interface SameInstant {
  checkKey: string;
  sourceRef: string | null;
  route: string | null;
  fetchStep: string | null;
  apiSellable: number | null;
}

interface Confirmation {
  at: number;
  sourceRef: string | null;
  route: string | null;
  fetchStep: string | null;
  apiSellable: number | null;
}

/**
 * What a late reading changes. `skip`: nothing, it matches the price in effect. `point`: it is kept
 * at its own time without a duration. Another reader read the product at the same instant and the
 * recorded price there differs (a conflict, kept with that reader's unchanged confirmations of the
 * instant in `sameInstant`), or the reading cannot be ordered against a newer one: the newer reader
 * has read too often since to know its first confirmation after the reading, or that confirmation has
 * no recorded source. `contrary`: it is recorded at its time and the later confirmation is written
 * back from then on. `earlier`: the next change already records it, so that change moves to this
 * reading. `between`: it is recorded between two changes.
 */
type LateReading =
  | { kind: "skip"; row: LateRow }
  | { kind: "point"; row: LateRow; conflict: boolean; sameInstant: readonly SameInstant[] }
  | { kind: "contrary"; row: LateRow; confirmation: Confirmation }
  | { kind: "earlier"; row: LateRow; nextAt: number }
  | { kind: "between"; row: LateRow };

function lateReading(row: LateRow, readAt: number): LateReading {
  if (row.previous_key === row.state_key) return { kind: "skip", row };
  // A change recorded at the instant is already exported; only unchanged confirmations need a point.
  const sameInstant =
    row.prior_at === readAt ? [] : (JSON.parse(row.same_instant) as SameInstant[]);
  if (row.prior_at === readAt || sameInstant.length > 0)
    return { kind: "point", row, conflict: true, sameInstant };
  const unordered = { kind: "point", row, conflict: false, sameInstant: [] } as const;
  if (row.reread) return unordered;
  const confirmation =
    row.confirmation === null ? null : (JSON.parse(row.confirmation) as Confirmation);
  if (confirmation !== null) {
    const recorded = row.prior_at !== null && confirmation.sourceRef !== null;
    return recorded ? { kind: "contrary", row, confirmation } : unordered;
  }
  if (row.next_at === null) return unordered;
  return row.next_key === row.state_key
    ? { kind: "earlier", row, nextAt: row.next_at }
    : { kind: "between", row };
}

const LATE_GUARD_SQL = `SELECT json('late_price_race') WHERE NOT EXISTS (
  SELECT 1 FROM (SELECT ?4 AS at, ?5 AS state_key) AS expected
  LEFT JOIN price_current c ON c.store = ?1 AND c.region = ?2 AND c.product_id = ?3 AND ${isPublic("c")}
  WHERE c.changed_at IS expected.at AND c.state_key IS expected.state_key
) OR (SELECT MAX(observed_at) FROM game_price_snapshot g
  WHERE g.store = ?1 AND g.region = ?2 AND g.product_id = ?3 AND g.observed_at <= ?6 AND ${isPublic("g")}) IS NOT ?7`;

const SNAPSHOT_ROW_SQL = `INSERT INTO game_price_snapshot (store, region, product_id, observed_at, status,
  currency, initial_minor, final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step,
  api_sellable, source_ref, member_program, member_price_minor, member_price_ends_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)`;

const CONFIRMED_ROW_SQL = `INSERT INTO game_price_snapshot (store, region, product_id, observed_at, status,
  currency, initial_minor, final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step,
  api_sellable, source_ref, member_program, member_price_minor, member_price_ends_at)
SELECT store, region, product_id, ?5, status, currency, initial_minor, final_minor, discount_percent,
  sale_ends_at, state_key, ?6, ?7, ?8, ?9, member_program, member_price_minor, member_price_ends_at
FROM game_price_snapshot WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND observed_at = ?4`;

const POINT_SQL = `INSERT INTO price_point (store, region, product_id, observed_at, status, currency,
  initial_minor, final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable,
  source_ref, check_key, conflict)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
ON CONFLICT DO NOTHING`;

// Reader ?5's unchanged confirmation at ?4 of the price in effect then (snapshot ?10), with the source of
// that read when recorded. Without a recorded sellability it is kept only for a price already public. A
// reader whose reading of the instant is itself a point confirmed that reading, not this price.
const SAME_INSTANT_SQL = `INSERT INTO price_point (store, region, product_id, observed_at, status, currency,
  initial_minor, final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable,
  source_ref, check_key, conflict)
SELECT store, region, product_id, ?4, status, currency, initial_minor, final_minor, discount_percent,
  sale_ends_at, state_key, ?6, ?7, ?8, ?9, ?5, 1
FROM game_price_snapshot c
WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND observed_at = ?10
  AND (?8 IS NOT NULL OR (c.api_sellable = 1 AND c.source_route != 'affiliate_feed'))
  AND NOT EXISTS (SELECT 1 FROM price_point p WHERE p.store = ?1 AND p.region = ?2 AND p.product_id = ?3
    AND p.observed_at = ?4 AND p.check_key = ?5)
ON CONFLICT DO NOTHING`;

const FIRST_SEEN_SQL = `UPDATE price_current SET first_seen_at = ?4
WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND first_seen_at > ?4`;

// The low CURRENT_SQL keeps for public snapshots written in time order, read from those snapshots: the lowest
// price since the newest public price's currency last changed, from the latest snapshot of that price whose
// previous public snapshot had another price. A reading recorded behind newer ones can sit on either side of a
// currency change, so it dates the low again from the whole history (0052's trigger uses the same rule).
const offer = (alias: string) =>
  `${alias}.store = ?1 AND ${alias}.region = ?2 AND ${alias}.product_id = ?3 AND ${isPublic(alias)}`;
const PUBLIC_LOW = `(SELECT s.currency, s.final_minor, (
    SELECT MAX(g.observed_at) FROM game_price_snapshot g
    WHERE ${offer("g")} AND g.status = 'priced' AND g.currency = s.currency AND g.final_minor = s.final_minor
      AND g.observed_at > s.after
      AND (SELECT p.status = 'priced' AND p.currency = g.currency AND p.final_minor = g.final_minor
        FROM game_price_snapshot p WHERE ${offer("p")} AND p.observed_at < g.observed_at
        ORDER BY p.observed_at DESC LIMIT 1) IS NOT 1)
  FROM (SELECT n.currency, n.after, (SELECT MIN(g.final_minor) FROM game_price_snapshot g
      WHERE ${offer("g")} AND g.status = 'priced' AND g.currency = n.currency AND g.observed_at > n.after) AS final_minor
    FROM (SELECT g.currency, COALESCE((SELECT MAX(h.observed_at) FROM game_price_snapshot h
        WHERE ${offer("h")} AND h.status = 'priced' AND h.currency != g.currency), -1) AS after
      FROM game_price_snapshot g WHERE ${offer("g")} AND g.status = 'priced'
      ORDER BY g.observed_at DESC LIMIT 1) AS n) AS s)`;
const PUBLIC_LOW_SQL = `UPDATE price_current SET (low_currency, low_minor, low_since) = ${PUBLIC_LOW}
WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND (low_currency, low_minor, low_since) IS NOT ${PUBLIC_LOW}`;

// Moves the current price's start from ?9 to ?4, in the same write as the low it dates, after the snapshots
// moved: PUBLIC_LOW_SQL then finds nothing to change.
const CURRENT_START_SQL = `UPDATE price_current SET changed_at = ?4, source_ref = ?5, source_route = ?6,
  fetch_step = ?7, api_sellable = ?8, first_seen_at = MIN(first_seen_at, ?4),
  (low_currency, low_minor, low_since) = ${PUBLIC_LOW}
WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND changed_at = ?9`;

const DELETE_AT = (table: string) =>
  `DELETE FROM ${table} WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND observed_at = ?4`;

const LATE_ATTEMPTS = 4;

const NO_CHECK_KEYS: string[] = [];

export interface ApplyInput {
  region: string;
  checkKey: string;
  offers: readonly Offer[];
  unconfirmedIds: readonly string[];
  confirmedIds?: readonly string[];
  recordCheck?: boolean;
  pageReadAt?: number;
  pageProductUuid?: string;
  confirmedSignalKeys?: Record<string, string>;
  before?: readonly D1PreparedStatement[];
  after?: readonly D1PreparedStatement[];
  requireOpenGate?: boolean;
  crossCheckKeys?: (productId: string) => string[];
  rawResponses: readonly { url: string; body: string }[];
  conditionalArchive?: boolean;
  observationFetchStep?: FetchStep;
  notModifiedReads?: number;
  bodyHash: string;
  /** When the store answered. For a read of several store calls, when it answered the first one. */
  fetchedAt: number;
  /** For a read of several store calls, when the answer for each product asked for arrived, usable or not. */
  readAt?: ConfirmedMap;
}

export interface ApplyResult {
  changes: number;
  priceRowsWritten: number;
  checkRowsWritten: number;
  changedProductIds: string[];
}

export type ConfirmedMap = Record<string, number>;

export function parseConfirmed(text: string | null | undefined): ConfirmedMap {
  if (typeof text !== "string") {
    return {};
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, number] =>
        Number.isSafeInteger(entry[1]),
      ),
    );
  } catch {
    return {};
  }
}

export async function applyOffers(
  env: WorkerEnv,
  adapter: StoreAdapter,
  input: ApplyInput,
): Promise<ApplyResult> {
  if (input.rawResponses.some((response) => isKeyedSteamWebApi(response.url))) {
    throw new KeyedSteamWebApiRead(adapter.store);
  }
  const db = env.DB;
  const { offers } = input;
  const before = input.before ?? [];
  const after = input.after ?? [];
  const readAt = (productId: string) => input.readAt?.[productId] ?? input.fetchedAt;
  const lastReadAt = Math.max(input.fetchedAt, ...Object.values(input.readAt ?? {}));
  // Every group is stored with one observed_at.
  const groups = [...Map.groupBy(offers, (offer) => readAt(offer.productId)).values()].flatMap(
    priceGroups,
  );
  const sourceRef = `raw/${adapter.store}/${input.region}/${input.checkKey.replace(/[^a-z0-9_-]/gi, "_")}/${input.bodyHash}.json`;
  const ensureSource = async () => {
    if (input.conditionalArchive || (await env.DATA.head(sourceRef)) === null) {
      await env.DATA.put(sourceRef, JSON.stringify(input.rawResponses), {
        onlyIf: input.conditionalArchive ? new Headers({ "If-None-Match": "*" }) : undefined,
        httpMetadata: { contentType: "application/json" },
        customMetadata: {
          store: adapter.store,
          region: input.region,
          firstFetchedAt: String(input.fetchedAt),
        },
      });
    }
  };
  if (groups.length > 0) await ensureSource();
  const reader = [
    adapter.route,
    adapter.priceFetchStep ?? adapter.fetchStep,
    adapter.apiSellable ? 1 : 0,
  ] as const;
  // A batch can still echo the HOT discount after its published end without reporting a new end.
  const keepExpiredSaleEnd = adapter.mode === "batch" && adapter.saleEndsAreFirm === true;
  // Without named keys, every other listing read of the store and region can confirm a product.
  const scanListingKeys =
    input.crossCheckKeys === undefined &&
    (adapter.mode !== "batch" || adapter.hotListingPlan !== undefined);
  const otherCheckKeys = (productId: string) =>
    input.crossCheckKeys?.(productId) ??
    (adapter.mode === "batch"
      ? productCheckKeys(adapter, productId).filter((key) => key !== input.checkKey)
      : NO_CHECK_KEYS);
  const prepared = groups.map((group) => {
    const observedAt = readAt(group[0].productId);
    const lists = group.map((offer) => otherCheckKeys(offer.productId));
    // Offers that share one list send it once, as ?11. A full eShop page would repeat it 5,000 times.
    const shared = new Set(lists).size === 1;
    const incoming = JSON.stringify(
      group.map((offer, index) => snapshotOffer(offer, shared ? undefined : lists[index])),
    );
    const checkKeys = JSON.stringify(shared ? lists[0] : [...new Set(lists.flat())]);
    return {
      group,
      observedAt,
      bindings: (late: readonly string[]) => [
        incoming,
        adapter.store,
        input.region,
        observedAt,
        ...reader,
        sourceRef,
        input.checkKey,
        input.pageReadAt ?? null,
        checkKeys,
        input.pageProductUuid ?? null,
        keepExpiredSaleEnd ? 1 : 0,
        lastReadAt,
        late.length === 0 ? null : JSON.stringify(late),
        scanListingKeys ? 1 : 0,
      ],
    };
  });
  const confirmedIds = input.confirmedIds ?? offers.map((offer) => offer.productId);
  const recordCheck = input.recordCheck !== false;
  const hasRejections = input.unconfirmedIds.length > 0;
  const matchSignals = input.confirmedSignalKeys !== undefined;
  const gated = input.requireOpenGate === true && adapter.canary !== undefined;
  const publicReader = adapter.apiSellable && adapter.route !== "affiliate_feed";

  function lateStatements(reading: LateReading, observedAt: number): D1PreparedStatement[] {
    const { row } = reading;
    const key = [adapter.store, input.region, row.product_id] as const;
    const guard = db
      .prepare(LATE_GUARD_SQL)
      .bind(...key, row.current_at, row.current_key, observedAt, row.prior_at);
    if (reading.kind === "skip") return [guard];
    const observed = [
      ...key,
      observedAt,
      row.status,
      row.currency,
      row.initial_minor,
      row.final_minor,
      row.discount_percent,
      row.sale_ends_at,
      row.state_key,
      ...reader,
      sourceRef,
    ] as const;
    if (reading.kind === "point")
      return [
        guard,
        db.prepare(POINT_SQL).bind(...observed, input.checkKey, reading.conflict ? 1 : 0),
        ...reading.sameInstant.map((other) =>
          db
            .prepare(SAME_INSTANT_SQL)
            .bind(
              ...key,
              observedAt,
              other.checkKey,
              other.route,
              other.fetchStep,
              other.apiSellable,
              other.sourceRef,
              row.prior_at,
            ),
        ),
      ];
    const recorded = db
      .prepare(SNAPSHOT_ROW_SQL)
      .bind(...observed, row.member_program, row.member_price_minor, row.member_price_ends_at);
    const firstSeen =
      row.prior_at === null ? [db.prepare(FIRST_SEEN_SQL).bind(...key, observedAt)] : [];
    const low = db.prepare(PUBLIC_LOW_SQL).bind(...key);
    if (reading.kind === "earlier") {
      const moved = (table: string) => db.prepare(DELETE_AT(table)).bind(...key, reading.nextAt);
      return [
        guard,
        moved("price_history_minimum"),
        moved("price_history_candidate"),
        moved("game_price_snapshot"),
        recorded,
        db
          .prepare(CURRENT_START_SQL)
          .bind(...key, observedAt, sourceRef, ...reader, reading.nextAt),
        low,
        ...firstSeen,
      ];
    }
    if (reading.kind === "between") return [guard, recorded, low, ...firstSeen];
    const { confirmation } = reading;
    const confirmedSource = [
      confirmation.sourceRef,
      confirmation.route,
      confirmation.fetchStep,
      confirmation.apiSellable,
    ] as const;
    return [
      guard,
      recorded,
      db
        .prepare(CONFIRMED_ROW_SQL)
        .bind(
          ...key,
          row.prior_at,
          confirmation.at,
          confirmation.route,
          confirmation.fetchStep,
          confirmation.apiSellable,
          confirmation.sourceRef,
        ),
      ...(row.next_at === null
        ? [
            db
              .prepare(CURRENT_START_SQL)
              .bind(...key, confirmation.at, ...confirmedSource, row.current_at),
          ]
        : []),
      low,
    ];
  }

  function build(late: ReadonlyMap<string, LateReading>) {
    const statements: D1PreparedStatement[] = [...before];
    const groupIndex: { group: Offer[]; start: number; snapshot: number; end: number }[] = [];
    if (!publicReader) {
      const point = db.prepare(PRIVATE_POINT_SQL);
      const upsert = db.prepare(UNSELLABLE_CURRENT_SQL);
      for (const { group, observedAt, bindings } of prepared) {
        const start = statements.length;
        statements.push(point.bind(...bindings([]).slice(0, 15)));
        if (!adapter.apiSellable)
          statements.push(
            upsert.bind(
              JSON.stringify(group.map((offer) => offer.productId)),
              adapter.store,
              input.region,
              observedAt,
              sourceRef,
            ),
          );
        groupIndex.push({ group, start, snapshot: start, end: statements.length });
      }
    } else if (prepared.length > 0) {
      const insert = db.prepare(SNAPSHOT_SQL);
      const saleEnd = db.prepare(SALE_END_SQL);
      const upsert = db.prepare(CURRENT_SQL);
      for (const { group, observedAt, bindings } of prepared) {
        const start = statements.length;
        const handled = group
          .map((offer) => late.get(offer.productId))
          .filter((reading) => reading !== undefined);
        for (const reading of handled) statements.push(...lateStatements(reading, observedAt));
        const snapshot = statements.length;
        statements.push(insert.bind(...bindings(handled.map((reading) => reading.row.product_id))));
        const stored = [adapter.store, input.region, observedAt, sourceRef];
        const dated = group.filter(
          (offer) =>
            offer.status === "priced" &&
            offer.finalMinor < offer.initialMinor &&
            offer.saleEndsAt !== undefined,
        );
        if (dated.length > 0)
          statements.push(
            saleEnd.bind(JSON.stringify(dated.map((offer) => offer.productId)), ...stored),
          );
        statements.push(
          upsert.bind(JSON.stringify(group.map((offer) => offer.productId)), ...stored),
        );
        groupIndex.push({ group, start, snapshot, end: statements.length });
      }
    }
    if (recordCheck)
      statements.push(
        db
          .prepare(checkSuccessSql(hasRejections, matchSignals))
          .bind(
            adapter.store,
            input.region,
            input.checkKey,
            input.fetchedAt,
            input.bodyHash,
            JSON.stringify(confirmedIds),
            input.readAt === undefined ? null : JSON.stringify(input.readAt),
            lastReadAt,
            JSON.stringify(input.unconfirmedIds),
            matchSignals ? JSON.stringify(input.confirmedSignalKeys) : null,
            groups.length > 0 ? sourceRef : null,
            ...reader,
          ),
      );
    const checkIndex = recordCheck ? statements.length - 1 : -1;
    statements.push(...after);
    const alertIndex = groups.length > 0 && publicReader ? statements.length : -1;
    if (alertIndex !== -1)
      statements.push(
        priceDropAt(db, adapter.store, input.region, [
          ...new Set(prepared.map(({ observedAt }) => observedAt)),
        ]),
      );
    const offset = gated ? 1 : 0;
    if (gated) statements.unshift(db.prepare(GATE_OPEN_SQL).bind(adapter.store));
    const shift = (index: number) => (index === -1 ? -1 : index + offset);
    return {
      statements,
      checkIndex: shift(checkIndex),
      alertIndex: shift(alertIndex),
      groupIndex: groupIndex.map(({ group, start, snapshot, end }) => ({
        group,
        start: start + offset,
        snapshot: snapshot + offset,
        end: end + offset,
      })),
    };
  }

  async function classify() {
    const late = new Map<string, LateReading>();
    const privateCurrent: string[] = [];
    const statement = db.prepare(LATE_SQL);
    const results = await db.batch<LateRow>(
      prepared.map(({ bindings }) => statement.bind(...bindings([]))),
    );
    for (const [index, { results: rows }] of results.entries())
      for (const row of rows)
        if (row.private_current) privateCurrent.push(row.product_id);
        else late.set(row.product_id, lateReading(row, prepared[index].observedAt));
    return { late, privateCurrent };
  }

  let late = new Map<string, LateReading>();
  let built = build(late);
  if (built.statements.length === 0)
    return { changes: 0, priceRowsWritten: 0, checkRowsWritten: 0, changedProductIds: [] };
  let results: D1Result<{ product_id: string; confirmed: string }>[];
  for (let attempt = 1; ; attempt += 1) {
    try {
      results = await db.batch(built.statements);
      break;
    } catch (error) {
      if (
        gated &&
        !(await db
          .prepare("SELECT 1 FROM store_canary WHERE store = ? AND enabled_at IS NOT NULL")
          .bind(adapter.store)
          .first())
      ) {
        throw new CanaryGateClosed(adapter.store);
      }
      if (attempt === LATE_ATTEMPTS || groups.length === 0 || !publicReader) throw error;
      const found = await classify();
      if (found.privateCurrent.length > 0) {
        // What a private reader stored before 0052: made private first, then the reading is retried.
        await db.batch(
          found.privateCurrent.flatMap((productId) =>
            [
              PUBLIC_CURRENT_SQL,
              PRIVATE_CURRENT_SQL,
              PRIVATE_SNAPSHOTS_SQL,
              DROP_PRIVATE_SNAPSHOTS_SQL,
            ].map((sql) => db.prepare(sql).bind(adapter.store, input.region, productId)),
          ),
        );
        continue;
      }
      if (found.late.size === 0 && late.size === 0) throw error;
      late = found.late;
      built = build(late);
    }
  }
  const check = built.checkIndex === -1 ? undefined : results[built.checkIndex];
  const result: ApplyResult = {
    changes: 0,
    priceRowsWritten: 0,
    checkRowsWritten: check?.meta.rows_written ?? 0,
    changedProductIds: [],
  };
  for (const { group, start, snapshot, end } of built.groupIndex) {
    for (const { meta } of results.slice(start, end))
      result.priceRowsWritten += meta.rows_written ?? 0;
    const changed = new Set(results[snapshot].results.map((row) => row.product_id));
    for (const offer of group) {
      const reading = late.get(offer.productId);
      const transitions =
        reading === undefined
          ? Number(changed.has(offer.productId))
          : { skip: 0, point: 0, earlier: 0, between: 1, contrary: 2 }[reading.kind];
      result.changes += transitions;
      if (transitions > 0) result.changedProductIds.push(offer.productId);
    }
  }
  if (built.alertIndex !== -1 && results[built.alertIndex].results.length > 0)
    await notifyPriceDrop(env);
  const committed = matchSignals ? parseConfirmed(check?.results[0]?.confirmed) : null;
  const archivedIds =
    committed === null ? confirmedIds : confirmedIds.filter((id) => committed[id] === readAt(id));
  if (result.checkRowsWritten > 0 && archivedIds.length > 0 && input.rawResponses.length > 0) {
    try {
      await archiveConfirmation(
        env.DATA,
        {
          store: adapter.store,
          region: input.region,
          checkKey: input.checkKey,
          fetchedAt: input.fetchedAt,
          readAt: input.readAt,
          productIds: archivedIds,
          sourceRoute: adapter.route,
          fetchStep: input.observationFetchStep ?? adapter.fetchStep,
          apiSellable: adapter.apiSellable,
          sourceRef,
          notModifiedReads: input.notModifiedReads ?? 0,
        },
        groups.length === 0 ? ensureSource : undefined,
        input.conditionalArchive === true && groups.length > 0,
      );
    } catch {
      console.warn({
        event: "price_heartbeat_archive_failed",
        store: adapter.store,
        region: input.region,
      });
    }
  }
  return result;
}

export async function refreshBucket(
  env: WorkerEnv,
  adapter: BatchAdapter,
  message: PriceRefreshMessage,
  fetcher: Fetcher,
  now: () => number,
  options: { requireOpenGate?: boolean; recordDay?: RecordRefreshDay } = {},
): Promise<RefreshOutcome> {
  const db = env.DB;
  const opening = adapter.store === "steam" && message.bucket === STEAM_OPENING_BUCKET;
  if (opening && !isSteamOpeningRefresh(message))
    throw new Error("Invalid Steam sale opening refresh");
  const region = adapter.regions.find((candidate) => candidate.code === message.region);
  if (region === undefined) {
    throw new Error(`Unknown region ${message.region} for ${adapter.store}`);
  }
  const checkKey = bucketCheckKey(message.bucket);
  const outcome: RefreshOutcome = {
    result: "unchanged",
    storeCalls: 0,
    productsChecked: 0,
    changes: 0,
    rejected: 0,
    priceRowsWritten: 0,
  };
  const health = await getStoreHealth(db, adapter.store);
  if (isBackingOff(health, now())) {
    return { ...outcome, result: "skipped_backoff" };
  }

  const chunks = chunk(message.productIds, adapter.maxBatch);
  const fetched: { url: string; body: string }[] = [];
  let budget = MAX_BUCKET_BYTES;
  const fetchedAts: number[] = [];
  let notModifiedReads = 0;
  try {
    for (const productIds of chunks) {
      const url = adapter.batchUrl(productIds, region);
      outcome.storeCalls += 1;
      const limit = Math.min(MAX_BATCH_READ_BYTES, budget);
      const read = isKeyedSteamWebApi(url)
        ? { body: await fetchStoreBody(fetcher, url, limit), fetchedAt: now() }
        : await readConditionalGet(
            env.DATA,
            adapter.store,
            region.code,
            url,
            new Headers(),
            (conditional) => fetchStoreResponse(() => fetcher(url, conditional)),
            (response) => readStoreJson(response, limit, url),
            now,
            () => (notModifiedReads += 1),
          );
      // UTF-16 length never exceeds the UTF-8 bytes read, and it is what the isolate holds.
      budget -= read.body.length;
      fetched.push({ url, body: read.body });
      fetchedAts.push(read.fetchedAt);
    }
  } catch (error) {
    if (!(error instanceof FetchFailure)) {
      throw error;
    }
    const at = now();
    await recordFailure(
      env,
      adapter.store,
      region.code,
      checkKey,
      { ...outcome, notModifiedReads },
      error.signal,
      at,
      error.blocked,
      options.recordDay,
    );
    if (error.blocked) {
      await recordBlock(db, adapter.store, error.signal, at);
      return { ...outcome, result: "blocked" };
    }
    throw error;
  }
  const fetchedAt = fetchedAts.at(-1) ?? now();
  const bodyHash = await sha256Hex(JSON.stringify(fetched));
  outcome.productsChecked = message.productIds.length;

  const previousHash = await db
    .prepare("SELECT body_hash FROM price_check WHERE store = ? AND region = ? AND check_key = ?")
    .bind(adapter.store, region.code, checkKey)
    .first<string | null>("body_hash");
  const unchangedBody = previousHash === bodyHash;

  const offers: Offer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  try {
    fetched.forEach((entry, index) => {
      const parsed = adapter.parseBatch(entry.body, chunks[index], region);
      offers.push(...parsed.offers);
      rejected.push(...parsed.rejected);
    });
  } catch {
    rejected.push({ productId: "*", reason: "unparseable_body" });
  }
  outcome.rejected = rejected.length;
  const validOpeningPrice = opening && offers.some((offer) => offer.status === "priced");
  if (!validOpeningPrice && offers.length < MIN_PARSE_RATE * message.productIds.length) {
    const signal = `parse_rate_${offers.length}_of_${message.productIds.length}`;
    await recordFailure(
      env,
      adapter.store,
      region.code,
      checkKey,
      { ...outcome, notModifiedReads },
      signal,
      fetchedAt,
      true,
      options.recordDay,
    );
    await recordBlock(db, adapter.store, signal, fetchedAt);
    return { ...outcome, result: "blocked" };
  }
  if (validOpeningPrice && rejected.length > 0) {
    console.warn({
      event: "steam_sale_opening_partial",
      region: region.code,
      rejected: countRejections(rejected),
    });
  }
  if (rejected.length > 0) {
    console.warn({
      event: "price_rejected",
      store: adapter.store,
      region: region.code,
      checkKey,
      rejected: countRejections(rejected),
      count: rejected.length,
    });
  }

  const readAt = Object.fromEntries(
    chunks.flatMap((productIds, index) => productIds.map((id) => [id, fetchedAts[index]])),
  );
  const applied = await applyOffers(env, adapter, {
    region: region.code,
    checkKey,
    offers,
    unconfirmedIds: rejected.map((entry) => entry.productId).filter((id) => id !== "*"),
    rawResponses: fetched,
    notModifiedReads,
    bodyHash,
    requireOpenGate: options.requireOpenGate,
    fetchedAt: fetchedAts[0] ?? fetchedAt,
    ...(fetched.length > 1 && { readAt }),
  });
  outcome.changes = applied.changes;
  outcome.priceRowsWritten = applied.priceRowsWritten;
  outcome.result = applied.changes > 0 ? "written" : "unchanged";

  const recordDay = options.recordDay ?? addRefreshDay.bind(null, db);
  await recordDay(utcDay(fetchedAt), adapter.store, region.code, {
    storeCalls: outcome.storeCalls,
    productsChecked: outcome.productsChecked,
    unchangedBodies: unchangedBody ? 1 : 0,
    changes: outcome.changes,
    rejected: outcome.rejected,
    failures: 0,
    priceRowsWritten: outcome.priceRowsWritten,
    checkRowsWritten: applied.checkRowsWritten,
    bookkeepingBatches: 1,
    notModifiedReads,
  });
  if (!opening || rejected.length === 0) await recordRecovery(db, health, fetchedAt);
  return outcome;
}

export async function recordFailure(
  env: WorkerEnv,
  store: string,
  region: string,
  checkKey: string | null,
  outcome: Pick<DayCounters, "storeCalls" | "rejected" | "notModifiedReads">,
  signal: string,
  at: number,
  blocked = false,
  recordDay: RecordRefreshDay = addRefreshDay.bind(null, env.DB),
): Promise<void> {
  const check =
    checkKey === null
      ? null
      : await env.DB.prepare(CHECK_FAILURE_SQL).bind(store, region, checkKey, at, signal).run();
  await recordDay(utcDay(at), store, region, {
    checkRowsWritten: check?.meta.rows_written ?? 0,
    storeCalls: outcome.storeCalls,
    productsChecked: 0,
    unchangedBodies: 0,
    changes: 0,
    rejected: outcome.rejected,
    failures: 1,
    priceRowsWritten: 0,
    bookkeepingBatches: 1,
    notModifiedReads: outcome.notModifiedReads,
  });
  if (!blocked) console.warn({ event: "price_refresh_failed", store, region, checkKey, signal });
}
