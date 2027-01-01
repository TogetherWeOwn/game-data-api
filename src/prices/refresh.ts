import { notifyPriceDrop, priceDropAt } from "../alerts/outbox";
import type { WorkerEnv } from "../env";
import { archiveConfirmation, checkArchiveCoverage } from "./archive";
import { challengeSignal, isBlockStatus, isLoginUrl } from "./block-signals";
import { readConditionalGet, type Validators } from "./conditional";
import { bucketCheckKey, sha256Hex, stateKey, utcDay } from "./engine";
import { getStoreHealth, isBackingOff, recordBlock, recordRecovery } from "./health";
import { isSteamOpeningRefresh, STEAM_OPENING_BUCKET, steamCheckKeys } from "./heat";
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

export async function readStoreJson(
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

// Both US listing scopes can confirm an unchanged price without moving price_current.changed_at.
// A rotating deals slice may omit a product it confirmed while another read was in flight.
export function eshopUsPriceConfirmations(at: string): string {
  return `SELECT DISTINCT confirmed.key AS id
    FROM price_check AS checks CROSS JOIN json_each(
      CASE WHEN checks.omitted_confirmed = '{}' THEN checks.confirmed
        ELSE json_patch(checks.omitted_confirmed, checks.confirmed) END
    ) AS confirmed
    WHERE checks.store = 'eshop' AND checks.region = 'us'
      AND (checks.check_key GLOB 'eshop:all:us:*' OR checks.check_key GLOB 'eshop:deals:us:*')
      AND checks.checked_at >= ${at} AND confirmed.value >= ${at}`;
}

// A page read that is older than the page's last success supplies nothing, except, where late reads may fill them, the
// products that success refused. `confirmed` holds each of those with the time a late read must be newer than. It is
// negative, or 0, for a product the page has not confirmed: see mergeRejectedConfirmations.
const snapshotSql = (lateReadsFillRefused: boolean, usEshopListing: boolean) => `WITH ${
  usEshopListing ? `newer_prices AS MATERIALIZED (${eshopUsPriceConfirmations("?4")}), ` : ""
}incoming AS (
  SELECT value->>'productId' AS product_id, value->>'status' AS status, value->>'currency' AS currency,
    value->>'initialMinor' AS initial_minor, value->>'finalMinor' AS final_minor,
    value->>'discountPercent' AS discount_percent, CAST(value->>'saleEndsAt' AS INTEGER) AS sale_end,
    value->>'stateKey' AS base_key, value->>'keepSaleEnd' AS keep_sale_end,
    value->>'memberProgram' AS member_program, value->>'memberMinor' AS member_minor,
    value->>'memberEnds' AS member_ends, value->>'keepMember' AS keep_member,
    COALESCE(value->'checkKeys', ?11) AS check_keys
  ${
    lateReadsFillRefused
      ? `FROM json_each(?1) AS offer WHERE NOT EXISTS (
    SELECT 1 FROM price_check WHERE store = ?2 AND region = ?3 AND check_key = ?9 AND last_success_at >= ?14
      AND COALESCE(ABS(confirmed ->> (offer.value->>'productId')), ?14) >= ?14
  )`
      : `FROM json_each(CASE WHEN EXISTS (
    SELECT 1 FROM price_check WHERE store = ?2 AND region = ?3 AND check_key = ?9 AND last_success_at >= ?14
  ) THEN '[]' ELSE ?1 END)`
  }
), eligible AS (
  SELECT i.*, c.state_key AS previous_key, c.sale_ends_at AS previous_sale_end,
    c.member_program AS previous_member_program, c.member_price_minor AS previous_member_minor,
    c.member_price_ends_at AS previous_member_ends,
    i.keep_sale_end AND c.status = 'priced' AND c.currency = i.currency
      AND c.initial_minor = i.initial_minor AND c.final_minor = i.final_minor
      AND c.final_minor < c.initial_minor
      AND c.sale_ends_at IS NOT NULL AND (c.sale_ends_at > ?4 OR ?13) AS inherit_sale_end,
    i.keep_member AND c.status = 'priced' AND c.currency = i.currency AND c.member_program IS NOT NULL
      AND (c.member_price_ends_at IS NULL OR c.member_price_ends_at > ?4)
      AND c.member_price_minor < i.final_minor AS inherit_member
  FROM incoming i LEFT JOIN price_current c ON c.store = ?2 AND c.region = ?3 AND c.product_id = i.product_id
  WHERE (c.changed_at IS NULL OR c.changed_at < ?4)
    ${usEshopListing ? "AND i.product_id NOT IN (SELECT id FROM newer_prices)" : ""}
), resolved AS (
  SELECT product_id, status, currency, initial_minor, final_minor, discount_percent, base_key, previous_key,
    check_keys,
    CASE WHEN inherit_sale_end THEN previous_sale_end ELSE sale_end END AS sale_ends_at,
    CASE WHEN inherit_member THEN previous_member_program ELSE member_program END AS member_program,
    CASE WHEN inherit_member THEN previous_member_minor ELSE member_minor END AS member_price_minor,
    CASE WHEN inherit_member THEN previous_member_ends ELSE member_ends END AS member_price_ends_at
  FROM eligible
), keyed AS (
  SELECT *, base_key || COALESCE(sale_ends_at, '') || CASE WHEN member_program IS NULL THEN '' ELSE
    '|member:' || member_program || ':' || member_price_minor || ':' || COALESCE(member_price_ends_at, '') END AS state_key
  FROM resolved
), changed AS (
  SELECT * FROM keyed i
  WHERE CASE WHEN previous_key IS state_key THEN false ELSE
    (NOT EXISTS (
      SELECT 1 FROM json_each(?11) AS key
      CROSS JOIN price_check AS checks
      WHERE checks.store = ?2 AND checks.region = ?3 AND checks.check_key = key.value
        AND checks.checked_at >= ?4
    ) OR NOT EXISTS (
      SELECT 1 FROM json_each(i.check_keys) AS key
      CROSS JOIN price_check AS checks
      WHERE checks.store = ?2 AND checks.region = ?3 AND checks.check_key = key.value
        AND checks.checked_at >= ?4
        AND json_extract(checks.confirmed, '$."' || i.product_id || '"') >= ?4
    ))
    AND (?10 IS NULL OR NOT EXISTS (
      SELECT 1 FROM listing_signal WHERE store = ?2 AND region = ?3 AND product_id = i.product_id
        AND (read_at > ?10 OR (
          ?12 IS NOT NULL AND signal_key GLOB 'uuid:*' AND signal_key NOT GLOB ('uuid:' || ?12 || '|*')
        ))
    )) END
)
INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
  final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref,
  member_program, member_price_minor, member_price_ends_at)
SELECT ?2, product_id, ?3, ?4, status, currency, initial_minor, final_minor, discount_percent, sale_ends_at,
  state_key, ?5, ?6, ?7, ?8, member_program, member_price_minor, member_price_ends_at
FROM changed
RETURNING product_id`;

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

const CURRENT_SQL = `INSERT INTO price_current (store, product_id, region, changed_at, status, currency, initial_minor,
  final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref,
  first_seen_at, low_currency, low_minor, low_since, member_program, member_price_minor, member_price_ends_at)
SELECT s.store, s.product_id, s.region, s.observed_at, s.status, s.currency, s.initial_minor, s.final_minor,
  s.discount_percent, s.sale_ends_at, s.state_key, s.source_route, s.fetch_step, s.api_sellable, s.source_ref,
  s.observed_at, CASE WHEN s.status = 'priced' THEN s.currency END, CASE WHEN s.status = 'priced' THEN s.final_minor END,
  CASE WHEN s.status = 'priced' THEN s.observed_at END, s.member_program, s.member_price_minor, s.member_price_ends_at
FROM json_each(?1) AS ids
CROSS JOIN game_price_snapshot s ON s.store = ?2 AND s.region = ?3 AND s.product_id = ids.value AND s.observed_at = ?4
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
WHERE price_current.state_key != excluded.state_key AND price_current.changed_at < excluded.changed_at`;

// SQLite rewrites the entry of every index with a column in SET, even when the value is equal. For a change that leaves
// the price as it was, this sets no indexed column but changed_at, and CURRENT_SQL then finds the row already current.
// changes() counts what SNAPSHOT_SQL just stored in the same batch, so a group without changes looks nothing up.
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

// With `keepRefused`, a refused product missing from the page's last success is kept with that success's time, negated. The
// page may have confirmed it before and forgotten that, so only a later read may fill it. Negated, it confirms nothing.
const mergeRejectedConfirmations = (keepRefused: boolean) => {
  const stored = `json_extract(price_check.confirmed, '$."' || rejected.value || '"')`;
  const at = keepRefused
    ? `COALESCE(${stored}, -COALESCE(price_check.last_success_at, 0))`
    : stored;
  return `(confirmed, confirmed_count) = (
    SELECT json_group_object(id, at), COUNT(*) FILTER (WHERE at > 0) FROM (
      SELECT id, at FROM fresh
      UNION ALL
      SELECT rejected.value, ${at}
      FROM json_each(?9) AS rejected
      WHERE ${at} <= ?4
    )
  )`;
};

// A late read confirms only what the page's newer success refused. A product it no longer lists is refused from then on, as
// if this read had arrived in order. An empty read may be an outage, so it takes back no real confirmation. The page's own
// times and error stay as they are. ?5 holds the products the read confirms and ?6 those it refuses.
const LATE_CONFIRM_SQL = `UPDATE price_check SET (confirmed, confirmed_count) = (
    SELECT json_group_object(id, at), COUNT(*) FILTER (WHERE at > 0) FROM (
      SELECT key AS id, CASE
        WHEN ABS(value) >= ?4 OR key IN (SELECT value FROM json_each(?6)) THEN value
        WHEN key IN (SELECT value FROM json_each(?5)) THEN CAST(?4 AS INTEGER)
        WHEN value > 0 AND json_array_length(?5) = 0 THEN value
        ELSE -CAST(?4 AS INTEGER) END AS at
      FROM json_each(price_check.confirmed)
    )
  )
WHERE store = ?1 AND region = ?2 AND check_key = ?3 AND last_success_at >= ?4 AND EXISTS (
  SELECT 1 FROM json_each(price_check.confirmed) AS refused
  WHERE ABS(refused.value) < ?4 AND refused.key NOT IN (SELECT value FROM json_each(?6))
    AND (refused.value <= 0 OR json_array_length(?5) > 0)
)
RETURNING confirmed`;

// ?4 is the first answer's time and ?8 the last one's. ?7 maps products to their own answer's time if those differ.
// Reads of one bucket can overlap and commit in any order. `stored` has a row only if one of its confirmations is later
// than ?4, and `fresh` then keeps the later time of each product.
// With `keepRefused`, the page's first success keeps a refused product with the time 0, so any late read may fill it.
const checkSuccessSql = (
  hasRejections: boolean,
  matchSignals: boolean,
  keepRefused: boolean,
  keepOmitted: boolean,
  twoGameVersioned: boolean,
) => `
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
  confirmed_count, last_error${twoGameVersioned ? ", twogame_versioned" : ""})
SELECT ?1, ?2, ?3, ?8, ?4, ?5, json_group_object(id, at), COUNT(*) FILTER (WHERE at > 0), NULL${twoGameVersioned ? ", 1" : ""} FROM ${
  keepRefused ? "(SELECT id, at FROM fresh UNION ALL SELECT value, 0 FROM json_each(?9))" : "fresh"
} WHERE true
ON CONFLICT (store, region, check_key) DO UPDATE SET
  checked_at = MAX(price_check.checked_at, ?8),
  last_success_at = MAX(COALESCE(price_check.last_success_at, ?4), ?4), body_hash = ?5,
  ${hasRejections ? mergeRejectedConfirmations(keepRefused) : "confirmed = excluded.confirmed, confirmed_count = excluded.confirmed_count"},
  ${
    keepOmitted
      ? `omitted_confirmed = (
    SELECT json_group_object(prior.key, prior.value)
    FROM json_each(json_patch(price_check.omitted_confirmed, price_check.confirmed)) AS prior
    WHERE prior.value > 0 AND prior.key NOT IN (SELECT id FROM fresh)
  ),`
      : ""
  }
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

export interface ApplyInput {
  region: string;
  checkKey: string;
  offers: readonly Offer[];
  unconfirmedIds: readonly string[];
  confirmedIds?: readonly string[];
  recordCheck?: boolean;
  twoGameVersioned?: boolean;
  pageReadAt?: number;
  pageProductUuid?: string;
  confirmedSignalKeys?: Record<string, string>;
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
   * The products that only this page reports. A read older than the page's last success may still supply those of them
   * that success refused. Without it, such a read supplies nothing.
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
  const statements: D1PreparedStatement[] = [...before];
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
  const groupStarts: number[] = [];
  const usEshopListing =
    adapter.store === "eshop" &&
    input.region === "us" &&
    /^eshop:(all|deals):us:/.test(input.checkKey);
  if (groups.length > 0) {
    await ensureSource();
    const snapshot = db.prepare(snapshotSql(input.ownsProduct !== undefined, usEshopListing));
    const saleEnd = db.prepare(SALE_END_SQL);
    const upsert = db.prepare(CURRENT_SQL);
    // A unit's last success dates its first answer. Its product confirmations can be newer.
    const withOwnCheckKey = (keys: string[] = []) =>
      keys.includes(input.checkKey) ? keys : [input.checkKey, ...keys];
    // A batch can still echo the HOT discount after its published end without reporting a new end.
    const keepExpiredSaleEnd = adapter.mode === "batch" && adapter.saleEndsAreFirm === true;
    for (const group of groups) {
      const observedAt = readAt(group[0].productId);
      const lists = group.map((offer) => input.crossCheckKeys?.(offer.productId));
      // Offers that share one list send it once, as ?11. A full eShop page would repeat it 5,000 times.
      const shared = new Set(lists).size === 1;
      const incoming = group.map((offer, index) =>
        snapshotOffer(offer, shared ? undefined : withOwnCheckKey(lists[index])),
      );
      const checkKeys = shared
        ? withOwnCheckKey(lists[0])
        : [...new Set([input.checkKey, ...lists.flatMap((keys) => keys ?? [])])];
      groupStarts.push(statements.length);
      statements.push(
        snapshot.bind(
          JSON.stringify(incoming),
          adapter.store,
          input.region,
          observedAt,
          adapter.route,
          adapter.priceFetchStep ?? adapter.fetchStep,
          adapter.apiSellable ? 1 : 0,
          sourceRef,
          input.checkKey,
          input.pageReadAt ?? null,
          JSON.stringify(checkKeys),
          input.pageProductUuid ?? null,
          keepExpiredSaleEnd ? 1 : 0,
          lastReadAt,
        ),
      );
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
    }
    groupStarts.push(statements.length);
  }
  const rawConfirmedIds = input.confirmedIds ?? offers.map((offer) => offer.productId);
  const confirmedIds =
    invalidSet === null ? rawConfirmedIds : rawConfirmedIds.filter((id) => !invalidSet.has(id));
  const recordCheck = input.recordCheck !== false;
  const { ownsProduct } = input;
  const offered = new Set(confirmedIds);
  const unconfirmedIds =
    ownsProduct === undefined
      ? refusedIds
      : [...new Set(refusedIds)].filter((id) => ownsProduct(id) && !offered.has(id));
  const hasRejections = unconfirmedIds.length > 0;
  const matchSignals = input.confirmedSignalKeys !== undefined;
  const rejectedBindings = hasRejections || matchSignals ? [JSON.stringify(unconfirmedIds)] : [];
  if (recordCheck)
    statements.push(
      db
        .prepare(
          checkSuccessSql(
            hasRejections,
            matchSignals,
            hasRejections && ownsProduct !== undefined,
            usEshopListing && input.checkKey.startsWith("eshop:deals:"),
            input.twoGameVersioned === true,
          ),
        )
        .bind(
          adapter.store,
          input.region,
          input.checkKey,
          input.fetchedAt,
          input.bodyHash,
          JSON.stringify(confirmedIds),
          input.readAt === undefined ? null : JSON.stringify(input.readAt),
          lastReadAt,
          ...rejectedBindings,
          ...(matchSignals ? [JSON.stringify(input.confirmedSignalKeys)] : []),
        ),
    );
  const checkIndex = recordCheck ? statements.length - 1 : -1;
  const lateIndex = recordCheck && ownsProduct !== undefined ? statements.length : -1;
  if (lateIndex !== -1)
    statements.push(
      db
        .prepare(LATE_CONFIRM_SQL)
        .bind(
          adapter.store,
          input.region,
          input.checkKey,
          input.fetchedAt,
          JSON.stringify(confirmedIds),
          JSON.stringify(unconfirmedIds),
        ),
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
  const alertIndex = groups.length > 0 && adapter.apiSellable ? statements.length : -1;
  if (alertIndex !== -1)
    statements.push(
      priceDropAt(db, adapter.store, input.region, [
        ...new Set(groups.map(([offer]) => readAt(offer.productId))),
      ]),
    );
  if (statements.length === 0)
    return {
      changes: 0,
      priceRowsWritten: 0,
      checkRowsWritten: 0,
      changedProductIds: [],
      rejected,
    };
  const gated = input.requireOpenGate === true && adapter.canary !== undefined;
  if (gated) statements.unshift(db.prepare(GATE_OPEN_SQL).bind(adapter.store));
  let results: D1Result<{ product_id: string; confirmed: string }>[];
  try {
    results = await db.batch(statements);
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
    throw error;
  }
  const check = checkIndex === -1 ? undefined : results[checkIndex + (gated ? 1 : 0)];
  const late = lateIndex === -1 ? undefined : results[lateIndex + (gated ? 1 : 0)];
  const filled = late?.results[0]?.confirmed;
  const result: ApplyResult = {
    changes: 0,
    priceRowsWritten: 0,
    checkRowsWritten: (check?.meta.rows_written ?? 0) + (late?.meta.rows_written ?? 0),
    changedProductIds: [],
    rejected,
  };
  const offset = gated ? 1 : 0;
  for (let index = 0; index < groups.length; index += 1) {
    const written = results.slice(groupStarts[index] + offset, groupStarts[index + 1] + offset);
    for (const { meta } of written) result.priceRowsWritten += meta.rows_written ?? 0;
    const changed = new Set(written[0].results.map((row) => row.product_id));
    result.changes += changed.size;
    for (const offer of groups[index]) {
      if (changed.has(offer.productId)) result.changedProductIds.push(offer.productId);
    }
  }
  if (alertIndex !== -1 && results[alertIndex + (gated ? 1 : 0)].results.length > 0)
    await notifyPriceDrop(env);
  // Even today can have a completed archive. Check once per observed UTC day,
  // including retries interrupted after committing snapshots but before clearing markers.
  const today = utcDay(Date.now());
  const days = new Set(groups.map(([offer]) => utcDay(readAt(offer.productId))));
  for (const day of days) {
    if (day <= today) await checkArchiveCoverage(env, adapter.store, day, "refresh");
  }
  const committed =
    matchSignals || filled !== undefined
      ? parseConfirmed(filled ?? check?.results[0]?.confirmed)
      : null;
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
    crossCheckKeys: adapter.store === "steam" ? steamCheckKeys : undefined,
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
