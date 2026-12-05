import type { WorkerEnv } from "../../env";
import { sha256Hex, utcDay } from "../../prices/engine";
import { getStoreHealth, isBackingOff, recordBlock, recordRecovery } from "../../prices/health";
import { acquireLease } from "../../prices/lease";
import { readEntry, type EntryFetcher } from "../../prices/listing";
import { addRefreshDay, applyOffers, recordFailure } from "../../prices/refresh";
import { FetchFailure, type PriceCanaryMessage, type PriceGogHotMessage, type PriceListingMessage } from "../../prices/types";
import { GOG_CANARY_ENTRY, gogAdapter } from "./adapter";
import { parseGogCatalogPage, parseGogPrices } from "./parse";
import { GOG_PAGE_SIZE, GOG_QUERY_RESULT_CAP, GOG_REGIONS, gogListingKey, gogListingUrl, gogPricesUrl } from "./plan";
import {
  GOG_HOT_CHECK_PREFIX, GOG_HOT_SLOT_HOURS, GOG_MORNING_FULL_HOUR, GOG_NEXT_FULL_HOUR, GOG_PILOT_CANARY_HOURS,
  GOG_PILOT_COVERAGE_HOUR, GOG_PILOT_DAY_MS as DAY, GOG_PILOT_HOUR_MS as HOUR, GOG_PILOT_MORNING_FULL_HOUR, GOG_REPLACEMENT_HOUR,
  gogPilotCanaryReceipt, gogPilotDay,
} from "./pilot-window";

const US = GOG_REGIONS[0];
const GAME_PAGE = gogListingKey(US, "game", 1);
const HOT_KEY = `${GOG_HOT_CHECK_PREFIX}hot`;
const REPLACEMENT_KEY = `${GOG_HOT_CHECK_PREFIX}replacement`;
type ListingMessage = PriceCanaryMessage | PriceListingMessage;

// The same predicate gates queue dispatch, a queued read, and the confirmation transaction.
// Every warm-up hour needs a completed receipt from this build; a later canary cannot fill a gap.
// The first failed HOT check prevents subsequent HOT reads from clearing that failure on the same day.
const READY_SQL = `EXISTS (
  SELECT 1 FROM store_canary WHERE store = 'gog' AND enabled_at IS NOT NULL
    AND (failed_slot IS NULL OR failed_slot < ?1 / ${HOUR} - ${GOG_PILOT_CANARY_HOURS})
) AND ${GOG_PILOT_CANARY_HOURS} = (
  SELECT COUNT(*) FROM job_lease WHERE name IN (SELECT value FROM json_each(?2)) AND leased_until = ?1 + ${DAY}
) AND NOT EXISTS (
  SELECT 1 FROM price_sale_event WHERE store = 'gog' AND (region IS NULL OR region = 'us') AND cancelled_at IS NULL
    AND starts_at < ?1 + ${DAY} AND ends_at > ?1
) AND NOT EXISTS (
  SELECT 1 FROM price_check WHERE store = 'gog' AND region = 'us'
    AND check_key IN ('${HOT_KEY}', '${REPLACEMENT_KEY}') AND checked_at >= ?1 AND last_error IS NOT NULL
)`;

function receipts(build: string, day: number): string {
  return JSON.stringify(Array.from({ length: GOG_PILOT_CANARY_HOURS }, (_, index) =>
    gogPilotCanaryReceipt(build, day / HOUR - GOG_PILOT_CANARY_HOURS + index),
  ));
}

async function pilotReady(env: WorkerEnv, day: number): Promise<boolean> {
  if (gogPilotDay(env.GOG_US_HOT_PILOT_DAY) !== day) return false;
  return (await env.DB.prepare(`SELECT 1 WHERE ${READY_SQL}`).bind(day, receipts(env.BUILD_COMMIT, day)).first()) !== null;
}

