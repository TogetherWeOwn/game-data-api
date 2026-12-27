import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vitest";
import { storeAnswer } from "../scripts/collector-lib.mjs";
import worker from "../src/index";
import { signIngest } from "../src/ingest";
import { BASE, migrate } from "./helpers";

const origin = "https://store.playsum.live";
const products = Array.from({ length: 24 }, (_, i) => {
  const productId = `10000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
  const model = {
    productId,
    name: `Game ${i + 1}`,
    price: 20,
    discountPrice: i === 1 ? 10 : null,
    discountStartDate: "2026-12-01T00:00:00Z",
    discountEndDate: "2026-12-04T00:00:00Z",
    currency: "USD",
    stockStatus: "IN_STOCK",
    ordersDisabled: false,
  };
  const offers = {
    url: `${origin}/product/${productId}/game-${i + 1}`,
    price: model.discountPrice ?? model.price,
    priceCurrency: "USD",
  };
  return { model, offers };
});
const [other, sample] = products;

function island(component, { model }) {
  const fields = Object.entries(model).map(([key, value]) => [key, [0, value]]);
  const props = JSON.stringify({ product: [0, Object.fromEntries(fields)] }).replaceAll(
    '"',
    "&quot;",
  );
  return `<astro-island component-url="/_astro/${component}.hash.js" props="${props}"></astro-island>`;
}

const schema = (data) => `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
const listing = `<html><body>${schema({
  "@type": "SearchResultsPage",
  mainEntity: {
    "@type": "ItemList",
    itemListElement: products.map(({ offers }) => ({ item: { offers } })),
  },
})}${products.map((p) => island("ProductCard", p)).join("")}
<a href="/search?offset=24">Next</a></body></html>`;

async function post(payload) {
  const body = JSON.stringify(payload);
  const now = Date.now();
  const key = "test-playsum-collector";
  const request = new Request(`${BASE}/v1/ingest/playsum`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GDA-Timestamp": String(now),
      "X-GDA-Signature": await signIngest(key, now, "playsum", body),
    },
    body,
  });
  const response = await worker.fetch(
    request,
    { ...env, INGEST_KEY_PLAYSUM: key, INGEST_TICKET_SECRET_PLAYSUM: "test-ticket-secret" },
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  return response.json();
}

async function canary(hour, galleries, structured) {
  vi.setSystemTime(Date.UTC(2026, 11, 2, hour));
  const detail = `<html><body>
    ${galleries.map((p) => island("ProductMediaGallery", p)).join("")}
    ${structured.map(({ offers }) => schema({ "@type": "Product", offers })).join("")}
  </body></html>`;
  const { canary } = await post({ type: "due" });
  const responses = {};
  const relay = () => post({ type: "canary", ticket: canary.ticket, responses });
  for (const [url, html] of [
    [`${origin}/search`, listing],
    [sample.offers.url, detail],
  ]) {
    const { need } = await relay();
    expect(need.url).toBe(url);
    const { answer } = storeAnswer(false, html, `[page-read] status=200 final=${url}`, [
      "store.playsum.live",
    ]);
    responses[need.key] = answer;
  }
  const result = await relay();
  expect(result).toMatchObject({ storeCalls: 2, productsChecked: 25 });
  if (!result.passed) {
    expect(result.failures).toEqual([
      `${sample.model.productId}: Playsum listing and product prices disagree`,
    ]);
  }
  return result;
}

const sampleFirst = [sample, other];
const otherFirst = [other, sample];
let control;
let gallerySecond;
let offerSecond;

// Keep relay and setup failures outside the expected failure assertion.
beforeAll(async () => {
  await migrate();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    control = await canary(12, sampleFirst, sampleFirst);
    gallerySecond = await canary(13, otherFirst, sampleFirst);
    offerSecond = await canary(14, sampleFirst, otherFirst);
  } finally {
    vi.useRealTimers();
  }
});

it("passes the Playsum canary when the sampled product appears first on its page", () => {
  expect(control).toMatchObject({ passed: true, failures: [] });
});

it("bug 195a1c30: matching Playsum prices pass even when another gallery or offer comes first", () => {
  expect({ gallerySecond, offerSecond }).toMatchObject({
    gallerySecond: { passed: true, failures: [] },
    offerSecond: { passed: true, failures: [] },
  });
});
