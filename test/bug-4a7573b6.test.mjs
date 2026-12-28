import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { signIngest } from "../src/ingest";
import { BASE, call, createAccount, migrate } from "./helpers";

const bindings = {
  ...env,
  INGEST_KEY_ZAPAGAMES: "test-collector-key",
  INGEST_TICKET_SECRET: "test-ticket-secret",
};

async function ingest(payload) {
  vi.setSystemTime(Date.now() + 1000);
  const now = Date.now();
  const body = JSON.stringify(payload);
  const signature = await signIngest(bindings.INGEST_KEY_ZAPAGAMES, now, "zapagames", body);
  const request = new Request(`${BASE}/v1/ingest/zapagames`, {
    method: "POST",
    headers: { "X-GDA-Timestamp": String(now), "X-GDA-Signature": signature },
    body,
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, bindings, ctx);
  await waitOnExecutionContext(ctx);
  expect(response.status).toBe(200);
  return response.json();
}

const listing = `<html><head>
  <link rel="canonical" href="https://zapagames.com/games/steam">
  <script type="application/json">{"currency":"USD"}</script>
</head><body>
  <div class="product-thumb">
    <button onclick="wishlist.add(event,'101')"></button>
    <h4><a href="https://zapagames.com/twin-a">Twin</a></h4>
    <p class="price">$6.85</p>
  </div>
</body></html>`;

const requested = `<script type="application/ld+json">
  {"@type":"Product","productID":"101","name":"Twin","url":"https://zapagames.com/twin-a",
   "offers":{"priceCurrency":"USD","price":6.85}}
</script>`;
const related = `<script type="application/ld+json">
  {"@type":"Product","productID":"202","name":"Twin","url":"https://zapagames.com/twin-b",
   "offers":{"priceCurrency":"USD","price":9.99}}
</script>`;

async function publishedUrl(key, models) {
  const { pages } = await ingest({ type: "due" });
  const steam = pages.find(({ entry }) => entry.url === "https://zapagames.com/games/steam");
  const { next } = await ingest({ type: "page", ticket: steam.ticket, status: 200, body: listing });
  expect(new URL(next[0].entry.url).searchParams.get("product_id")).toBe("101");
  const body = `<html><head>
    <link rel="canonical" href="https://zapagames.com/twin-a">
    ${models}
  </head><body>
    <input type="hidden" name="product_id" value="101">
    <div class="product__stock">In Stock</div>
    <span>This version of the product can be activated in <strong>United States</strong></span>
    <div class="product-price">$6.85</div>
  </body></html>`;
  const result = await ingest({ type: "page", ticket: next[0].ticket, status: 200, body });
  expect(result.rejected).toBe(0);

  const response = await call("/v1/prices/zapagames/101?region=us", { key });
  expect(response.status).toBe(200);
  const product = await response.json();
  expect(product).toMatchObject({
    productId: "101",
    prices: [{ region: "us", price: { currency: "USD", finalMinor: 685 } }],
  });
  return product.prices[0].provenance.storeUrl;
}

let requestedLast;
let requestedFirst;
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-02T12:00:00Z") });
  await migrate();
  const { key } = await createAccount({ plan: "internal" });
  await env.DB.prepare(
    `INSERT INTO store_canary (store, last_run_at, last_pass_at, runs, passes, enabled_at)
     VALUES ('zapagames', ?1, ?1, 6, 6, ?1)`,
  )
    .bind(Date.now())
    .run();

  requestedLast = await publishedUrl(key, related + requested);
  // Zapagames schedules another detail read after 48 hours even if the listing is unchanged.
  vi.setSystemTime(new Date("2026-12-06T12:00:00Z"));
  requestedFirst = await publishedUrl(key, requested + related);
});
afterAll(() => vi.useRealTimers());

it("links to the requested Zapagames product when its JSON-LD comes last", () => {
  expect(requestedLast).toBe("https://zapagames.com/twin-a");
});

it("bug 4a7573b6: the price for product 101 still links to it when another Twin appears last", () => {
  expect(requestedFirst).toBe("https://zapagames.com/twin-a");
});
