import { createGameDataClient, GameDataError, type RequestOptions } from "@togetherweown/game-data-client";

const apiKey = process.env.GDA_KEY;
if (!apiKey) throw new Error("Set GDA_KEY to your Game Data API key.");

const limit = Number(process.argv[2] ?? "100");
if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
  throw new Error("Page size must be an integer from 1 to 100.");
}

const api = createGameDataClient({ apiKey, baseUrl: process.env.GDA_URL });
type DealsQuery = NonNullable<RequestOptions<"listDeals">["query"]>;
// Keep this query fixed throughout the walk. Only the cursor changes.
const filters: Readonly<Omit<DealsQuery, "cursor">> = {
  store: "steam",
  region: "us",
  currency: "USD",
  sort: "discount",
  min_discount: 50,
  limit,
};
const controller = new AbortController();
const abort = () => controller.abort();
process.once("SIGINT", abort);

let cursor: string | null = null;
let requests = 0;
try {
  do {
    controller.signal.throwIfAborted();
    requests += 1;
    const query: DealsQuery = { ...filters, cursor: cursor ?? undefined };
    const { data: page, response } = await api.request("listDeals", {
      query,
      signal: controller.signal,
    });
    for (const offer of page.items) console.log(JSON.stringify(offer));
    cursor = page.next;
    const requestId = response.headers.get("X-Request-Id") ?? "unavailable";
    console.error(`Page ${requests}: ${page.items.length} deals, request ID ${requestId}`);
    // Even an empty page can have a continuation. Treat the cursor as opaque.
  } while (cursor !== null);
} catch (error) {
  if (controller.signal.aborted) {
    console.error("Deals pagination cancelled.");
    process.exitCode = 130;
  } else if (error instanceof GameDataError) {
    console.error(`HTTP ${error.status} (${error.code}): ${error.message} [request ID ${error.referenceId ?? "unavailable"}]`);
    const retryAfter = error.response.headers.get("Retry-After");
    if (retryAfter !== null) {
      const retryAt = new Date(/^\d+$/.test(retryAfter) ? Date.now() + Number(retryAfter) * 1000 : retryAfter);
      if (Number.isFinite(retryAt.getTime())) {
        console.error(`Retry-After: ${retryAfter}. If retrying, wait until ${retryAt.toISOString()}.`);
      }
    }
    // Stop here. A caller can decide whether to resume with this cursor after the cooldown.
    process.exitCode = 1;
  } else {
    throw error;
  }
} finally {
  process.removeListener("SIGINT", abort);
  console.error(`Deals requests attempted: ${requests}`);
}
