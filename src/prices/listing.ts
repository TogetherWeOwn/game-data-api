import type { WorkerEnv } from "../env";
import { DAY_MS, HOUR_MS, sha256Hex, utcDay } from "./engine";
import { getStoreHealth, isBackingOff, recordBlock, recordRecovery } from "./health";
import { acquireLease } from "./lease";
import {
  addRefreshDay,
  applyOffers,
  fetchStoreBody,
  MAX_BODY_BYTES,
  readBounded,
  recordFailure,
  type RefreshOutcome,
} from "./refresh";
import {
  FetchFailure,
  type ListingParse,
  type Offer,
  type PlanEntry,
  type PriceCanaryMessage,
  type PriceDetailMessage,
  type PriceListingMessage,
  type Region,
  type StoreAdapter,
  type SweepKind,
} from "./types";

/** Below this share of parseable entries a page is treated as a block, not as price data. */
const MIN_PARSE_RATE = 0.8;
const QUEUE_SEND_BATCH = 100;
const FETCH_TIMEOUT_MS = 20_000;
const USER_AGENT = "Mozilla/5.0 (compatible; GameDataAPI/0.1; price refresh)";
/** Canary cadence (pipeline §3a). */
export const CANARY_EVERY_MS = 6 * HOUR_MS;
/** A store's sweeps and refreshes start once its canary has passed without a break for this long. */
export const CANARY_GATE_MS = DAY_MS;
/** A gap longer than this between passes breaks the streak (a missed run is not a pass). */
const CANARY_MAX_GAP_MS = CANARY_EVERY_MS + HOUR_MS;
/** Signal prefix of `broken` responses (a retired query hash, a changed page): alert, no back-off, no retry. */
const BROKEN = "broken";

/** Sends one plan entry: its method, headers and body, never following a redirect. */
export type EntryFetcher = (entry: PlanEntry) => Promise<Response>;

