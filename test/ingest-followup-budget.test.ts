import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleIngest, signIngest } from "../src/ingest";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { PAGE_TICKET_MS } from "../src/prices/followups";
import gamebilletListing from "./fixtures/gamebillet/allproducts_p1.html?raw";

const BUDGET = 3000;
const at = Date.parse("2026-12-02T13:00:00Z");
const collectorKey = "test-collector-key";
const ingestEnv = {
  ...env,
  INGEST_KEY_HUMBLE: collectorKey,
  INGEST_KEY_GAMEBILLET: collectorKey,
  INGEST_TICKET_SECRET: "test-ticket-secret",
};
const STORES = ["humble", "gamebillet"];

type Page = { ticket: string; entry: { key: string } };
type Reply = { result: string; next: Page[] };

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DATA.delete(STORES.map((store) => `ingest/outstanding/${store}.json`));
  await env.DB.batch(
    [
      "price_check",
      "store_health",
      "store_canary",
      "job_lease",
      "listing_signal",
      "listing_dispatch",
      "ingest_followup",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
  await env.DB.batch(
    STORES.map((store) =>
      env.DB.prepare(
        "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES (?1, ?2, ?2)",
      ).bind(store, at - DAY_MS),
    ),
  );
});

let clock = 0;
async function ingest(body: unknown, { store = "humble", now = at, bindings = ingestEnv } = {}) {
  const text = JSON.stringify(body);
  const signedAt = now + (clock += 1);
  const request = new Request(`https://game-data-api.test/v1/ingest/${store}`, {
    method: "POST",
    headers: {
      "X-GDA-Timestamp": String(signedAt),
      "X-GDA-Signature": await signIngest(collectorKey, signedAt, store, text),
    },
    body: text,
  });
  const response = await handleIngest(request, bindings, store, now, () =>
    Promise.reject(new Error("no network in this test")),
  );
  expect(response.status).toBe(200);
  return response.json();
}

type Options = Parameters<typeof ingest>[1];
const due = async (options?: Options) =>
  ((await ingest({ type: "due" }, options)) as { pages: Page[] }).pages;
const relay = async ({ ticket }: Page, body: string, options?: Options) =>
  (await ingest({ type: "page", ticket, status: 200, body }, options)) as Reply;

const find = (pages: Page[], key: string) => pages.find((page) => page.entry.key === key)!;
const search = (sort: string, page: number) => `humble:us:full:${sort}:${page}`;

/** A search page in the store's own shape: `count` products named after `prefix`. */
const searchPage = (prefix: string, count: number, results = count) =>
  `<html>${Array.from(
    { length: count },
    (_, index) => `<div data-testid="product-card"><a href="/store/${prefix}-${index}"></a></div>`,
  ).join("")}<p>${count} of ${results} products viewed</p></html>`;

const followups = (sweepAt = at) =>
  env.DB.prepare(
    "SELECT count(*) AS n FROM ingest_followup WHERE store = 'humble' AND sweep = 'full' AND sweep_at = ?1 AND json_extract(job, '$.first') IS NULL",
  )
    .bind(sweepAt)
    .first<number>("n");

/** Relays successive listing pages until the sweep has planned `BUDGET - left` follow-ups. */
async function planAllBut(left: number, now = at): Promise<Page[]> {
  const starts = await due({ now });
  const first = await relay(find(starts, search("bestselling", 1)), searchPage("first", 50, 1000), {
    now,
  });
  expect(first.next).toHaveLength(69);
  const sizes = [1000, 1000, BUDGET - 2069 - left];
  for (const [index, size] of sizes.entries()) {
    const reply = await relay(
      find(first.next, search("bestselling", index + 2)),
      searchPage(`page-${index}`, size),
      { now },
    );
    expect(reply.next).toHaveLength(size);
  }
  expect(await followups(now)).toBe(BUDGET - left);
  return first.next;
}

