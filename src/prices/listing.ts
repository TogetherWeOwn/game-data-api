import { isResellerLinkedProvider, isStoreLinkedProvider } from "../catalog/model";
import { linkStoreProducts, storeProductsFromOffers } from "../catalog/storelinks";
import { linkResellerPage } from "./slugs";
import { recordSlugs } from "./slugstore";
import { eshopPriceIngestEnabled, type WorkerEnv } from "../env";
import { GOG_PILOT_DAY_MS, gogPilotCanaryReceipt, gogPilotWarmupDay } from "../stores/gog/pilot-window";
import { challengeSignal, isBlockStatus, isLoginUrl } from "./block-signals";
import { readConditionalGet } from "./conditional";
import { DAY_MS, HOUR_MS, sha256Hex, stateKey, utcDay } from "./engine";
import { followupClaimStatements, settleFollowup, stageHomeFollowup } from "./followups";
import { getStoreHealth, isBackingOff, recordBlock, recordRecovery, type StoreHealth } from "./health";
import { acquireLease } from "./lease";
import {
  IMMEDIATE_FOLLOWUP_LIMIT, queueListingDispatch, sendListingMessages, stageListingPages, stagePsnDetails,
} from "./listing-dispatch";
import {
  addRefreshDay,
  applyOffers,
  fetchStoreResponse,
  isKeyedSteamWebApi,
  MAX_BODY_BYTES,
  readBounded,
  readStoreJson,
  recordFailure,
  type RecordRefreshDay,
  type RefreshOutcome,
} from "./refresh";
import { isObservedSaleOpen } from "./observed-sale";
import { isStoreSaleActive } from "./sale-calendar";
import {
  FetchFailure,
  MissingRelayBody,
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
/** More follow-ups than this from one page is a runaway continuation, not a listing. */
const MAX_NEXT_PER_PAGE = 1000;
const FETCH_TIMEOUT_MS = 20_000;
const USER_AGENT = "Mozilla/5.0 (compatible; GameDataAPI/0.1; price refresh)";
/** Regular canary cadence outside a sale once a store's gate is open (pipeline §3a). */
export const CANARY_EVERY_MS = 6 * HOUR_MS;
/** A store's sweeps and refreshes start once its canary has passed this many runs in a row. */
export const CANARY_GATE_RUNS = 6;
/** Signal prefix of `broken` responses (a retired query hash, a changed page): alert, no back-off, no retry. */
const BROKEN = "broken";

class RetiredListing extends FetchFailure {
  constructor(readonly replacement: PlanEntry) {
    super(`${BROKEN}_listing_rotated_again`, false);
  }
}

/** Sends one plan entry: its method, headers and body, never following a redirect. */
export type EntryFetcher = (entry: PlanEntry, signal?: AbortSignal) => Promise<Response>;
type EntryReader = (entry: PlanEntry) => Promise<string | null>;
/** Prepares a listing request at consumption time, with any prerequisite reads counted. */
export type EntryAuthorizer = (entry: PlanEntry, read: EntryReader) => Promise<PlanEntry>;

export const defaultEntryFetcher: EntryFetcher = (entry, signal) =>
  fetch(entry.url, {
    method: entry.init?.method ?? "GET",
    headers: { Accept: "application/json", "User-Agent": USER_AGENT, ...entry.init?.headers },
    body: entry.init?.body,
    redirect: "manual",
    signal: signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

/**
 * Reads one entry. With `classify` the adapter judges the raw response (`blocked` backs the store
 * off, `broken` fails without back-off, `empty` is a valid page without offers, returned as null);
 * without it, core's fetchStoreBody rules apply (any non-200, redirect or non-JSON body is a block).
 */
export async function readEntry(adapter: StoreAdapter, fetchEntry: EntryFetcher, entry: PlanEntry, signal?: AbortSignal): Promise<string | null> {
  return readEntryResponse(adapter, await fetchStoreResponse(() => fetchEntry(entry, signal)), entry.url);
}

async function readEntryResponse(adapter: StoreAdapter, response: Response, url: string): Promise<string | null> {
  if (adapter.classify === undefined) return readStoreJson(response, MAX_BODY_BYTES, url);
  if (isBlockStatus(response.status)) {
    await response.body?.cancel();
    throw new FetchFailure(`classified_blocked_${response.status}`, true);
  }
  let body: string;
  try {
    body = await readBounded(response, adapter.maxBodyBytes ?? MAX_BODY_BYTES);
  } catch (error) {
    throw error instanceof FetchFailure ? error : new FetchFailure("body_read_error", true);
  }
  const challenge = challengeSignal(response.headers, body);
  if (challenge !== null) throw new FetchFailure(challenge, true);
  const location = response.headers.get("Location");
  const verdict = adapter.classify({ status: response.status, location, body });
  // An adapter may recognize a redirect that carries no data (e.g. Battle.net's anonymous SSO probe).
  if (verdict !== "empty" && response.status >= 300 && response.status < 400 && isLoginUrl(location, url)) {
    throw new FetchFailure("login_redirect", true);
  }
  if (verdict === "blocked") throw new FetchFailure(`classified_blocked_${response.status}`, true);
  if (verdict === "broken") throw new FetchFailure(`${BROKEN}_${response.status}`, false);
  return verdict === "empty" ? null : body;
}

/** How a page of this sweep is read: HOT pages through `parseHotListing` where the adapter has one. */
function pageParser(adapter: StoreAdapter, sweep: SweepKind): (body: string, region: Region, entry: PlanEntry, fetchedAt: number) => ListingParse {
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
  options: {
    requireOpenGate?: boolean;
    onReadComplete?: () => void;
    health?: StoreHealth | null;
    recordDay?: RecordRefreshDay;
    authorizeEntry?: EntryAuthorizer;
    healthScope?: string;
    observedAt?: number;
    crossCheckKeys?: string[];
  } = {},
): Promise<ListingOutcome> {
  const db = env.DB;
  const { entry } = message;
  const region = adapter.regions.find((candidate) => candidate.code === message.region);
  if (region === undefined) {
    throw new Error(`Unknown region ${message.region} for ${adapter.store}`);
  }
  let parse: (body: string, region: Region, entry: PlanEntry, fetchedAt: number) => ListingParse;
  if (message.kind === "price.detail") {
    if (adapter.mode !== "listing" || adapter.parseDetail === undefined) {
      throw new Error(`${adapter.store} has no product detail reads`);
    }
    parse = adapter.parseDetail.bind(adapter);
  } else {
    parse = pageParser(adapter, message.sweep);
  }
  const signalOnly = adapter.mode === "listing" && adapter.listingIsSignalOnly === true;
  const productPage = signalOnly && message.kind === "price.detail";
  const identityListing = signalOnly && !productPage && adapter.resolveLegacyDetail !== undefined;
  const resolveLegacyDetail = productPage && entry.productUuid === undefined ? adapter.resolveLegacyDetail : undefined;
  // A signal-only store's product pages write no check row (their products are confirmed by the
  // listing rows), so the store keeps one row per index slice for every price read to scan.
  const checkKey = productPage ? null : entry.key;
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
  const healthScope = options.healthScope ?? adapter.store;
  const health = options.health === undefined ? await getStoreHealth(db, healthScope) : options.health;
  if (isBackingOff(health, now())) {
    return { ...outcome, result: "skipped_backoff" };
  }

  const fail = async (error: unknown, at: number): Promise<ListingOutcome> => {
    if (!(error instanceof FetchFailure)) throw error;
    await recordFailure(env, adapter.store, region.code, checkKey, outcome, error.signal, at, error.blocked, options.recordDay);
    if (error.blocked) {
      await recordBlock(db, healthScope, error.signal, at, entryFetchStep(adapter, entry));
      return { ...outcome, result: "blocked" };
    }
    if (error.signal.startsWith(BROKEN)) {
      // A retry cannot fix a changed store response; it needs an adapter fix. Ack and alert.
      if (adapter.fetchStep === "home_proxy" && message.kind === "price.listing") {
        // Consuming the ticket alone would let the next poll issue a new ticket after expiry.
        await settleFollowup(db, adapter.store, message, at).run();
      }
      console.error({ event: "price_listing_broken", store: adapter.store, region: region.code, key: entry.key, signal: error.signal });
      return { ...outcome, result: "broken" };
    }
    throw error;
  };

  // PSN details confirm a listing's new price or membership offer. Read the small body
  // directly so large fan-outs do not need a separate R2 lookup for every product.
  const psnDetail = adapter.store === "psn" && message.kind === "price.detail";
  // Old Discover jobs share one ordinary fetch budget across the lookup and product read.
  const legacyDeadline = resolveLegacyDetail === undefined ? undefined : AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let observed: { body: string | null; fetchedAt: number; notModifiedReads: number };
  let observedEntry = entry;
  const readPrerequisite: EntryReader = (request) => {
    legacyDeadline?.throwIfAborted();
    outcome.storeCalls += 1;
    return readEntry(adapter, fetchEntry, request, legacyDeadline);
  };
  const read = async (request: PlanEntry) => {
    legacyDeadline?.throwIfAborted();
    outcome.storeCalls += 1;
    const direct = adapter.fetchStep === "direct" || adapter.readsDirectly?.(entry) === true;
    const readResponse = async (response: Response) => {
      if (response.status === 409 && message.kind === "price.listing" && adapter.replaceConflictedListing) {
        const replacement = adapter.replaceConflictedListing(request, region, await readBounded(response, 1024));
        if (replacement !== null) throw new RetiredListing(replacement);
        throw new FetchFailure("http_409", false);
      }
      return readEntryResponse(adapter, response, request.url);
    };
    return !psnDetail && direct && request.init?.method !== "POST" && request.init?.body === undefined && !isKeyedSteamWebApi(request.url)
      ? readConditionalGet(
          env.DATA, adapter.store, region.code, request.url, new Headers(request.init?.headers),
          (conditional) => fetchStoreResponse(() => fetchEntry(conditional
            ? { ...request, init: { ...request.init, headers: { ...request.init?.headers, ...conditional } } }
            : request, legacyDeadline)),
          readResponse,
          now,
        )
      : { body: await readResponse(await fetchStoreResponse(() => fetchEntry(request, legacyDeadline))), fetchedAt: now(), notModifiedReads: 0 };
  };
  try {
    if (resolveLegacyDetail) {
      observedEntry = await resolveLegacyDetail(entry, region, readPrerequisite);
    }
    const request = options.authorizeEntry === undefined ? observedEntry : await options.authorizeEntry(observedEntry, readPrerequisite);
    try {
      observed = await read(request);
    } catch (error) {
      if (!(error instanceof RetiredListing)) throw error;
      observedEntry = error.replacement;
      observed = await read(observedEntry);
    }
  } catch (error) {
    if (legacyDeadline?.aborted) {
      // Ack the spent compatibility job. The next listing supplies the UUID directly.
      return fail(new FetchFailure("broken_detail_identity_lookup_deadline", false), now());
    }
    return fail(error, now());
  }
  const { body } = observed;
  const fetchedAt = options.observedAt ?? observed.fetchedAt;
  const { crossCheckKeys } = options;

  let parsed: ListingParse = { offers: [], rejected: [] };
  if (body !== null) {
    try {
      parsed = parse(body, region, observedEntry, fetchedAt);
    } catch (error) {
      return fail(error, observed.fetchedAt);
    }
  }
  const entries = parsed.offers.length + parsed.rejected.length;
  outcome.productsChecked = entries;
  outcome.rejected = parsed.rejected.length;
  // A signal-only store's product page validates one product, and its `classify` already turns
  // block pages into blocks: a rejection leaves that product pending (stale after 72 h) instead of
  // backing the whole store off.
  if (!productPage && parsed.offers.length < MIN_PARSE_RATE * entries) {
    return fail(new FetchFailure(`parse_rate_${parsed.offers.length}_of_${entries}`, true), observed.fetchedAt);
  }
  if (body !== null && entries === 0 && !parsed.confirmedEmpty) {
    // The store says this page should have entries but sent none.
    if ((parsed.total ?? 0) > 0) return fail(new FetchFailure("empty_page_with_total", true), fetchedAt);
    if (
      parsed.total === undefined && !parsed.next?.length &&
      await pageHadPrice(db, adapter.store, region.code, checkKey, entry, readStart(message, fetchedAt))
    ) {
      return fail(new FetchFailure("empty_previously_priced_page", true), fetchedAt);
    }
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

  if (parsed.next !== undefined && parsed.next.length > MAX_NEXT_PER_PAGE) {
    return fail(new FetchFailure(`${BROKEN}_too_many_next`, false), fetchedAt);
  }
  // Let a successful probe clear expired back-off before the next read can record another block.
  if (health?.state !== "blocked") options.onReadComplete?.();
  if (region.code === adapter.regions[0]?.code) {
    // Slugs are store-wide: kept from one region, before prices, so a retry rewrites them too.
    await recordSlugs(db, adapter.store, parsed.offers, fetchedAt);
  }

  const detailBudget = adapter.mode === "listing" ? (adapter.detailsPerPage ?? Infinity) : Infinity;
  const signals =
    signalOnly && message.kind === "price.listing"
      ? await listingSignals(db, adapter.store, region.code, entry.key, parsed.offers, fetchedAt, detailBudget, adapter.signalRevalidateAfterMs ?? SIGNAL_REVALIDATE_AFTER_MS)
      : null;
  // A product page read after a newer read of it was accepted is stale: it writes nothing.
  if (productPage && (await pageReadSuperseded(db, adapter.store, region.code, entry, readStart(message, fetchedAt)))) {
    return { ...outcome, productsChecked: entries, result: "unchanged" };
  }

  // Follow-up work is written down before the prices commit, so a failed send cannot lose it:
  // after a commit the same offers look unchanged and would produce no detail reads.
  const dispatchName =
    message.kind === "price.listing" ? `listing:${adapter.store}:${region.code}:${message.sweep}:${entry.key}:${message.sweepAt}` : null;
  const before: D1PreparedStatement[] = [];
  if (message.kind === "price.listing" && dispatchName !== null && (!identityListing || !signals?.superseded)) {
    const detailRequest = adapter.mode === "listing" ? adapter.detailRequest?.bind(adapter) : undefined;
    const next = parsed.next ?? [];
    // One read per detail key: products of one game map to the same detail, and a detail this
    // entry is (a recheck reading details as listing pages) or already queues as `next` is skipped.
    const planned = new Set([entry.key, ...next.map((page) => page.key)]);
    let details: PlanEntry[] = [];
    if (detailRequest) {
      const metaByProduct = new Map(parsed.offers.map((offer) => [offer.productId, offer.meta]));
      const candidates = signals !== null ? signals.pending : await detailCandidates(db, adapter.store, region.code, parsed);
      details = [...new Map(candidates
        .map((id) => detailRequest(id, region, metaByProduct.get(id)))
        .filter((detail) => !planned.has(detail.key))
        .map((detail) => [detail.key, detail])).values()];
    }
    if (next.length > 0 || details.length > 0) {
      // Merge unsent work on retries. UUID-bound plans stage with the signal transaction so losing
      // an ordering race also loses the proposed detail identity. A newer UUID can reopen a claim.
      const pending = await db
        .prepare("SELECT payload FROM listing_dispatch WHERE name = ?1 AND sent_at IS NULL")
        .bind(dispatchName)
        .first<string>("payload");
      const merged = mergePlanned(pending === null ? null : (JSON.parse(pending) as Planned), { next, details });
      const stage = db
        .prepare(
          identityListing
            ? `INSERT INTO listing_dispatch (name, payload, created_at)
               SELECT ?1, ?2, ?3 WHERE NOT EXISTS (
                 SELECT 1 FROM price_check WHERE store = ?4 AND region = ?5 AND check_key = ?6 AND last_success_at >= ?3
               )
               ON CONFLICT (name) DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at, sent_at = NULL
               WHERE listing_dispatch.created_at < excluded.created_at AND (
                 listing_dispatch.sent_at IS NULL OR EXISTS (
                   SELECT 1 FROM json_each(excluded.payload, '$.details') AS detail
                   WHERE NOT EXISTS (
                     SELECT 1 FROM json_each(listing_dispatch.payload, '$.details') AS sent
                     WHERE sent.value->>'key' = detail.value->>'key'
                       AND sent.value->>'productUuid' = detail.value->>'productUuid'
                   )
                 )
               )`
            : `INSERT INTO listing_dispatch (name, payload, created_at) VALUES (?1, ?2, ?3)
               ON CONFLICT (name) DO UPDATE SET payload = excluded.payload WHERE listing_dispatch.sent_at IS NULL`,
        )
        .bind(dispatchName, JSON.stringify(merged), fetchedAt, ...(identityListing ? [adapter.store, region.code, entry.key] : []));
      if (identityListing) before.push(stage);
      else await stage.run();
    }
  }

  // The signal bookkeeping commits in the prices' own transaction, so neither survives without the
  // other.
  const signalsDue = signals !== null && !signals.superseded;
  const readAt = readStart(message, fetchedAt);
  const signalWrite = signalsDue
    ? signalsStatement(db, adapter.store, region.code, entry.key, parsed.offers, fetchedAt, identityListing)
    : null;
  if (identityListing && signalWrite !== null) before.push(signalWrite);
  const after = signalWrite !== null && !identityListing
    ? [signalWrite]
    : productPage
      ? [pageReadStatement(db, adapter.store, region.code, observedEntry, parsed.offers, readAt)]
      : [];
  const fullListing = message.kind === "price.listing" && message.sweep === "full";
  const home = parsed.homeFollowup;
  if (fullListing && home !== undefined && eshopPriceIngestEnabled(env)) {
    const job = { region: region.code, sweep: message.sweep, sweepAt: message.sweepAt, ...home };
    after.push(stageHomeFollowup(db, adapter.store, job, fetchedAt));
  }
  const confirmedSignals = identityListing && signals?.confirmed.length ? new Set(signals.confirmed) : null;
  const rawResponses = [{ url: observedEntry.url, body: body ?? "" }];
  const applied = await applyOffers(env, adapter, {
    region: region.code,
    // A product page's own key orders nothing (no row is written): see `recordCheck`.
    checkKey: checkKey ?? entry.key,
    recordCheck: !productPage,
    // A signal-only listing writes no price: it confirms the products its pages already validated.
    offers: signals === null ? parsed.offers : [],
    confirmedIds: signals?.confirmed,
    confirmedSignalKeys: confirmedSignals !== null
      ? Object.fromEntries(parsed.offers.filter((offer) => confirmedSignals.has(offer.productId))
        .map((offer) => [offer.productId, listingSignalKey(offer)]))
      : undefined,
    // A product page writes only while no newer read of its product is recorded.
    ...(productPage && { pageReadAt: readAt }),
    ...(productPage && { pageProductUuid: observedEntry.productUuid }),
    before,
    after: after.filter((statement) => statement !== null),
    unconfirmedIds: [...parsed.rejected.map((rejected) => rejected.productId), ...(parsed.omittedIds ?? [])],
    rawResponses,
    conditionalArchive: psnDetail,
    crossCheckKeys: crossCheckKeys === undefined ? undefined : () => crossCheckKeys,
    observationFetchStep: entryFetchStep(adapter, entry),
    notModifiedReads: observed.notModifiedReads,
    bodyHash: await sha256Hex(JSON.stringify(rawResponses)),
    fetchedAt,
    requireOpenGate: options.requireOpenGate,
  });
  outcome.changes = applied.changes;
  outcome.priceRowsWritten = applied.priceRowsWritten;
  outcome.result = applied.changes > 0 ? "written" : "unchanged";

  // Stores IGDB has no ids for link their games to the catalog from full sweeps (#10).
  if (fullListing && isStoreLinkedProvider(adapter.store)) {
    try {
      await linkStoreProducts(db, adapter.store, storeProductsFromOffers(parsed.offers), fetchedAt);
    } catch (error) {
      // A catalog link is never worth losing a price read over; the next full sweep retries it.
      console.log({ event: "store_link_failed", store: adapter.store, key: entry.key, error: String(error) });
    }
  }
  // EA's edition SKUs come from detail reads, both after a price change and in the daily recheck.
  // Battle.net shares product IDs across locales. Use the US listing for catalog titles so a
  // localized price read cannot erase or replace a link for the same product.
  const catalogLocale = adapter.store !== "battlenet" || region.code === "us";
  const linksFromPage = catalogLocale && (adapter.store === "ea" || fullListing);
  if (linksFromPage && isResellerLinkedProvider(adapter.store)) {
    try {
      const superseded = signals?.superseded ?? (await checkSuperseded(db, adapter.store, region.code, entry.key, fetchedAt));
      if (!superseded) await linkResellerPage(env, adapter, parsed.offers, fetchedAt);
    } catch (error) {
      console.log({ event: "store_link_failed", store: adapter.store, key: entry.key, error: String(error) });
    }
  }

  if (dispatchName !== null && message.kind === "price.listing") {
    // Claim the row before sending, so concurrent deliveries cannot both send it; a failed send
    // un-claims it for the redelivered read. Checked on every read of the page in this sweep,
    // also when the retry's own parse has nothing new (its prices already committed).
    // A home-line store's follow-ups are written down for re-issue in the same transaction.
    const followups =
      adapter.fetchStep === "home_proxy" && message.kind === "price.listing"
        ? followupClaimStatements(db, adapter.store, { region: region.code, sweep: message.sweep, sweepAt: message.sweepAt }, dispatchName, entry, fetchedAt)
        : [];
    const direct = adapter.fetchStep === "direct";
    const paceDetails = direct && adapter.store === "psn";
    const canPacePages = direct && !paceDetails;
    const results = await db.batch<{ payload: string; created_at: number }>([
      ...followups,
      ...(canPacePages ? [stageListingPages(db, dispatchName, message, fetchedAt)] : []),
      ...(paceDetails ? [stagePsnDetails(db, dispatchName, message, fetchedAt)] : []),
      db.prepare("UPDATE listing_dispatch SET sent_at = ?2 WHERE name = ?1 AND sent_at IS NULL RETURNING payload, created_at").bind(dispatchName, fetchedAt),
    ]);
    const claim = results.at(-1)?.results[0];
    if (claim !== undefined) {
      const planned = JSON.parse(claim.payload) as Planned;
      outcome.next = planned.next;
      outcome.details = planned.details;
      if (direct) {
        const pacePages = canPacePages && planned.next.length > IMMEDIATE_FOLLOWUP_LIMIT;
        try {
          await sendListingMessages(env.REFRESH_QUEUE, [
            ...(pacePages ? [] : planned.next).map((page): PriceListingMessage => ({ ...message, entry: page, first: false })),
            ...(paceDetails ? [] : planned.details).map(
              (detail): PriceDetailMessage => ({
                kind: "price.detail",
                store: adapter.store,
                region: region.code,
                entry: detail,
                sweepAt: message.sweepAt,
              }),
            ),
          ]);
          if (pacePages || (paceDetails && planned.details.length > 0)) {
            await queueListingDispatch(env.REFRESH_QUEUE);
          }
          if (pacePages) {
            console.log({ event: "price_listing_paced", store: adapter.store, region: region.code, pages: planned.next.length });
          }
        } catch (error) {
          await db.prepare("UPDATE listing_dispatch SET sent_at = NULL WHERE name = ?1 AND created_at = ?2 AND sent_at = ?3")
            .bind(dispatchName, claim.created_at, fetchedAt).run();
          throw error;
        }
      }
      if (signalOnly) {
        await recordAttempts(db, adapter.store, region.code, planned.details, identityListing ? claim.created_at : fetchedAt);
      }
    }
  }

  await recordRecovery(db, health, observed.fetchedAt);
  const recordDay = options.recordDay ?? addRefreshDay.bind(null, db);
  await recordDay(utcDay(fetchedAt), adapter.store, region.code, {
    storeCalls: outcome.storeCalls,
    productsChecked: outcome.productsChecked,
    unchangedBodies: 0,
    changes: outcome.changes,
    rejected: outcome.rejected,
    failures: 0,
    priceRowsWritten: outcome.priceRowsWritten,
    checkRowsWritten: applied.checkRowsWritten,
    bookkeepingBatches: 1,
    notModifiedReads: observed.notModifiedReads,
  });
  return outcome;
}

interface Planned {
  next: PlanEntry[];
  details: PlanEntry[];
}

/**
 * Union by entry key; the newer read's entry wins for a key both have. Detail reads stay within
 * one page's budget across retries: the newer read's come first, then the older read's that fit.
 */
function mergePlanned(older: Planned | null, newer: Planned): Planned {
  const union = (a: PlanEntry[], b: PlanEntry[]) => [...new Map([...a, ...b].map((entry) => [entry.key, entry])).values()];
  // Newer first, and a key both reads have keeps the newer read's request.
  const details = new Map<string, PlanEntry>();
  for (const entry of [...newer.details, ...(older?.details ?? [])]) if (!details.has(entry.key)) details.set(entry.key, entry);
  return {
    next: older === null ? newer.next : union(older.next, newer.next),
    details: [...details.values()].slice(0, MAX_NEXT_PER_PAGE),
  };
}

/**
 * Products on this page whose state differs from what is stored: the detail reads to make. A
 * superset is fine (an extra product page read), so the sale end, which core resolves at commit,
 * only counts when this read reports one.
 */
/** Changed products plus the adapter's own `detailIds` from this page's offers, once each. */
async function detailCandidates(db: D1Database, store: string, region: string, parsed: ListingParse): Promise<string[]> {
  const ids = new Set((await changedCandidates(db, store, region, parsed.offers)).slice(0, MAX_NEXT_PER_PAGE));
  const onPage = new Set(parsed.offers.map((offer) => offer.productId));
  for (const id of parsed.detailIds ?? []) {
    if (ids.size >= MAX_NEXT_PER_PAGE) break;
    if (onPage.has(id)) ids.add(id);
  }
  return [...ids];
}

async function changedCandidates(db: D1Database, store: string, region: string, offers: readonly Offer[]): Promise<string[]> {
  if (offers.length === 0) return [];
  const stored = await db
    .prepare(
      `SELECT product_id, state_key FROM price_current
       WHERE store = ?1 AND region = ?2 AND product_id IN (SELECT value FROM json_each(?3))`,
    )
    .bind(store, region, JSON.stringify(offers.map((offer) => offer.productId)))
    .all<{ product_id: string; state_key: string }>();
  const known = new Map(stored.results.map((row) => [row.product_id, row.state_key]));
  return offers
    .filter((offer) => {
      const key = known.get(offer.productId);
      if (key === undefined) return true;
      if (offer.status !== "priced") return key !== offer.status;
      if (!key.startsWith(stateKey({ ...offer, saleEndsAt: null }))) return true;
      // A reported end, including an explicit "no end" (null), must match; an unreported one may not.
      return offer.saleEndsAt !== undefined && key !== stateKey(offer);
    })
    .map((offer) => offer.productId);
}

/** A page read older than this no longer lets an unchanged listing confirm its price. */
export const SIGNAL_CONFIRM_MAX_AGE_MS = 35 * DAY_MS;
/**
 * Revalidate a stable product page weekly, within the store's existing page-read budget.
 */
export const SIGNAL_REVALIDATE_AFTER_MS = 7 * DAY_MS;
/** After a page read is asked for, the product waits a day per attempt (at most a week). */
const SIGNAL_ATTEMPT_BACKOFF_MS = DAY_MS;
const SIGNAL_ATTEMPT_BACKOFF_MAX = 7;
/** Share of a page's budget kept for products never read, while any are left. */
const FIRST_READ_SHARE = 1 / 3;

/** The earliest the store can have been read: when the read was asked for, else its arrival. */
function readStart(message: PriceListingMessage | PriceDetailMessage, fetchedAt: number): number {
  return message.kind === "price.detail" && message.requestedAt !== undefined ? Math.min(message.requestedAt, fetchedAt) : fetchedAt;
}

function productOfPage(entry: PlanEntry): string | undefined {
  return /:product:(.+)$/.exec(entry.key)?.[1];
}

/** Look up price evidence only when the parser returned no evidence of what happened. */
async function pageHadPrice(
  db: D1Database, store: string, region: string, checkKey: string | null, entry: PlanEntry, at: number,
): Promise<boolean> {
  if (checkKey === null) {
    const productId = productOfPage(entry);
    if (productId === undefined) return false;
    return (await db.prepare(
      `SELECT 1 FROM price_current
       WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND status = 'priced' AND changed_at < ?4`,
    ).bind(store, region, productId, at).first()) !== null;
  }
  return (await db.prepare(
    `SELECT 1 FROM price_check c, json_each(c.confirmed) p
     JOIN price_current o ON o.store = c.store AND o.region = c.region AND o.product_id = p.key
     WHERE c.store = ?1 AND c.region = ?2 AND c.check_key = ?3 AND c.last_success_at < ?4
       AND o.status = 'priced' AND o.changed_at < ?4 LIMIT 1`,
  ).bind(store, region, checkKey, at).first()) !== null;
}

interface ListingSignals {
  /** Products whose page to read now, most useful first, within the page's budget. */
  pending: string[];
  /** Products whose listing is unchanged since their page validated it, recently enough. */
  confirmed: string[];
  /** A newer read of this listing page already committed: this one changes no signal. */
  superseded: boolean;
}

interface SignalRow {
  product_id: string;
  signal_key: string;
  signal_since: number;
  read_at: number | null;
  attempts: number;
  attempted_at: number | null;
  sale_ends_at: number | null;
}

function listingSignalKey(offer: Offer): string {
  const key = stateKey(offer);
  return offer.meta?.productUuid === undefined ? key : `uuid:${offer.meta.productUuid}|${key}`;
}

/**
 * Compares a signal-only listing page with the stored signals and picks the product pages to read.
 * Due: a new or changed entry, an ended stored sale, a read getting old, and anything never
 * validated. A product whose page was asked for waits a day per attempt in a row, whatever became
 * of the read (gone, rejected, or never relayed), so no product holds a slot forever. Order:
 * changes and ended sales, pending changes, then the oldest validated reads. A third of the
 * budget is kept for never-read products (Steam-linked first) while any are left.
 *
 * A product is confirmed only while its page read is no older than SIGNAL_CONFIRM_MAX_AGE_MS and
 * its stored sale has not ended, so an unchanged index cannot keep an old page price fresh forever.
 */
/** A newer read of this listing page has already committed its check. */
async function checkSuperseded(db: D1Database, store: string, region: string, checkKey: string, at: number): Promise<boolean> {
  const newer = await db
    .prepare("SELECT 1 AS newer FROM price_check WHERE store = ?1 AND region = ?2 AND check_key = ?3 AND last_success_at > ?4")
    .bind(store, region, checkKey, at)
    .first<number>("newer");
  return newer !== null;
}

async function listingSignals(
  db: D1Database,
  store: string,
  region: string,
  pageKey: string,
  offers: readonly Offer[],
  at: number,
  budget: number,
  revalidateAfterMs: number,
): Promise<ListingSignals> {
  if (await checkSuperseded(db, store, region, pageKey, at)) return { pending: [], confirmed: [], superseded: true };
  if (offers.length === 0) return { pending: [], confirmed: [], superseded: false };
  const stored = await db
    .prepare(
      `SELECT s.product_id, s.signal_key, s.signal_since, s.read_at, s.attempts, s.attempted_at, c.sale_ends_at
       FROM listing_signal s
       LEFT JOIN price_current c ON c.store = s.store AND c.region = s.region AND c.product_id = s.product_id
       WHERE s.store = ?1 AND s.region = ?2 AND s.product_id IN (SELECT value FROM json_each(?3))`,
    )
    .bind(store, region, JSON.stringify(offers.map((offer) => offer.productId)))
    .all<SignalRow>();
  const known = new Map(stored.results.map((row) => [row.product_id, row]));
  const confirmed: string[] = [];
  const urgent: { id: string; rank: number; readAt?: number }[] = [];
  const firstReads: { id: string; rank: number; readAt?: number }[] = [];
  for (const offer of offers) {
    const row = known.get(offer.productId);
    const changed = row === undefined || row.signal_key !== listingSignalKey(offer);
    const validated = !changed && row.read_at !== null && row.read_at >= row.signal_since;
    const saleEnded = row?.sale_ends_at != null && row.sale_ends_at <= at;
    if (validated && !saleEnded && at - row.read_at! <= SIGNAL_CONFIRM_MAX_AGE_MS) confirmed.push(offer.productId);
    // A changed entry resets attempts (recordSignals), so only an unchanged one waits.
    const waiting =
      !changed && row.attempts > 0 && row.attempted_at !== null &&
      at - row.attempted_at < Math.min(row.attempts, SIGNAL_ATTEMPT_BACKOFF_MAX) * SIGNAL_ATTEMPT_BACKOFF_MS;
    if (waiting) continue;
    const everRead = row?.read_at != null;
    if ((changed && everRead) || (validated && saleEnded)) urgent.push({ id: offer.productId, rank: 0 });
    else if (!validated && everRead) urgent.push({ id: offer.productId, rank: 1 });
    else if (validated && at - row.read_at! >= revalidateAfterMs) urgent.push({ id: offer.productId, rank: 2, readAt: row.read_at! });
    else if (!validated && (row?.attempts ?? 0) === 0) firstReads.push({ id: offer.productId, rank: offer.meta?.steamAppId ? 0 : 1 });
    else if (!validated) firstReads.push({ id: offer.productId, rank: 2 });
  }
  const order = (items: { id: string; rank: number; readAt?: number }[]) =>
    items.sort((a, b) => a.rank - b.rank || (a.readAt ?? 0) - (b.readAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((item) => item.id);
  const first = order(firstReads);
  const rest = order(urgent);
  const kept = Number.isFinite(budget) ? Math.min(first.length, Math.ceil(budget * FIRST_READ_SHARE)) : 0;
  const head = rest.slice(0, Math.max(0, budget - kept));
  const pending = [...head, ...first, ...rest.slice(head.length)].slice(0, budget);
  return { pending, confirmed, superseded: false };
}

/**
 * Stores the listing's current state per product in one statement per page; only a new or changed
 * signal writes a row. The guard on the slice's committed read is in the same statement, so a
 * listing read that a newer one of the same slice overtook changes nothing, whatever the timing.
 */
function signalsStatement(
  db: D1Database,
  store: string,
  region: string,
  pageKey: string,
  offers: readonly Offer[],
  observedAt: number,
  beforeCheck: boolean,
): D1PreparedStatement | null {
  if (offers.length === 0) return null;
  // Exact offers are signalled too, so a later change to one (a sale starting) is a change.
  return db
    .prepare(
      `INSERT INTO listing_signal (store, region, product_id, signal_key, signal_since)
       SELECT ?1, ?2, json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?4 FROM json_each(?3)
       WHERE NOT EXISTS (
         SELECT 1 FROM price_check WHERE store = ?1 AND region = ?2 AND check_key = ?5
           AND last_success_at ${beforeCheck ? ">=" : ">"} ?4
       )
       ON CONFLICT (store, region, product_id) DO UPDATE SET
         signal_key = excluded.signal_key, signal_since = excluded.signal_since, attempts = 0, attempted_at = NULL
       WHERE listing_signal.signal_key <> excluded.signal_key AND listing_signal.signal_since < excluded.signal_since`,
    )
    .bind(store, region, JSON.stringify(offers.map((offer) => [offer.productId, listingSignalKey(offer)])), observedAt, pageKey);
}

/** Counts a page read as asked for, so the product waits before it is asked for again. */
async function recordAttempts(db: D1Database, store: string, region: string, details: readonly PlanEntry[], at: number): Promise<void> {
  if (details.length === 0) return;
  await db
    .prepare(
      `UPDATE listing_signal SET attempts = attempts + 1, attempted_at = ?4
       WHERE store = ?1 AND region = ?2 AND (attempted_at IS NULL OR attempted_at < ?4)
         AND product_id IN (SELECT key FROM json_each(?3))
         AND (signal_key NOT GLOB 'uuid:*' OR (
           signal_since <= ?4 AND signal_key GLOB ('uuid:' || (?3 ->> product_id) || '|*')
         ))`,
    )
    .bind(store, region, JSON.stringify(Object.fromEntries(details.flatMap((entry) => {
      const id = productOfPage(entry);
      return id === undefined ? [] : [[id, entry.productUuid ?? null]];
    }))), at)
    .run();
}

/** Whether a newer read of this product page was already accepted. */
async function pageReadSuperseded(db: D1Database, store: string, region: string, entry: PlanEntry, readAt: number): Promise<boolean> {
  const productId = productOfPage(entry);
  if (productId === undefined) return false;
  const newer = await db
    .prepare("SELECT 1 AS newer FROM listing_signal WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND read_at > ?4")
    .bind(store, region, productId, readAt)
    .first<number>("newer");
  return newer !== null;
}

/**
 * A product page read, timed by when it was asked for (the ticket's issue time, never the later
 * arrival, so a slow relay cannot validate a newer index entry). One that validated its product
 * records `read_at` (never moved back) and clears its attempts. One that validated nothing (the
 * page is gone, or does not show this product) and is newer than the last validation withdraws
 * it: `signal_since` moves past this read, so the index stops confirming the old page price until
 * a later read validates it again.
 */
function pageReadStatement(
  db: D1Database,
  store: string,
  region: string,
  entry: PlanEntry,
  offers: readonly Offer[],
  readAt: number,
): D1PreparedStatement | null {
  const productId = productOfPage(entry);
  if (productId === undefined) return null;
  const validated = offers.some((offer) => offer.productId === productId);
  // Match the snapshot's guard: a superseded read cannot validate or withdraw the current signal.
  return db
    .prepare(
      validated
        ? `UPDATE listing_signal SET read_at = ?4, attempts = 0, attempted_at = NULL
           WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND COALESCE(read_at, 0) <= ?4
             AND (?5 IS NULL OR signal_key NOT GLOB 'uuid:*' OR signal_key GLOB ('uuid:' || ?5 || '|*'))`
        : `UPDATE listing_signal SET signal_since = ?4 + 1
           WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND read_at < ?4 AND signal_since <= ?4
             AND (?5 IS NULL OR signal_key NOT GLOB 'uuid:*' OR signal_key GLOB ('uuid:' || ?5 || '|*'))`,
    )
    .bind(store, region, productId, readAt, entry.productUuid ?? null);
}

export interface CanaryState {
  store: string;
  streak_started_at: number | null;
  last_run_at: number;
  last_pass_at: number | null;
  last_failure: string | null;
  runs: number;
  passes: number;
  /** Passes counted in the current streak (see nextCanaryState). */
  streak_runs: number;
  /** Scheduled UTC hour (ms / 1 h) of the streak's last counted pass. */
  streak_slot: number | null;
  /** Finishing UTC hour (ms / 1 h) of the streak's last counted pass. */
  streak_hour: number | null;
  /** Latest scheduled UTC hour (ms / 1 h) of a failed run: no pass scheduled at or before it counts. */
  failed_slot: number | null;
  enabled_at: number | null;
}

export function canaryStateQuery(db: D1Database, store: string): D1PreparedStatement {
  return db.prepare("SELECT * FROM store_canary WHERE store = ?").bind(store);
}

export function getCanaryState(db: D1Database, store: string): Promise<CanaryState | null> {
  return canaryStateQuery(db, store).first<CanaryState>();
}

/**
 * Whether a store may run its sweeps and refreshes: always for a store without a canary, and
 * for a store with one only after its canary passed CANARY_GATE_RUNS runs in a row.
 */
export async function canaryGateOpen(db: D1Database, adapter: StoreAdapter): Promise<boolean> {
  if (adapter.canary === undefined) return true;
  return (await getCanaryState(db, adapter.store))?.enabled_at != null;
}

export function canaryCadenceMs(gateOpen: boolean, saleActive: boolean): number {
  return gateOpen && !saleActive ? CANARY_EVERY_MS : HOUR_MS;
}

/**
 * The next canary state after a run scheduled at `scheduledAt` that finished at `at`: pure, so the
 * gate can be tested without a clock. A pass extends the streak only if the streak is unbroken
 * (no failure since it started) and its last pass was at most one 6 h slot (plus an hour of cron
 * and queue slack) earlier, so a failure or a long silence restarts it. A pass counts toward the
 * gate only if both its scheduled hour and its finishing hour are later than the last counted
 * pass's: a redelivered message (same scheduled hour) or a backlog draining in minutes (same
 * finishing hour) cannot add up to the gate.
 *
 * A failure always breaks the streak, even when it finishes after a later run (it is recorded
 * unconditionally, see recordCanaryFailure). If the gate opened at or after the failed run was
 * scheduled, that streak included the failed slot: the gate closes again.
 */
export function nextCanaryState(
  previous: CanaryState | null,
  store: string,
  passed: boolean,
  failure: string | null,
  at: number,
  scheduledAt: number = at,
): CanaryState {
  const base: CanaryState = previous ?? {
    store,
    streak_started_at: null,
    last_run_at: at,
    last_pass_at: null,
    last_failure: null,
    runs: 0,
    passes: 0,
    streak_runs: 0,
    streak_slot: null,
    streak_hour: null,
    failed_slot: null,
    enabled_at: null,
  };
  const slot = Math.floor(scheduledAt / HOUR_MS);
  if (!passed) {
    return {
      ...base,
      streak_started_at: null,
      streak_runs: 0,
      streak_slot: null,
      streak_hour: null,
      last_run_at: Math.max(base.last_run_at, at),
      last_failure: failure,
      runs: base.runs + 1,
      failed_slot: Math.max(base.failed_slot ?? slot, slot),
      enabled_at: base.enabled_at !== null && base.enabled_at >= scheduledAt ? null : base.enabled_at,
    };
  }
  // A delayed pass from a slot no later than a failed one proves nothing after that failure.
  if (base.failed_slot !== null && slot <= base.failed_slot) {
    return { ...base, last_run_at: Math.max(base.last_run_at, at), last_pass_at: Math.max(base.last_pass_at ?? at, at), runs: base.runs + 1, passes: base.passes + 1 };
  }
  const unbroken = base.streak_started_at !== null && base.last_pass_at !== null && at - base.last_pass_at <= CANARY_EVERY_MS + HOUR_MS;
  const hour = Math.floor(at / HOUR_MS);
  // While the gate is closed, runs are hourly and must count in slot order with none missing: a
  // pass that skips past an unresolved (late or lost) slot restarts the streak instead of
  // opening the gate over it. A pass from an earlier slot than the last counted one never counts.
  // The whole opening streak must be hourly too: a streak whose counted runs cannot cover the hours
  // since it started (one credited from the old 6 h cadence by migration 0016) starts again.
  const spansGaps =
    base.enabled_at === null && base.streak_started_at !== null && slot - Math.floor(base.streak_started_at / HOUR_MS) > base.streak_runs + 1;
  const skipsSlot = spansGaps || (base.enabled_at === null && base.streak_slot !== null && slot > base.streak_slot + 1);
  const continues = unbroken && !skipsSlot;
  const counts = !continues || (slot > (base.streak_slot ?? -1) && hour > (base.streak_hour ?? -1));
  const streakRuns = !continues ? 1 : counts ? base.streak_runs + 1 : base.streak_runs;
  return {
    ...base,
    streak_started_at: continues ? base.streak_started_at : at,
    streak_runs: streakRuns,
    streak_slot: counts ? slot : base.streak_slot,
    streak_hour: counts ? hour : base.streak_hour,
    last_run_at: Math.max(base.last_run_at, at),
    last_pass_at: Math.max(base.last_pass_at ?? at, at),
    runs: base.runs + 1,
    passes: base.passes + 1,
    enabled_at: base.enabled_at ?? (streakRuns >= CANARY_GATE_RUNS ? at : null),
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
 * Runs a store's live canary and advances its ship gate (CANARY_GATE_RUNS passes in a row). The state update is conditional on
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
  // Deduplicate each scheduled hour, including runs dispatched across a cadence change.
  const slot = Math.floor(message.scheduledAt / HOUR_MS);
  const skip = async (reason: string): Promise<CanaryOutcome> => ({
    passed: false,
    failures: [reason],
    storeCalls: 0,
    productsChecked: 0,
    enabledAt: (await getCanaryState(env.DB, adapter.store))?.enabled_at ?? null,
  });
  // A canary from a past slot (a queue backlog draining) proves nothing about now: not recorded.
  if (now() - message.scheduledAt > CANARY_EVERY_MS) return skip("stale_slot");
  const pilotDay = adapter.store === "gog" ? gogPilotWarmupDay(env.GOG_US_HOT_PILOT_DAY, message.scheduledAt) : null;
  if (pilotDay !== null && Math.floor(now() / HOUR_MS) !== slot) return skip("stale_slot");
  const health = await getStoreHealth(env.DB, adapter.store);
  if (isBackingOff(health, now())) return skip("backoff");
  // One run per scheduled slot, claimed before any probe: a redelivery or a concurrent duplicate
  // cannot race the result of the slot.
  const lease = `canary-run:${adapter.store}:${slot}`;
  if (!(await acquireLease(env.DB, lease, now(), 2 * CANARY_EVERY_MS))) return skip("duplicate_slot");
  try {
    return await probeAndRecord(env, adapter, message, fetchEntry, now, health, pilotDay);
  } catch (error) {
    // The slot's result was not recorded (a D1 failure): free the claim so the retry runs it.
    await env.DB.prepare("DELETE FROM job_lease WHERE name = ?").bind(lease).run();
    throw error;
  }
}

async function probeAndRecord(
  env: WorkerEnv,
  adapter: StoreAdapter,
  message: PriceCanaryMessage,
  fetchEntry: EntryFetcher,
  now: () => number,
  health: StoreHealth | null,
  pilotDay: number | null,
): Promise<CanaryOutcome> {
  const canary = adapter.canary!;
  const previous = await getCanaryState(env.DB, adapter.store);
  let failures: string[];
  let storeCalls = 0;
  let productsChecked = 0;
  let blockSignal: string | null = null;
  let step = adapter.fetchStep;
  try {
    const result = await canary.call(
      adapter,
      async (entry) => {
        storeCalls += 1;
        step = entryFetchStep(adapter, entry);
        const body = await readEntry(adapter, fetchEntry, entry);
        if (body === null) throw new FetchFailure(`canary_empty_${entry.key}`, false);
        return body;
      },
      now(),
    );
    failures = result.failures;
    productsChecked = result.productsChecked;
  } catch (error) {
    if (error instanceof MissingRelayBody) throw error;
    // Any failure is a failed run (recorded below); a parser crash is not a reason to skip the record.
    failures = [error instanceof FetchFailure ? error.signal : "canary_error"];
    if (error instanceof FetchFailure && error.blocked) blockSignal = error.signal;
  }
  const at = now();
  const slot = Math.floor(message.scheduledAt / HOUR_MS);
  // A late pass cannot qualify the pilot. Preserve genuine failures and block back-off.
  if (pilotDay !== null && Math.floor(at / HOUR_MS) !== slot && failures.length === 0) {
    return { passed: false, failures: ["stale_slot"], storeCalls, productsChecked, enabledAt: previous?.enabled_at ?? null };
  }
  const passed = failures.length === 0;
  const failure = passed ? null : failures.slice(0, 5).join("; ").slice(0, 1000);
  const next = nextCanaryState(previous, adapter.store, passed, failure, at, message.scheduledAt);
  let enabledAt = next.enabled_at;
  if (!passed) {
    // A failure is never lost to a concurrent run: applied to whatever the row holds now.
    const [closed, row] = await env.DB.batch([
      // The gate closes if the streak that opened it covered this failed slot.
      env.DB.prepare("UPDATE store_canary SET enabled_at = NULL WHERE store = ?1 AND enabled_at >= ?2").bind(adapter.store, message.scheduledAt),
      env.DB.prepare(
        `INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, last_failure, runs, passes, enabled_at, streak_runs, failed_slot)
         VALUES (?1, NULL, ?2, NULL, ?3, 1, 0, NULL, 0, ?4)
         ON CONFLICT (store) DO UPDATE SET streak_started_at = NULL, streak_runs = 0, streak_slot = NULL, streak_hour = NULL,
           last_failure = ?3, runs = runs + 1, last_run_at = MAX(last_run_at, ?2), failed_slot = MAX(COALESCE(failed_slot, ?4), ?4)
         RETURNING enabled_at`,
      ).bind(adapter.store, at, failure, Math.floor(message.scheduledAt / HOUR_MS)),
    ]);
    // What D1 holds now, not the pre-probe snapshot (a concurrent pass may have opened the gate).
    enabledAt = (row.results[0] as { enabled_at: number | null } | undefined)?.enabled_at ?? null;
    if (closed.meta.changes > 0) console.error({ event: "price_canary_gate_closed", store: adapter.store, scheduledAt: message.scheduledAt });
  } else {
    // A pass only ever extends what it read (optimistic): one racing a concurrent run is dropped.
    const bindings = [next.store, next.streak_started_at, next.last_run_at, next.last_pass_at, next.runs, next.passes, next.enabled_at, next.streak_runs, next.streak_slot, next.streak_hour];
    const written =
      previous === null
        ? await env.DB.prepare(
            `INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at, streak_runs, streak_slot, streak_hour)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10) ON CONFLICT (store) DO NOTHING`,
          )
            .bind(...bindings)
            .run()
        : await env.DB.prepare(
            `UPDATE store_canary SET streak_started_at = ?2, last_run_at = ?3, last_pass_at = ?4, runs = ?5, passes = ?6,
               enabled_at = ?7, streak_runs = ?8, streak_slot = ?9, streak_hour = ?10
             WHERE store = ?1 AND runs = ?11 AND last_run_at = ?12`,
          )
            .bind(...bindings, previous.runs, previous.last_run_at)
            .run();
    if (written.meta.changes === 0) console.warn({ event: "price_canary_raced", store: adapter.store });
    else if (pilotDay !== null) {
      await acquireLease(env.DB, gogPilotCanaryReceipt(env.BUILD_COMMIT, slot), at, pilotDay + GOG_PILOT_DAY_MS - at);
    }
  }
  if (blockSignal !== null) await recordBlock(env.DB, adapter.store, `canary_${blockSignal}`, at, step);
  if (passed) await recordRecovery(env.DB, health, at);
  if (!passed) {
    console.error({ event: "price_canary_failed", store: adapter.store, failures: failures.slice(0, 20), scheduledAt: message.scheduledAt });
  } else if (previous?.enabled_at == null && next.enabled_at !== null) {
    console.log({ event: "price_canary_gate_opened", store: adapter.store, streakStartedAt: next.streak_started_at, streakRuns: next.streak_runs });
  }
  return { passed, failures, storeCalls, productsChecked, enabledAt };
}

function entryFetchStep(adapter: StoreAdapter, entry: PlanEntry) {
  const direct = adapter.readsDirectly?.(entry) ?? (adapter.priceFetchStep === "direct");
  return direct ? "direct" : adapter.fetchStep;
}

export interface DueSweepPage {
  sweep: SweepKind;
  region: string;
  entry: PlanEntry;
}

export interface DueListingWork {
  canary: boolean;
  /** Leases taken for this work: released if it cannot be dispatched, so the next tick retries. */
  leases: string[];
  /** Plan entries of every sweep that is due. */
  pages: DueSweepPage[];
}

/**
 * The canary runs hourly during a store-wide sale (the Steamworks calendar or an observed window,
 * src/prices/observed-sale.ts) or while its gate is closed, and every 6 h otherwise. Once the canary gate is open, listing stores run a full sweep every `sweepEveryMs`
 * and stores with HOT hooks run a HOT sweep every `hotSweepEveryMs`. Each job is handed out
 * once per period (job_lease), whoever asks.
 */
export async function dueListingWork(
  env: WorkerEnv, adapter: StoreAdapter, now: number, { canaryOnly = false } = {},
): Promise<DueListingWork> {
  const work: DueListingWork = { canary: false, leases: [], pages: [] };
  if (adapter.canary !== undefined) {
    const gateOpen = await canaryGateOpen(env.DB, adapter);
    const pilotWarmup = adapter.store === "gog" && gogPilotWarmupDay(env.GOG_US_HOT_PILOT_DAY, now) !== null;
    const saleActive = gateOpen && (
      await isStoreSaleActive(env.DB, adapter.store, now) || await isObservedSaleOpen(env.DB, adapter.store));
    const everyMs = canaryCadenceMs(gateOpen, pilotWarmup || saleActive);
    const lease = `canary:${adapter.store}:${everyMs}:${Math.floor(now / everyMs)}`;
    work.canary = await acquireLease(env.DB, lease, now, everyMs);
    if (work.canary) work.leases.push(lease);
    if (!gateOpen) return work;
  }
  if (canaryOnly) return work;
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
      const lease = `${sweep}:${adapter.store}:${region.code}:${slot}`;
      if (!(await acquireLease(env.DB, lease, now, everyMs))) continue;
      work.leases.push(lease);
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
): Promise<{ messages: (PriceListingMessage | PriceCanaryMessage)[]; leases: string[] }> {
  if (adapter.fetchStep !== "direct") return { messages: [], leases: [] };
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
  return { messages, leases: work.leases };
}

/** Frees leases whose work could not be dispatched, so the next tick hands it out again. */
export async function releaseLeases(db: D1Database, leases: readonly string[]): Promise<void> {
  if (leases.length === 0) return;
  await db.prepare("DELETE FROM job_lease WHERE name IN (SELECT value FROM json_each(?1))").bind(JSON.stringify(leases)).run();
}
