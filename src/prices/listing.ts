import {
  ESHOP_STALE_ERROR,
  prepareEshopLinkStatements,
  type EshopLinkPlan,
} from "../catalog/eshoplinks";
import { isResellerLinkedProvider, isStoreLinkedProvider } from "../catalog/model";
import { psnDetailStatements, psnGridRows, psnGridStatements } from "../catalog/psnlinks";
import { linkStoreProducts, storeProductsFromOffers } from "../catalog/storelinks";
import { linkResellerPage } from "./slugs";
import { slugStatements } from "./slugstore";
import { eshopPriceIngestEnabled, type WorkerEnv } from "../env";
import { gogPromoDetail, gogPromoDetails } from "../stores/gog/adapter";
import {
  gogPilotDay,
  GOG_PILOT_CANARY_HOURS,
  GOG_PILOT_DAY_MS,
  gogPilotCanaryReceipt,
  gogPilotWarmupDay,
} from "../stores/gog/pilot-window";
import { challengeSignal, isBlockStatus, isLoginUrl } from "./block-signals";
import { readConditionalGet } from "./conditional";
import { DAY_MS, HOUR_MS, sha256Hex, stateKey, utcDay } from "./engine";
import {
  followupClaimStatements,
  PAGE_TICKET_MS,
  settleFollowup,
  stageHomeFollowup,
} from "./followups";
import {
  getStoreHealth,
  isBackingOff,
  recordBlock,
  recordRecovery,
  type StoreHealth,
} from "./health";
import { acquireLease } from "./lease";
import {
  IMMEDIATE_FOLLOWUP_LIMIT,
  queueListingDispatch,
  sendListingMessages,
  stageListingPages,
  stagePsnDetails,
} from "./listing-dispatch";
import { brokenSignal, countCanaryFailures, reportPriceRejections } from "./log-reasons";
import {
  addRefreshDay,
  applyOffers,
  CanaryGateClosed,
  countUnconfirmedZeros,
  fetchStoreResponse,
  isKeyedSteamWebApi,
  MAX_BODY_BYTES,
  OBSOLETE_PAGE,
  readBounded,
  readStoreJson,
  readStoreText,
  recordFailure,
  reportMostlyZeroPage,
  type RecordRefreshDay,
  type RefreshOutcome,
} from "./refresh";
import { isValidPricedOffer } from "./money";
import { isObservedSaleOpen } from "./observed-sale";
import { isHeldPage, recordHeldRefusal } from "./page-hold";
import { isStoreSaleActive } from "./sale-calendar";
import { subscriptionObservations } from "./subscriptions";
import {
  FetchFailure,
  MissingRelayBody,
  type ListingPage,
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

const MIN_PARSE_RATE = 0.8;
const MAX_NEXT_PER_PAGE = 1000;
/** Above the largest sweep an adapter's own page limits allow: GameBillet's 1,000 pages with 2 detail reads each. */
const MAX_PLANNED_PER_SWEEP = 3000;
export const FETCH_TIMEOUT_MS = 20_000;
const USER_AGENT = "Mozilla/5.0 (compatible; GameDataAPI/0.1; price refresh)";
export const CANARY_EVERY_MS = 6 * HOUR_MS;
export const CANARY_GATE_RUNS = 6;
const BROKEN = "broken";

class RetiredListing extends FetchFailure {
  constructor(readonly replacement: PlanEntry) {
    super(`${BROKEN}_listing_rotated_again`, false);
  }
}

export type EntryFetcher = (entry: PlanEntry, signal?: AbortSignal) => Promise<Response>;
type EntryReader = (entry: PlanEntry) => Promise<string | null>;
export type EntryAuthorizer = (entry: PlanEntry, read: EntryReader) => Promise<PlanEntry>;

export const defaultEntryFetcher: EntryFetcher = (entry, signal) =>
  fetch(entry.url, {
    method: entry.init?.method ?? "GET",
    headers: { Accept: "application/json", "User-Agent": USER_AGENT, ...entry.init?.headers },
    body: entry.init?.body,
    redirect: "manual",
    signal: signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

export async function readEntry(
  adapter: StoreAdapter,
  fetchEntry: EntryFetcher,
  entry: PlanEntry,
  signal?: AbortSignal,
): Promise<string | null> {
  return readEntryResponse(
    adapter,
    await fetchStoreResponse(() => fetchEntry(entry, signal)),
    entry,
  );
}

async function readEntryResponse(
  adapter: StoreAdapter,
  response: Response,
  entry: PlanEntry,
): Promise<string | null> {
  const { url } = entry;
  if (adapter.store === "gog" && entry.gogPromo)
    return readStoreText(response, MAX_BODY_BYTES, url);
  if (adapter.classify === undefined) return readStoreJson(response, MAX_BODY_BYTES, url);
  if (isBlockStatus(response.status)) {
    await response.body?.cancel().catch(() => undefined);
    throw new FetchFailure(`classified_blocked_${response.status}`, true);
  }
  const { status, headers } = response;
  const location = headers.get("Location");
  const redirectVerdict =
    status >= 300 && status < 400 ? adapter.classify({ status, location, body: "" }) : null;
  if (redirectVerdict !== null) {
    const signal =
      challengeSignal(headers, "") ??
      (redirectVerdict !== "empty" && isLoginUrl(location, url) ? "login_redirect" : null) ??
      (redirectVerdict === "blocked" ? `classified_blocked_${status}` : null);
    if (signal !== null) {
      await response.body?.cancel().catch(() => undefined);
      throw new FetchFailure(signal, true);
    }
  }
  let body = "";
  try {
    body = await readBounded(response, adapter.maxBodyBytes ?? MAX_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof FetchFailure)) throw new FetchFailure("body_read_error", true);
    // Over the size cap, a broken redirect keeps the verdict of its headers, and so does an empty one unless its adapter needs the body.
    const headersDecide =
      redirectVerdict === "broken" ||
      (redirectVerdict === "empty" && !adapter.emptyRedirectNeedsBody);
    if (!headersDecide) throw error;
  }
  const challenge = challengeSignal(headers, body);
  if (challenge !== null) throw new FetchFailure(challenge, true);
  const verdict = redirectVerdict ?? adapter.classify({ status, location, body });
  if (verdict === "blocked") throw new FetchFailure(`classified_blocked_${status}`, true);
  if (verdict === "broken") throw new FetchFailure(`${BROKEN}_${status}`, false);
  return verdict === "empty" ? null : body;
}

function pageParser(
  adapter: StoreAdapter,
  sweep: SweepKind,
): (body: string, region: Region, entry: PlanEntry, fetchedAt: number) => ListingParse {
  if (sweep === "hot" && adapter.parseHotListing !== undefined)
    return adapter.parseHotListing.bind(adapter);
  if (adapter.mode === "listing") return adapter.parseListing.bind(adapter);
  throw new Error(`${adapter.store} has no parser for ${sweep} listing pages`);
}

export interface ListingOutcome extends Omit<RefreshOutcome, "result"> {
  result: RefreshOutcome["result"] | "broken" | "skipped_deferred";
  next: PlanEntry[];
  details: PlanEntry[];
}

function gogPromoPaused(day: string | undefined, at: number): boolean {
  const pilot = gogPilotDay(day);
  return (
    pilot !== null &&
    at >= pilot - GOG_PILOT_CANARY_HOURS * HOUR_MS &&
    at < pilot + GOG_PILOT_DAY_MS
  );
}

export async function refreshListingEntry(
  env: WorkerEnv,
  adapter: StoreAdapter,
  message: PriceListingMessage | PriceDetailMessage,
  fetchEntry: EntryFetcher,
  now: () => number,
  options: {
    requireOpenGate?: boolean;
    /** Commit only if the gate is open and has been since this time. Replaces requireOpenGate. */
    gateOpenedBy?: number;
    dispatchOwner?: string;
    authorizeRead?: () => Promise<boolean>;
    /** Checked synchronously immediately before starting the page read. */
    mayStartRead?: () => boolean;
    onReadComplete?: () => void;
    /** The ingest relay accounts for these attempts after publishing its reply. */
    deferDetailAttempts?: boolean;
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
  const resolveLegacyDetail =
    productPage && entry.productUuid === undefined ? adapter.resolveLegacyDetail : undefined;
  const promo = adapter.store === "gog" && message.kind === "price.detail" && entry.gogPromo;
  const checkKey = productPage ? null : entry.key;
  const page =
    message.kind === "price.listing" &&
    message.store === adapter.store &&
    adapter.mode === "listing" &&
    adapter.fetchStep === "direct"
      ? adapter.listingPage?.(entry, region)
      : undefined;
  // Check in the write batch, including failures. A legacy first-page success
  // can replace the observation without replacing the exact plan (even 0079
  // only updates the range). In that case consult its own durable dispatch.
  const guard = (
    children: string | null,
    listingLast: number | null,
    observedAt: number,
    allowFresherPromoRetry = false,
  ) => {
    if (!page || message.kind !== "price.listing") return;
    const firstKey = page.prefix + page.first + page.suffix;
    return db
      .prepare(
        `SELECT json_extract('{}', '${OBSOLETE_PAGE}:' || check_key) FROM price_check
         WHERE store = ?1 AND region = ?2 AND check_key = ?3 AND (
           CASE
             WHEN listing_sweep_at > ?4
               OR (listing_sweep_at = ?4 AND COALESCE(listing_sweep, 'full') = 'full' AND ?11 = 'hot') THEN
               CASE WHEN ?10 = 1 AND check_key = ?6 THEN last_success_at >= ?7 ELSE 1 END
             WHEN last_success_at IS NOT NULL AND listing_plan_at IS NOT last_success_at THEN
               CASE WHEN check_key = ?6 THEN ?5 IS NOT NULL AND last_success_at >= ?7
                 ELSE NOT EXISTS (
                   SELECT 1 FROM listing_dispatch AS d
                   WHERE d.name = ?8 AND last_success_at IN (d.created_at, d.sent_at) AND (
                     EXISTS (
                       SELECT 1 FROM json_each(d.payload, '$.next') AS child
                       WHERE child.value->>'key' = ?6
                     ) OR (
                       json_type(d.payload, '$.accepted') = 'array' AND EXISTS (
                         SELECT 1 FROM json_each(d.payload, '$.accepted') AS child
                         WHERE child.value = ?6
                       )
                     )
                   )
                 ) END
             WHEN check_key = ?6 THEN listing_sweep_at = ?4 AND COALESCE(listing_sweep, 'full') = ?11 AND ?5 IS NOT NULL
               AND (listing_children IS NOT ?5 OR listing_last IS NOT ?9 OR last_success_at > ?7)
             ELSE listing_sweep_at <> ?4
               OR COALESCE(listing_sweep, 'full') <> ?11
               OR instr(listing_children, json_quote(?6)) = 0 END
         )`,
      )
      .bind(
        adapter.store,
        region.code,
        firstKey,
        message.sweepAt,
        children,
        entry.key,
        observedAt,
        `listing:${adapter.store}:${region.code}:${message.sweep}:${firstKey}:${message.sweepAt}`,
        listingLast,
        allowFresherPromoRetry ? 1 : 0,
        message.sweep,
      );
  };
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
  const health =
    options.health === undefined ? await getStoreHealth(db, healthScope) : options.health;
  if (isBackingOff(health, now())) {
    return { ...outcome, result: "skipped_backoff" };
  }

  let notModifiedReads = 0;
  const fail = async (error: unknown, at: number): Promise<ListingOutcome> => {
    if (!(error instanceof FetchFailure)) throw error;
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
      guard(null, null, at),
    );
    if (error.blocked) {
      if (isHeldPage(message)) await recordHeldRefusal(db, adapter.store, error.signal, at);
      else
        await recordBlock(
          db,
          healthScope,
          error.signal,
          at,
          entryFetchStep(adapter, entry),
          health,
        );
      return { ...outcome, result: "blocked" };
    }
    if (error.signal.startsWith(BROKEN)) {
      if (adapter.fetchStep === "home_proxy" && message.kind === "price.listing") {
        await settleFollowup(db, adapter.store, message, at).run();
      }
      console.error({
        event: "price_listing_broken",
        store: adapter.store,
        region: region.code,
        key: entry.key,
        signal: brokenSignal(error.signal),
      });
      return { ...outcome, result: "broken" };
    }
    throw error;
  };

  const psnDetail = adapter.store === "psn" && message.kind === "price.detail";
  const legacyDeadline =
    resolveLegacyDetail === undefined ? undefined : AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let observed: { body: string | null; fetchedAt: number };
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
      if (
        response.status === 409 &&
        message.kind === "price.listing" &&
        adapter.replaceConflictedListing
      ) {
        const replacement = adapter.replaceConflictedListing(
          request,
          region,
          await readBounded(response, 1024),
        );
        if (replacement !== null) throw new RetiredListing(replacement);
        throw new FetchFailure("http_409", false);
      }
      return readEntryResponse(adapter, response, request);
    };
    return !psnDetail &&
      direct &&
      request.init?.method !== "POST" &&
      request.init?.body === undefined &&
      !isKeyedSteamWebApi(request.url)
      ? readConditionalGet(
          env.DATA,
          adapter.store,
          region.code,
          request.url,
          new Headers(request.init?.headers),
          (conditional) =>
            fetchStoreResponse(() =>
              fetchEntry(
                conditional
                  ? {
                      ...request,
                      init: {
                        ...request.init,
                        headers: { ...request.init?.headers, ...conditional },
                      },
                    }
                  : request,
                legacyDeadline,
              ),
            ),
          readResponse,
          now,
          () => (notModifiedReads += 1),
        )
      : {
          body: await readResponse(
            await fetchStoreResponse(() => fetchEntry(request, legacyDeadline)),
          ),
          fetchedAt: now(),
        };
  };
  try {
    if (resolveLegacyDetail) {
      observedEntry = await resolveLegacyDetail(entry, region, readPrerequisite);
    }
    const request =
      options.authorizeEntry === undefined
        ? observedEntry
        : await options.authorizeEntry(observedEntry, readPrerequisite);
    if (
      (options.authorizeRead && !(await options.authorizeRead())) ||
      (promo && gogPromoPaused(env.GOG_US_HOT_PILOT_DAY, now())) ||
      options.mayStartRead?.() === false
    ) {
      return { ...outcome, result: "skipped_deferred" };
    }
    try {
      observed = await read(request);
    } catch (error) {
      if (!(error instanceof RetiredListing)) throw error;
      observedEntry = error.replacement;
      observed = await read(observedEntry);
    }
  } catch (error) {
    if (legacyDeadline?.aborted) {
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
  const unconfirmed = countUnconfirmedZeros(parsed.rejected);
  const judged = entries - unconfirmed;
  const nothingJudged = entries > 0 && judged === 0;
  reportMostlyZeroPage(adapter.store, region.code, entry.key, parsed.offers, parsed.rejected);
  if (!productPage && parsed.offers.length < MIN_PARSE_RATE * judged) {
    return fail(
      new FetchFailure(`parse_rate_${parsed.offers.length}_of_${judged}`, true),
      observed.fetchedAt,
    );
  }
  if (body !== null && entries === 0 && !parsed.confirmedEmpty) {
    if ((parsed.total ?? 0) > 0)
      return fail(new FetchFailure("empty_page_with_total", true), fetchedAt);
    if (
      parsed.total === undefined &&
      !parsed.next?.length &&
      (await pageHadPrice(
        db,
        adapter.store,
        region.code,
        checkKey,
        entry,
        readStart(message, fetchedAt),
      ))
    ) {
      return fail(new FetchFailure("empty_previously_priced_page", true), fetchedAt);
    }
  }
  reportPriceRejections(adapter.store, region.code, entry.key, parsed.rejected);
  if (parsed.next !== undefined && parsed.next.length > MAX_NEXT_PER_PAGE) {
    return fail(new FetchFailure(`${BROKEN}_too_many_next`, false), fetchedAt);
  }
  if (health?.state !== "blocked") options.onReadComplete?.();

  const detailBudget = adapter.mode === "listing" ? (adapter.detailsPerPage ?? Infinity) : Infinity;
  const exactIds = signalOnly && !productPage ? parsed.exactPriceIds : undefined;
  const requireActivation = adapter.store === "gamebillet";
  const pricedIds =
    requireActivation && exactIds?.size
      ? await pricedListingProducts(db, adapter.store, region.code, exactIds)
      : undefined;
  const exactOffers: Offer[] = [];
  const signalOffers = exactIds?.size
    ? parsed.offers.filter((offer) => {
        if (!exactIds.has(offer.productId) || (pricedIds && !pricedIds.has(offer.productId)))
          return true;
        exactOffers.push(offer);
        return false;
      })
    : parsed.offers;
  const signals =
    signalOnly && message.kind === "price.listing"
      ? await listingSignals(
          db,
          adapter.store,
          region.code,
          entry.key,
          signalOffers,
          fetchedAt,
          detailBudget,
          adapter.signalRevalidateAfterMs ?? SIGNAL_REVALIDATE_AFTER_MS,
        )
      : null;
  if (
    productPage &&
    (await pageReadSuperseded(db, adapter.store, region.code, entry, readStart(message, fetchedAt)))
  ) {
    return { ...outcome, productsChecked: entries, result: "unchanged" };
  }

  const dispatchName =
    message.kind === "price.listing"
      ? `listing:${adapter.store}:${region.code}:${message.sweep}:${entry.key}:${message.sweepAt}`
      : null;
  let splittingDispatch = false;
  const before: D1PreparedStatement[] =
    options.gateOpenedBy === undefined || adapter.canary === undefined
      ? []
      : [db.prepare(GATE_EPOCH_SQL).bind(adapter.store, options.gateOpenedBy)];
  // Freeze the first accepted plan for a sweep, including partial first pages.
  const firstPage =
    page && message.kind === "price.listing" && message.first && page.position === page.first;
  const completePlan =
    firstPage &&
    parsed.listingLast !== undefined &&
    !parsed.rejected.length &&
    !parsed.omittedIds?.length &&
    parsed.offers.every((offer) => offer.status !== "priced" || isValidPricedOffer(offer));
  const listingLast = completePlan ? (parsed.listingLast ?? null) : null;
  const canonicalNext = firstPage
    ? [
        ...new Map(
          (parsed.next ?? []).flatMap((child) => {
            const position = listingChildPosition(page, child.key);
            return position === null ? [] : [[child.key, { child, position }] as const];
          }),
        ).values(),
      ]
        .sort((a, b) => a.position - b.position)
        .map(({ child }) => child)
    : (parsed.next ?? []);
  const proposedChildren = firstPage
    ? JSON.stringify(canonicalNext.map((child) => child.key))
    : null;
  let acceptedChildren: string | null = proposedChildren;
  let allowFresherPromoRetry = false;
  // A delayed product page supplies only a date. Never replay a superseded catalog
  // price, even if another sweep commits while the product page is in flight.
  if (promo) {
    before.push(
      db
        .prepare(`SELECT json_extract('{}', 'superseded_gog_promo') WHERE NOT EXISTS (
      SELECT 1 FROM price_current WHERE store='gog' AND region=?1 AND product_id=?2
        AND changed_at = ?3 AND state_key = ?4
        AND (?5 IS NULL OR (
          EXISTS (SELECT 1 FROM store_product_slug WHERE store='gog' AND product_id=?2 AND slug=?5)
          AND NOT EXISTS (SELECT 1 FROM store_product_slug WHERE store='gog' AND product_id<>?2 AND slug=?5)
        )))`)
        .bind(
          region.code,
          promo.offer.productId,
          promo.listedAt,
          stateKey(promo.offer),
          promo.slug ?? null,
        ),
    );
  }
  // Order books in the price transaction. A retry of the same book still
  // evaluates its price windows at the time the response arrived.
  if (parsed.twoGameRelease) {
    const { shard, manifest, generatedAt, revision } = parsed.twoGameRelease;
    before.push(
      db
        .prepare(
          `INSERT INTO twogame_shard_release (region, shard, manifest, generated_at, revision)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT (region, shard) DO UPDATE SET manifest = excluded.manifest,
             generated_at = excluded.generated_at, revision = excluded.revision
           WHERE twogame_shard_release.manifest <> excluded.manifest`,
        )
        .bind(region.code, shard, manifest, generatedAt, revision),
    );
    // A changed release must commit with its prices. If a concurrent read
    // would suppress them, abort the batch and retry with a fresh observation.
    if (parsed.offers.length > 0) {
      before.push(
        db
          .prepare(
            `SELECT json('2game_shard_read_too_early') FROM price_check
             WHERE store = '2game' AND region = ?1 AND check_key = ?2
               AND last_success_at >= ?3 AND changes() > 0`,
          )
          .bind(region.code, entry.key, fetchedAt),
      );
    }
  }
  if (region.code === adapter.regions[0]?.code)
    before.push(...slugStatements(db, adapter.store, parsed.offers, fetchedAt));
  if (adapter.store === "psn" && message.kind === "price.listing")
    before.push(...psnGridStatements(db, parsed.offers, region.code, fetchedAt));
  if (psnDetail && parsed.offers.length === 1)
    before.push(...psnDetailStatements(db, parsed.offers[0], entry, region.code, fetchedAt));
  const fullListing = message.kind === "price.listing" && message.sweep === "full";
  const omittedIds = new Set(parsed.omittedIds);
  // The Canadian eShop shares the US product IDs, and the European ones have their own.
  // Resolve and commit title links in the same D1 batch as prices so a changed NSUID never
  // exposes its new price under an older title link when linking fails.
  let eshopLinks: EshopLinkPlan | null = null;
  if (fullListing && adapter.store === "eshop" && region.code === "us") {
    try {
      const eligible =
        signals === null ? parsed.offers.filter((offer) => !omittedIds.has(offer.productId)) : [];
      eshopLinks = await prepareEshopLinkStatements(
        db,
        eligible,
        fetchedAt,
        entry.key,
        parsed.rejected,
      );
    } catch (error) {
      console.log({
        event: "store_link_failed",
        store: adapter.store,
        key: entry.key,
        error: String(error),
      });
      throw error;
    }
  }
  if (
    message.kind === "price.listing" &&
    dispatchName !== null &&
    (!identityListing || !signals?.superseded)
  ) {
    const detailRequest =
      adapter.mode === "listing" ? adapter.detailRequest?.bind(adapter) : undefined;
    const next = canonicalNext;
    const planned = new Set([entry.key, ...next.map((page) => page.key)]);
    let details: PlanEntry[] = [];
    let priorGog: Awaited<ReturnType<typeof gogPromoDetails>>["prior"] | undefined;
    if (detailRequest && adapter.store === "gog") {
      if (!gogPromoPaused(env.GOG_US_HOT_PILOT_DAY, fetchedAt))
        ({ details, prior: priorGog } = await gogPromoDetails(
          db,
          region,
          parsed.offers,
          fetchedAt,
        ));
    } else if (detailRequest) {
      const metaByProduct = new Map(parsed.offers.map((offer) => [offer.productId, offer.meta]));
      const sales = new Set<string>();
      const candidates =
        signals !== null
          ? signals.pending
          : await detailCandidates(
              db,
              adapter.store,
              region.code,
              parsed,
              fetchedAt,
              env.PSN_DETAIL_DAILY_CAP?.trim() ? sales : undefined,
            );
      details = [
        ...new Map(
          candidates
            .map((id) => {
              const detail = detailRequest(id, region, metaByProduct.get(id));
              return sales.has(id) ? { ...detail, psnSale: true as const } : detail;
            })
            .filter((detail) => !planned.has(detail.key))
            .map((detail) => [detail.key, detail]),
        ).values(),
      ];
    }
    const carryOverflow =
      signals !== null && adapter.fetchStep === "home_proxy" && Number.isFinite(detailBudget);
    const hasWork = next.length > 0 || details.length > 0;
    const scope = `${adapter.store}:${region.code}:${message.sweep}:`;
    const pageOverflow = carryOverflow ? `detail-overflow:${scope}${entry.key}` : null;
    const rows =
      // A GOG retry can end every staged sale without discovering new work.
      hasWork || carryOverflow || adapter.store === "gog" || firstPage
        ? (
            await db
              .prepare(STAGED_DISPATCH)
              .bind(
                dispatchName,
                pageOverflow,
                carryOverflow && !signals?.superseded ? `detail-overflow:${scope}*` : null,
                `listing:${scope}*`,
                message.sweepAt,
                fetchedAt - PAGE_TICKET_MS,
                scope.length + 1,
                `listing:${scope}${entry.key}:`,
              )
              .all<{
                name: string;
                payload: string;
                created_at: number;
                sweep: string | null;
                sent_at: number | null;
              }>()
          ).results
        : [];
    const pending = rows.find((row) => row.name === dispatchName && row.sent_at === null);
    const sentDispatch = rows.find((row) => row.name === dispatchName && row.sent_at !== null);
    const expired = rows.find((row) => row.name !== dispatchName && row.sweep !== null);
    const saved = rows.find((row) => row.name !== dispatchName && row !== expired);
    const overflow =
      saved && (JSON.parse(saved.payload) as { sweepAt?: number; details: PlanEntry[] });
    const resume = overflow && (overflow.sweepAt ?? 0) < message.sweepAt && !signals?.superseded;
    const retry = pending && overflow?.sweepAt === message.sweepAt;
    // A delayed split must never overwrite a later sweep's saved requests.
    const overflowName =
      saved && !resume && !retry
        ? `${pageOverflow}:${message.sweepAt}`
        : (saved?.name ?? pageOverflow);
    if (firstPage && sentDispatch !== undefined) {
      // A dispatch already sent for this sweep cannot stage extra generated pages;
      // only the child pages actually accepted into that dispatch stay active.
      acceptedChildren = JSON.stringify(
        listingChildKeys(page, JSON.parse(sentDispatch.payload) as Planned),
      );
    } else if (hasWork || pending || resume || expired) {
      const older: Planned = pending
        ? (JSON.parse(pending.payload) as Planned)
        : { next: [], details: [] };
      if (expired) older.details.push(...(JSON.parse(expired.payload) as Planned).details);
      if (overflow && (resume || retry)) older.details.push(...overflow.details);
      const observedAt = Math.max(0, ...rows.map((row) => row.created_at));
      if (
        older.details.length &&
        observedAt < fetchedAt &&
        carryOverflow &&
        !signals?.superseded &&
        detailRequest
      ) {
        // Refresh waiting requests too, even when they can't use a slot yet.
        const byKey = new Map(older.details.map((detail) => [detail.key, detail]));
        for (const { productId, meta } of parsed.offers) {
          const detail = detailRequest(productId, region, meta);
          if (byKey.has(detail.key)) byKey.set(detail.key, detail);
        }
        older.details = [...byKey.values()];
      }
      const waiting: PlanEntry[] = [];
      if (carryOverflow && older.details.length && signals && !signals.superseded) {
        const carry = await pendingDetails(
          db,
          adapter,
          region.code,
          older.details,
          parsed.offers,
          fetchedAt,
          observedAt,
        );
        older.details = carry.ready;
        waiting.push(...carry.waiting);
        // A retry keeps its slice. On a new sweep count staged first reads
        // against the usual share. Price changes still precede weekly checks.
        if (carry.weekly.length) {
          let slots = pending ? 0 : Math.ceil(detailBudget * FIRST_READ_SHARE) - carry.firstReads;
          const staged = new Set(older.details.map((detail) => detail.key));
          const priority = details.filter((detail) => {
            const id = productOfPage(detail) ?? "";
            if (staged.has(detail.key) || signals.weekly.has(id)) return false;
            if (!signals.firstReads.has(id)) return true;
            if (slots <= 0) return false;
            slots--;
            return true;
          });
          older.details = mergeDetails(older.details, priority, detailBudget);
          older.details.push(...carry.weekly);
        }
      }
      if (adapter.store === "gog" && older.details.length) {
        if (firstPage && pending !== undefined && older.details.some((detail) => detail.gogPromo))
          allowFresherPromoRetry = true;
        if (!priorGog) {
          older.details = older.details.filter((detail) => !detail.gogPromo);
        } else {
          // A price can change without changing the discount percentage.
          const current = new Map(parsed.offers.map((offer) => [offer.productId, offer]));
          older.details = older.details.flatMap((detail) => {
            if (!detail.gogPromo) return [detail];
            const latest = current.get(detail.gogPromo.offer.productId);
            if (!latest || latest.status !== "priced" || latest.discountPercent <= 0) return [];
            const offer = { ...latest };
            delete offer.meta;
            // Mirror CURRENT_SQL: only a state change advances changed_at.
            const prior = priorGog.get(offer.productId);
            if (!prior) return [];
            const listedAt = prior.state_key === stateKey(offer) ? prior.changed_at : fetchedAt;
            const refreshed = gogPromoDetail(region, latest, listedAt, prior.slug);
            return refreshed ? [refreshed] : [];
          });
        }
      }
      const merged = mergePlanned(older, { next, details }, detailBudget);
      // A retry can rediscover accepted entries from the same page.
      if (older.accepted) removeAccepted(merged, older.accepted);
      if (firstPage) acceptedChildren = JSON.stringify(listingChildKeys(page, merged));
      const rest = merged.details.splice(Math.min(detailBudget, MAX_NEXT_PER_PAGE));
      rest.push(...waiting);
      // A collector relays these bodies, so what they plan is held to a budget for the sweep.
      const relayedSweep =
        adapter.fetchStep === "home_proxy"
          ? `${adapter.store}:${region.code}:${message.sweep}:${message.sweepAt}`
          : null;
      const stagePayload = JSON.stringify(merged);
      const stage = db
        .prepare(
          identityListing
            ? `INSERT INTO listing_dispatch (name, payload, created_at)
               SELECT ?1, ?2, ?3 WHERE NOT EXISTS (
                 SELECT 1 FROM price_check WHERE store = ?4 AND region = ?5 AND check_key = ?6 AND last_success_at >= ?3
               )
               ON CONFLICT (name) DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at, sent_at = NULL, claim_owner = NULL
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
            : `INSERT INTO listing_dispatch (name, payload, created_at, sweep, planned)
               SELECT ?1, ${
                 allowFresherPromoRetry
                   ? `CASE WHEN EXISTS (
                        SELECT 1 FROM price_check WHERE store = ?7 AND region = ?8 AND check_key = ?9 AND listing_sweep_at > ?10
                      ) THEN json_set(?2, '$.next', json('[]')) ELSE ?2 END`
                   : "?2"
               }, ?3, ?4, ?5 WHERE ?4 IS NULL OR ?5 + (
                 SELECT coalesce(sum(planned), 0) FROM listing_dispatch WHERE sweep = ?4 AND name <> ?1
               ) <= ?6
               ON CONFLICT (name) DO UPDATE SET payload = excluded.payload, sweep = excluded.sweep, planned = excluded.planned
               WHERE listing_dispatch.sent_at IS NULL`,
        )
        .bind(
          dispatchName,
          stagePayload,
          fetchedAt,
          ...(identityListing
            ? [adapter.store, region.code, entry.key]
            : [
                relayedSweep,
                relayedSweep === null ? null : merged.next.length + merged.details.length,
                MAX_PLANNED_PER_SWEEP,
                ...(allowFresherPromoRetry
                  ? [adapter.store, region.code, entry.key, message.sweepAt]
                  : []),
              ]),
        );
      if (overflowName && (rest.length || resume || retry || expired)) {
        splittingDispatch = true;
        // Commit the split with the gate and signals. Abort the batch if the active
        // slice did not fit. A concurrent claim leaves the overflow untouched.
        const guard = db
          .prepare(
            `SELECT json_extract('{}', 'followup_budget:' || ?1)
             WHERE changes() = 0 AND NOT EXISTS (
               SELECT 1 FROM listing_dispatch WHERE name = ?1 AND sent_at IS NOT NULL
             )`,
          )
          .bind(dispatchName);
        const save = rest.length
          ? db
              .prepare(
                `INSERT INTO listing_dispatch (name, payload, created_at)
                 SELECT ?1, ?2, ?3 WHERE changes() > 0
                 ON CONFLICT (name) DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at, sweep = NULL, planned = NULL
                 WHERE listing_dispatch.payload IS NOT excluded.payload OR listing_dispatch.created_at < excluded.created_at`,
              )
              .bind(
                overflowName,
                JSON.stringify({ sweepAt: message.sweepAt, details: rest }),
                Math.max(observedAt, fetchedAt),
              )
          : db
              .prepare("DELETE FROM listing_dispatch WHERE name = ?1 AND changes() > 0")
              .bind(overflowName);
        // Retry if another sweep moved either part since we read it.
        const unchanged = db.prepare(
          `SELECT json_extract('{}', 'stale_overflow:' || ?1)
           WHERE (SELECT payload FROM listing_dispatch WHERE name = ?1 AND sent_at IS NULL) IS NOT ?2`,
        );
        // An unchanged batch entirely in backoff needs no dispatch or writes.
        if (
          hasWork ||
          pending ||
          expired ||
          !resume ||
          JSON.stringify(rest) !== JSON.stringify(overflow.details)
        ) {
          if (expired) before.push(unchanged.bind(expired.name, expired.payload));
          before.push(
            unchanged.bind(overflowName, saved?.name === overflowName ? saved.payload : null),
            stage,
            guard,
            save,
          );
          // Retire the expired ticket only if its replacement was staged in this batch.
          if (expired) {
            const prune = db.prepare(
              `DELETE FROM listing_dispatch WHERE name = ?1 AND EXISTS (
                 SELECT 1 FROM listing_dispatch WHERE name = ?2 AND sent_at IS NULL
               )`,
            );
            before.push(prune.bind(expired.name, dispatchName));
          }
        }
      } else if (identityListing || page) {
        before.push(stage);
        if (firstPage) {
          before.push(
            db
              .prepare(`SELECT json_extract('{}', '${OBSOLETE_PAGE}:' || ?1) WHERE changes() = 0`)
              .bind(dispatchName),
          );
        }
      } else if ((await stage.run()).meta.changes === 0 && relayedSweep !== null) {
        // Nothing staged means the plan was sent before, or it does not fit the budget.
        const sent = await db
          .prepare("SELECT 1 AS sent FROM listing_dispatch WHERE name = ?1 AND sent_at IS NOT NULL")
          .bind(dispatchName)
          .first<number>("sent");
        if (sent === null)
          return fail(new FetchFailure(`${BROKEN}_followup_budget`, false), fetchedAt);
      }
    }
  }

  const pageGuard = guard(proposedChildren, listingLast, fetchedAt, allowFresherPromoRetry);
  if (pageGuard) {
    const gateCount = options.gateOpenedBy === undefined || adapter.canary === undefined ? 0 : 1;
    before.splice(gateCount, 0, pageGuard);
  }

  const signalsDue = signals !== null && !signals.superseded;
  // An ambiguous card can parse to the same amount and 0% discount. It must still
  // request a detail, not inherit the plain card's validation.
  const exactKeys =
    signalsDue && exactOffers.length
      ? Object.fromEntries(
          exactOffers.map((offer) => [offer.productId, `exact:${stateKey(offer)}`]),
        )
      : undefined;
  if (exactKeys && signals) {
    before.push(
      validateExactPrices(
        db,
        adapter.store,
        region.code,
        entry.key,
        exactKeys,
        fetchedAt,
        requireActivation,
      ),
    );
    signals.confirmed.push(...Object.keys(exactKeys));
  }
  const readAt = readStart(message, fetchedAt);
  const signalWrite = signalsDue
    ? signalsStatement(
        db,
        adapter.store,
        region.code,
        entry.key,
        signalOffers,
        fetchedAt,
        identityListing,
        exactIds !== undefined,
      )
    : null;
  if (identityListing && signalWrite !== null) before.push(signalWrite);
  const after =
    signalWrite !== null && !identityListing
      ? [signalWrite]
      : productPage
        ? [pageReadStatement(db, adapter.store, region.code, observedEntry, parsed.offers, readAt)]
        : [];
  const home = parsed.homeFollowup;
  if (fullListing && home !== undefined && eshopPriceIngestEnabled(env)) {
    const job = { region: region.code, sweep: message.sweep, sweepAt: message.sweepAt, ...home };
    after.push(stageHomeFollowup(db, adapter.store, job, fetchedAt));
  }
  const confirmedSignals =
    (identityListing || exactIds !== undefined) && signals?.confirmed.length
      ? new Set(signals.confirmed)
      : null;
  const rawResponses = [{ url: observedEntry.url, body: body ?? "" }];
  const bodyHash = await sha256Hex(JSON.stringify(rawResponses));
  const commitOffers = (links: EshopLinkPlan | null) =>
    applyOffers(env, adapter, {
      region: region.code,
      checkKey: checkKey ?? entry.key,
      recordCheck: !productPage && !promo && !nothingJudged,
      checkRange:
        page && message.kind === "price.listing" && acceptedChildren !== null
          ? listingRangeStatements(db, message, page, listingLast, acceptedChildren, bodyHash)
          : undefined,
      twoGameVersioned: parsed.twoGameRelease !== undefined,
      ownsProduct: adapter.mode === "listing" ? adapter.ownedProducts?.(entry) : undefined,
      offers:
        signals === null
          ? parsed.offers.filter((offer) => !omittedIds.has(offer.productId))
          : exactKeys
            ? exactOffers
            : [],
      exactListingKeys: exactKeys,
      confirmedIds: signals?.confirmed,
      confirmedSignalKeys:
        confirmedSignals !== null
          ? Object.fromEntries(
              signalOffers
                .filter((offer) => confirmedSignals.has(offer.productId))
                .map((offer) => [offer.productId, listingSignalKey(offer)]),
            )
          : undefined,
      ...(productPage && { pageReadAt: readAt }),
      ...(productPage && { pageProductUuid: observedEntry.productUuid }),
      newerFullUsEshop: links?.newerFull,
      newerDealsUsEshop: links?.newerDeals,
      before: [...before, ...(links?.statements ?? [])],
      after: [...after.filter((statement) => statement !== null), ...(links?.after ?? [])],
      observations: subscriptionObservations(
        db,
        adapter.store,
        region.code,
        parsed.offers,
        fetchedAt,
      ),
      unconfirmedIds: [...parsed.rejected.map((rejected) => rejected.productId), ...omittedIds],
      rawResponses,
      conditionalArchive: psnDetail,
      crossCheckKeys: crossCheckKeys === undefined ? undefined : () => crossCheckKeys,
      observationFetchStep: entryFetchStep(adapter, entry),
      notModifiedReads,
      bodyHash,
      fetchedAt,
      requireOpenGate: options.requireOpenGate,
    });
  const applied = await commitOffers(eshopLinks)
    .catch(async (error: unknown) => {
      if (!String(error).includes(ESHOP_STALE_ERROR) || eshopLinks?.fallback === undefined) {
        throw error;
      }
      return commitOffers(await eshopLinks.fallback());
    })
    .catch(async (error: unknown) => {
      if (promo && String(error).includes("superseded_gog_promo")) return null;
      if (parsed.twoGameRelease && String(error).includes("superseded_2game_shard")) return null;
      if (splittingDispatch && String(error).includes("followup_budget:"))
        return "followup_budget" as const;
      if (pageGuard && String(error).includes(OBSOLETE_PAGE)) return null;
      if (!(error instanceof CanaryGateClosed) && !String(error).includes(GATE_EPOCH_ERROR))
        throw error;
      // The follow-up plan is stored before the prices, so that a retry finds it. This read is over.
      if (dispatchName !== null && !splittingDispatch)
        await db
          .prepare(
            "DELETE FROM listing_dispatch WHERE name = ?1 AND created_at = ?2 AND sent_at IS NULL",
          )
          .bind(dispatchName, fetchedAt)
          .run();
      throw new CanaryGateClosed(adapter.store);
    });
  if (applied === "followup_budget")
    return fail(new FetchFailure(`${BROKEN}_followup_budget`, false), fetchedAt);
  outcome.changes = applied?.changes ?? 0;
  outcome.priceRowsWritten = applied?.priceRowsWritten ?? 0;
  if (applied !== null) {
    outcome.rejected += applied.rejected.length;
    reportPriceRejections(adapter.store, region.code, entry.key, applied.rejected);
  }
  outcome.result = outcome.changes > 0 ? "written" : "unchanged";
  // Counted before the follow-up work, which can throw: the retry finds these changes already stored.
  const recordDay = options.recordDay ?? addRefreshDay.bind(null, db);
  await recordDay(utcDay(fetchedAt), adapter.store, region.code, {
    storeCalls: outcome.storeCalls,
    productsChecked: outcome.productsChecked,
    unchangedBodies: 0,
    changes: outcome.changes,
    rejected: outcome.rejected,
    failures: 0,
    priceRowsWritten: outcome.priceRowsWritten,
    checkRowsWritten: applied?.checkRowsWritten ?? 0,
    bookkeepingBatches: 1,
    notModifiedReads,
  });

  if (applied === null && !firstPage) return outcome;

  if (applied && fullListing && isStoreLinkedProvider(adapter.store)) {
    try {
      await linkStoreProducts(db, adapter.store, storeProductsFromOffers(parsed.offers), fetchedAt);
    } catch (error) {
      console.log({
        event: "store_link_failed",
        store: adapter.store,
        key: entry.key,
        error: String(error),
      });
    }
  }
  // Battle.net shares product IDs across locales.
  const catalogLocale = adapter.store !== "battlenet" || region.code === "us";
  const linksFromPage = catalogLocale && (adapter.store === "ea" || fullListing);
  if (applied && linksFromPage && isResellerLinkedProvider(adapter.store)) {
    try {
      const superseded =
        signals?.superseded ??
        (await checkSuperseded(db, adapter.store, region.code, entry.key, fetchedAt));
      if (!superseded) await linkResellerPage(env, adapter, parsed.offers, fetchedAt);
    } catch (error) {
      console.log({
        event: "store_link_failed",
        store: adapter.store,
        key: entry.key,
        error: String(error),
      });
    }
  }

  if (dispatchName !== null && message.kind === "price.listing") {
    const followups =
      adapter.fetchStep === "home_proxy" && message.kind === "price.listing"
        ? followupClaimStatements(
            db,
            adapter.store,
            { region: region.code, sweep: message.sweep, sweepAt: message.sweepAt },
            dispatchName,
            entry,
            fetchedAt,
          )
        : [];
    const direct = adapter.fetchStep === "direct";
    const paceDetails = direct && adapter.store === "psn";
    const canPacePages = direct && !paceDetails;
    // A conflicting first page rolled back its writes, but the original send
    // may have failed. Only stage and claim that saved payload while its sweep
    // is still current, even if a newer sweep planned the same keys.
    if (applied === null) {
      followups.push(
        db
          .prepare(
            `SELECT json_extract('{}', '${OBSOLETE_PAGE}:' || ?3) WHERE NOT EXISTS (
               SELECT 1 FROM price_check WHERE store = ?1 AND region = ?2 AND check_key = ?3
                 AND listing_sweep_at = ?4 AND COALESCE(listing_sweep, 'full') = ?5
                 AND listing_children IS NOT NULL
             )`,
          )
          .bind(adapter.store, region.code, entry.key, message.sweepAt, message.sweep),
      );
    }
    const dispatchOwner = options.dispatchOwner ?? crypto.randomUUID();
    const results = await db
      .batch<{ payload: string; created_at: number }>([
        ...followups,
        ...(canPacePages ? [stageListingPages(db, dispatchName, message, fetchedAt)] : []),
        ...(paceDetails ? [stagePsnDetails(db, dispatchName, message, fetchedAt)] : []),
        db
          .prepare(
            // A staged detail can lose to an exact card during the price batch or before a retry.
            `UPDATE listing_dispatch SET sent_at = ?2, claim_owner = ?3${
              exactIds === undefined
                ? ""
                : `,
               payload = json_set(payload, '$.details', (
                 SELECT json_group_array(json(detail.value)) FROM json_each(payload, '$.details') detail
                 WHERE NOT EXISTS (
                   SELECT 1 FROM listing_signal WHERE store = ?4 AND region = ?5
                     AND product_id = substr(detail.value ->> 'key', length(?4 || ':' || ?5 || ':product:') + 1)
                     AND (signal_key GLOB 'exact:*' OR last_listed_at > listing_dispatch.created_at)
                 )
               ))`
            }
             WHERE name = ?1 AND sent_at IS NULL RETURNING payload, created_at`,
          )
          .bind(
            dispatchName,
            fetchedAt,
            dispatchOwner,
            ...(exactIds === undefined ? [] : [adapter.store, region.code]),
          ),
      ])
      .catch((error: unknown) => {
        if (applied === null && String(error).includes(OBSOLETE_PAGE)) return [];
        throw error;
      });
    const claim = results.at(-1)?.results[0];
    if (claim !== undefined) {
      const planned = JSON.parse(claim.payload) as Planned;
      outcome.next = planned.next;
      outcome.details = planned.details;
      if (direct) {
        const pacePages = canPacePages && planned.next.length > IMMEDIATE_FOLLOWUP_LIMIT;
        try {
          const acceptedKeys = new Set(planned.accepted);
          const immediate = [
            ...(pacePages ? [] : planned.next).map((page): PriceListingMessage => ({
              kind: "price.listing",
              store: adapter.store,
              region: region.code,
              entry: page,
              sweep: message.sweep,
              sweepAt: message.sweepAt,
              first: false,
            })),
            ...(paceDetails ? [] : planned.details).map((detail): PriceDetailMessage => ({
              kind: "price.detail",
              store: adapter.store,
              region: region.code,
              entry: detail,
              sweepAt: message.sweepAt,
            })),
          ].filter(({ entry }) => !acceptedKeys.has(entry.key));
          const wake = pacePages || (paceDetails && planned.details.length > 0);
          await sendListingMessages(env.REFRESH_QUEUE, immediate, async (count) => {
            if (count === immediate.length && !wake) return;
            const accepted = [
              ...acceptedKeys,
              ...immediate.slice(0, count).map(({ entry }) => entry.key),
            ];
            // Legacy consumers replay both arrays without checking accepted.
            removeAccepted(planned, accepted);
            await db
              .prepare(`UPDATE listing_dispatch SET payload = ?4
              WHERE name = ?1 AND created_at = ?2 AND sent_at = ?3`)
              .bind(dispatchName, claim.created_at, fetchedAt, JSON.stringify(planned))
              .run();
          });
          if (wake) {
            await queueListingDispatch(env.REFRESH_QUEUE);
          }
          if (pacePages) {
            console.log({
              event: "price_listing_paced",
              store: adapter.store,
              region: region.code,
              pages: planned.next.length,
            });
          }
        } catch (error) {
          await db
            .prepare(
              "UPDATE listing_dispatch SET sent_at = NULL, claim_owner = NULL WHERE name = ?1 AND claim_owner = ?2",
            )
            .bind(dispatchName, dispatchOwner)
            .run();
          throw error;
        }
      }
      if (signalOnly && !options.deferDetailAttempts) {
        await recordAttempts(
          db,
          adapter.store,
          region.code,
          planned.details,
          identityListing || exactIds !== undefined ? claim.created_at : fetchedAt,
        );
      }
    }
  }

  if (applied && !nothingJudged) await recordRecovery(db, health, observed.fetchedAt);
  return outcome;
}

// Recover an expired active slice alongside its tail. Otherwise a restart
// could leave another full dispatch behind every time it splits the tail.
// Without a tail we can also rescue one batch from a retired page.
const STAGED_DISPATCH = `
  SELECT name, payload, created_at, sweep, sent_at FROM listing_dispatch
  WHERE (name = ?1 OR sent_at IS NULL) AND name IN (?1, ?2, (
    SELECT coalesce(
      (SELECT ?8 || (payload ->> '$.sweepAt') FROM listing_dispatch WHERE name = ?2),
      (SELECT name FROM listing_dispatch WHERE sent_at IS NULL
         AND ((name GLOB ?3 AND payload ->> '$.sweepAt' < ?5)
           OR (name GLOB ?4 AND created_at <= ?6 AND json_array_length(payload, '$.details') > 0
               AND coalesce(payload ->> '$.sweepAt', CAST(substr(sweep, ?7) AS INTEGER)) < ?5))
       ORDER BY created_at, name LIMIT 1)
    ) WHERE ?3 IS NOT NULL AND NOT EXISTS (SELECT 1 FROM listing_dispatch WHERE name = ?1)
  ))
  AND (name = ?1 OR sweep IS NULL OR (created_at <= ?6 AND CAST(substr(sweep, ?7) AS INTEGER) < ?5))`;

function listingChildPosition(parent: ListingPage, key: string): number | null {
  if (!key.startsWith(parent.prefix) || !key.endsWith(parent.suffix)) return null;
  const raw = key.slice(
    parent.prefix.length,
    parent.suffix.length ? -parent.suffix.length : undefined,
  );
  if (!/^\d+$/.test(raw)) return null;
  const position = Number(raw);
  return Number.isSafeInteger(position) && position > parent.first && String(position) === raw
    ? position
    : null;
}

function listingChildKeys(parent: ListingPage, plan: Planned): string[] {
  const keys = new Map<string, number>();
  for (const child of plan.next) {
    const position = listingChildPosition(parent, child.key);
    if (position !== null) keys.set(child.key, position);
  }
  for (const key of plan.accepted ?? []) {
    const position = listingChildPosition(parent, key);
    if (position !== null) keys.set(key, position);
  }
  return [...keys.entries()].sort(([, a], [, b]) => a - b).map(([key]) => key);
}

function listingRangeStatements(
  db: D1Database,
  message: PriceListingMessage,
  page: ListingPage,
  listingLast: number | null,
  children: string,
  bodyHash: string,
) {
  const { store, region, entry, sweep, sweepAt } = message;
  const { prefix, suffix } = page;
  const complete = listingLast !== null;
  const newerStored =
    "COALESCE(listing_sweep_at, 0) > ?4 OR (listing_sweep_at = ?4 AND COALESCE(listing_sweep, 'full') = 'full' AND ?7 = 'hot')";
  const update = db
    .prepare(
      `UPDATE price_check SET
           listing_sweep_at = CASE WHEN ${newerStored} THEN listing_sweep_at ELSE ?4 END,
           listing_sweep = CASE WHEN ${newerStored} THEN listing_sweep ELSE ?7 END,
           listing_children = CASE WHEN ${newerStored} THEN listing_children ELSE ?5 END,
           listing_last = CASE WHEN ${newerStored} THEN listing_last ELSE ?6 END,
           listing_plan_at = CASE WHEN ${newerStored}
             THEN CASE WHEN listing_plan_at = previous_success_at THEN last_success_at ELSE listing_plan_at END
             ELSE last_success_at END
       WHERE store = ?1 AND region = ?2 AND check_key = ?3`,
    )
    .bind(store, region, entry.key, sweepAt, children, listingLast, sweep);
  if (!complete) return { retire: [], update };

  // Seek this partition's canonical numbered keys, excluding the first page and
  // every planned child. PSN can change its stride as well as its total.
  // A NULL lower bound skips the index scan on unchanged plans. After a
  // legacy success the saved keys alone cannot prove the plan is unchanged,
  // but an identical first-page response still can.
  const retired = `store = ?1 AND region = ?2
      AND check_key < ?4 || ':'
      AND check_key = ?4 || CAST(substr(check_key, length(?4) + 1) AS INTEGER) || ?5
      AND CAST(substr(check_key, length(?4) + 1) AS INTEGER) > ?7
      AND (listing_retired_at IS NULL OR checked_at > listing_retired_at)
      AND check_key NOT IN (SELECT value FROM json_each(?6))`;
  const args = [store, region, entry.key, prefix, suffix, children, page.first];
  const retire = [
    // Mark every retired key, including failed checks. A failed read on a
    // reintroduced page cannot replace its last confirmation.
    db
      .prepare(
        `INSERT INTO retired_listing_check
           (store, region, check_key, retired_sweep_at, last_success_at, confirmed, source_route, api_sellable)
         SELECT store, region, check_key, ?8, last_success_at, confirmed, source_route, api_sellable FROM price_check
         WHERE check_key >= CASE WHEN NOT EXISTS (
           SELECT 1 FROM price_check WHERE store = ?1 AND region = ?2 AND check_key = ?3
             AND (listing_sweep_at > ?8
               OR (listing_sweep_at = ?8 AND COALESCE(listing_sweep, 'full') = 'full' AND ?10 = 'hot')
               OR (
                 listing_last IS NOT NULL AND listing_children = ?6
                 AND (listing_plan_at = last_success_at OR body_hash = ?9)
               ))
         ) THEN ?4 || '0' END AND ${retired}
         ON CONFLICT (store, region, check_key) DO UPDATE SET
           retired_sweep_at = excluded.retired_sweep_at,
           last_success_at = COALESCE(excluded.last_success_at, retired_listing_check.last_success_at),
           confirmed = CASE WHEN excluded.last_success_at IS NULL THEN retired_listing_check.confirmed
                            ELSE excluded.confirmed END,
           source_route = CASE WHEN excluded.last_success_at IS NULL THEN retired_listing_check.source_route
                               ELSE excluded.source_route END,
           api_sellable = CASE WHEN excluded.last_success_at IS NULL THEN retired_listing_check.api_sellable
                               ELSE excluded.api_sellable END
         WHERE excluded.retired_sweep_at > retired_listing_check.retired_sweep_at
            OR (excluded.retired_sweep_at = retired_listing_check.retired_sweep_at
                AND COALESCE(excluded.last_success_at, 0) > COALESCE(retired_listing_check.last_success_at, 0))`,
      )
      .bind(...args, sweepAt, bodyHash, sweep),
    db
      .prepare(
        `UPDATE price_check SET listing_retired_at = MAX(checked_at, ?8), listing_parent = ?3
         WHERE check_key >= CASE WHEN changes() > 0 THEN ?4 || '0' END AND ${retired}`,
      )
      .bind(...args, sweepAt),
  ];
  return { retire, update };
}

interface Planned {
  accepted?: string[];
  next: PlanEntry[];
  details: PlanEntry[];
}

function removeAccepted(plan: Planned, accepted: string[]) {
  const keys = new Set(accepted);
  plan.accepted = accepted;
  plan.next = plan.next.filter(({ key }) => !keys.has(key));
  plan.details = plan.details.filter(({ key }) => !keys.has(key));
}

function mergePlanned(older: Planned, newer: Planned, detailBudget: number): Planned {
  const union = (a: PlanEntry[], b: PlanEntry[]) => [
    ...new Map([...a, ...b].map((entry) => [entry.key, entry])).values(),
  ];
  const bounded = Number.isFinite(detailBudget);
  return {
    next: (older.next.length ? union(older.next, newer.next) : newer.next).slice(
      0,
      MAX_NEXT_PER_PAGE,
    ),
    details: bounded
      ? mergeDetails(older.details, newer.details, detailBudget, "replace")
      : mergeDetails(newer.details, older.details, MAX_NEXT_PER_PAGE),
  };
}

// Only previously staged work may overflow. A retry cannot add more than the cap.
function mergeDetails(
  first: PlanEntry[],
  fill: PlanEntry[],
  budget: number,
  onCollision: "keep" | "replace" = "keep",
): PlanEntry[] {
  const details = new Map<string, PlanEntry>();
  for (const entry of first) if (!details.has(entry.key)) details.set(entry.key, entry);
  const limit = Math.min(budget, MAX_NEXT_PER_PAGE);
  for (const entry of fill) {
    // Even at capacity a newer payload can refresh a staged slot without moving it.
    if (details.has(entry.key) ? onCollision === "replace" : details.size < limit) {
      details.set(entry.key, entry);
    }
  }
  return [...details.values()];
}

async function detailCandidates(
  db: D1Database,
  store: string,
  region: string,
  parsed: ListingParse,
  at: number,
  sales?: Set<string>,
): Promise<string[]> {
  const ids = new Set(
    (await changedCandidates(db, store, region, parsed.offers, at, sales)).slice(
      0,
      MAX_NEXT_PER_PAGE,
    ),
  );
  const onPage = new Set(parsed.offers.map((offer) => offer.productId));
  for (const id of parsed.detailIds ?? []) {
    if (ids.size >= MAX_NEXT_PER_PAGE) break;
    if (onPage.has(id)) ids.add(id);
  }
  return [...ids];
}

async function changedCandidates(
  db: D1Database,
  store: string,
  region: string,
  offers: readonly Offer[],
  at: number,
  sales?: Set<string>,
): Promise<string[]> {
  if (offers.length === 0) return [];
  // Retry missing or conflicting PSN details at most daily through the usual detail
  // budgets. A delayed page cannot supersede a newer grid for the same market.
  const stored =
    store === "psn"
      ? db
          .prepare(`
        SELECT p.product_id, p.state_key,
          (p.status <> 'priced' OR detail.observed_at > ?3 OR
            (detail.concept_id <> '' AND (grid.observed_at > ?4 OR (
              (page.value->>2 IS NULL OR detail.concept_id = page.value->>2)
              AND (page.value->>1 = '' OR detail.title_key = page.value->>1)
            )))) AS verified
        FROM json_each(?1) AS page CROSS JOIN price_current AS p
        LEFT JOIN psn_product_concepts AS detail USING (product_id, region)
        LEFT JOIN psn_product_grids AS grid USING (product_id, region)
        WHERE p.store = 'psn' AND p.region = ?2 AND p.product_id = page.value->>0`)
          .bind(psnGridRows(offers), region, at - DAY_MS, at)
      : db
          .prepare(
            `SELECT product_id, state_key FROM price_current
       WHERE store = ?1 AND region = ?2 AND product_id IN (SELECT value FROM json_each(?3))`,
          )
          .bind(store, region, JSON.stringify(offers.map((offer) => offer.productId)));
  const { results } = await stored.all<{
    product_id: string;
    state_key: string;
    verified?: number | null;
  }>();
  const known = new Map(results.map((row) => [row.product_id, row]));
  return offers
    .filter((offer) => {
      const current = known.get(offer.productId);
      const key = current?.state_key;
      if (offer.status !== "priced") return key !== offer.status;
      const changed =
        !key?.startsWith(stateKey({ ...offer, saleEndsAt: null })) ||
        (offer.saleEndsAt !== undefined && key !== stateKey(offer));
      if (store === "psn" && changed && offer.finalMinor < offer.initialMinor)
        sales?.add(offer.productId);
      return changed || (store === "psn" && !current?.verified);
    })
    .map((offer) => offer.productId);
}

export const SIGNAL_CONFIRM_MAX_AGE_MS = 35 * DAY_MS;
export const SIGNAL_REVALIDATE_AFTER_MS = 7 * DAY_MS;
const SIGNAL_ATTEMPT_BACKOFF_MS = DAY_MS;
const SIGNAL_ATTEMPT_BACKOFF_MAX = 7;
const FIRST_READ_SHARE = 1 / 3;

function readStart(message: PriceListingMessage | PriceDetailMessage, fetchedAt: number): number {
  return message.kind === "price.detail" && message.requestedAt !== undefined
    ? Math.min(message.requestedAt, fetchedAt)
    : fetchedAt;
}

function productOfPage(entry: PlanEntry): string | undefined {
  return /:product:(.+)$/.exec(entry.key)?.[1];
}

async function pageHadPrice(
  db: D1Database,
  store: string,
  region: string,
  checkKey: string | null,
  entry: PlanEntry,
  at: number,
): Promise<boolean> {
  if (checkKey === null) {
    const productId = productOfPage(entry);
    if (productId === undefined) return false;
    return (
      (await db
        .prepare(
          `SELECT 1 FROM price_current
       WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND status = 'priced' AND changed_at < ?4`,
        )
        .bind(store, region, productId, at)
        .first()) !== null
    );
  }
  // Rows written before 0052 can keep a refused product that the page had not confirmed as zero or less.
  return (
    (await db
      .prepare(
        `SELECT 1 FROM price_check c, json_each(c.confirmed) p
     JOIN price_current o ON o.store = c.store AND o.region = c.region AND o.product_id = p.key
     WHERE c.store = ?1 AND c.region = ?2 AND c.check_key = ?3 AND c.last_success_at < ?4
       AND p.value > 0 AND o.status = 'priced' AND o.changed_at < ?4 LIMIT 1`,
      )
      .bind(store, region, checkKey, at)
      .first()) !== null
  );
}

interface ListingSignals {
  weekly: Set<string>;
  firstReads: Set<string>;
  pending: string[];
  confirmed: string[];
  superseded: boolean;
}

interface SignalRow {
  product_id: string;
  signal_key: string;
  signal_since: number;
  last_listed_at: number;
  read_at: number | null;
  attempts: number;
  attempted_at: number | null;
  sale_ends_at: number | null;
}

function listingSignalKey(offer: Offer): string {
  const key = stateKey(offer);
  return offer.meta?.productUuid === undefined ? key : `uuid:${offer.meta.productUuid}|${key}`;
}

async function checkSuperseded(
  db: D1Database,
  store: string,
  region: string,
  checkKey: string,
  at: number,
): Promise<boolean> {
  const newer = await db
    .prepare(
      "SELECT 1 AS newer FROM price_check WHERE store = ?1 AND region = ?2 AND check_key = ?3 AND last_success_at > ?4",
    )
    .bind(store, region, checkKey, at)
    .first<number>("newer");
  return newer !== null;
}

async function signalRows(db: D1Database, store: string, region: string, ids: string[]) {
  const stored = await db
    .prepare(
      `SELECT s.product_id, s.signal_key, s.signal_since, s.last_listed_at,
              s.read_at - s.read_offset AS read_at, s.attempts, s.attempted_at, c.sale_ends_at
       FROM listing_signal s
       LEFT JOIN price_current c ON c.store = s.store AND c.region = s.region AND c.product_id = s.product_id
       WHERE s.store = ?1 AND s.region = ?2 AND s.product_id IN (SELECT value FROM json_each(?3))`,
    )
    .bind(store, region, JSON.stringify(ids))
    .all<SignalRow>();
  return new Map(stored.results.map((row) => [row.product_id, row]));
}

function signalWaiting(row: SignalRow, at: number): boolean {
  return (
    row.attempts > 0 &&
    row.attempted_at !== null &&
    at - row.attempted_at <
      Math.min(row.attempts, SIGNAL_ATTEMPT_BACKOFF_MAX) * SIGNAL_ATTEMPT_BACKOFF_MS
  );
}

// A different page may already have requested or validated a deferred product.
async function pendingDetails(
  db: D1Database,
  adapter: StoreAdapter,
  region: string,
  details: PlanEntry[],
  offers: Offer[],
  at: number,
  stagedAt: number,
) {
  const known = await signalRows(
    db,
    adapter.store,
    region,
    details.map(productOfPage).filter((id) => id !== undefined),
  );
  const signals = new Map(offers.map((offer) => [offer.productId, listingSignalKey(offer)]));
  const revalidate =
    adapter.mode === "listing"
      ? (adapter.signalRevalidateAfterMs ?? SIGNAL_REVALIDATE_AFTER_MS)
      : SIGNAL_REVALIDATE_AFTER_MS;
  const ready: PlanEntry[] = [];
  const waiting: PlanEntry[] = [];
  const weekly: PlanEntry[] = [];
  let firstReads = 0;
  for (const detail of new Map(details.map((entry) => [entry.key, entry])).values()) {
    const id = productOfPage(detail);
    const row = id && known.get(id);
    const changed =
      row && signals.has(row.product_id) && signals.get(row.product_id) !== row.signal_key;
    if (row && !changed && signalWaiting(row, at)) waiting.push(detail);
    else if (!row || row.read_at === null) {
      firstReads++;
      ready.push(detail);
    } else if (
      changed ||
      row.read_at < row.signal_since ||
      (row.sale_ends_at !== null && row.sale_ends_at <= at)
    )
      ready.push(detail);
    else if (row.read_at < stagedAt && at - row.read_at >= revalidate) weekly.push(detail);
  }
  return { ready, weekly, waiting, firstReads };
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
  const weekly = new Set<string>();
  const superseded = await checkSuperseded(db, store, region, pageKey, at);
  if (superseded || offers.length === 0)
    return { weekly, firstReads: new Set(), pending: [], confirmed: [], superseded };
  const known = await signalRows(
    db,
    store,
    region,
    offers.map((offer) => offer.productId),
  );
  const confirmed: string[] = [];
  const urgent: { id: string; rank: number; readAt?: number }[] = [];
  const firstReads: { id: string; rank: number; readAt?: number }[] = [];
  for (const offer of offers) {
    const row = known.get(offer.productId);
    const changed = row === undefined || row.signal_key !== listingSignalKey(offer);
    if (row && changed && row.last_listed_at >= at) continue;
    const validated = !changed && row.read_at !== null && row.read_at >= row.signal_since;
    const saleEnded = row?.sale_ends_at != null && row.sale_ends_at <= at;
    if (validated && !saleEnded && at - row.read_at! <= SIGNAL_CONFIRM_MAX_AGE_MS)
      confirmed.push(offer.productId);
    if (!changed && signalWaiting(row, at)) continue;
    const everRead = row?.read_at != null;
    if ((changed && everRead) || (validated && saleEnded))
      urgent.push({ id: offer.productId, rank: 0 });
    else if (!validated && everRead) urgent.push({ id: offer.productId, rank: 1 });
    else if (validated && at - row.read_at! >= revalidateAfterMs) {
      weekly.add(offer.productId);
      urgent.push({ id: offer.productId, rank: 2, readAt: row.read_at! });
    } else if (!validated && (row?.attempts ?? 0) === 0)
      firstReads.push({ id: offer.productId, rank: offer.meta?.steamAppId ? 0 : 1 });
    else if (!validated) firstReads.push({ id: offer.productId, rank: 2 });
  }
  const order = (items: { id: string; rank: number; readAt?: number }[]) =>
    items
      .sort(
        (a, b) =>
          a.rank - b.rank ||
          (a.readAt ?? 0) - (b.readAt ?? 0) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
      .map((item) => item.id);
  const first = order(firstReads);
  const rest = order(urgent);
  const kept = Number.isFinite(budget)
    ? Math.min(first.length, Math.ceil(budget * FIRST_READ_SHARE))
    : 0;
  const head = rest.slice(0, Math.max(0, budget - kept));
  const pending = [...head, ...first, ...rest.slice(head.length)].slice(0, budget);
  return { weekly, firstReads: new Set(first), pending, confirmed, superseded: false };
}

// GameBillet's listing cards never identify where a key activates.
async function pricedListingProducts(
  db: D1Database,
  store: string,
  region: string,
  ids: ReadonlySet<string>,
) {
  const { results } = await db
    .prepare(`SELECT product_id FROM price_current WHERE store = ?1 AND region = ?2
      AND product_id IN (SELECT value FROM json_each(?3)) AND status = 'priced'`)
    .bind(store, region, JSON.stringify([...ids]))
    .all<{ product_id: string }>();
  return new Set(results.map(({ product_id }) => product_id));
}

// Validate in the price batch, before the snapshot and check. A newer page may have
// committed since planning, even if it left price_current.changed_at untouched.
// A legacy page can repeat a pending sale without confirming it or touching the
// signal. Defer exact cards on a tie or newer page, even if its membership is unknown.
function validateExactPrices(
  db: D1Database,
  store: string,
  region: string,
  pageKey: string,
  keys: Record<string, string>,
  at: number,
  requireActivation: boolean,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO listing_signal (store, region, product_id, signal_key, signal_since, read_at, last_listed_at, read_offset)
       SELECT ?1, ?2, card.key, card.value, ?4, ?4 + 1, ?4, 1 FROM json_each(?3) AS card
       WHERE NOT EXISTS (
         SELECT 1 FROM price_check WHERE store = ?1 AND region = ?2 AND last_success_at >= ?4
           AND check_key IN (?5, ?1 || ':' || ?2 || ':product:' || card.key)
       ) AND NOT EXISTS (
         SELECT 1 FROM price_current WHERE store = ?1 AND region = ?2 AND product_id = card.key
           AND changed_at >= ?4
       ) AND (NOT ?6 OR EXISTS (
         SELECT 1 FROM price_current WHERE store = ?1 AND region = ?2 AND product_id = card.key AND status = 'priced'
       ))
       ON CONFLICT (store, region, product_id) DO UPDATE SET
         signal_key = excluded.signal_key,
         signal_since = CASE WHEN signal_key = excluded.signal_key THEN signal_since ELSE ?4 END,
         read_at = ?4 + 1, read_offset = 1, attempts = 0, attempted_at = NULL, last_listed_at = ?4
       WHERE last_listed_at < ?4 AND signal_since <= ?4
         AND COALESCE(read_at, 0) - read_offset < ?4 AND COALESCE(attempted_at, 0) < ?4
         AND NOT EXISTS (
           SELECT 1 FROM price_check INDEXED BY price_check_listing_time
           WHERE store = ?1 AND region = ?2 AND last_success_at >= ?4
             AND store IN ('gamebillet', 'wingamestore')
             AND (check_key GLOB '*:hot:p*' OR check_key GLOB '*:full:p*')
         )`,
    )
    .bind(store, region, JSON.stringify(keys), at, pageKey, Number(requireActivation));
}

function signalsStatement(
  db: D1Database,
  store: string,
  region: string,
  pageKey: string,
  offers: readonly Offer[],
  observedAt: number,
  beforeCheck: boolean,
  trackListingOrder: boolean,
): D1PreparedStatement | null {
  if (offers.length === 0) return null;
  // An unchanged card still supersedes older exact prices from another page.
  return db
    .prepare(
      `INSERT INTO listing_signal (store, region, product_id, signal_key, signal_since, last_listed_at)
       SELECT ?1, ?2, json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?4, CASE WHEN ?6 THEN ?4 ELSE 0 END
       FROM json_each(?3)
       WHERE NOT EXISTS (
         SELECT 1 FROM price_check WHERE store = ?1 AND region = ?2 AND check_key = ?5
           AND last_success_at ${beforeCheck ? ">=" : ">"} ?4
       )
       ON CONFLICT (store, region, product_id) DO UPDATE SET
         signal_key = excluded.signal_key,
         signal_since = CASE WHEN signal_key = excluded.signal_key THEN signal_since ELSE excluded.signal_since END,
         attempts = CASE WHEN signal_key = excluded.signal_key THEN attempts ELSE 0 END,
         attempted_at = CASE WHEN signal_key = excluded.signal_key THEN attempted_at END,
         last_listed_at = MAX(last_listed_at, excluded.last_listed_at)
       WHERE (NOT ?6 OR last_listed_at < excluded.last_listed_at)
         AND CASE WHEN signal_key = excluded.signal_key THEN ?6 ELSE signal_since < excluded.signal_since END`,
    )
    .bind(
      store,
      region,
      JSON.stringify(offers.map((offer) => [offer.productId, listingSignalKey(offer)])),
      observedAt,
      pageKey,
      Number(trackListingOrder),
    );
}

export async function recordAttempts(
  db: D1Database,
  store: string,
  region: string,
  details: readonly PlanEntry[],
  at: number,
  { requireCurrentSignal = false } = {},
): Promise<void> {
  if (details.length === 0) return;
  await db
    .prepare(
      `UPDATE listing_signal SET attempts = attempts + 1, attempted_at = ?4
       WHERE store = ?1 AND region = ?2 AND (attempted_at IS NULL OR attempted_at < ?4)
         AND signal_key NOT GLOB 'exact:*' AND last_listed_at <= ?4
         AND (?5 = 0 OR (signal_since <= ?4 AND (read_at IS NULL OR read_at - read_offset < ?4)))
         AND product_id IN (SELECT key FROM json_each(?3))
         AND (signal_key NOT GLOB 'uuid:*' OR (
           signal_since <= ?4 AND signal_key GLOB ('uuid:' || (?3 ->> product_id) || '|*')
         ))`,
    )
    .bind(
      store,
      region,
      JSON.stringify(
        Object.fromEntries(
          details.flatMap((entry) => {
            const id = productOfPage(entry);
            return id === undefined ? [] : [[id, entry.productUuid ?? null]];
          }),
        ),
      ),
      at,
      Number(requireCurrentSignal),
    )
    .run();
}

async function pageReadSuperseded(
  db: D1Database,
  store: string,
  region: string,
  entry: PlanEntry,
  readAt: number,
): Promise<boolean> {
  const productId = productOfPage(entry);
  if (productId === undefined) return false;
  const newer = await db
    .prepare(
      `SELECT 1 AS newer FROM listing_signal WHERE store = ?1 AND region = ?2 AND product_id = ?3
         AND (read_at > ?4 OR (last_listed_at = ?4 AND signal_key GLOB 'exact:*'))`,
    )
    .bind(store, region, productId, readAt)
    .first<number>("newer");
  return newer !== null;
}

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
  return db
    .prepare(
      validated
        ? `UPDATE listing_signal SET read_at = ?4, attempts = 0, attempted_at = NULL
           WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND COALESCE(read_at, 0) <= ?4
             AND (?5 IS NULL OR signal_key NOT GLOB 'uuid:*' OR signal_key GLOB ('uuid:' || ?5 || '|*'))`
        : `UPDATE listing_signal SET signal_since = ?4 + 1
           WHERE store = ?1 AND region = ?2 AND product_id = ?3 AND COALESCE(read_at, 0) - read_offset < ?4 AND signal_since <= ?4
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
  streak_runs: number;
  streak_slot: number | null;
  streak_hour: number | null;
  failed_slot: number | null;
  enabled_at: number | null;
}

export function canaryStateQuery(db: D1Database, store: string): D1PreparedStatement {
  return db.prepare("SELECT * FROM store_canary WHERE store = ?").bind(store);
}

export function getCanaryState(db: D1Database, store: string): Promise<CanaryState | null> {
  return canaryStateQuery(db, store).first<CanaryState>();
}

const GATE_EPOCH_ERROR = "canary_gate_epoch";
// A bad JSON path raises an error that quotes it, and it is evaluated only for the row WHERE keeps.
const GATE_EPOCH_SQL = `SELECT json_extract('{}', '${GATE_EPOCH_ERROR}:' || c.store) FROM (SELECT ?1 AS store) AS c
  WHERE NOT EXISTS (SELECT 1 FROM store_canary WHERE store = c.store AND enabled_at <= ?2)`;

/** When the store's gate last opened: null while it is closed, 0 for a store with no canary. */
export async function canaryGateOpenedAt(
  db: D1Database,
  adapter: StoreAdapter,
): Promise<number | null> {
  if (adapter.canary === undefined) return 0;
  return (await getCanaryState(db, adapter.store))?.enabled_at ?? null;
}

export async function canaryGateOpen(db: D1Database, adapter: StoreAdapter): Promise<boolean> {
  return (await canaryGateOpenedAt(db, adapter)) !== null;
}

export function canaryCadenceMs(gateOpen: boolean, saleActive: boolean): number {
  return gateOpen && !saleActive ? CANARY_EVERY_MS : HOUR_MS;
}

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
    // The gate opens when a run finishes, which can be after the next slot's scheduled time.
    const beforeOpening =
      base.enabled_at !== null &&
      base.enabled_at >= scheduledAt &&
      slot <= (base.streak_slot ?? slot);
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
      enabled_at: beforeOpening ? null : base.enabled_at,
    };
  }
  if (base.failed_slot !== null && slot <= base.failed_slot) {
    return {
      ...base,
      last_run_at: Math.max(base.last_run_at, at),
      last_pass_at: Math.max(base.last_pass_at ?? at, at),
      runs: base.runs + 1,
      passes: base.passes + 1,
    };
  }
  const unbroken =
    base.streak_started_at !== null &&
    base.last_pass_at !== null &&
    at - base.last_pass_at <= CANARY_EVERY_MS + HOUR_MS;
  const hour = Math.floor(at / HOUR_MS);
  const spansGaps =
    base.enabled_at === null &&
    base.streak_started_at !== null &&
    slot - Math.floor(base.streak_started_at / HOUR_MS) > base.streak_runs + 1;
  const skipsSlot =
    spansGaps ||
    (base.enabled_at === null && base.streak_slot !== null && slot > base.streak_slot + 1);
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

export async function runCanary(
  env: WorkerEnv,
  adapter: StoreAdapter,
  message: PriceCanaryMessage,
  fetchEntry: EntryFetcher,
  now: () => number,
): Promise<CanaryOutcome> {
  const canary = adapter.canary;
  if (canary === undefined) throw new Error(`${adapter.store} has no canary`);
  const slot = Math.floor(message.scheduledAt / HOUR_MS);
  const skip = async (reason: string): Promise<CanaryOutcome> => ({
    passed: false,
    failures: [reason],
    storeCalls: 0,
    productsChecked: 0,
    enabledAt: (await getCanaryState(env.DB, adapter.store))?.enabled_at ?? null,
  });
  if (now() - message.scheduledAt > CANARY_EVERY_MS) return skip("stale_slot");
  const pilotDay =
    adapter.store === "gog"
      ? gogPilotWarmupDay(env.GOG_US_HOT_PILOT_DAY, message.scheduledAt)
      : null;
  if (pilotDay !== null && Math.floor(now() / HOUR_MS) !== slot) return skip("stale_slot");
  const health = await getStoreHealth(env.DB, adapter.store);
  if (isBackingOff(health, now())) return skip("backoff");
  const lease = `canary-run:${adapter.store}:${slot}`;
  if (!(await acquireLease(env.DB, lease, now(), 2 * CANARY_EVERY_MS)))
    return skip("duplicate_slot");
  try {
    return await probeAndRecord(env, adapter, message, fetchEntry, now, health, pilotDay);
  } catch (error) {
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
    failures = [error instanceof FetchFailure ? error.signal : "canary_error"];
    if (error instanceof FetchFailure && error.blocked) blockSignal = error.signal;
  }
  const at = now();
  const slot = Math.floor(message.scheduledAt / HOUR_MS);
  if (pilotDay !== null && Math.floor(at / HOUR_MS) !== slot && failures.length === 0) {
    return {
      passed: false,
      failures: ["stale_slot"],
      storeCalls,
      productsChecked,
      enabledAt: previous?.enabled_at ?? null,
    };
  }
  const passed = failures.length === 0;
  const failure = passed ? null : failures.slice(0, 5).join("; ").slice(0, 1000);
  const next = nextCanaryState(previous, adapter.store, passed, failure, at, message.scheduledAt);
  let enabledAt = next.enabled_at;
  if (!passed) {
    const [closed, row] = await env.DB.batch([
      env.DB.prepare(
        "UPDATE store_canary SET enabled_at = NULL WHERE store = ?1 AND enabled_at >= ?2 AND ?3 <= COALESCE(streak_slot, ?3)",
      ).bind(adapter.store, message.scheduledAt, slot),
      env.DB.prepare(
        `INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, last_failure, runs, passes, enabled_at, streak_runs, failed_slot)
         VALUES (?1, NULL, ?2, NULL, ?3, 1, 0, NULL, 0, ?4)
         ON CONFLICT (store) DO UPDATE SET streak_started_at = NULL, streak_runs = 0, streak_slot = NULL, streak_hour = NULL,
           last_failure = ?3, runs = runs + 1, last_run_at = MAX(last_run_at, ?2), failed_slot = MAX(COALESCE(failed_slot, ?4), ?4)
         RETURNING enabled_at`,
      ).bind(adapter.store, at, failure, Math.floor(message.scheduledAt / HOUR_MS)),
    ]);
    enabledAt = (row.results[0] as { enabled_at: number | null } | undefined)?.enabled_at ?? null;
    if (closed.meta.changes > 0)
      console.error({
        event: "price_canary_gate_closed",
        store: adapter.store,
        scheduledAt: message.scheduledAt,
      });
  } else {
    const bindings = [
      next.store,
      next.streak_started_at,
      next.last_run_at,
      next.last_pass_at,
      next.runs,
      next.passes,
      next.enabled_at,
      next.streak_runs,
      next.streak_slot,
      next.streak_hour,
    ];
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
    if (written.meta.changes === 0)
      console.warn({ event: "price_canary_raced", store: adapter.store });
    else if (pilotDay !== null) {
      await acquireLease(
        env.DB,
        gogPilotCanaryReceipt(env.BUILD_COMMIT, slot),
        at,
        pilotDay + GOG_PILOT_DAY_MS - at,
      );
    }
  }
  if (blockSignal !== null)
    await recordBlock(env.DB, adapter.store, `canary_${blockSignal}`, at, step, health);
  if (passed) await recordRecovery(env.DB, health, at);
  if (!passed) {
    console.error({
      event: "price_canary_failed",
      store: adapter.store,
      failures: countCanaryFailures(failures),
      scheduledAt: message.scheduledAt,
    });
  } else if (previous?.enabled_at == null && next.enabled_at !== null) {
    // A sweep that the closed gate cut short still holds its period's lease.
    await env.DB.prepare("DELETE FROM job_lease WHERE name GLOB ?1 OR name GLOB ?2")
      .bind(`full:${adapter.store}:*`, `hot:${adapter.store}:*`)
      .run();
    console.log({
      event: "price_canary_gate_opened",
      store: adapter.store,
      streakStartedAt: next.streak_started_at,
      streakRuns: next.streak_runs,
    });
  }
  return { passed, failures, storeCalls, productsChecked, enabledAt };
}

function entryFetchStep(adapter: StoreAdapter, entry: PlanEntry) {
  const direct = adapter.readsDirectly?.(entry) ?? adapter.priceFetchStep === "direct";
  return direct ? "direct" : adapter.fetchStep;
}

export interface DueSweepPage {
  sweep: SweepKind;
  region: string;
  entry: PlanEntry;
}

export interface DueListingWork {
  canary: boolean;
  /** See canaryGateOpenedAt. */
  gateOpenedAt: number | null;
  leases: string[];
  pages: DueSweepPage[];
}

export async function dueListingWork(
  env: WorkerEnv,
  adapter: StoreAdapter,
  now: number,
  { canaryOnly = false } = {},
): Promise<DueListingWork> {
  const gateOpenedAt = await canaryGateOpenedAt(env.DB, adapter);
  const work: DueListingWork = { canary: false, gateOpenedAt, leases: [], pages: [] };
  const owner = crypto.randomUUID();
  async function claim(name: string, everyMs: number): Promise<boolean> {
    try {
      const { meta } = await env.DB.prepare(
        `INSERT INTO job_lease (name, leased_until, owner) VALUES (?1, ?2, ?3)
         ON CONFLICT (name) DO UPDATE SET leased_until = ?2, owner = ?3
         WHERE job_lease.leased_until <= ?4`,
      )
        .bind(name, now + everyMs, owner, now)
        .run();
      if (meta.changes === 0) return false;
      work.leases.push(name);
      return true;
    } catch (error) {
      // The write may have committed before its reply was lost, or another collector may own it.
      try {
        await env.DB.prepare(
          "DELETE FROM job_lease WHERE name IN (SELECT value FROM json_each(?1)) AND owner = ?2",
        )
          .bind(JSON.stringify([...work.leases, name]), owner)
          .run();
      } catch {
        // Preserve the original claim error (such as D1 overload -> 503) if cleanup also fails.
      }
      throw error;
    }
  }
  if (adapter.canary !== undefined) {
    const gateOpen = gateOpenedAt !== null;
    const pilotWarmup =
      adapter.store === "gog" && gogPilotWarmupDay(env.GOG_US_HOT_PILOT_DAY, now) !== null;
    const saleActive =
      gateOpen &&
      ((await isStoreSaleActive(env.DB, adapter.store, now)) ||
        (await isObservedSaleOpen(env.DB, adapter.store)));
    const everyMs = canaryCadenceMs(gateOpen, pilotWarmup || saleActive);
    const lease = `canary:${adapter.store}:${everyMs}:${Math.floor(now / everyMs)}`;
    work.canary = await claim(lease, everyMs);
    if (!gateOpen) return work;
  }
  if (canaryOnly) return work;
  const sweeps: { sweep: SweepKind; everyMs: number; plan: (region: Region) => PlanEntry[] }[] = [];
  if (adapter.mode === "listing") {
    sweeps.push({
      sweep: "full",
      everyMs: adapter.sweepEveryMs,
      plan: (region) => adapter.listingPlan(region),
    });
  }
  const hotPlan = adapter.hotListingPlan;
  if (hotPlan !== undefined && adapter.hotSweepEveryMs !== undefined) {
    sweeps.push({
      sweep: "hot",
      everyMs: adapter.hotSweepEveryMs,
      plan: (region) => hotPlan.call(adapter, region),
    });
  }
  const fullKeys = new Set<string>();
  for (const { sweep, everyMs, plan } of sweeps) {
    const slot = Math.floor(now / everyMs);
    for (const region of adapter.regions) {
      const lease = `${sweep}:${adapter.store}:${region.code}:${slot}`;
      if (!(await claim(lease, everyMs))) continue;
      for (const entry of plan(region)) {
        const key = `${region.code}\0${entry.key}`;
        if (sweep === "full") fullKeys.add(key);
        else if (fullKeys.has(key)) continue;
        work.pages.push({ sweep, region: region.code, entry });
      }
    }
  }
  return work;
}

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

export async function releaseLeases(db: D1Database, leases: readonly string[]): Promise<void> {
  if (leases.length === 0) return;
  await db
    .prepare("DELETE FROM job_lease WHERE name IN (SELECT value FROM json_each(?1))")
    .bind(JSON.stringify(leases))
    .run();
}
