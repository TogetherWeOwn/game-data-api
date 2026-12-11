const origins = {
  production: "https://game-data-api-production.5150.workers.dev",
  staging: "https://game-data-api-staging.5150.workers.dev",
};
const productId = "1245620";
const event = {
  id: "steam-winter-2026",
  startsAt: "2026-12-17T18:00:00.000Z",
  endsAt: "2027-01-04T18:00:00.000Z",
};
const cohortProductIds = [productId, "620"];
const cohortSlot = Date.parse(event.startsAt) + 7 * 60_000;
const cohortDeadline = Date.parse(event.startsAt) + 30 * 60_000;
const cohortLatestRun = Date.parse(event.startsAt) + 60 * 60_000;
const markets = { us: "USD", gb: "GBP" } as const;

type Market = keyof typeof markets;
type Mode = "pre-opening" | "opening";
type PriceMode = Mode | "opening-cohort";
type Keys = { free: string; starter: string };
type Send = (path: string, key: string) => Promise<Response>;
type Check = "free-price" | "free-lows" | "starter-lows" | "starter-event";
type Outcome = {
  ok: boolean;
  outcome: string;
  finalMinor?: number;
  observedAt?: string;
  checkedAt?: string;
  source?: string;
};

interface Low {
  store: string;
  storeName: string;
  storeUrl: string;
  productId: string;
  finalMinor: number;
  observedAt: string;
}

interface Body {
  store?: string;
  productId?: string;
  region?: string;
  prices?: {
    region: string;
    status: string;
    price: { currency: string; exponent: number; finalMinor: number } | null;
    checkedAt: string;
    provenance: {
      store: string;
      storeUrl: string;
      apiSellable: boolean;
      route: string;
      fetchStep: string;
    };
  }[];
  currencies?: {
    currency: string;
    exponent: number;
    allTime: Low;
    days90: Low | null;
    saleEvent: { id: string; startsAt: string; endsAt: string; low: Low | null } | null;
  }[];
  error?: { code: string; message: string; referenceId: string; help: string };
}

const validAmount = (value: number) => Number.isSafeInteger(value) && value >= 0;
const validTime = (value: string) =>
  typeof value === "string" && Number.isFinite(Date.parse(value));
const storeUrl = (market: Market, appId = productId) =>
  `https://store.steampowered.com/app/${appId}/?cc=${market}`;

function validLow(low: Low | null | undefined, market: Market): low is Low {
  return Boolean(
    low &&
    low.store === "steam" &&
    low.storeName === "Steam" &&
    low.productId === productId &&
    low.storeUrl === storeUrl(market) &&
    validAmount(low.finalMinor) &&
    validTime(low.observedAt),
  );
}

function checkPrice(body: Body, market: Market, appId: string, mode: PriceMode): Outcome {
  const observation = Array.isArray(body.prices)
    ? body.prices.find((row) => row?.region === market)
    : undefined;
  if (!observation) return { ok: false, outcome: "missing_current_price" };
  const { price, checkedAt, provenance } = observation;
  if (observation.status === "stale")
    return {
      ok: false,
      outcome: "stale_current_price",
      ...(mode === "opening-cohort" && validTime(checkedAt) ? { checkedAt } : {}),
    };
  if (mode === "opening-cohort") {
    if (!validTime(checkedAt)) return { ok: false, outcome: "missing_check_time" };
    const at = Date.parse(checkedAt);
    if (at < cohortSlot || at > cohortDeadline)
      return { ok: false, outcome: "outside_opening_slot", checkedAt };
    if (
      provenance?.store !== "steam" ||
      provenance.storeUrl !== storeUrl(market, appId) ||
      provenance.apiSellable !== true ||
      provenance.route !== "store_api" ||
      provenance.fetchStep !== "direct"
    ) {
      return { ok: false, outcome: "unexpected_price_source", checkedAt };
    }
    const evidence = { checkedAt, source: provenance.storeUrl };
    if (observation.status === "no_price" || observation.status === "unavailable") {
      return { ok: false, outcome: `steam_reported_${observation.status}`, ...evidence };
    }
    return observation.status === "priced" &&
      price &&
      price.currency === markets[market] &&
      price.exponent === 2 &&
      validAmount(price.finalMinor)
      ? { ok: true, outcome: "priced", finalMinor: price.finalMinor, ...evidence }
      : { ok: false, outcome: "unusable_current_price", ...evidence };
  }
  if (
    observation.status !== "priced" ||
    !price ||
    price.currency !== markets[market] ||
    price.exponent !== 2 ||
    !validAmount(price.finalMinor) ||
    !validTime(checkedAt) ||
    provenance?.store !== "steam" ||
    provenance.storeUrl !== storeUrl(market, appId) ||
    provenance.apiSellable !== true
  ) {
    return { ok: false, outcome: "unusable_current_price" };
  }
  return { ok: true, outcome: "priced", finalMinor: price.finalMinor, observedAt: checkedAt };
}

