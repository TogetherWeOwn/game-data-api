import { runInThisContext } from "node:vm";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { BASE, call, createAccount, migrate } from "./helpers";

const downloadPath = "/docs/steam-sale-watchlist.mjs";

async function downloadedScript() {
  const response = await call(downloadPath);
  expect(response.status).toBe(200);
  return response.text();
}

async function run(source: string, ids: string[], variables: Record<string, string>, fetch: (url: URL, init: RequestInit) => Promise<Response>) {
  const process = { argv: ["node", "steam-sale-watchlist.mjs", ...ids], env: variables, exitCode: 0 };
  const console = { log: vi.fn<(line: string) => void>(), error: vi.fn<(line: string) => void>() };
  const evaluate = runInThisContext(`(async (process, console, fetch) => {\n${source}\n})`) as
    (process: object, console: object, fetch: (url: URL, init: RequestInit) => Promise<Response>) => Promise<void>;
  await evaluate(process, console, fetch);
  return { exitCode: process.exitCode, stdout: console.log.mock.calls.flat(), stderr: console.error.mock.calls.flat() };
}

interface SinglePrice {
  status: string;
  checkedAt: string;
  provenance: { store: string; storeUrl: string };
  price: { currency: string; exponent: number; finalMinor: number } | null;
}

it("links the unauthenticated Node.js attachment from both live docs pages", async () => {
  for (const path of ["/docs", "/steam-winter-sale"]) {
    expect(await (await call(path)).text()).toContain(`href="${downloadPath}" download`);
  }
  const response = await call(downloadPath);
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
  expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="steam-sale-watchlist.mjs"');
  expect(await response.text()).not.toMatch(/gda_(test|live)_[A-Za-z0-9]/);
});

it("runs the downloaded script on a two-market Free fixture with single-read parity and two units", async () => {
  await migrate();
  const now = Date.now();
  const old = now - 80 * 3_600_000;
  const recent = now - 60_000;
  const seed = env.DB.prepare(`INSERT INTO price_current
    (store, product_id, region, changed_at, first_seen_at, status, currency, initial_minor, final_minor,
      discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?1, ?2, ?3, ?3, ?4, ?5, ?6, ?6, CASE WHEN ?4 = 'priced' THEN 0 END,
      'fixture', 'store_api', 'direct', 1, 'fixture')`);
  await env.DB.batch([
    seed.bind("1245620", "us", recent, "priced", "USD", 3999),
    seed.bind("1245620", "gb", recent, "priced", "GBP", 3499),
    seed.bind("620", "us", old, "priced", "USD", 499),
    seed.bind("620", "gb", recent, "unavailable", null, null),
    seed.bind("570", "gb", recent, "no_price", null, null),
  ]);
  const { key } = await createAccount({ plan: "free", monthlyQuota: 2 });
  const ids = ["1245620", "620", "570", "9999999999"];
  const fetch = vi.fn((url: URL, init: RequestInit) => call(url.pathname + url.search, { headers: init.headers }));
  const source = await downloadedScript();
  const result = await run(source, [...ids, ids[0]], { GDA_KEY: key, GDA_ORIGIN: BASE }, fetch);
  expect(result).toMatchObject({ exitCode: 0, stderr: [] });
  for (const [url, init] of fetch.mock.calls) {
    expect(url.origin).toBe(BASE);
    expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${key}`);
    expect(init.redirect).toBe("error");
  }
  expect(fetch.mock.calls.map(([url]) => [url.pathname, url.searchParams.get("region"), url.searchParams.get("ids")])).toEqual([
    ["/v1/prices/steam", "us", ids.join(",")],
    ["/v1/prices/steam", "gb", ids.join(",")],
  ]);
  expect(result.stdout).toHaveLength(1);
  const rows = JSON.parse(result.stdout[0]);
  expect(rows.map((row: { status: string }) => row.status)).toEqual([
    "priced", "stale", "not_tracked", "not_tracked", "priced", "unavailable", "no_price", "not_tracked",
  ]);
  const { quota } = (await (await call("/v1/usage", { key })).json()) as { quota: { used: number; reserved: number; remaining: number } };
  expect(quota.used + quota.reserved).toBe(2);
  expect(quota.remaining).toBe(0);

  const singleAccount = await createAccount({ plan: "free" });
  const expected = [];
  for (const region of ["us", "gb"]) {
    for (const productId of ids) {
      const single = await call(`/v1/prices/steam/${productId}?region=${region}`, { key: singleAccount.key });
      if (single.status === 404) {
        expect(await single.json()).toMatchObject({ error: { code: "not_tracked" } });
        expected.push({ productId, region, status: "not_tracked", checkedAt: null, source: null, price: null });
      } else {
        expect(single.status).toBe(200);
        const { prices: [price] } = await single.json<{ prices: SinglePrice[] }>();
        expected.push({ productId, region, status: price.status, checkedAt: price.checkedAt,
          source: { store: price.provenance.store, url: price.provenance.storeUrl },
          price: price.price ? { currency: price.price.currency, finalMinor: price.price.finalMinor, exponent: price.price.exponent } : null });
      }
    }
  }
  expect(rows).toEqual(expected);

  let limited: Response | undefined;
  const denied = await run(source, ids, { GDA_KEY: key, GDA_ORIGIN: BASE, GDA_MARKETS: "GB" }, async (url, init) => {
    expect(url.searchParams.get("region")).toBe("gb");
    limited = await call(url.pathname + url.search, { headers: init.headers });
    return limited;
  });
  expect(limited?.status).toBe(429);
  const reference = limited?.headers.get("X-Request-Id");
  const retryAfter = limited?.headers.get("Retry-After");
  expect(reference).toBeTruthy();
  expect(retryAfter).toMatch(/^\d+$/);
  expect(denied).toEqual({ exitCode: 1, stdout: [], stderr: [`GB batch failed (HTTP 429; X-Request-Id=${reference}; Retry-After=${retryAfter}).`] });
});

it("accepts 100 distinct IDs in a single selected market and validates input before fetching", async () => {
  const ids = Array.from({ length: 100 }, (_, index) => String(8200000 + index));
  const source = await downloadedScript();
  const variables = { GDA_KEY: "test-key", GDA_MARKETS: " gb,GB " };
  const fetch = vi.fn(async (url: URL) => {
    expect(url.origin).toBe("https://game-data-api-production.5150.workers.dev");
    expect(url.searchParams.get("region")).toBe("gb");
    expect(url.searchParams.get("ids")).toBe(ids.join(","));
    return Response.json({ store: "steam", region: "gb", items: ids.map((productId) => ({ productId, prices: null, error: "not_tracked" })) });
  });
  const result = await run(source, [...ids, ids[0]], variables, fetch);
  expect(result).toMatchObject({ exitCode: 0, stderr: [] });
  expect(JSON.parse(result.stdout[0])).toHaveLength(100);
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockClear();
  for (const [args, config] of [
    [[], variables],
    [[...ids, "1"], variables],
    [["steam:620"], variables],
    [["620"], { ...variables, GDA_MARKETS: "CA" }],
    [["620"], { ...variables, GDA_KEY: "" }],
    [["620"], { ...variables, GDA_ORIGIN: "http://example.test" }],
  ] as const) {
    expect(await run(source, [...args], config, fetch)).toMatchObject({ exitCode: 1, stdout: [] });
  }
  expect(fetch).not.toHaveBeenCalled();
});
