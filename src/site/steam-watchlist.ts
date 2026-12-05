import { PUBLIC_API_ORIGIN } from "../public-api";

export const STEAM_WATCHLIST_FILENAME = "steam-sale-watchlist.mjs";
export const STEAM_WATCHLIST_PATH = `/docs/${STEAM_WATCHLIST_FILENAME}`;

export const STEAM_WATCHLIST = String.raw`// Run with Node.js 24 and GDA_KEY in your server environment.
// node steam-sale-watchlist.mjs 1245620 620
// Set GDA_MARKETS=GB to check one market, or GDA_ORIGIN for a test API origin.
class WatchlistError extends Error {}

async function readMarket(origin, key, region, ids) {
  const url = new URL("/v1/prices/steam", origin);
  url.searchParams.set("ids", ids.join(","));
  url.searchParams.set("region", region);
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + key },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const requestId = response.headers.get("X-Request-Id") ?? "unavailable";
    const retryAfter = response.headers.get("Retry-After");
    await response.body?.cancel();
    throw new WatchlistError(region.toUpperCase() + " batch failed (HTTP " + response.status +
      "; X-Request-Id=" + requestId + (retryAfter ? "; Retry-After=" + retryAfter : "") + ").");
  }

  const { store, region: returnedRegion, items } = await response.json();
  if (store !== "steam" || returnedRegion !== region || !Array.isArray(items) ||
      items.length !== ids.length || items.some((item, index) => item?.productId !== ids[index])) {
    throw new WatchlistError(region.toUpperCase() + " batch returned unexpected watchlist data.");
  }
  return items.map(({ productId, prices, error }) => {
    const observation = prices?.[0]; // A region filter returns at most one observation per ID.
    if (observation ? observation.region !== region : !error) {
      throw new WatchlistError(region.toUpperCase() + " batch returned unexpected data for app " + productId + ".");
    }
    const money = observation?.price;
    return {
      productId,
      region,
      status: observation?.status ?? error,
      checkedAt: observation?.checkedAt ?? null,
      source: observation ? { store: observation.provenance.store, url: observation.provenance.storeUrl } : null,
      price: observation?.status === "priced" && Number.isSafeInteger(money?.finalMinor)
        ? { currency: money.currency, finalMinor: money.finalMinor, exponent: money.exponent }
        : null,
    };
  });
}

async function main() {
  const ids = [...new Set(process.argv.slice(2))];
  if (ids.length === 0 || ids.length > 100 || ids.some((id) => !/^[1-9][0-9]{0,9}$/.test(id))) {
    throw new WatchlistError("Pass 1 to 100 distinct Steam app IDs as arguments.");
  }
  const markets = [...new Set((process.env.GDA_MARKETS ?? "US,GB").split(",").map((market) => market.trim().toLowerCase()))];
  if (markets.some((market) => market !== "us" && market !== "gb")) {
    throw new WatchlistError("Set GDA_MARKETS to US, GB, or US,GB.");
  }
  const key = process.env.GDA_KEY;
  if (!key) throw new WatchlistError("Set GDA_KEY in your server environment.");
  const origin = URL.parse(process.env.GDA_ORIGIN ?? "${PUBLIC_API_ORIGIN}");
  const loopback = origin?.protocol === "http:" && origin.hostname === "127.0.0.1";
  if (!origin || (origin.protocol !== "https:" && !loopback) || origin.href !== origin.origin + "/") {
    throw new WatchlistError("Set GDA_ORIGIN to an HTTPS origin or an HTTP loopback test origin.");
  }

  const results = [];
  for (const region of markets) {
    results.push(...await readMarket(origin, key, region, ids));
  }
  console.log(JSON.stringify(results, null, 2));
}

try {
  await main();
} catch (error) {
  console.error(error instanceof WatchlistError ? error.message : "Could not read the Steam watchlist.");
  process.exitCode = 1;
}
`;