function checkLows(body: Body, market: Market, explicitEvent: boolean): Outcome {
  const group = Array.isArray(body.currencies)
    ? body.currencies.find((row) => row?.currency === markets[market])
    : undefined;
  if (
    !group ||
    group.exponent !== 2 ||
    !validLow(group.allTime, market) ||
    !validLow(group.days90, market)
  ) {
    return { ok: false, outcome: "unusable_historical_lows" };
  }
  if (!explicitEvent) return { ok: true, outcome: "historical_lows" };
  const sale = group.saleEvent;
  if (sale?.id !== event.id || sale.startsAt !== event.startsAt || sale.endsAt !== event.endsAt) {
    return { ok: false, outcome: "wrong_sale_event" };
  }
  if (sale.low === null) return { ok: true, outcome: "no_qualifying_observation" };
  if (!validLow(sale.low, market) || Date.parse(sale.low.observedAt) >= Date.parse(sale.endsAt)) {
    return { ok: false, outcome: "unusable_sale_low" };
  }
  return {
    ok: true,
    outcome: "observed_sale_low",
    finalMinor: sale.low.finalMinor,
    observedAt: sale.low.observedAt,
  };
}

function assess(
  check: Check,
  mode: PriceMode,
  market: Market,
  appId: string,
  status: number,
  requestId: string | null,
  body: Body | null,
): Outcome {
  if (!requestId) return { ok: false, outcome: "missing_request_id" };
  if (!body) return { ok: false, outcome: "invalid_response_body" };
  if (
    check === "free-lows" &&
    status === 403 &&
    body.error?.code === "entitlement_required" &&
    body.error.referenceId === requestId &&
    /\bStarter or higher\b/.test(body.error.message) &&
    typeof body.error.help === "string" &&
    body.error.help.endsWith("/docs#historical-lows-upgrade")
  ) {
    return { ok: true, outcome: "starter_required" };
  }
  if (
    check === "starter-event" &&
    status === 404 &&
    body.error?.code === "sale_event_not_found" &&
    body.error.referenceId === requestId
  ) {
    return {
      ok: mode === "pre-opening",
      outcome: mode === "pre-opening" ? "before_opening" : "event_missing_at_opening",
    };
  }
  if (
    status !== 200 ||
    check === "free-lows" ||
    (check === "starter-event" && mode === "pre-opening")
  ) {
    return { ok: false, outcome: "unexpected_status" };
  }
  if (
    body.store !== "steam" ||
    body.productId !== appId ||
    (check !== "free-price" && body.region !== market)
  ) {
    return { ok: false, outcome: "wrong_product_or_market" };
  }
  return check === "free-price"
    ? checkPrice(body, market, appId, mode)
    : checkLows(body, market, check === "starter-event");
}