export const defaultEntryFetcher: EntryFetcher = (entry) =>
  fetch(entry.url, {
    method: entry.init?.method ?? "GET",
    headers: { Accept: "application/json", "User-Agent": USER_AGENT, ...entry.init?.headers },
    body: entry.init?.body,
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

/**
 * Reads one entry. With `classify` the adapter judges the raw response (`blocked` backs the store
 * off, `broken` fails without back-off, `empty` is a valid page without offers, returned as null);
 * without it, core's fetchStoreBody rules apply (any non-200, redirect or non-JSON body is a block).
 */
export async function readEntry(adapter: StoreAdapter, fetchEntry: EntryFetcher, entry: PlanEntry): Promise<string | null> {
  if (adapter.classify === undefined) {
    return fetchStoreBody(() => fetchEntry(entry), entry.url);
  }
  let response: Response;
  try {
    response = await fetchEntry(entry);
  } catch (error) {
    throw new FetchFailure(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network", true);
  }
  let body: string;
  try {
    body = await readBounded(response, MAX_BODY_BYTES);
  } catch (error) {
    throw error instanceof FetchFailure ? error : new FetchFailure("body_read_error", true);
  }
  const verdict = adapter.classify({ status: response.status, location: response.headers.get("Location"), body });
  if (verdict === "blocked") throw new FetchFailure(`classified_blocked_${response.status}`, true);
  if (verdict === "broken") throw new FetchFailure(`${BROKEN}_${response.status}`, false);
  return verdict === "empty" ? null : body;
}

/** How a page of this sweep is read: HOT pages through `parseHotListing` where the adapter has one. */
function pageParser(adapter: StoreAdapter, sweep: SweepKind): (body: string, region: Region, entry: PlanEntry) => ListingParse {
  if (sweep === "hot" && adapter.parseHotListing !== undefined) return adapter.parseHotListing.bind(adapter);
  if (adapter.mode === "listing") return adapter.parseListing.bind(adapter);
  throw new Error(`${adapter.store} has no parser for ${sweep} listing pages`);
}

export interface ListingOutcome extends Omit<RefreshOutcome, "result"> {
  result: RefreshOutcome["result"] | "broken";
  /** Follow-up pages (`next`) and changed products' detail requests this read produced. */
  next: PlanEntry[];
  details: PlanEntry[];
}

async function sendAll(queue: Queue, bodies: readonly object[]): Promise<void> {
  for (let start = 0; start < bodies.length; start += QUEUE_SEND_BATCH) {
    await queue.sendBatch(bodies.slice(start, start + QUEUE_SEND_BATCH).map((body) => ({ body, contentType: "json" })));
  }
}

/** Sends follow-up work; if the send fails, frees its lease so the redelivered page sends it again. */
async function sendAllOrRelease(db: D1Database, lease: string, queue: Queue, bodies: readonly object[]): Promise<void> {
  try {
    await sendAll(queue, bodies);
  } catch (error) {
    await db.prepare("DELETE FROM job_lease WHERE name = ?").bind(lease).run();
    throw error;
  }
}

/**
 * Reads one listing page (full or HOT sweep) or one product detail, validates it and writes through
 * applyOffers. A page's `next` pages and its changed products' detail requests are produced once
 * per (sweep, page): Worker-read stores get them queued, home-line stores get them back for their
 * collector. Safe to run twice.
 */
export async function refreshListingEntry(
  env: WorkerEnv,
  adapter: StoreAdapter,
  message: PriceListingMessage | PriceDetailMessage,
  fetchEntry: EntryFetcher,
  now: () => number,
): Promise<ListingOutcome> {
  const db = env.DB;
  const { entry } = message;
  const region = adapter.regions.find((candidate) => candidate.code === message.region);
  if (region === undefined) {
    throw new Error(`Unknown region ${message.region} for ${adapter.store}`);
  }
  let parse: (body: string, region: Region, entry: PlanEntry) => ListingParse;
  if (message.kind === "price.detail") {
    if (adapter.mode !== "listing" || adapter.parseDetail === undefined) {
      throw new Error(`${adapter.store} has no product detail reads`);
    }
    parse = adapter.parseDetail.bind(adapter);
  } else {
    parse = pageParser(adapter, message.sweep);
  }
  const outcome: ListingOutcome = {
    result: "unchanged",
    storeCalls: 0,
    productsChecked: 0,
    changes: 0,
    rejected: 0,
    priceRowsWritten: 0,
    next: [],
    details: [],
  };
  const health = await getStoreHealth(db, adapter.store);
  if (isBackingOff(health, now())) {
    return { ...outcome, result: "skipped_backoff" };
  }

  const fail = async (error: unknown, at: number): Promise<ListingOutcome> => {
    if (!(error instanceof FetchFailure)) throw error;
    await recordFailure(env, adapter.store, region.code, entry.key, outcome, error.signal, at);
    if (error.blocked) {
      await recordBlock(db, adapter.store, error.signal, at);
      return { ...outcome, result: "blocked" };
    }
    if (error.signal.startsWith(BROKEN)) {
      // A retry cannot fix a changed store response; it needs an adapter fix. Ack and alert.
      console.error({ event: "price_listing_broken", store: adapter.store, region: region.code, key: entry.key, signal: error.signal });
      return { ...outcome, result: "broken" };
    }
    throw error;
  };

  let body: string | null;
  outcome.storeCalls = 1;
  try {
    body = await readEntry(adapter, fetchEntry, entry);
  } catch (error) {
    return fail(error, now());
  }
  const fetchedAt = now();

  let parsed: ListingParse = { offers: [], rejected: [] };
  if (body !== null) {
    try {
      parsed = parse(body, region, entry);
    } catch (error) {
      return fail(error, fetchedAt);
    }
  }
  const entries = parsed.offers.length + parsed.rejected.length;
  outcome.productsChecked = entries;
  outcome.rejected = parsed.rejected.length;
  if (parsed.offers.length < MIN_PARSE_RATE * entries) {
    return fail(new FetchFailure(`parse_rate_${parsed.offers.length}_of_${entries}`, true), fetchedAt);
  }
  if (body !== null && entries === 0 && (parsed.total ?? 0) > 0) {
    // The store says the listing has entries but sent none on this page. (An empty partition
    // reports 0; a page past the end is never planned, because pages come from the total.)
    return fail(new FetchFailure("empty_page_with_total", true), fetchedAt);
  }
  if (parsed.rejected.length > 0) {
    console.warn({
      event: "price_rejected",
      store: adapter.store,
      region: region.code,
      checkKey: entry.key,
      rejected: parsed.rejected.slice(0, 20),
      count: parsed.rejected.length,
    });
  }

  const rawResponses = [{ url: entry.url, body: body ?? "" }];
  const applied = await applyOffers(env, adapter, {
    region: region.code,
    checkKey: entry.key,
    offers: parsed.offers,
    unconfirmedIds: parsed.rejected.map((rejected) => rejected.productId),
    rawResponses,
    bodyHash: await sha256Hex(JSON.stringify(rawResponses)),
    fetchedAt,
  });
  outcome.changes = applied.changes;
  outcome.priceRowsWritten = applied.priceRowsWritten;
  outcome.result = applied.changes > 0 ? "written" : "unchanged";
  await recordSlugs(db, adapter.store, parsed.offers, applied.changedProductIds);

  if (message.kind === "price.listing") {
    const detailRequest = adapter.mode === "listing" ? adapter.detailRequest?.bind(adapter) : undefined;
    const detailIds = detailRequest ? applied.changedProductIds : [];
    const next = parsed.next ?? [];
    // One set of follow-up work per (sweep, page), even if this message is delivered twice.
    const lease = `listing:${adapter.store}:${region.code}:${message.sweep}:${entry.key}:${message.sweepAt}`;
    if ((next.length > 0 || detailIds.length > 0) && (await acquireLease(db, lease, fetchedAt, DAY_MS))) {
      outcome.next = next;
      outcome.details = detailIds.map((id) => detailRequest!(id, region));
      if (adapter.fetchStep === "direct") {
        await sendAllOrRelease(db, lease, env.REFRESH_QUEUE, [
          ...outcome.next.map((page): PriceListingMessage => ({ ...message, entry: page, first: false })),
          ...outcome.details.map(
            (detail): PriceDetailMessage => ({
              kind: "price.detail",
              store: adapter.store,
              region: region.code,
              entry: detail,
              sweepAt: message.sweepAt,
            }),
          ),
        ]);
      }
    }
  }

  await recordRecovery(db, health, fetchedAt);
  await addRefreshDay(db, utcDay(fetchedAt), adapter.store, region.code, {
    storeCalls: outcome.storeCalls,
    productsChecked: outcome.productsChecked,
    unchangedBodies: 0,
    changes: outcome.changes,
    rejected: outcome.rejected,
    failures: 0,
    priceRowsWritten: outcome.priceRowsWritten,
    checkRowsWritten: applied.checkRowsWritten,
    bookkeepingBatches: 1,
  });
  return outcome;
}

/**
 * Keeps the store's URL slug for products whose state changed in this read (a new product always
 * has), for stores whose product pages are addressed by slug. Rows change only when the slug does.
 */
async function recordSlugs(db: D1Database, store: string, offers: readonly Offer[], changedIds: readonly string[]): Promise<void> {
  const changed = new Set(changedIds);
  const slugs = offers.filter((offer) => changed.has(offer.productId) && offer.meta?.slug);
  if (slugs.length === 0) return;
  const upsert = db.prepare(
    `INSERT INTO store_product_slug (store, product_id, slug) VALUES (?1, ?2, ?3)
     ON CONFLICT (store, product_id) DO UPDATE SET slug = excluded.slug WHERE slug <> excluded.slug`,
  );
  await db.batch(slugs.map((offer) => upsert.bind(store, offer.productId, offer.meta!.slug!)));
}

export interface CanaryState {
  store: string;
  streak_started_at: number | null;
  last_run_at: number;
  last_pass_at: number | null;
  last_failure: string | null;
  runs: number;
  passes: number;
  enabled_at: number | null;
}

export function getCanaryState(db: D1Database, store: string): Promise<CanaryState | null> {
  return db.prepare("SELECT * FROM store_canary WHERE store = ?").bind(store).first<CanaryState>();
}

/**
 * Whether a store may run its sweeps and refreshes: always for a store without a canary, and
 * for a store with one only after its canary passed for 24 h without a break.
 */
export async function canaryGateOpen(db: D1Database, adapter: StoreAdapter): Promise<boolean> {
  if (adapter.canary === undefined) return true;
  return (await getCanaryState(db, adapter.store))?.enabled_at != null;
}

/** The next canary state after a run: pure, so the 24 h gate can be tested without a clock. */
export function nextCanaryState(
  previous: CanaryState | null,
  store: string,
  passed: boolean,
  failure: string | null,
  at: number,
): CanaryState {
  const base: CanaryState = previous ?? {
    store,
    streak_started_at: null,
    last_run_at: at,
    last_pass_at: null,
    last_failure: null,
    runs: 0,
    passes: 0,
    enabled_at: null,
  };
  if (!passed) {
    return { ...base, streak_started_at: null, last_run_at: at, last_failure: failure, runs: base.runs + 1 };
  }
  const unbroken =
    base.streak_started_at !== null && base.last_pass_at !== null && base.last_run_at === base.last_pass_at && at - base.last_pass_at <= CANARY_MAX_GAP_MS;
  const streakStartedAt = unbroken ? (base.streak_started_at as number) : at;
  return {
    ...base,
    streak_started_at: streakStartedAt,
    last_run_at: at,
    last_pass_at: at,
    runs: base.runs + 1,
    passes: base.passes + 1,
    enabled_at: base.enabled_at ?? (at - streakStartedAt >= CANARY_GATE_MS ? at : null),
  };
}

export interface CanaryOutcome {
  passed: boolean;
  failures: string[];
  storeCalls: number;
  productsChecked: number;
  enabledAt: number | null;
}

/**
 * Runs a store's live canary and advances its 24 h ship gate. The state update is conditional on
 * the row the run read (optimistic: a concurrent run makes this one a no-op instead of
 * overwriting a failure). A failed canary alerts in Workers Logs.
 */
export async function runCanary(
  env: WorkerEnv,
  adapter: StoreAdapter,
  message: PriceCanaryMessage,
  fetchEntry: EntryFetcher,
  now: () => number,
): Promise<CanaryOutcome> {
  const canary = adapter.canary;
  if (canary === undefined) throw new Error(`${adapter.store} has no canary`);
  const previous = await getCanaryState(env.DB, adapter.store);
  let failures: string[];
  let storeCalls = 0;
  let productsChecked = 0;
  let blockSignal: string | null = null;
  try {
    const result = await canary.call(
      adapter,
      async (entry) => {
        storeCalls += 1;
        const body = await readEntry(adapter, fetchEntry, entry);
        if (body === null) throw new FetchFailure(`canary_empty_${entry.key}`, false);
        return body;
      },
      now(),
    );
    failures = result.failures;
    productsChecked = result.productsChecked;
  } catch (error) {
    if (!(error instanceof FetchFailure)) throw error;
    failures = [error.signal];
    if (error.blocked) blockSignal = error.signal;
  }
  const at = now();
  const passed = failures.length === 0;
  const next = nextCanaryState(previous, adapter.store, passed, passed ? null : failures.slice(0, 5).join("; ").slice(0, 1000), at);
  const bindings = [next.store, next.streak_started_at, next.last_run_at, next.last_pass_at, next.last_failure, next.runs, next.passes, next.enabled_at];
  const written =
    previous === null
      ? await env.DB.prepare(
          `INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, last_failure, runs, passes, enabled_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT (store) DO NOTHING`,
        )
          .bind(...bindings)
          .run()
      : await env.DB.prepare(
          `UPDATE store_canary SET streak_started_at = ?2, last_run_at = ?3, last_pass_at = ?4, last_failure = ?5,
             runs = ?6, passes = ?7, enabled_at = ?8
           WHERE store = ?1 AND runs = ?9 AND last_run_at = ?10`,
        )
          .bind(...bindings, previous.runs, previous.last_run_at)
          .run();
  if (written.meta.changes === 0) {
    console.warn({ event: "price_canary_raced", store: adapter.store });
  }
  if (blockSignal !== null) await recordBlock(env.DB, adapter.store, `canary_${blockSignal}`, at);
  if (!passed) {
    console.error({ event: "price_canary_failed", store: adapter.store, failures: failures.slice(0, 20), scheduledAt: message.scheduledAt });
  } else if (previous?.enabled_at == null && next.enabled_at !== null) {
    console.log({ event: "price_canary_gate_opened", store: adapter.store, streakStartedAt: next.streak_started_at });
  }
  return { passed, failures, storeCalls, productsChecked, enabledAt: next.enabled_at };
}

export interface DueSweepPage {
  sweep: SweepKind;
  region: string;
  entry: PlanEntry;
}

export interface DueListingWork {
  canary: boolean;
  /** Plan entries of every sweep that is due. */
  pages: DueSweepPage[];
}

/**
 * What is due for one store, whatever its mode: the canary every 6 h (if it has one) and, once
 * the canary gate is open, a full sweep every `sweepEveryMs` (listing stores) and a HOT sweep
 * every `hotSweepEveryMs` (any store with HOT hooks). Each is handed out once per period
 * (job_lease), whoever asks.
 */
export async function dueListingWork(env: WorkerEnv, adapter: StoreAdapter, now: number): Promise<DueListingWork> {
  const work: DueListingWork = { canary: false, pages: [] };
  if (adapter.canary !== undefined) {
    work.canary = await acquireLease(env.DB, `canary:${adapter.store}:${Math.floor(now / CANARY_EVERY_MS)}`, now, CANARY_EVERY_MS);
  }
  if (!(await canaryGateOpen(env.DB, adapter))) return work;
  const sweeps: { sweep: SweepKind; everyMs: number; plan: (region: Region) => PlanEntry[] }[] = [];
  if (adapter.mode === "listing") {
    sweeps.push({ sweep: "full", everyMs: adapter.sweepEveryMs, plan: (region) => adapter.listingPlan(region) });
  }
  const hotPlan = adapter.hotListingPlan;
  if (hotPlan !== undefined && adapter.hotSweepEveryMs !== undefined) {
    sweeps.push({ sweep: "hot", everyMs: adapter.hotSweepEveryMs, plan: (region) => hotPlan.call(adapter, region) });
  }
  for (const { sweep, everyMs, plan } of sweeps) {
    const slot = Math.floor(now / everyMs);
    for (const region of adapter.regions) {
      if (!(await acquireLease(env.DB, `${sweep}:${adapter.store}:${region.code}:${slot}`, now, everyMs))) continue;
      work.pages.push(...plan(region).map((entry) => ({ sweep, region: region.code, entry })));
    }
  }
  return work;
}

/**
 * What the hourly scheduler queues for a store the Worker reads itself. Home-line stores
 * (fetchStep `home_proxy`) get the same work through their collector.
 */
export async function dueListingMessages(
  env: WorkerEnv,
  adapter: StoreAdapter,
  now: number,
): Promise<(PriceListingMessage | PriceCanaryMessage)[]> {
  if (adapter.fetchStep !== "direct") return [];
  const work = await dueListingWork(env, adapter, now);
  const messages: (PriceListingMessage | PriceCanaryMessage)[] = [];
  if (work.canary) messages.push({ kind: "price.canary", store: adapter.store, scheduledAt: now });
  for (const page of work.pages) {
    messages.push({
      kind: "price.listing",
      store: adapter.store,
      region: page.region,
      entry: page.entry,
      sweep: page.sweep,
      sweepAt: now,
      first: true,
    });
  }
  return messages;
}