/** Preserve the normal lease and every other page due in its slot, including US DLC and packs. */
export async function planGogPilot(
  env: WorkerEnv, now: number, normal: ListingMessage[], leases: string[],
): Promise<(ListingMessage | PriceGogHotMessage)[]> {
  const day = Math.floor(now / DAY) * DAY;
  const hour = Math.floor((now - day) / HOUR);
  const coverageAt = day + GOG_PILOT_COVERAGE_HOUR * HOUR;
  const replacementAt = day + GOG_REPLACEMENT_HOUR * HOUR;
  const nextFullAt = day + GOG_NEXT_FULL_HOUR * HOUR;
  const marker = `gog:pilot:replaced:${day}`;

  if (hour > GOG_REPLACEMENT_HOUR && hour < GOG_NEXT_FULL_HOUR) {
    const replaced = await env.DB.prepare("SELECT 1 FROM job_lease WHERE name = ?").bind(marker).first();
    if (replaced !== null) {
      const full = await env.DB.prepare(
        "SELECT 1 FROM price_check WHERE store = 'gog' AND region = 'us' AND check_key = ? AND last_success_at >= ?",
      ).bind(GAME_PAGE, replacementAt).first();
      const hot = await env.DB.prepare(
        "SELECT 1 FROM price_check WHERE store = 'gog' AND region = 'us' AND check_key = ? AND last_success_at >= ?",
      ).bind(REPLACEMENT_KEY, replacementAt).first();
      if (full === null && (hot === null || !(await pilotReady(env, day)))) {
        const lease = `gog:pilot:recover:${Math.floor(now / HOUR)}`;
        if (await acquireLease(env.DB, lease, now, HOUR)) {
          leases.push(lease);
          console.warn({ event: "gog_us_pilot_full_recovery", scheduledAt: now });
          return [...normal, {
            kind: "price.listing", store: "gog", region: US.code, sweep: "full", first: true, sweepAt: now,
            entry: { key: GAME_PAGE, url: gogListingUrl(US, "game", 1) },
          }];
        }
        return normal;
      }
    }
  }

  if (hour !== GOG_MORNING_FULL_HOUR && hour % GOG_HOT_SLOT_HOURS !== 0) return normal;
  if (!(await pilotReady(env, day))) return normal;
  const fullGame = normal.find((message): message is PriceListingMessage =>
    message.kind === "price.listing" && message.sweep === "full" && message.entry.key === GAME_PAGE,
  );
  // Leave one hour of queue and fetch headroom between morning and evening full confirmations.
  if (hour === GOG_MORNING_FULL_HOUR) {
    return normal.map((message) => message === fullGame ? {
      ...fullGame, sweepAt: now + (GOG_PILOT_MORNING_FULL_HOUR - GOG_MORNING_FULL_HOUR) * HOUR,
    } : message);
  }
  if (hour === GOG_REPLACEMENT_HOUR) {
    if (fullGame === undefined) return normal;
    // Keep the original noon sweep unless the 08:07 read already verified complete morning coverage.
    const coverage = await env.DB.prepare(
      "SELECT 1 FROM price_check WHERE store = 'gog' AND region = 'us' AND check_key = ?1 AND last_success_at >= ?2 AND last_success_at < ?3",
    ).bind(HOT_KEY, coverageAt, coverageAt + HOUR).first();
    if (coverage === null) return normal;
  }
  const lease = `gog:pilot:hot:${Math.floor(now / HOUR)}`;
  if (!(await acquireLease(env.DB, lease, now, HOUR))) return normal;
  leases.push(lease);
  const replacesSweep = hour === GOG_REPLACEMENT_HOUR;
  if (replacesSweep) {
    if (!(await acquireLease(env.DB, marker, now, nextFullAt - now))) return normal;
    leases.push(marker);
  }
  const hot: PriceGogHotMessage = { kind: "price.gog-hot", scheduledAt: now, replacesSweep };
  return replacesSweep ? normal.map((message) => message === fullGame ? hot : message) : [...normal, hot];
}

/** Require complete, distinct US game coverage from the pilot's shifted morning sweep. */
async function completePreviousSweep(db: D1Database, day: number, total: number): Promise<boolean> {
  if (total <= 0 || total > GOG_QUERY_RESULT_CAP) return false;
  const pages = Array.from({ length: Math.ceil(total / GOG_PAGE_SIZE) }, (_, index) => gogListingKey(US, "game", index + 1));
  const result = await db.prepare(`SELECT COUNT(DISTINCT checks.check_key) AS pages, COUNT(*) AS entries,
      COUNT(DISTINCT confirmed.key) AS products
    FROM price_check AS checks CROSS JOIN json_each(checks.confirmed) AS confirmed
    WHERE checks.store = 'gog' AND checks.region = 'us' AND checks.check_key IN (SELECT value FROM json_each(?1))
      AND checks.last_success_at >= ?2 AND checks.last_error IS NULL AND confirmed.value = checks.last_success_at`)
    .bind(JSON.stringify(pages), day + GOG_PILOT_MORNING_FULL_HOUR * HOUR)
    .first<{ pages: number; entries: number; products: number }>();
  return result?.pages === pages.length && result.entries === total && result.products === total;
}