async function probe(
  send: Send,
  mode: PriceMode,
  market: Market,
  check: Check,
  path: string,
  key: string,
  appId = productId,
) {
  const target = {
    market,
    currency: markets[market],
    check,
    path,
    ...(mode === "opening-cohort" && { productId: appId }),
  };
  let response: Response;
  try {
    response = await send(path, key);
  } catch {
    return {
      ...target,
      status: null,
      requestId: null,
      errorCode: null,
      ok: false,
      outcome: "request_failed",
    };
  }
  const rawId = response.headers.get("X-Request-Id");
  const requestId =
    rawId && /^(?:[\da-f]{16}(?:-[a-z]{3})?|[\da-f-]{36})$/i.test(rawId) ? rawId : null;
  const body = await response.json<Body>().catch(() => null);
  const code = body?.error?.code;
  const errorCode = typeof code === "string" && /^[a-z][a-z_]{0,63}$/.test(code) ? code : null;
  return {
    ...target,
    status: response.status,
    requestId,
    errorCode,
    ...assess(check, mode, market, appId, response.status, requestId, body),
  };
}

export function smokeOpeningCohort(key: string, send: Send) {
  return Promise.all(
    (["us", "gb"] as const).flatMap((market) =>
      cohortProductIds.map((appId) =>
        probe(
          send,
          "opening-cohort",
          market,
          "free-price",
          `/v1/prices/steam/${appId}?region=${market}`,
          key,
          appId,
        ),
      ),
    ),
  );
}

export async function smokeWinterSale(mode: Mode, keys: Keys, send: Send) {
  const results = [];
  for (const market of ["us", "gb"] as const) {
    const root = `/v1/prices/steam/${productId}`;
    const price = `${root}?region=${market}`;
    const lows = `${root}/lows?region=${market}`;
    results.push(await probe(send, mode, market, "free-price", price, keys.free));
    results.push(await probe(send, mode, market, "free-lows", lows, keys.free));
    results.push(await probe(send, mode, market, "starter-lows", lows, keys.starter));
    results.push(
      await probe(send, mode, market, "starter-event", `${lows}&event=${event.id}`, keys.starter),
    );
  }
  return results;
}

export function modeTimeError(mode: PriceMode, now: number): string | null {
  if (mode === "opening-cohort") {
    return now >= cohortSlot && now < cohortLatestRun
      ? null
      : "Run opening-cohort between 18:07 and 19:00 UTC on the opening day.";
  }
  return (mode === "pre-opening") === now < Date.parse(event.startsAt)
    ? null
    : `Choose the mode for the current UTC time. Winter Sale starts at ${event.startsAt}.`;
}

async function main() {
  const [environment, mode, ...extra] = process.argv.slice(2);
  if (
    (environment !== "production" && environment !== "staging") ||
    (mode !== "pre-opening" && mode !== "opening" && mode !== "opening-cohort") ||
    extra.length
  ) {
    console.error(
      "Usage: node scripts/smoke-winter-sale.ts <production|staging> <pre-opening|opening|opening-cohort>",
    );
    return 2;
  }
  if (mode === "opening-cohort" && environment !== "production") {
    console.error("opening-cohort runs against production only.");
    return 2;
  }
  const free = process.env.GDA_SMOKE_FREE_KEY;
  const starter = process.env.GDA_SMOKE_STARTER_KEY;
  const prefix = environment === "production" ? "gda_live_" : "gda_test_";
  if (
    !free?.startsWith(prefix) ||
    (mode !== "opening-cohort" && (!starter?.startsWith(prefix) || free === starter))
  ) {
    console.error(
      `Set GDA_SMOKE_FREE_KEY${mode === "opening-cohort" ? "" : " and a distinct GDA_SMOKE_STARTER_KEY"} for ${environment}.`,
    );
    return 2;
  }
  const startedAt = new Date().toISOString();
  const timeError = modeTimeError(mode, Date.parse(startedAt));
  if (timeError) {
    console.error(timeError);
    return 2;
  }
  const send: Send = (path, key) =>
    fetch(origins[environment] + path, {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  const results =
    mode === "opening-cohort"
      ? await smokeOpeningCohort(free, send)
      : await smokeWinterSale(mode, { free, starter: starter! }, send);
  const ok = results.every((result) => result.ok);
  console.log(
    JSON.stringify(
      { environment, mode, startedAt, finishedAt: new Date().toISOString(), ok, results },
      null,
      2,
    ),
  );
  return ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main();