describe("follow-up budget of one relayed sweep", () => {
  it("plans every page of a whole normal catalogue", async () => {
    const starts = await due();
    let planned = 0;
    for (const sort of ["bestselling", "newest"]) {
      const first = await relay(find(starts, search(sort, 1)), searchPage(`${sort}-1`, 50, 1000));
      planned += first.next.length;
      for (let page = 2; page <= 20; page += 1) {
        const reply = await relay(
          find(first.next, search(sort, page)),
          searchPage(`${sort}-${page}`, 50, 1000),
        );
        expect(reply.next).toHaveLength(50);
        planned += reply.next.length;
      }
    }
    expect(planned).toBe(2038);
    expect(await followups()).toBe(2038);
  });

  it("accepts the follow-up that reaches the budget and refuses the page that passes it", async () => {
    const pages = await planAllBut(1);
    const last = await relay(find(pages, search("bestselling", 5)), searchPage("last", 1));
    expect(last.next).toHaveLength(1);
    expect(await followups()).toBe(BUDGET);

    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    const key = search("bestselling", 6);
    const over = await relay(find(pages, key), searchPage("over", 1));
    expect(over.next).toHaveLength(0);
    expect(over.result).toBe("broken");
    expect(alert).toHaveBeenCalledWith({
      event: "price_listing_broken",
      store: "humble",
      region: "us",
      key,
      signal: "broken_followup_budget",
    });
    alert.mockRestore();
    expect(await followups()).toBe(BUDGET);

    // A page that plans nothing is still read, and the refused page is not handed out again.
    const product = last.next[0];
    expect(await relay(product, "<html><title>Age Verification</title></html>")).toMatchObject({
      result: "unchanged",
    });
    const later = await due({ now: at + PAGE_TICKET_MS + 1 });
    expect(later.map((page) => page.entry.key)).not.toContain(key);
  });

  it("refuses a page that would pass the budget as a whole, then accepts one that fits", async () => {
    const pages = await planAllBut(10);
    const over = await relay(find(pages, search("bestselling", 5)), searchPage("over", 11));
    expect(over.next).toHaveLength(0);
    expect(over.result).toBe("broken");
    expect(await followups()).toBe(BUDGET - 10);
    const fits = await relay(find(pages, search("bestselling", 6)), searchPage("fits", 10));
    expect(fits.next).toHaveLength(10);
    expect(await followups()).toBe(BUDGET);
  });

  it.each([
    { planned: BUDGET - 3, issued: 3 },
    { planned: BUDGET - 2, issued: 0 },
  ])(
    "counts a page's product reads with its next page: $issued issued after $planned",
    async ({ planned, issued }) => {
      const options = { store: "gamebillet" };
      const start = find(await due(options), "gamebillet:us:full:p1");
      await env.DB.prepare(
        "INSERT INTO listing_dispatch (name, payload, created_at, sweep, planned) VALUES ('earlier-pages', '{}', ?1, 'gamebillet:us:full:' || ?1, ?2)",
      )
        .bind(String(at), planned)
        .run();
      // One next page and two product reads.
      expect((await relay(start, gamebilletListing, options)).next).toHaveLength(issued);
    },
  );

  it("keeps the per-page limit inside the budget", async () => {
    const starts = await due();
    const over = await relay(find(starts, search("bestselling", 1)), searchPage("wide", 1001));
    expect(over.next).toHaveLength(0);
    expect(over.result).toBe("broken");
    expect(await followups()).toBe(0);
  });

  it("counts a page once when its relay dies after planning and is sent again", async () => {
    const pages = await planAllBut(10);
    const page = find(pages, search("bestselling", 5));
    const DATA = new Proxy(env.DATA, {
      get: (target, property) =>
        property === "put"
          ? () => Promise.reject(new Error("r2 down"))
          : (Reflect.get(target, property) as () => unknown).bind(target),
    });
    const body = searchPage("retried", 10);
    for (let attempt = 0; attempt < 2; attempt += 1)
      await expect(relay(page, body, { bindings: { ...ingestEnv, DATA } })).rejects.toThrow();
    const reply = await relay(page, body);
    expect(reply.next).toHaveLength(10);
    expect(await relay(page, body)).toEqual(reply);
    expect(await followups()).toBe(BUDGET);
  });

  it("lets only one of two concurrent pages take the last of the budget", async () => {
    const pages = await planAllBut(10);
    const replies = await Promise.all(
      [5, 6].map((page) =>
        relay(find(pages, search("bestselling", page)), searchPage(`race-${page}`, 10)),
      ),
    );
    expect(replies.map((reply) => reply.next.length).sort()).toEqual([0, 10]);
    expect(await followups()).toBe(BUDGET);
  });

  it("leaves another store and the store's next sweep their own budgets", async () => {
    await planAllBut(0);
    const other = await due({ store: "gamebillet" });
    const listing = await relay(find(other, "gamebillet:us:full:p1"), gamebilletListing, {
      store: "gamebillet",
    });
    // The next page and two product detail reads.
    expect(listing.next).toHaveLength(3);
    await planAllBut(0, at + 2 * DAY_MS - HOUR_MS);
  });
});