export async function refreshGogHot(
  env: WorkerEnv, message: PriceGogHotMessage, fetchEntry: EntryFetcher, now: () => number,
) {
  const day = Math.floor(message.scheduledAt / DAY) * DAY;
  const slot = Math.floor(message.scheduledAt / HOUR);
  const hour = slot % 24;
  const start = now();
  const skipped = { result: "skipped", storeCalls: 0 };
  if (!Number.isSafeInteger(message.scheduledAt) || message.scheduledAt > start || Math.floor(start / HOUR) !== slot ||
      hour % GOG_HOT_SLOT_HOURS !== 0 || message.replacesSweep !== (hour === GOG_REPLACEMENT_HOUR)) return skipped;
  if (!(await pilotReady(env, day))) return skipped;
  const health = await getStoreHealth(env.DB, "gog");
  if (isBackingOff(health, start)) return skipped;
  if (!(await acquireLease(env.DB, `gog:pilot:read:${slot}`, start, HOUR))) return skipped;

  const checkKey = message.replacesSweep ? REPLACEMENT_KEY : HOT_KEY;
  const rawResponses: { url: string; body: string }[] = [];
  let storeCalls = 0;
  let confirmation: { fetchedAt: number; productsChecked: number; checkRowsWritten: number };
  const read = async (entry: typeof GOG_CANARY_ENTRY) => {
    storeCalls += 1;
    const body = await readEntry(gogAdapter, fetchEntry, entry);
    if (body === null) throw new FetchFailure("gog pilot: empty response", false);
    rawResponses.push({ url: entry.url, body });
    return body;
  };
  try {
    const listing = parseGogCatalogPage(await read(GOG_CANARY_ENTRY), US);
    if (listing.rejected.length > 0 || listing.offers.length !== GOG_PAGE_SIZE || listing.offers.some((offer) => offer.meta?.kind !== "game")) {
      throw new FetchFailure("gog pilot: incomplete trending page", false);
    }
    if ((hour === GOG_PILOT_COVERAGE_HOUR || message.replacesSweep) && !(await completePreviousSweep(env.DB, day, listing.total))) {
      throw new FetchFailure("gog pilot: incomplete preceding sweep", false);
    }
    const candidates = listing.offers.filter((offer) => offer.status === "priced");
    const { results: tracked } = await env.DB.prepare(`SELECT product_id, state_key, initial_minor, final_minor, discount_percent, sale_ends_at
      FROM price_current WHERE store = 'gog' AND region = 'us' AND status = 'priced' AND currency = 'USD'
        AND source_route = 'store_api' AND fetch_step = 'direct' AND api_sellable = 1
        AND product_id IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(candidates.map((offer) => offer.productId)))
      .all<{ product_id: string; state_key: string; initial_minor: number; final_minor: number; discount_percent: number; sale_ends_at: number | null }>();
    if (tracked.length === 0) throw new FetchFailure("gog pilot: no tracked HOT games", false);
    const ids = tracked.map((row) => row.product_id);
    const prices = parseGogPrices(await read({ key: checkKey, url: gogPricesUrl(US, ids) }), US, { requireExactQuotes: true });
    const fetchedAt = now();
    const listed = new Map(candidates.map((offer) => [offer.productId, offer]));
    if (prices.size !== ids.length || tracked.some((row) => {
      const offer = listed.get(row.product_id)!;
      const price = prices.get(row.product_id);
      return price?.initialMinor !== row.initial_minor || price.finalMinor !== row.final_minor ||
        offer.initialMinor !== row.initial_minor || offer.finalMinor !== row.final_minor ||
        offer.discountPercent !== row.discount_percent || (row.sale_ends_at !== null && row.sale_ends_at <= fetchedAt);
    })) throw new FetchFailure("gog pilot: price or sale evidence mismatch", false);
    if (Math.floor(fetchedAt / HOUR) !== slot) throw new FetchFailure("gog pilot: expired slot", false);

    // Both official sources confirmed an existing price. Atomically recheck it and the gate so an
    // overlapping full sweep cannot cause this read to confirm the wrong state or extend an end date.
    const guard = env.DB.prepare(`SELECT json('gog_pilot_changed') WHERE NOT (${READY_SQL}) OR EXISTS (
      SELECT 1 FROM store_health WHERE store = 'gog' AND state = 'blocked' AND blocked_until > ?4
    ) OR EXISTS (
      SELECT 1 FROM json_each(?3) AS expected WHERE NOT EXISTS (
        SELECT 1 FROM price_current WHERE store = 'gog' AND region = 'us' AND product_id = expected.value->>'product_id'
          AND state_key = expected.value->>'state_key' AND changed_at <= ?4
          AND source_route = 'store_api' AND fetch_step = 'direct' AND api_sellable = 1
      )
    )`).bind(day, receipts(env.BUILD_COMMIT, day), JSON.stringify(tracked), fetchedAt);
    const applied = await applyOffers(env, gogAdapter, {
      region: US.code, checkKey, offers: [], confirmedIds: ids, unconfirmedIds: [], before: [guard],
      rawResponses, bodyHash: await sha256Hex(JSON.stringify(rawResponses)), fetchedAt, requireOpenGate: true,
    });
    confirmation = { fetchedAt, productsChecked: ids.length, checkRowsWritten: applied.checkRowsWritten };
  } catch (error) {
    const signal = error instanceof FetchFailure ? error.signal : "gog pilot: confirmation failed";
    const blocked = error instanceof FetchFailure && error.blocked;
    const at = now();
    if (blocked) await recordBlock(env.DB, "gog", signal, at, "direct");
    await recordFailure(env, "gog", US.code, checkKey, { storeCalls, rejected: 0 }, signal, at, blocked);
    return { result: blocked ? "blocked" : "full_sweep_required", storeCalls, signal };
  }
  const { fetchedAt, productsChecked, checkRowsWritten } = confirmation;
  await addRefreshDay(env.DB, utcDay(fetchedAt), "gog", US.code, {
    storeCalls, productsChecked, unchangedBodies: 0, changes: 0, rejected: 0, failures: 0,
    priceRowsWritten: 0, checkRowsWritten, bookkeepingBatches: 1,
  });
  await recordRecovery(env.DB, health, fetchedAt);
  return { result: "confirmed", storeCalls, productsChecked, checkRowsWritten };
}
