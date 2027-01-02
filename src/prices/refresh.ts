import { notifyPriceDrop, priceDropAt } from "../alerts/outbox";
import type { WorkerEnv } from "../env";
import { archiveConfirmation, checkArchiveCoverage } from "./archive";
import { challengeSignal, isBlockStatus, isLoginUrl } from "./block-signals";
import { readConditionalGet, type Validators } from "./conditional";
import { bucketCheckKey, DAY_MS, sha256Hex, STALE_AFTER_MS, stateKey, utcDay } from "./engine";
import {
  newerUsEshopPriceSql,
  retainOlderUsEshopConfirmations,
  retainUsEshopConfirmations,
} from "./eshop-confirmations";
import { getStoreHealth, isBackingOff, recordBlock, recordRecovery } from "./health";
import { isSteamOpeningRefresh, productCheckKeys, STEAM_OPENING_BUCKET } from "./heat";
import { countRejections, reportPriceRejections } from "./log-reasons";
import { PERIOD_LOOKBACK } from "./low-replay";
import { isValidPricedOffer, validStoredAmountsSql } from "./money";
import {
  FetchFailure,
  MissingRelayBody,
  type BatchAdapter,
  type FetchStep,
  type Offer,
  type PriceRefreshMessage,
  type Rejected,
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
    await response.body?.cancel().catch(() => undefined);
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
      await reader.cancel().catch(() => undefined);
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

/** A local decision to postpone the request must not trigger store back-off. */
export class ReadDeferred extends Error {}

export async function fetchStoreResponse(get: () => Promise<Response>): Promise<Response> {
  try {
    return await get();
  } catch (error) {
    if (error instanceof MissingRelayBody || error instanceof ReadDeferred) {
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

export async function readStoreText(
  response: Response,
  limit: number,
  url: string,
): Promise<string> {
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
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
  return body;
}

export async function readStoreJson(
  response: Response,
  limit: number,
  url: string,
): Promise<string> {
  const body = await readStoreText(response, limit, url);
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

// SQLite quotes the invalid path in its error, identifying this guard without a racy second read.
const GATE_OPEN_SQL = `SELECT json_extract('{}', 'canary_gate_closed:' || c.store) FROM (SELECT ?1 AS store) AS c
  WHERE NOT EXISTS (SELECT 1 FROM store_canary WHERE store = c.store AND enabled_at IS NOT NULL)`;

// Whether a check's row describes its last success: code from before 0052 (or a rollback to it) reads on without it.
const TRACED = "source_read_at = last_success_at";
// A read can take several store calls, and its first answer names it. Whether the check already holds the read that
// began at `at`: it is one of its last three. An older response of the check that is not among them is new, and takes
// its own place (olderReadSql).
const heldRead = (at: string) => `((last_success_at = ${at} OR (${TRACED}
  AND ${at} IN (previous_success_at, previous_read ->> 'previousSuccessAt'))) IS TRUE)`;

// One group of offers that one store call returned at ?4, in the read of check ?9 that began at ?14. ?15, when set,
// lists product IDs handled as late readings.
const incomingSql = (
  newerPricesSql?: string,
) => `${newerPricesSql ? `newer_prices AS MATERIALIZED (${newerPricesSql}),` : ""}
incoming AS (
  SELECT value->>'productId' AS product_id, value->>'status' AS status, value->>'currency' AS currency,
    value->>'initialMinor' AS initial_minor, value->>'finalMinor' AS final_minor,
    value->>'discountPercent' AS discount_percent, CAST(value->>'saleEndsAt' AS INTEGER) AS sale_end,
    value->>'stateKey' AS base_key, value->>'keepSaleEnd' AS keep_sale_end,
    value->>'memberProgram' AS member_program, value->>'memberMinor' AS member_minor,
    value->>'memberEnds' AS member_ends, value->>'keepMember' AS keep_member,
    COALESCE(value->'otherCheckKeys', ?11) AS other_check_keys
  FROM json_each(CASE WHEN EXISTS (
    SELECT 1 FROM price_check WHERE store = ?2 AND region = ?3 AND check_key = ?9 AND ${heldRead("?14")}
  ) THEN '[]' ELSE ?1 END)
  WHERE (?15 IS NULL OR value->>'productId' NOT IN (SELECT value FROM json_each(?15)))
    ${newerPricesSql ? "AND value->>'productId' NOT IN (SELECT id FROM newer_prices)" : ""}
)`;

// An answer of a private reader older than the one its check already confirmed for the product writes nothing.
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

// The checks that answered at or after `at` and can order a reading: its own check, the ones it names, and with `scan`
// every non-bucket one. They are read by key range, so the store's other bucket checks cost nothing.
const CAN_ORDER = "api_sellable IS NOT 0 AND source_route IS NOT 'affiliate_feed'";
const orderingChecks = (
  columns: string,
  [at, own, named, scan]: readonly [at: string, own: string, named: string, scan: string],
  [store, region]: readonly [store: string, region: string],
) => {
  const rows = (keys: string) => `SELECT ${columns} FROM price_check
  WHERE store = ${store} AND region = ${region} AND ${keys}
    AND last_success_at IS NOT NULL AND checked_at >= ${at} AND ${CAN_ORDER}`;
  const namedOrOwn = `(SELECT ${own} UNION SELECT value FROM json_each(${named}))`;
  return [
    rows(`check_key IN ${namedOrOwn}`),
    rows(`${scan} AND check_key < 'bucket:' AND check_key NOT IN ${namedOrOwn}`),
    rows(`${scan} AND check_key >= 'bucket;' AND check_key NOT IN ${namedOrOwn}`),
  ].join("\n  UNION ALL ");
};

// `confirmed` holds each product's last confirmation and previous_read the one before it, in the order the store gave
// them. A product confirmed at or after traced_since is in one of them. From complete_since on, they miss none of its
// confirmations. The sources and previous_read are unknown (NULL) unless written by the read that set last_success_at,
// and then any confirmation up to the last one can be missing.
const known = (column: string) => `CASE WHEN ${TRACED} THEN ${column} END AS ${column}`;
const since = (field: "tracedSince" | "completeSince") => `CASE WHEN ${TRACED}
  THEN COALESCE(previous_read ->> '${field}', 0)
  ELSE MAX(COALESCE(last_success_at, 0), COALESCE((SELECT MAX(value) FROM json_each(confirmed)), 0)) END`;
// Materialize the two small answer lists once per check. Source lookups for each
// product would otherwise reparse the entire previous_read confirmation map.
const LATER_CHECKS = `later_checks AS MATERIALIZED (
  ${orderingChecks(
    `check_key, confirmed, last_success_at, ${["previous_read", "source_ref", "source_route", "fetch_step", "api_sellable"].map(known).join(", ")},
    CASE WHEN ${TRACED} THEN previous_read -> 'lastTimes' END AS last_times,
    CASE WHEN ${TRACED} THEN previous_read -> 'times' END AS prior_times,
    ${TRACED} AS traced, ${since("tracedSince")} AS traced_since, ${since("completeSince")} AS complete_since`,
    ["?4", "?9", "?11", "?16"],
    ["?2", "?3"],
  )}
)`;

const otherReader = (
  offer: string,
) => `(later.check_key IN (SELECT value FROM json_each(${offer}.other_check_keys))
    OR (?16 AND later.check_key != ?9 AND later.check_key NOT LIKE 'bucket:%'))`;
// Another reader, or a newer read of this check.
const laterReader = (offer: string) => `(later.check_key = ?9 OR ${otherReader(offer)})`;

const confirmedAt = (map: string, offer: string) =>
  `json_extract(${map}, '$."' || ${offer}.product_id || '"')`;
const previousAt = (offer: string) =>
  confirmedAt("json_extract(later.previous_read, '$.confirmed')", offer);
// A later check confirmed the product at or after ?4, in its last read or as its trace keeps it.
const confirmedSince = (offer: string) =>
  `(${confirmedAt("later.confirmed", offer)} >= ?4 OR ${previousAt(offer)} >= ?4)`;
// A later check may have confirmed the price recorded before ?4 in a read its trace no longer holds.
const UNTRACED = "later.traced_since > ?4";
// The recorded source of the later check's answer at `at`: from its last read or the one before, else NULL. A read
// keeps the time of each of its answers. When both reads answered at `at`, the answer has no known source.
const answeredAt = (at: string, times: string) =>
  `${at} IN (SELECT value FROM json_each(later.${times}))`;
const readSource = (at: string) =>
  [
    ["sourceRef", "source_ref"],
    ["route", "source_route"],
    ["fetchStep", "fetch_step"],
    ["apiSellable", "api_sellable"],
  ]
    .map(
      ([
        field,
        column,
      ]) => `CASE WHEN ${answeredAt(at, "last_times")} AND ${answeredAt(at, "prior_times")} THEN NULL
        WHEN ${answeredAt(at, "last_times")} THEN later.${column}
        WHEN ${answeredAt(at, "prior_times")} THEN later.previous_read ->> '${field}' END AS ${column}`,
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
        AND (read_at > ?10 OR (last_listed_at = ?10 AND signal_key GLOB 'exact:*') OR (
          ?12 IS NOT NULL AND signal_key GLOB 'uuid:*' AND signal_key NOT GLOB ('uuid:' || ?12 || '|*')
        ))
    ))`;

// A reading is late when the stored price changed after it or at its instant from another source, or a later check
// confirmed the product at or after its instant or may have. A late change aborts the batch (json() of a non-JSON
// value raises) so applyOffers can record it in time order or as a point; a late reading that matches the
// price in effect writes nothing. A second reading of one instant from the same source is the first one again.
const snapshotSql = (
  exactListing: boolean,
  newerPricesSql?: string,
) => `WITH ${incomingSql(newerPricesSql)}, ${LATER_CHECKS}, eligible AS (
  SELECT i.*, ${PRIOR_STATE}, c.changed_at > ?4 AS late_order, c.changed_at = ?4 AS same_instant,
    NOT (${isPublic("c")}) AS private_current
  FROM incoming i LEFT JOIN price_current c ON c.store = ?2 AND c.region = ?3 AND c.product_id = i.product_id
  WHERE c.changed_at IS NULL OR c.changed_at != ?4 OR c.source_ref IS NOT ?8
), ${resolvedState("late_order, same_instant, private_current")}, changed AS (
  SELECT *, CASE WHEN late_order OR same_instant OR private_current THEN 1 WHEN previous_key IS state_key THEN 0
    ELSE EXISTS (
      SELECT 1 FROM later_checks AS later WHERE ${laterReader("i")}
        AND (${confirmedSince("i")} OR (i.previous_key IS NOT NULL AND ${UNTRACED}))
    ) END AS late
  FROM keyed i
  WHERE (late_order OR private_current OR previous_key IS NOT state_key) AND ${PAGE_GUARD}
    ${
      exactListing
        ? `AND EXISTS (
      SELECT 1 FROM listing_signal WHERE store = ?2 AND region = ?3 AND product_id = i.product_id
        AND last_listed_at = ?4 AND read_at - read_offset = ?4 AND signal_since <= ?4 AND signal_key = 'exact:' || i.state_key
    )`
        : ""
    }
)
INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
  final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref,
  member_program, member_price_minor, member_price_ends_at)
SELECT ?2, product_id, ?3, ?4, status, currency, initial_minor, final_minor, discount_percent, sale_ends_at,
  CASE WHEN late THEN json('late_price_reading') ELSE state_key END, ?5, ?6, ?7, ?8, member_program,
  member_price_minor, member_price_ends_at
FROM changed
RETURNING product_id`;

// A private or affiliate-feed reading, bound like snapshotSql up to ?15: kept as a point of its reader ?9
// when it differs from that reader's private point in effect at ?4. Points are keyed by reader, so a public
// snapshot of the same instant never collides with it. It never touches price_current, lows, alerts or
// public history, and a replay or an unchanged private price writes nothing.
const PRIVATE_POINT_SQL = `WITH ${incomingSql()}, ${OWN_CHECK}, eligible AS (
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

// A check also lists a reading it kept as a point. That reader read the point's price, not the recorded one.
const ownPoint = (
  at: string,
) => `EXISTS (SELECT 1 FROM price_point p WHERE p.store = ?2 AND p.region = ?3
        AND p.product_id = i.product_id AND p.observed_at = ${at} AND p.check_key = later.check_key
        AND p.state_key IS NOT i.previous_key)`;
// Each later check's first confirmation of the recorded price of the offer `i` after ?4: the one before its last when
// that is after ?4, else its last, and NULL when neither confirmed that price. It is complete when no earlier
// confirmation can be missing.
const FIRSTS = `(
  SELECT at, ${readSource("at")},
    COALESCE(later.traced AND CASE WHEN pa > ?4 THEN later.complete_since ELSE later.traced_since END <= ?4, 0) AS complete
  FROM (SELECT later.*, CASE WHEN pa > ?4 AND NOT ${ownPoint("pa")} THEN pa
      WHEN la > ?4 AND NOT ${ownPoint("la")} THEN la END AS at
    FROM (SELECT later.*, ${confirmedAt("later.confirmed", "i")} AS la, ${previousAt("i")} AS pa
      FROM later_checks AS later WHERE ${laterReader("i")}) AS later
    WHERE la > ?4 OR pa > ?4) AS later
)`;

// The late readings of one group that snapshotSql cannot place, bound like it: each offer against the snapshot in
// effect at ?4, the next snapshot after it, the earliest later confirmation before that, whether another reader
// confirmed the product at ?4 itself, and whether this check's reading of ?4 is already stored. An offer that matches
// the current price needs no decision.
const lateSql = (
  newerPricesSql?: string,
) => `WITH ${incomingSql(newerPricesSql)}, ${LATER_CHECKS}, eligible AS (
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
    FROM ${FIRSTS} AS f WHERE f.complete AND f.at IS NOT NULL
      AND (i.next_at IS NULL OR f.at < i.next_at) ORDER BY f.at LIMIT 1) AS confirmation,
  (SELECT json_group_array(json_object('checkKey', check_key, 'sourceRef', source_ref, 'route', source_route,
      'fetchStep', fetch_step, 'apiSellable', api_sellable))
    FROM (SELECT later.check_key, ${readSource("?4")}
      FROM later_checks AS later WHERE ${otherReader("i")}
        AND (${confirmedAt("later.confirmed", "i")} = ?4 OR ${previousAt("i")} = ?4))) AS same_instant,
  -- A newer run can start while its predecessor still has store calls outstanding.
  -- Keep superseded first answers of that run out of the confirmed history and low.
  CASE WHEN ?4 = ?14 AND ?9 GLOB 'bucket:*' THEN EXISTS (
    SELECT 1 FROM later_checks AS later WHERE later.check_key = ?9
    AND later.last_success_at < ?14 AND ${confirmedAt("later.confirmed", "i")} > ?4) ELSE 0 END
    OR EXISTS (SELECT 1 FROM ${FIRSTS} AS f WHERE NOT f.complete)
    OR (i.prior_at IS NOT NULL AND EXISTS (
      SELECT 1 FROM later_checks AS later WHERE ${laterReader("i")} AND ${UNTRACED})) AS unordered,
  EXISTS (SELECT 1 FROM price_point p WHERE p.store = ?2 AND p.product_id = i.product_id AND p.region = ?3
      AND p.observed_at = ?4 AND p.check_key = ?9)
    OR EXISTS (SELECT 1 FROM game_price_snapshot g WHERE g.store = ?2 AND g.product_id = i.product_id
      AND g.region = ?3 AND g.observed_at = ?4 AND g.source_ref = ?8) AS stored
FROM keyed i
WHERE (i.late_order OR i.private_current OR i.previous_key IS NOT i.state_key OR i.current_key IS NOT i.state_key)
  AND ${PAGE_GUARD} AND (i.late_order OR i.private_current OR i.current_at = ?4 OR EXISTS (
  SELECT 1 FROM later_checks AS later WHERE ${laterReader("i")}
    AND (${confirmedSince("i")} OR (i.prior_at IS NOT NULL AND ${UNTRACED}))
))`;

const NEW_PRICED = "excluded.status = 'priced'";
const LOW_RESET =
  "(price_current.low_currency IS NULL OR price_current.low_currency != excluded.currency)";
const SAME_FINAL_BEFORE = `(price_current.status = 'priced' AND price_current.currency = excluded.currency
  AND price_current.final_minor = excluded.final_minor AND ${validStoredAmountsSql("price_current")})`;
const VALID_CACHED_LOW = `EXISTS (
  SELECT 1 FROM game_price_snapshot low
  WHERE low.store = price_current.store AND low.product_id = price_current.product_id
    AND low.region = price_current.region AND low.observed_at = price_current.low_since
    AND low.status = 'priced' AND low.currency = price_current.low_currency
    AND low.final_minor = price_current.low_minor AND ${validStoredAmountsSql("low")}
)`;

// Only repair a same-currency cache whose backing observation fails validation.
const repairedLowJoin = (
  currency: string,
  at: string,
  eligible: string,
) => `LEFT JOIN game_price_snapshot repaired
  ON repaired.store = price_current.store AND repaired.product_id = price_current.product_id
  AND repaired.region = price_current.region AND repaired.observed_at = CASE
    WHEN ${eligible} AND NOT ${VALID_CACHED_LOW}
      -- Keep the original pointer while its source can still be restored.
      AND NOT EXISTS (
        SELECT 1 FROM price_history_gap g
        WHERE g.store = price_current.store AND g.product_id = price_current.product_id
          AND g.region = price_current.region AND g.observed_at = price_current.low_since
          AND g.currency = price_current.low_currency AND g.final_minor = price_current.low_minor
          AND ${validStoredAmountsSql("g")}
      ) THEN (
      WITH recent AS MATERIALIZED (
        SELECT h.observed_at, h.currency, h.final_minor,
          (h.status = 'priced' AND ${validStoredAmountsSql("h")}) AS valid
        FROM game_price_snapshot h
        WHERE h.store = price_current.store AND h.product_id = price_current.product_id
          AND h.region = price_current.region AND h.observed_at <= ${at}
        ORDER BY h.observed_at DESC LIMIT ${PERIOD_LOOKBACK}
      ), bounds AS (
        SELECT MIN(observed_at) AS first_at,
          MAX(CASE WHEN valid AND currency != ${currency} THEN observed_at END) AS reset_at
        FROM recent
      ), winner AS (
        SELECT observed_at, final_minor, reset_at FROM recent CROSS JOIN bounds
        WHERE valid AND currency = ${currency} AND (observed_at > reset_at OR
          (reset_at IS NULL AND first_at = price_current.first_seen_at))
        ORDER BY final_minor, observed_at DESC LIMIT 1
      )
      SELECT CASE WHEN winner.observed_at < price_current.low_replay_from OR (
        -- Do not cache a winner that a restored price or reset could disprove.
        SELECT count(*) > ${PERIOD_LOOKBACK} OR max(${validStoredAmountsSql("g")} AND CASE
          WHEN g.currency = ${currency} THEN g.final_minor <= winner.final_minor
          ELSE g.observed_at > winner.observed_at END)
        FROM (
          SELECT * FROM price_history_gap
          WHERE store = price_current.store AND product_id = price_current.product_id
            AND region = price_current.region AND observed_at > coalesce(winner.reset_at, -1) AND observed_at <= ${at}
          LIMIT ${PERIOD_LOOKBACK + 1}
        ) g
      ) THEN NULL ELSE winner.observed_at END FROM winner
    )
  END`;

const NEW_LOW = `${NEW_PRICED} AND (${LOW_RESET} OR excluded.final_minor < price_current.low_minor)`;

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
  low_currency = CASE WHEN ${NEW_LOW} THEN excluded.currency ELSE price_current.low_currency END,
  (low_minor, low_since) = (
    SELECT
      COALESCE(repaired.final_minor, CASE WHEN ${NEW_LOW} THEN excluded.final_minor ELSE price_current.low_minor END),
      COALESCE(repaired.observed_at, CASE WHEN ${NEW_LOW}
        OR (${NEW_PRICED} AND excluded.final_minor = price_current.low_minor AND NOT ${SAME_FINAL_BEFORE})
        THEN excluded.changed_at ELSE price_current.low_since END)
    FROM (SELECT 1)
    ${repairedLowJoin("excluded.currency", "excluded.changed_at", `${NEW_PRICED} AND NOT ${LOW_RESET}`)}
  )
WHERE price_current.state_key != excluded.state_key AND price_current.changed_at < excluded.changed_at${replaces}`;
const CURRENT_SQL = currentSql("game_price_snapshot", "");
// A price we may not resell is current only while the product has no public price: internal keys get its amount and
// other keys its store link. The first public reading removes it (PRIVATE_CURRENT_SQL), and its points stay.
const UNSELLABLE_CURRENT_SQL = currentSql("price_point", " AND price_current.api_sellable = 0");

// SQLite rewrites the entry of every index with a column in SET, even when the value is equal. For a change that leaves
// the price as it was, this sets no indexed column but changed_at, and CURRENT_SQL then finds the row already current.
// changes() counts what snapshotSql just stored in the same batch, so a group without changes looks nothing up.
const SALE_END_SQL = `UPDATE price_current SET (changed_at, initial_minor, sale_ends_at, state_key, source_route,
  fetch_step, source_ref, member_program, member_price_minor, member_price_ends_at, low_minor, low_since) = (
    SELECT s.observed_at, s.initial_minor, s.sale_ends_at, s.state_key, s.source_route, s.fetch_step, s.source_ref,
      s.member_program, s.member_price_minor, s.member_price_ends_at,
      COALESCE(repaired.final_minor, price_current.low_minor),
      COALESCE(repaired.observed_at, price_current.low_since)
    FROM game_price_snapshot s
    ${repairedLowJoin("s.currency", "s.observed_at", "1")}
    WHERE s.store = ?2 AND s.product_id = price_current.product_id AND s.region = ?3 AND s.observed_at = ?4)
WHERE store = ?2 AND region = ?3
  AND product_id IN (SELECT value FROM json_each(CASE WHEN changes() > 0 THEN ?1 ELSE '[]' END))
  AND status = 'priced' AND changed_at < ?4 AND ${validStoredAmountsSql("price_current")} AND EXISTS (
    SELECT 1 FROM game_price_snapshot s
    WHERE s.store = ?2 AND s.product_id = price_current.product_id AND s.region = ?3 AND s.observed_at = ?4
      AND s.source_ref = ?5 AND s.state_key != price_current.state_key
      AND s.status = 'priced' AND s.currency = price_current.currency AND s.final_minor = price_current.final_minor
      AND s.discount_percent = price_current.discount_percent AND s.api_sellable = price_current.api_sellable
      AND s.currency = price_current.low_currency AND s.final_minor >= price_current.low_minor)`;

// The products a read confirmed, each at its own answer: ?14 maps them to it when the read took several store calls,
// else all were answered at ?4.
const freshIds = (matchSignals: boolean, exactListing: boolean) => `
WITH fresh(id, at, place) AS (
  SELECT value, COALESCE(?14 ->> value, CAST(?4 AS INTEGER)), id FROM json_each(?6) AS candidate
  ${
    matchSignals
      ? `WHERE EXISTS (
    SELECT 1 FROM listing_signal AS signal WHERE signal.store = ?1 AND signal.region = ?2
      AND signal.product_id = candidate.value AND signal.read_at - signal.read_offset >= signal.signal_since
      AND (signal.signal_key = (?8 ->> candidate.value)
        ${exactListing ? "OR (signal.signal_key = (?16 ->> candidate.value) AND signal.last_listed_at = ?4 AND signal.read_at - signal.read_offset = ?4)" : ""})
  )`
      : ""
  }
)`;

// What the check confirms after a newer read: that read's products, those it rejected (?7) at their last confirmation,
// and those that an overlapping older read confirmed after this one began.
const CONFIRMED_NEXT = `(
      SELECT id, at, place FROM fresh
      UNION ALL
      SELECT rejected.value, json_extract(price_check.confirmed, '$."' || rejected.value || '"'), 1e9 + rejected.id
      FROM json_each(?7) AS rejected
      WHERE json_extract(price_check.confirmed, '$."' || rejected.value || '"') IS NOT NULL
      UNION ALL
      SELECT key, value, 2e9 + id FROM json_each(CASE WHEN price_check.checked_at > ?4 THEN price_check.confirmed END)
      WHERE value > ?4
    )`;

// Per product, the confirmations the check holds (its last one and the traced one before it) and the one the read
// brings, 0 for none, in time order. A `listed` product keeps its newest in `confirmed` and the next in the trace.
// Any other keeps its newest in the trace. What it then loses is the newest one of the rest.
const newestBelow = (limit: string) =>
  `MAX(${["last", "traced", "answered"].map((at) => `CASE WHEN ${at} < ${limit} THEN ${at} ELSE 0 END`).join(", ")})`;
const ranked = (listed: string) => `(
      SELECT *, CASE WHEN listed THEN second ELSE first END AS traces,
        CASE WHEN listed THEN ${newestBelow("second")} ELSE second END AS loses
      FROM (SELECT *, ${newestBelow("first")} AS second
        FROM (SELECT *, MAX(last, traced, answered) AS first, ${listed} AS listed
          FROM (SELECT key, MIN(place) AS place, MAX(last) AS last, MAX(traced) AS traced, MAX(answered) AS answered
            FROM (
              SELECT key, id AS place, value AS last, 0 AS traced, 0 AS answered FROM json_each(price_check.confirmed)
              UNION ALL
              SELECT key, 1e9 + id, 0, value, 0
              FROM json_each(CASE WHEN ${TRACED} THEN price_check.previous_read -> '$.confirmed' END)
              UNION ALL
              SELECT id, 2e9 + place, 0, 0, at FROM fresh
            ) WHERE key IS NOT NULL GROUP BY key ORDER BY 2)))
    )`;
const traceOf = (kept: string) => `json_object(
      'confirmed', json(json_group_object(key, traces) FILTER (WHERE traces > 0 AND ${kept})),
      'aged', MAX(traces) FILTER (WHERE NOT listed AND NOT ${kept}),
      'dropped', MAX(CASE WHEN ${kept} THEN loses ELSE traces END))`;

// The trace a newer read leaves. A product the check has stopped listing stays in it for a day. Usually each read
// lists the same products in as many store calls, so the two maps differ only in the times of those: comparing them as
// text reads a row per call, and the new trace is the old map. The merge keeps the listed order, so later reads
// compare equal again.
const RETIMED_TRACE = `(WITH RECURSIVE retimed(step, map) AS (
        SELECT 0, price_check.previous_read ->> '$.confirmed'
        UNION ALL
        SELECT step + 1, replace(map, price_check.previous_read ->> ('$.times[' || step || ']'),
          price_check.previous_read ->> ('$.lastTimes[' || step || ']'))
        FROM retimed WHERE step < json_array_length(price_check.previous_read, '$.times')
      ) SELECT map FROM retimed ORDER BY step DESC LIMIT 1)`;
const NEXT_TRACE = `CASE WHEN price_check.checked_at <= ?4
      AND (price_check.previous_read -> '$.confirmed' IS NULL OR price_check.confirmed = ${RETIMED_TRACE})
    THEN json_object('confirmed', json(price_check.confirmed),
      'dropped', (SELECT MAX(value) FROM json_each(price_check.previous_read, '$.times')))
    ELSE (SELECT ${traceOf(`(traces = last OR traces > ?4 - ${DAY_MS})`)}
      FROM ${ranked("answered > 0 OR last > ?4 OR (last > 0 AND key IN (SELECT value FROM json_each(?7)))")}) END`;

const READ_SOURCE = [
  ["sourceRef", "source_ref", "?9"],
  ["route", "source_route", "?10"],
  ["fetchStep", "fetch_step", "?11"],
  ["apiSellable", "api_sellable", "?12"],
];
// What the trace lost: a product's only confirmation in it (aged), or any (dropped).
const TRACE_FIELDS = `'confirmed', json(trace -> 'confirmed'),
    'tracedSince', CAST(MAX(${since("tracedSince")}, COALESCE(trace ->> 'aged', 0) + 1) AS INTEGER),
    'completeSince', CAST(MAX(${since("completeSince")}, COALESCE(trace ->> 'dropped', 0) + 1) AS INTEGER)`;

const US_ESHOP_LISTING = `?1 = 'eshop' AND ?2 = 'us'
  AND (?3 GLOB 'eshop:all:us:*' OR ?3 GLOB 'eshop:deals:us:*')
  AND ?12 = 1 AND ?10 != 'affiliate_feed'`;

// An older response of a check that has read again since aborts the batch, as a late reading does, so that
// applyOffers writes it with olderReadSql instead. ?13 is the read's last answer, and ?15 lists all of them.
const checkSuccessSql = (
  exactListing: boolean,
  matchSignals: boolean,
  twoGameVersioned: boolean,
) => `${freshIds(matchSignals, exactListing)}
INSERT INTO price_check (store, region, check_key, checked_at, last_success_at, body_hash, confirmed,
  confirmed_count, last_error, source_ref, source_route, fetch_step, api_sellable, previous_success_at,
  source_read_at, previous_read${twoGameVersioned ? ", twogame_versioned" : ""})
SELECT ?1, ?2, ?3, ?13, ?4, ?5, json_group_object(id, at), COUNT(*), NULL, ?9, ?10, ?11, ?12, 0, ?4,
  json_object('lastTimes', json(?15))${twoGameVersioned ? ", 1" : ""}
FROM fresh WHERE true
ON CONFLICT (store, region, check_key) DO UPDATE SET
  checked_at = MAX(price_check.checked_at, ?13), last_success_at = ?4, body_hash = ?5,
  omitted_confirmed = CASE
    WHEN ?1 = 'eshop' AND ?2 = 'us' AND ?3 GLOB 'eshop:deals:us:*'
      AND (price_check.omitted_confirmed != '{}' OR price_check.body_hash IS NOT ?5 OR price_check.checked_at > ?4) THEN
      CASE WHEN price_check.api_sellable IS NOT 0 AND price_check.source_route IS NOT 'affiliate_feed' THEN (
        SELECT json_group_object(key, max_at) FROM (
          SELECT prior.key, MAX(CAST(prior.value AS INTEGER)) AS max_at FROM (
            SELECT key, type, value FROM json_each(
              CASE WHEN price_check.omitted_confirmed != '{}' AND json_type(price_check.omitted_confirmed) = 'object'
                THEN price_check.omitted_confirmed ELSE '{}' END
            )
            UNION ALL
            SELECT key, type, value FROM json_each(
              CASE WHEN json_type(price_check.confirmed) = 'object'
                THEN price_check.confirmed ELSE '{}' END
            )
          ) AS prior
          WHERE prior.type IN ('integer', 'real') AND prior.value <= ${Number.MAX_SAFE_INTEGER}
            AND prior.value = CAST(prior.value AS INTEGER)
            AND prior.value >= ?4 - ${STALE_AFTER_MS}
            AND prior.key NOT IN (SELECT id FROM fresh)
          GROUP BY prior.key
        )
      ) ELSE '{}' END
    ELSE price_check.omitted_confirmed END,
  source_ref = ?9, source_route = ?10, fetch_step = ?11, api_sellable = ?12,
  previous_success_at = COALESCE(price_check.last_success_at, 0), source_read_at = ?4,
  previous_read = (WITH next(trace) AS MATERIALIZED (SELECT ${NEXT_TRACE})
    SELECT json_object(${TRACE_FIELDS},
    'olderReads', price_check.previous_read ->> 'olderReads',
    'olderDrained', CASE WHEN ${US_ESHOP_LISTING} THEN 1
      ELSE price_check.previous_read ->> 'olderDrained' END,
    'times', json(CASE WHEN ${TRACED} THEN price_check.previous_read -> '$.lastTimes' END), 'lastTimes', json(?15), ${[
      ...READ_SOURCE,
      ["previousSuccessAt", "previous_success_at"],
    ]
      .map(([field, column]) => `'${field}', CASE WHEN ${TRACED} THEN price_check.${column} END`)
      .join(", ")}) FROM next),
  (confirmed, confirmed_count) = (
    SELECT excluded.confirmed, excluded.confirmed_count WHERE ?7 = '[]' AND price_check.checked_at <= ?4
    UNION ALL
    SELECT json_group_object(id, at), COUNT(*) FILTER (WHERE at > 0)
    FROM (SELECT id, MAX(at) AS at FROM ${CONFIRMED_NEXT} GROUP BY id ORDER BY MIN(place))
    LIMIT 1),
  last_error = CASE WHEN price_check.checked_at > ?13 THEN price_check.last_error ELSE NULL END
WHERE CASE WHEN price_check.last_success_at > ?4 AND ${TRACED} AND NOT ${heldRead("?4")}
  THEN json('late_price_reading') ELSE price_check.last_success_at IS NULL OR price_check.last_success_at < ?4 END
${matchSignals ? "RETURNING confirmed" : ""}`;

// An older response of the check, bound like checkSuccessSql: it takes its place among the reads the check keeps,
// which end up as if the responses had arrived in order. It is the read before the last when newer than that
// one. Otherwise only its confirmations are kept, each unless the product was confirmed twice later. An answer to it can
// still be newer than those of a read that began later. olderReads tells LATER_READS that the kept reads changed. A row
// without a trace has no place to give it. On a page that alone reports its products (`ownPage`), a product it held
// from before this read, which this read neither confirmed nor rejected, is dropped as this read would have dropped it
// in order, unless this read is empty: that may be an outage.
const PREVIOUS = "?4 > previous_success_at";
const DROPPED_BY_LATE_READ = ` AND NOT (last < ?4 AND answered = 0 AND json_array_length(?6) > 0
          AND key NOT IN (SELECT value FROM json_each(?7)))`;
const heldConfirmation = (map: string) =>
  `COALESCE(json_extract(${map}, '$."' || fresh.id || '"'), 0)`;
const olderReadSql = (
  exactListing: boolean,
  matchSignals: boolean,
  ownPage: boolean,
) => `${freshIds(matchSignals, exactListing)}
UPDATE price_check SET
  checked_at = MAX(checked_at, ?13),
  last_error = CASE WHEN checked_at > ?13 THEN last_error ELSE NULL END,
  previous_success_at = CAST(MAX(previous_success_at, ?4) AS INTEGER),
  (confirmed, confirmed_count, previous_read) = (SELECT kept, products,
    json_object(${TRACE_FIELDS},
    'olderReads', COALESCE(previous_read ->> 'olderReads', 0) + 1,
    'olderDrained', CASE
      WHEN ${US_ESHOP_LISTING}
        AND (COALESCE(CAST(previous_read ->> 'olderReads' AS INTEGER), 0) = 0
          OR COALESCE(CAST(previous_read ->> 'olderDrained' AS INTEGER), 0) = 1)
      THEN 1
      ELSE previous_read ->> 'olderDrained' END,
    'times', json(CASE WHEN ${PREVIOUS} THEN ?15 ELSE previous_read -> '$.times' END),
    'lastTimes', json(previous_read -> '$.lastTimes'), ${READ_SOURCE.map(
      ([field, , value]) =>
        `'${field}', CASE WHEN ${PREVIOUS} THEN ${value} ELSE previous_read ->> '${field}' END`,
    ).join(", ")},
    'previousSuccessAt', CAST(CASE WHEN ${PREVIOUS} THEN previous_success_at
      ELSE MAX(previous_read ->> 'previousSuccessAt', ?4) END AS INTEGER))
    FROM (SELECT json_group_object(key, first) FILTER (WHERE listed) AS kept, COUNT(*) FILTER (WHERE listed) AS products,
        ${traceOf("true")} AS trace
      FROM ${ranked(`answered > price_check.last_success_at OR (last > 0${ownPage ? DROPPED_BY_LATE_READ : ""})`)}))
WHERE store = ?1 AND region = ?2 AND check_key = ?3 AND last_success_at > ?4 AND ${TRACED} AND NOT ${heldRead("?4")}
  AND (?4 > COALESCE(previous_read ->> 'previousSuccessAt', previous_success_at) OR EXISTS (
    SELECT 1 FROM fresh
    WHERE at NOT IN (${heldConfirmation("confirmed")}, ${heldConfirmation("previous_read -> '$.confirmed'")})
      AND (at > ${heldConfirmation("previous_read -> '$.confirmed'")} OR at >= ${since("completeSince")})))
${matchSignals ? "RETURNING confirmed, previous_read ->> '$.confirmed' AS traced" : ""}`;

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

function snapshotOffer(offer: Offer, checkKeys?: string[]) {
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
    checkKeys,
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

/**
 * How many entries are sound apart from a zero price the store does not confirm. The parse rate finds
 * a store that no longer answers normally. These entries are no such sign, so it leaves them out.
 */
export function countUnconfirmedZeros(rejected: readonly Rejected[]): number {
  return rejected.filter(
    ({ priceOnly, reason }) => priceOnly || reason === "unconfirmed_free_price",
  ).length;
}

/** How many entries were refused as unconfirmed zeros for operator warnings, including EA multi-zero pages. */
function countZeroWarnings(rejected: readonly Rejected[]): number {
  return rejected.filter(
    ({ priceOnly, unconfirmedZero, reason }) =>
      priceOnly || unconfirmedZero || reason === "unconfirmed_free_price",
  ).length;
}

/**
 * Zeros on most of a page's priced and rejected entries can be a fault in the store's prices.
 * They do not pause it on their own, so this tells the operator; a lone refused zero (count <= 1) is not logged.
 */
export function reportMostlyZeroPage(
  store: string,
  region: string,
  checkKey: string,
  offers: readonly Offer[],
  rejected: readonly Rejected[],
): void {
  const unconfirmed = countZeroWarnings(rejected);
  const count = offers.filter((offer) => offer.status === "priced").length + rejected.length;
  if (count > 1 && unconfirmed > count / 2)
    console.error({ event: "price_page_mostly_zero", store, region, checkKey, unconfirmed, count });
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
  unordered: number;
  stored: number;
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
 * What a late reading changes. `skip`: nothing, it matches the price in effect or is already stored.
 * `point`: it is kept at its own time without a duration. Another reader read the product at the same
 * instant and the recorded price there differs (a conflict, kept with that reader's unchanged
 * confirmations of the instant in `sameInstant`), or the reading cannot be ordered against a newer one:
 * a later check has read too often since, or without a trace, to know its first confirmation after the
 * reading, or that confirmation has no recorded source. `contrary`: it is recorded at its time and the
 * later confirmation is written back from then on. `earlier`: the next change already records it, so
 * that change moves to this reading. `between`: it is recorded between two changes.
 */
type LateReading =
  | { kind: "skip"; row: LateRow }
  | { kind: "point"; row: LateRow; conflict: boolean; sameInstant: readonly SameInstant[] }
  | { kind: "contrary"; row: LateRow; confirmation: Confirmation }
  | { kind: "earlier"; row: LateRow; nextAt: number }
  | { kind: "between"; row: LateRow };

function lateReading(row: LateRow, readAt: number): LateReading {
  if (row.stored || row.previous_key === row.state_key) return { kind: "skip", row };
  // A change recorded at the instant is already exported; only unchanged confirmations need a point.
  const sameInstant =
    row.prior_at === readAt ? [] : (JSON.parse(row.same_instant) as SameInstant[]);
  if (row.prior_at === readAt || sameInstant.length > 0)
    return { kind: "point", row, conflict: true, sameInstant };
  const unordered = { kind: "point", row, conflict: false, sameInstant: [] } as const;
  if (row.unordered) return unordered;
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
  WHERE g.store = ?1 AND g.region = ?2 AND g.product_id = ?3 AND g.observed_at <= ?6 AND ${isPublic("g")}) IS NOT ?7
OR (SELECT MIN(observed_at) FROM game_price_snapshot g
  WHERE g.store = ?1 AND g.region = ?2 AND g.product_id = ?3 AND g.observed_at > ?6 AND ${isPublic("g")}) IS NOT ?8`;

// A confirmation of the recorded price stores no snapshot, so the plan of a late reading also rests on every check that
// can order it, as LATER_CHECKS reads them. Each success raises the total, and so does each older response a check takes
// in: late readings planned against one total are planned again when any of these checks commits first.
const LATER_READS = `(SELECT SUM(last_success_at + COALESCE(previous_read ->> 'olderReads', 0)) FROM (
  ${orderingChecks("last_success_at, previous_read", ["?3", "?4", "?5", "?6"], ["?1", "?2"])}))`;
const LATER_READS_SQL = `SELECT ${LATER_READS} AS total, EXISTS (SELECT 1 FROM price_check
  WHERE store = ?1 AND region = ?2 AND check_key = ?4 AND last_success_at > ?3 AND NOT ${heldRead("?3")}) AS older`;
const LATER_READS_GUARD_SQL = `SELECT json('late_price_race') WHERE ${LATER_READS} IS NOT ?7`;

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
  `${alias}.store = ?1 AND ${alias}.region = ?2 AND ${alias}.product_id = ?3 AND ${isPublic(alias)} AND (${alias}.status != 'priced' OR ${validStoredAmountsSql(alias)})`;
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
  /** Compare the previous plan before the success upsert, then stamp the new one. */
  checkRange?: { retire: D1PreparedStatement[]; update: D1PreparedStatement };
  twoGameVersioned?: boolean;
  pageReadAt?: number;
  pageProductUuid?: string;
  /** Only write and confirm exact cards validated by this listing in the same batch. */
  exactListingKeys?: Record<string, string>;
  confirmedSignalKeys?: Record<string, string>;
  /** US full sweeps guard these sets in the link batch. */
  newerFullUsEshop?: ReadonlySet<string>;
  newerDealsUsEshop?: ReadonlySet<string>;
  before?: readonly D1PreparedStatement[];
  after?: readonly D1PreparedStatement[];
  observations?: D1PreparedStatement | null;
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
  /**
   * The products that only this page reports. When the read lists only those, no other check can confirm them, and a
   * late read that leaves one out dropped it.
   */
  ownsProduct?: (productId: string) => boolean;
}

export interface ApplyResult {
  changes: number;
  priceRowsWritten: number;
  checkRowsWritten: number;
  changedProductIds: string[];
  rejected: Rejected[];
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
  const offers: Offer[] = [];
  const rejected: Rejected[] = [];
  for (const offer of input.offers) {
    if (offer.status === "priced" && !isValidPricedOffer(offer)) {
      rejected.push({ productId: offer.productId, reason: "price_offer_validation_failed" });
    } else {
      offers.push(offer);
    }
  }
  const invalidIds = rejected.map(({ productId }) => productId);
  const invalidSet = invalidIds.length > 0 ? new Set(invalidIds) : null;
  const refusedIds =
    invalidIds.length > 0
      ? [...new Set([...input.unconfirmedIds, ...invalidIds])]
      : input.unconfirmedIds;
  const before = input.before ?? [];
  const after = input.after ?? [];
  const readAt = (productId: string) => input.readAt?.[productId] ?? input.fetchedAt;
  const answers = [...new Set([input.fetchedAt, ...Object.values(input.readAt ?? {})])];
  const lastReadAt = Math.max(...answers);
  // Keep the whole page for check bookkeeping, but only snapshot eligible prices.
  const { newerFullUsEshop, newerDealsUsEshop } = input;
  const candidates =
    newerFullUsEshop?.size || newerDealsUsEshop?.size
      ? offers.filter(
          ({ productId }) =>
            !newerFullUsEshop?.has(productId) && !newerDealsUsEshop?.has(productId),
        )
      : offers;
  // Every group is stored with one observed_at.
  const groups = [...Map.groupBy(candidates, (offer) => readAt(offer.productId)).values()].flatMap(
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
  const { ownsProduct } = input;
  const ownPage =
    ownsProduct !== undefined && offers.every(({ productId }) => ownsProduct(productId));
  // A batch read names the bucket checks of its products. Any other check of the store and region can confirm them too,
  // unless the page alone reports them.
  // Exact cards are validated against listing and product reads by the indexed signal
  // write in this batch, and US eShop listings are guarded by planUsEshopConfirmations
  // or newerUsEshopPriceSql. Scanning every listing page again would read the entire history.
  const exactListing = input.exactListingKeys !== undefined;
  const usListing =
    adapter.store === "eshop" &&
    input.region === "us" &&
    /^eshop:(all|deals):us:/.test(input.checkKey);
  const scanListingKeys =
    !exactListing &&
    !usListing &&
    (adapter.mode === "batch" || (input.crossCheckKeys === undefined && !ownPage));
  const otherCheckKeys = (productId: string) =>
    input.crossCheckKeys?.(productId) ??
    (adapter.mode === "batch"
      ? productCheckKeys(adapter, productId).filter((key) => key !== input.checkKey)
      : NO_CHECK_KEYS);
  const newerPricesSql = !usListing
    ? undefined
    : newerFullUsEshop !== undefined &&
        newerDealsUsEshop !== undefined &&
        input.readAt === undefined
      ? undefined
      : newerUsEshopPriceSql(newerFullUsEshop !== undefined && input.readAt === undefined);
  const namedKeys = new Set<string>();
  const prepared = groups.map((group) => {
    const observedAt = readAt(group[0].productId);
    const lists = group.map((offer) => otherCheckKeys(offer.productId));
    // Offers that share one list send it once, as ?11. A full eShop page would repeat it 5,000 times.
    const shared = new Set(lists).size === 1;
    const incoming = JSON.stringify(
      group.map((offer, index) => snapshotOffer(offer, shared ? undefined : lists[index])),
    );
    const groupKeys = shared ? lists[0] : [...new Set(lists.flat())];
    for (const key of groupKeys) namedKeys.add(key);
    const checkKeys = JSON.stringify(groupKeys);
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
        input.fetchedAt,
        late.length === 0 ? null : JSON.stringify(late),
        scanListingKeys ? 1 : 0,
      ],
    };
  });
  const laterReads = [
    adapter.store,
    input.region,
    input.fetchedAt,
    input.checkKey,
    JSON.stringify([...namedKeys]),
    scanListingKeys ? 1 : 0,
  ] as const;
  const rawConfirmedIds = input.confirmedIds ?? offers.map((offer) => offer.productId);
  const confirmedIds =
    invalidSet === null ? rawConfirmedIds : rawConfirmedIds.filter((id) => !invalidSet.has(id));
  const offered = new Set(confirmedIds);
  const unconfirmedIds =
    ownsProduct === undefined
      ? refusedIds
      : [...new Set(refusedIds)].filter((id) => ownsProduct(id) && !offered.has(id));
  const recordCheck = input.recordCheck !== false;
  const range = recordCheck ? input.checkRange : undefined;
  const matchSignals = exactListing || input.confirmedSignalKeys !== undefined;
  const gated = input.requireOpenGate === true && adapter.canary !== undefined;
  const publicReader = adapter.apiSellable && adapter.route !== "affiliate_feed";

  function lateStatements(reading: LateReading, observedAt: number): D1PreparedStatement[] {
    const { row } = reading;
    const key = [adapter.store, input.region, row.product_id] as const;
    const guard = db
      .prepare(LATE_GUARD_SQL)
      .bind(...key, row.current_at, row.current_key, observedAt, row.prior_at, row.next_at);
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

  function build(
    late: ReadonlyMap<string, LateReading>,
    readsTotal: number | null,
    older: boolean,
  ) {
    const statements: D1PreparedStatement[] = [...before];
    if (late.size > 0)
      statements.push(db.prepare(LATER_READS_GUARD_SQL).bind(...laterReads, readsTotal));
    const movedDays = new Set<string>();
    const placed = new Set<string>();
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
      const insert = db.prepare(snapshotSql(exactListing, newerPricesSql));
      const saleEnd = db.prepare(SALE_END_SQL);
      const upsert = db.prepare(CURRENT_SQL);
      for (const { group, observedAt, bindings } of prepared) {
        const start = statements.length;
        const handled = group
          .map((offer) => late.get(offer.productId))
          .filter((reading) => reading !== undefined);
        for (const reading of handled) {
          // A response can list a product twice, in two groups.
          if (placed.has(reading.row.product_id)) continue;
          placed.add(reading.row.product_id);
          if (reading.kind === "earlier") {
            movedDays.add(utcDay(reading.nextAt));
            movedDays.add(utcDay(observedAt));
          }
          statements.push(...lateStatements(reading, observedAt));
        }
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
    // Save confirmations the US listing page is about to drop into reseller_link_confirmed
    // (while keeping omitted_confirmed populated on deals slices for rolling-deploy / rollback safety).
    // Refused products keep their old time in confirmed when already present there.
    const usListingCheck = recordCheck && publicReader && usListing;
    if (usListingCheck && !older)
      statements.push(
        ...retainUsEshopConfirmations(
          db,
          input.checkKey,
          input.fetchedAt,
          input.bodyHash,
          confirmedIds,
          unconfirmedIds,
        ),
      );
    if (range) statements.push(...range.retire);
    if (recordCheck)
      statements.push(
        db
          .prepare(
            older
              ? olderReadSql(exactListing, matchSignals, ownPage)
              : checkSuccessSql(exactListing, matchSignals, input.twoGameVersioned === true),
          )
          .bind(
            adapter.store,
            input.region,
            input.checkKey,
            input.fetchedAt,
            input.bodyHash,
            JSON.stringify(confirmedIds),
            JSON.stringify(unconfirmedIds),
            matchSignals ? JSON.stringify(input.confirmedSignalKeys ?? {}) : null,
            groups.length > 0 ? sourceRef : null,
            ...reader,
            lastReadAt,
            input.readAt === undefined ? null : JSON.stringify(input.readAt),
            JSON.stringify(answers),
            ...(exactListing ? [JSON.stringify(input.exactListingKeys)] : []),
          ),
      );
    const checkIndex = recordCheck ? statements.length - 1 : -1;
    if (range) statements.push(range.update);
    if (usListingCheck && older && confirmedIds.length > 0)
      statements.push(
        ...retainOlderUsEshopConfirmations(db, input.checkKey, input.fetchedAt, confirmedIds),
      );
    statements.push(...after);
    if (input.observations)
      statements.push(
        input.observations,
        // Saved with the observations: a count held until the refresh day is flushed is lost if the Worker stops first.
        // changes() counts the statement above, and equals its rows_written while that table has no other index.
        db
          .prepare(
            `INSERT INTO price_refresh_day (day, store, region, observation_counter_rows, observation_rows_written)
           SELECT ?1, ?2, ?3, 1, changes() WHERE changes() > 0
           ON CONFLICT (day, store, region) DO UPDATE SET
             observation_counter_rows = observation_counter_rows + 1,
             observation_rows_written = observation_rows_written + excluded.observation_rows_written`,
          )
          .bind(utcDay(input.fetchedAt), adapter.store, input.region),
      );

    const alertIndex = groups.length > 0 && publicReader ? statements.length : -1;
    if (alertIndex !== -1)
      statements.push(
        priceDropAt(db, adapter.store, input.region, [
          ...new Set(prepared.map(({ observedAt }) => observedAt)),
        ]),
      );
    for (const day of movedDays)
      statements.push(
        db
          .prepare(
            `INSERT INTO price_archive_move (store, day, revision) VALUES (?1, ?2, 1)
             ON CONFLICT (store, day) DO UPDATE SET revision = revision + 1`,
          )
          .bind(adapter.store, day),
      );
    const offset = gated ? 1 : 0;
    if (gated) statements.unshift(db.prepare(GATE_OPEN_SQL).bind(adapter.store));
    const shift = (index: number) => (index === -1 ? -1 : index + offset);
    return {
      statements,
      movedDays,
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
    const statement = db.prepare(lateSql(newerPricesSql));
    const [reads, ...results] = await db.batch<LateRow & { total: number | null; older: number }>([
      db.prepare(LATER_READS_SQL).bind(...laterReads),
      // A rejected exact card cannot be placed as a late price outside its signal guard.
      ...(publicReader && !exactListing ? prepared : []).map(({ bindings }) =>
        statement.bind(...bindings([])),
      ),
    ]);
    for (const [index, { results: rows }] of results.entries())
      for (const row of rows)
        if (row.private_current) privateCurrent.push(row.product_id);
        // Of a product listed twice, the first offer that changes the price counts, as when it is read on time.
        else if ((late.get(row.product_id)?.kind ?? "skip") === "skip")
          late.set(row.product_id, lateReading(row, prepared[index].observedAt));
    const { total, older } = reads.results[0];
    return { late, privateCurrent, readsTotal: total, older: older === 1 };
  }

  let late = new Map<string, LateReading>();
  let older = false;
  let built = build(late, null, older);
  if (built.statements.length === 0)
    return {
      changes: 0,
      priceRowsWritten: 0,
      checkRowsWritten: 0,
      changedProductIds: [],
      rejected,
    };
  let results: D1Result<{ product_id: string; confirmed: string; traced?: string }>[];
  for (let attempt = 1; ; attempt += 1) {
    try {
      results = await db.batch(built.statements);
      break;
    } catch (error) {
      if (
        gated &&
        error instanceof Error &&
        error.message ===
          `D1_ERROR: bad JSON path: 'canary_gate_closed:${adapter.store}': SQLITE_ERROR`
      ) {
        throw new CanaryGateClosed(adapter.store);
      }
      if (String(error).includes(OBSOLETE_PAGE)) throw error;
      const ordered = groups.length > 0 && publicReader;
      if (attempt === LATE_ATTEMPTS || !(ordered || recordCheck)) throw error;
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
      // Nothing late is left when the same response committed meanwhile: written once more, it changes nothing.
      const overtaken = attempt === 1 && ordered && !exactListing && found.readsTotal !== null;
      if (found.late.size === 0 && late.size === 0 && found.older === older && !overtaken)
        throw error;
      ({ late, older } = found);
      built = build(late, found.readsTotal, older);
    }
  }
  const check = built.checkIndex === -1 ? undefined : results[built.checkIndex];
  const result: ApplyResult = {
    changes: 0,
    priceRowsWritten: 0,
    checkRowsWritten: check?.meta.rows_written ?? 0,
    changedProductIds: [],
    rejected,
  };
  if (range) {
    result.checkRowsWritten += results[built.checkIndex + 1].meta.rows_written ?? 0;
    for (let i = 1; i <= range.retire.length; i++)
      result.checkRowsWritten += results[built.checkIndex - i].meta.rows_written ?? 0;
  }
  const counted = new Set<string>();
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
      if (transitions === 0 || counted.has(offer.productId)) continue;
      counted.add(offer.productId);
      result.changes += transitions;
      result.changedProductIds.push(offer.productId);
    }
  }
  if (built.alertIndex !== -1 && results[built.alertIndex].results.length > 0)
    await notifyPriceDrop(env);
  // Even today can have a completed archive. Check once per observed UTC day,
  // including retries interrupted after committing snapshots but before clearing markers.
  const today = utcDay(Date.now());
  const days = new Set(groups.map(([offer]) => utcDay(readAt(offer.productId))));
  for (const day of built.movedDays) days.add(day);
  for (const day of days) {
    if (day <= today) await checkArchiveCoverage(env, adapter.store, day, "refresh");
  }
  const committed = [check?.results[0]?.confirmed, check?.results[0]?.traced].map(parseConfirmed);
  const archivedIds = matchSignals
    ? confirmedIds.filter((id) => committed.some((confirmed) => confirmed[id] === readAt(id)))
    : confirmedIds;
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
  const rejected: Rejected[] = [];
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
  const unconfirmed = countUnconfirmedZeros(rejected);
  const judged = message.productIds.length - unconfirmed;
  const nothingJudged = unconfirmed > 0 && judged === 0;
  reportMostlyZeroPage(adapter.store, region.code, checkKey, offers, rejected);
  if (!validOpeningPrice && offers.length < MIN_PARSE_RATE * judged) {
    const signal = `parse_rate_${offers.length}_of_${judged}`;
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
  reportPriceRejections(adapter.store, region.code, checkKey, rejected);

  const readAt = Object.fromEntries(
    chunks.flatMap((productIds, index) => productIds.map((id) => [id, fetchedAts[index]])),
  );
  const applied = await applyOffers(env, adapter, {
    region: region.code,
    checkKey,
    recordCheck: !nothingJudged,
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
  outcome.rejected += applied.rejected.length;
  reportPriceRejections(adapter.store, region.code, checkKey, applied.rejected);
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
  if (!nothingJudged && (!opening || rejected.length === 0))
    await recordRecovery(db, health, fetchedAt);
  return outcome;
}

export const OBSOLETE_PAGE = "obsolete_listing_page";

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
  pageGuard?: D1PreparedStatement,
): Promise<void> {
  let check: D1Result | undefined;
  if (checkKey !== null) {
    const statement = env.DB.prepare(CHECK_FAILURE_SQL).bind(store, region, checkKey, at, signal);
    try {
      check = pageGuard ? (await env.DB.batch([pageGuard, statement]))[1] : await statement.run();
    } catch (error) {
      // A retired page no longer has a check, but the store request still counts.
      if (!pageGuard || !String(error).includes(OBSOLETE_PAGE)) throw error;
    }
  }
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
