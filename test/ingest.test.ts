import { applyD1Migrations, createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { handleIngest, signIngest } from "../src/ingest";
import { DAY_MS, HOUR_MS, utcDay } from "../src/prices/engine";
import { homeLineReadsToday } from "../src/prices/home-line-usage";
import { dueListingMessages, type EntryFetcher } from "../src/prices/listing";
import {
  followupClaimStatements,
  PAGE_TICKET_MS,
  sweepStartStatements,
} from "../src/prices/followups";
import { EPIC_CANARY_LISTING, epicAdapter } from "../src/stores/epic/adapter";
import { archivedText } from "./archived-text";
import challenge from "./fixtures/epic/cloudflare_challenge_403.html?raw";
import freeGamesUs from "./fixtures/epic/free_games_us.json";
import usOnSale from "./fixtures/epic/search_us_onsale.json";
import gamebilletListing from "./fixtures/gamebillet/allproducts_p1.html?raw";
import gamersgateListing from "./fixtures/gamersgate/games_p1.json?raw";
import wingamestoreListing from "./fixtures/wingamestore/all_p1.html?raw";

const t0 = Date.parse("2026-12-02T12:00:00Z");
const collectorKey = "test-collector-key";
const ingestEnv = {
  ...env,
  INGEST_KEY_EPIC: collectorKey,
  INGEST_TICKET_SECRET: "test-ticket-secret",
};
const directFeed: EntryFetcher = async () =>
  new Response(JSON.stringify(freeGamesUs), { status: 200 });

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DATA.delete(["ingest/outstanding/epic.json", "ingest/outstanding-canary/epic.json"]);
  await env.DB.batch(
    [
      "price_current",
      "game_price_snapshot",
      "price_check",
      "store_health",
      "store_canary",
      "job_lease",
      "store_product_slug",
      "listing_dispatch",
      "ingest_followup",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
});

let clock = 0;
async function ingest(
  body: unknown,
  options: {
    store?: string;
    direct?: EntryFetcher;
    at?: number;
    signedAt?: number;
    key?: string;
    target?: Record<string, unknown>;
    raw?: { timestamp: string; signature: string };
  } = {},
) {
  const store = options.store ?? "epic";
  const text = JSON.stringify(body);
  const signedAt = options.signedAt ?? (options.at ?? t0) + (clock += 1);
  const headers = options.raw
    ? { "X-GDA-Timestamp": options.raw.timestamp, "X-GDA-Signature": options.raw.signature }
    : {
        "X-GDA-Timestamp": String(signedAt),
        "X-GDA-Signature": await signIngest(options.key ?? collectorKey, signedAt, store, text),
      };
  const request = new Request(`https://game-data-api.test/v1/ingest/${store}`, {
    method: "POST",
    headers,
    body: text,
  });
  const target = (options.target ?? ingestEnv) as typeof ingestEnv;
  // Epic's parser drops sales that ended before the Worker's own clock.
  vi.useFakeTimers({ toFake: ["Date"], now: options.at ?? t0 });
  const response = await handleIngest(
    request,
    target,
    store,
    options.at ?? t0,
    options.direct ?? directFeed,
  ).finally(() => vi.useRealTimers());
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
    headers,
  };
}

async function openGate(store = "epic") {
  await env.DB.prepare(
    "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES (?1, ?2, ?3, ?3, 5, 5, ?3)",
  )
    .bind(store, t0 - DAY_MS, t0 - 6 * HOUR_MS)
    .run();
}

function onSalePage(n: number, total = 211) {
  const page = structuredClone(usOnSale);
  const template = page.data.Catalog.searchStore.elements[0];
  page.data.Catalog.searchStore.paging = { count: 40, total };
  page.data.Catalog.searchStore.elements = Array.from({ length: n }, (_, index) => ({
    ...structuredClone(template),
    id: index.toString(16).padStart(32, "0"),
  }));
  return page;
}

type Work = {
  canary: { ticket: string } | null;
  pages: { ticket: string; entry: { key: string; url: string } }[];
};

const gamersgatePage = JSON.parse(gamersgateListing) as { catalog: unknown[] };
const listingFixtures = [
  {
    store: "gamersgate",
    valid: gamersgateListing,
    oversized: JSON.stringify({
      ...gamersgatePage,
      catalog: Array.from({ length: 91 }, () => gamersgatePage.catalog[0]),
    }),
    impossible: JSON.stringify({ ...gamersgatePage, number_of_pages: 5000 }),
    changes: 11,
    details: 0,
  },
  {
    store: "gamebillet",
    valid: gamebilletListing,
    oversized: gamebilletListing + '<div class="grid-item grid-item--card">'.repeat(21),
    impossible: gamebilletListing.replace("1 / 361", "1 / 99999"),
    changes: 0,
    details: 2,
  },
  {
    store: "wingamestore",
    valid: wingamestoreListing,
    oversized:
      wingamestoreListing + '<li id="searchpage1-prod-11" class="prodband"></li>'.repeat(101),
    impossible: wingamestoreListing.replace("8626 MATCHING", "99999 MATCHING"),
    changes: 4,
    details: 3,
  },
];

describe.each(listingFixtures)(
  "$store signed listing relays",
  ({ store, valid, oversized, impossible, changes, details }) => {
    const queue = { send: vi.fn(), sendBatch: vi.fn() };
    const options = {
      store,
      at: t0 + HOUR_MS,
      target: {
        ...ingestEnv,
        [`INGEST_KEY_${store.toUpperCase()}`]: collectorKey,
        REFRESH_QUEUE: queue,
      },
    };
    const fullPage = (page: number) => `${store}:us:full:p${page}`;
    const sendPage = (ticket: string, body: string) =>
      ingest({ type: "page", ticket, status: 200, body }, options);

    beforeEach(async () => {
      queue.send.mockClear();
      queue.sendBatch.mockClear();
      await env.DATA.delete([
        `ingest/outstanding/${store}.json`,
        `ingest/outstanding-canary/${store}.json`,
      ]);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM price_refresh_day WHERE store = ?").bind(store),
        env.DB.prepare("DELETE FROM listing_signal WHERE store = ?").bind(store),
      ]);
      await openGate(store);
    });

    it.each([
      ["wrong_page", valid],
      ["oversized_page", oversized],
      ["page_count", impossible],
    ])(
      "settles %s after one read without persisting offers or issuing follow-ups",
      async (reason, body) => {
        const due = (await ingest({ type: "due" }, options)).body as Work;
        const start = due.pages.find((page) => page.entry.key === fullPage(1))!;
        const good = await sendPage(start.ticket, valid);
        expect(good).toMatchObject({ status: 200, body: { changes } });
        const next = good.body.next as Work["pages"];
        expect(next).toHaveLength(1 + details);
        expect(next[0].entry.key).toBe(fullPage(2));

        const priced = () =>
          env.DB.prepare(
            "SELECT product_id, initial_minor, final_minor FROM price_current WHERE store = ? ORDER BY product_id",
          )
            .bind(store)
            .all();
        const before = (await priced()).results;
        expect(before).toHaveLength(changes);
        const counters = () =>
          env.DB.prepare(
            "SELECT store_calls, failures, price_rows_written FROM price_refresh_day WHERE store = ?",
          )
            .bind(store)
            .first<{ store_calls: number; failures: number; price_rows_written: number }>();
        const validCounters = await counters();
        const prefix = `history/${store}/${utcDay(options.at).replaceAll("-", "/")}/confirmations/us/`;
        const confirmationKeys = async () =>
          (await env.DATA.list({ prefix })).objects.map(({ key }) => key);
        const confirmations = await confirmationKeys();

        const alert = vi.spyOn(console, "error");
        try {
          expect(await sendPage(next[0].ticket, body)).toMatchObject({
            status: 200,
            body: { result: "broken", changes: 0, rejected: 0, next: [] },
          });
          expect(alert).toHaveBeenCalledWith(
            expect.objectContaining({
              event: "price_listing_broken",
              store,
              key: fullPage(2),
              signal: `broken_${store}:${reason}`,
            }),
          );
        } finally {
          alert.mockRestore();
        }

        const check = await env.DB.prepare(
          "SELECT last_error, last_success_at, confirmed_count FROM price_check WHERE store = ? AND check_key = ?",
        )
          .bind(store, fullPage(2))
          .first();
        expect(check).toEqual({
          last_error: `broken_${store}:${reason}`,
          last_success_at: null,
          confirmed_count: 0,
        });
        expect((await priced()).results).toEqual(before);
        expect(await confirmationKeys()).toEqual(confirmations);
        const later = (
          await ingest({ type: "due" }, { ...options, at: options.at + PAGE_TICKET_MS + 1 })
        ).body as Work;
        expect(later.pages.some((page) => page.entry.key === fullPage(2))).toBe(false);
        expect(
          await env.DB.prepare(
            "SELECT issues, settled_at FROM ingest_followup WHERE store = ? AND json_extract(job, '$.entry.key') = ?",
          )
            .bind(store, fullPage(2))
            .first(),
        ).toEqual({ issues: 1, settled_at: options.at });
        expect(await counters()).toEqual({
          store_calls: 2,
          failures: 1,
          price_rows_written: validCounters!.price_rows_written,
        });
        expect(queue.send).not.toHaveBeenCalled();
        expect(queue.sendBatch).not.toHaveBeenCalled();
      },
    );

    if (store === "gamersgate") {
      it("releases the same ticket for a transient, truncated JSON response", async () => {
        const due = (await ingest({ type: "due" }, options)).body as Work;
        const { ticket } = due.pages.find((page) => page.entry.key === fullPage(1))!;
        expect((await sendPage(ticket, '{"catalog":[')).body).toMatchObject({
          result: "failed",
          signal: "gamersgate: invalid JSON",
          next: [],
        });
        expect((await sendPage(ticket, valid)).body).toMatchObject({ result: "written", changes });
        expect(
          await env.DB.prepare(
            "SELECT store_calls, failures FROM price_refresh_day WHERE store = ?",
          )
            .bind(store)
            .first(),
        ).toEqual({
          store_calls: 2,
          failures: 1,
        });
      });
    }
  },
);

describe("ingest authentication", () => {
  it("rejects a wrong key, a stale or malformed signature, a missing secret and a non-collector store", async () => {
    expect((await ingest({ type: "due" }, { key: "nope" })).status).toBe(401);
    expect((await ingest({ type: "due" }, { signedAt: t0 - 6 * 60_000 })).status).toBe(401);
    expect(
      (await ingest({ type: "due" }, { raw: { timestamp: String(t0), signature: "zz" } })).status,
    ).toBe(401);
    expect(
      (await ingest({ type: "due" }, { target: { ...env, INGEST_TICKET_SECRET: "x" } })).status,
    ).toBe(503);
    expect((await ingest({ type: "due" }, { store: "gog" })).status).toBe(404);
    expect((await ingest({ type: "due" })).status).toBe(200);
  });

  it("refuses a replayed signed request", async () => {
    const signedAt = t0 + 5;
    const signature = await signIngest(
      collectorKey,
      signedAt,
      "epic",
      JSON.stringify({ type: "due" }),
    );
    const raw = { timestamp: String(signedAt), signature };
    expect((await ingest({ type: "due" }, { raw })).status).toBe(200);
    expect((await ingest({ type: "due" }, { raw })).status).toBe(409);
  });

  it("refuses bodies and tickets it did not issue", async () => {
    expect((await ingest({ type: "price", finalMinor: 1 })).status).toBe(400);
    expect((await ingest({ type: "page", ticket: "e30.00", status: 200, body: "{}" })).status).toBe(
      400,
    );
  });

  it("counts signed collector usage by UTC day once per run and rejects out-of-window reports", async () => {
    const today = utcDay(t0);
    const yesterday = utcDay(t0 - DAY_MS);
    const usage = {
      type: "usage",
      runId: crypto.randomUUID(),
      days: { [today]: 3, [yesterday]: 2 },
    };
    expect((await ingest(usage, { key: "nope" })).status).toBe(401);
    expect((await ingest(usage)).status).toBe(200);
    expect((await ingest(usage)).status).toBe(200);
    expect(
      (await ingest({ ...usage, runId: crypto.randomUUID(), days: { [today]: 4 } })).status,
    ).toBe(200);
    expect((await ingest({ ...usage, days: { [utcDay(t0 - 2 * DAY_MS)]: 8 } })).status).toBe(400);
    expect((await homeLineReadsToday(env.DATA, today)).get("epic")).toBe(7);
    expect((await homeLineReadsToday(env.DATA, yesterday)).get("epic")).toBe(2);
  });
});

describe("ingest due work (Epic)", () => {
  it("hands out one canary ticket per hour and no pages until the gate opens", async () => {
    const first = (await ingest({ type: "due" })).body as Work;
    expect(first.canary?.ticket).toEqual(expect.any(String));
    expect(first.pages).toEqual([]);
    expect(((await ingest({ type: "due" }, { at: t0 + 30 * 60_000 })).body as Work).canary).toEqual(
      first.canary,
    );
    const next = ((await ingest({ type: "due" }, { at: t0 + HOUR_MS })).body as Work).canary;
    expect(next?.ticket).toEqual(expect.any(String));
    expect(next).not.toEqual(first.canary);
    expect((await dueListingMessages(env, epicAdapter, t0 + 7 * HOUR_MS)).messages).toEqual([]);
  });

  it("hands out the full and on-sale sweeps once the gate is open, once per period", async () => {
    await openGate();
    const due = (await ingest({ type: "due" }, { at: t0 + HOUR_MS })).body as Work;
    expect(due.pages).toHaveLength(36);
    expect(due.pages.filter((page) => page.entry.key.includes(":on_sale:"))).toHaveLength(18);
    const again = (await ingest({ type: "due" }, { at: t0 + HOUR_MS + 10 * 60_000 })).body as Work;
    expect(again.pages.map((page) => page.ticket)).toEqual(due.pages.map((page) => page.ticket));
    const later = (await ingest({ type: "due" }, { at: t0 + 3 * HOUR_MS })).body as Work;
    expect(later.pages.some((page) => due.pages.some((old) => old.ticket === page.ticket))).toBe(
      false,
    );
    expect(later.pages.filter((page) => page.entry.key.includes(":on_sale:"))).toHaveLength(18);
    expect(later.pages.map((page) => page.entry.key).sort()).toEqual(
      due.pages.map((page) => page.entry.key).sort(),
    );
  });

  it("retries the whole sweep after a lost lease reply without taking another collector's pages", async () => {
    await openGate();
    const lost = new Error("lost lease reply");
    const DB = {
      prepare(sql: string) {
        const statement = env.DB.prepare(sql);
        if (!sql.includes("INSERT INTO job_lease")) return statement;
        return {
          bind(...args: unknown[]) {
            const bound = statement.bind(...args);
            if (!String(args[0]).startsWith("full:epic:gb:")) return bound;
            return {
              async run() {
                await bound.run();
                throw lost;
              },
            };
          },
        };
      },
    };
    const interrupted = () => ingest({ type: "due" }, { target: { ...ingestEnv, DB } });
    await expect(interrupted()).rejects.toBe(lost);
    const retry = (await ingest({ type: "due" })).body as Work;
    expect(retry.pages.filter((page) => page.entry.key.includes(":full:"))).toHaveLength(18);

    // At the same instant, losing the reply to a denied claim must leave the winner alone.
    await expect(interrupted()).rejects.toBe(lost);
    expect((await ingest({ type: "due" })).body).toEqual(retry);
  });

  it("preserves a 503 overload response when lease cleanup fails after a claim error", async () => {
    await openGate();
    const DB = {
      prepare(sql: string) {
        const statement = env.DB.prepare(sql);
        if (!/^(INSERT INTO|DELETE FROM) job_lease/.test(sql)) return statement;
        return {
          bind(...args: unknown[]) {
            const bound = statement.bind(...args);
            if (String(args[0]).startsWith("full:epic:gb:")) {
              return {
                async run() {
                  throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
                },
              };
            }
            if (sql.startsWith("DELETE")) {
              return {
                async run() {
                  await bound.run();
                  throw new Error("Network connection lost.");
                },
              };
            }
            return bound;
          },
        };
      },
    };
    const body = JSON.stringify({ type: "due" });
    const signedAt = Date.now();
    const request = new Request("https://game-data-api.test/v1/ingest/epic", {
      method: "POST",
      body,
      headers: {
        "X-GDA-Timestamp": String(signedAt),
        "X-GDA-Signature": await signIngest(collectorKey, signedAt, "epic", body),
      },
    });
    const response = await worker.fetch(
      request,
      { ...ingestEnv, DB } as typeof ingestEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "temporarily_unavailable",
    );
    const retry = (await ingest({ type: "due" })).body as Work;
    expect(retry.pages.filter((page) => page.entry.key.includes(":full:"))).toHaveLength(18);
  });

  it("keeps the slot's leases and saved tickets when follow-up reissue fails", async () => {
    await openGate();
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") {
          return (sql: string) => {
            if (sql.startsWith("SELECT name, job,")) throw new Error("D1 reissue unavailable");
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const at = t0 + HOUR_MS;
    const due = await ingest({ type: "due" }, { at, target: { ...ingestEnv, DB: db } });
    expect(due.status).toBe(200);
    expect((due.body as Work).pages).toHaveLength(36);
    const leases = await env.DB.prepare(
      "SELECT count(*) AS n FROM job_lease WHERE name LIKE 'hot:epic:%' OR name LIKE 'full:epic:%'",
    ).first("n");
    expect(leases).toBe(epicAdapter.regions.length * 2);
    const next = await ingest({ type: "due" }, { at: at + 60_000 });
    expect((next.body as Work).pages).toEqual((due.body as Work).pages);
  });
});

describe("ingest canary (Epic)", () => {
  async function canaryTicket() {
    return ((await ingest({ type: "due" })).body as Work).canary!.ticket;
  }

  function offerResponses(
    tweak: (id: string, element: Record<string, unknown>) => void = () => {},
  ) {
    const responses: Record<string, { status: number; body: string }> = {};
    for (const element of freeGamesUs.data.Catalog.searchStore.elements) {
      if (element.price.totalPrice.originalPrice === 0) continue;
      const offer = structuredClone(element) as Record<string, unknown>;
      tweak(element.id, offer);
      responses[`epic:canary:offer:${element.id}`] = {
        status: 200,
        body: JSON.stringify({ data: { Catalog: { catalogOffer: offer } } }),
      };
    }
    return responses;
  }

  it("cross-checks offers the Worker picked from its own feed read, asking for each in turn", async () => {
    const ticket = await canaryTicket();
    const available = {
      ...offerResponses(),
      [EPIC_CANARY_LISTING.key]: { status: 200, body: JSON.stringify(onSalePage(25)) },
    };
    const responses: Record<string, { status: number; body: string }> = {};
    const asked: string[] = [];
    let reply: Record<string, unknown> = {};
    for (let round = 0; round < 10; round += 1) {
      reply = (await ingest({ type: "canary", ticket, responses })).body;
      const need = reply.need as { key: string; url: string } | undefined;
      if (need === undefined) break;
      asked.push(need.key);
      responses[need.key] = available[need.key];
    }
    expect(reply).toMatchObject({ passed: true, failures: [], storeCalls: 5, productsChecked: 28 });
    expect(asked).toEqual([
      "epic:canary:offer:f0a333114190492c84a9decd2bb43875",
      "epic:canary:offer:be5600439b434624802764f704755cde",
      "epic:canary:offer:af6b823b8698465f9aedc3bddf2e8686",
      EPIC_CANARY_LISTING.key,
    ]);
    expect(asked).not.toContain("epic:canary:free_games");
    expect(
      await env.DB.prepare("SELECT passes FROM store_canary WHERE store = 'epic'").first("passes"),
    ).toBe(1);
    expect((await ingest({ type: "canary", ticket, responses })).status).toBe(409);
  });

  it("fails when the home line disagrees with the Worker's feed, and records a relayed challenge as a block", async () => {
    const ticket = await canaryTicket();
    const responses = {
      ...offerResponses((id, offer) => {
        if (id === "af6b823b8698465f9aedc3bddf2e8686") {
          const total = (
            offer.price as {
              totalPrice: { discountPrice: number; fmtPrice: { discountPrice: string } };
            }
          ).totalPrice;
          total.discountPrice = 999;
          total.fmtPrice.discountPrice = "$9.99";
        }
      }),
      [EPIC_CANARY_LISTING.key]: { status: 200, body: JSON.stringify(onSalePage(25)) },
    };
    const reply = (await ingest({ type: "canary", ticket, responses })).body;
    expect(reply).toMatchObject({
      passed: false,
      failures: ["af6b823b8698465f9aedc3bddf2e8686: feed 1699/1189, home line 1699/999"],
    });

    const next = ((await ingest({ type: "due" }, { at: t0 + 6 * HOUR_MS })).body as Work).canary!
      .ticket;
    const blocked = (
      await ingest(
        {
          type: "canary",
          ticket: next,
          responses: {
            "epic:canary:offer:f0a333114190492c84a9decd2bb43875": { status: 403, body: challenge },
          },
        },
        { at: t0 + 6 * HOUR_MS },
      )
    ).body;
    expect(blocked).toMatchObject({ passed: false, failures: ["http_403"] });
    expect(
      await env.DB.prepare("SELECT state FROM store_health WHERE store = 'epic'").first("state"),
    ).toBe("blocked");
    const afterBlock = t0 + 6 * HOUR_MS;
    expect(
      await env.DB.prepare("SELECT blocked_until FROM store_health WHERE store = 'epic'").first(
        "blocked_until",
      ),
    ).toBe(afterBlock + 15 * 60_000);
    expect((await ingest({ type: "due" }, { at: afterBlock + 10 * 60_000 })).body).toMatchObject({
      backingOff: true,
    });
    const nextHour = afterBlock + HOUR_MS;
    const retry = ((await ingest({ type: "due" }, { at: nextHour })).body as Work).canary!.ticket;
    const clean = {
      ...offerResponses(),
      [EPIC_CANARY_LISTING.key]: { status: 200, body: JSON.stringify(onSalePage(25)) },
    };
    expect(
      (await ingest({ type: "canary", ticket: retry, responses: clean }, { at: nextHour })).body,
    ).toMatchObject({ passed: true });
    expect(
      await env.DB.prepare(
        "SELECT state, consecutive_blocks FROM store_health WHERE store = 'epic'",
      ).first(),
    ).toMatchObject({ state: "ok", consecutive_blocks: 0 });
  });

  it("refuses an oversized responses map", async () => {
    const ticket = await canaryTicket();
    const responses = Object.fromEntries(
      Array.from({ length: 17 }, (_, i) => [`k${i}`, { status: 200, body: "{}" }]),
    );
    expect((await ingest({ type: "canary", ticket, responses })).status).toBe(400);
  });
});

describe("ingest pages (Epic)", () => {
  async function onSaleTicket() {
    await openGate();
    const due = (await ingest({ type: "due" }, { at: t0 + HOUR_MS })).body as Work;
    return due.pages.find((page) => page.entry.key === "epic:us:on_sale:editions:0")!;
  }

  it("hands every staging collector its canary only and refuses page tickets issued before cutover", async () => {
    const { ticket } = await onSaleTicket();
    const staging = {
      ...ingestEnv,
      STAGING_PRICE_SAMPLE: { everyHours: 12, regions: ["us"], products: {} },
    };
    expect((await ingest({ type: "due" }, { target: staging, key: "nope" })).status).toBe(401);
    expect((await ingest({ type: "due" }, { target: staging, at: t0 + HOUR_MS })).body).toEqual({
      canary: { ticket: expect.any(String) },
      pages: [],
    });
    const page = { type: "page", ticket, status: 200, body: JSON.stringify(onSalePage(40)) };
    expect((await ingest(page, { target: staging, at: t0 + HOUR_MS })).status).toBe(403);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM price_current").first("n")).toBe(0);
  });

  it("refuses pages until the canary gate opens", async () => {
    const forged = (await ingest({ type: "page", ticket: "x.y", status: 200, body: "{}" })).status;
    expect(forged).toBe(400);
  });

  it("writes a relayed page once and returns ticketed follow-ups", async () => {
    const { ticket } = await onSaleTicket();
    const reply = await ingest(
      { type: "page", ticket, status: 200, body: JSON.stringify(onSalePage(40)) },
      { at: t0 + HOUR_MS },
    );
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ result: "written", changes: 40 });
    const next = reply.body.next as { ticket: string; entry: { key: string } }[];
    expect(next.map((page) => page.entry.key)).toEqual(["epic:us:on_sale:editions:40"]);
    const row = await env.DB.prepare(
      "SELECT final_minor, sale_ends_at, fetch_step, source_route FROM price_current WHERE store = 'epic' AND product_id = ?",
    )
      .bind("0".repeat(32))
      .first();
    expect(row).toMatchObject({
      final_minor: 4949,
      sale_ends_at: Date.parse("2027-01-28T14:00:00.000Z"),
      fetch_step: "home_proxy",
      source_route: "store_api",
    });
    const retry = await ingest(
      { type: "page", ticket, status: 200, body: JSON.stringify(onSalePage(40)) },
      { at: t0 + HOUR_MS },
    );
    expect(retry).toMatchObject({ status: 200, body: reply.body });
    const confirmations = await env.DATA.list({
      prefix: "history/epic/2026/12/02/confirmations/us/",
    });
    expect(confirmations.objects).toHaveLength(1);
    expect(JSON.parse(await archivedText(confirmations.objects[0].key))).toMatchObject({
      fetchedAt: t0 + HOUR_MS,
      fetchStep: "home_proxy",
      sourceRoute: "store_api",
      notModifiedReads: 0,
      productIds: expect.arrayContaining(["0".repeat(32)]),
    });
  });

  it("frees the ticket after a transient failure and fails a short page", async () => {
    const { ticket } = await onSaleTicket();
    const short = await ingest(
      { type: "page", ticket, status: 200, body: JSON.stringify(onSalePage(12)) },
      { at: t0 + HOUR_MS },
    );
    expect(short.body).toMatchObject({ result: "failed", signal: "epic search: short_page" });
    const retry = await ingest(
      { type: "page", ticket, status: 200, body: JSON.stringify(onSalePage(40)) },
      { at: t0 + HOUR_MS },
    );
    expect(retry.body).toMatchObject({ result: "written" });
  });

  it("answers 409 canary_gate_closed, commits no prices and frees the ticket when the gate closes mid-relay", async () => {
    const { ticket } = await onSaleTicket();
    const db = env.DB;
    const racingDb = new Proxy(db, {
      get(target, property) {
        if (property === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            await target
              .prepare("UPDATE store_canary SET enabled_at = NULL WHERE store = 'epic'")
              .run();
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const body = { type: "page", ticket, status: 200, body: JSON.stringify(onSalePage(40)) };
    const raced = await ingest(body, { at: t0 + HOUR_MS, target: { ...ingestEnv, DB: racingDb } });
    expect(raced).toMatchObject({ status: 409, body: { error: { code: "canary_gate_closed" } } });
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM price_current WHERE store = 'epic'").first("n"),
    ).toBe(0);
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM price_check WHERE store = 'epic'").first("n"),
    ).toBe(0);
    expect(
      await db
        .prepare("SELECT COUNT(*) AS n FROM job_lease WHERE name LIKE 'ingest-ticket:%'")
        .first("n"),
    ).toBe(0);
    await db.prepare("UPDATE store_canary SET enabled_at = ?1 WHERE store = 'epic'").bind(t0).run();
    expect((await ingest(body, { at: t0 + HOUR_MS })).body).toMatchObject({
      result: "written",
      changes: 40,
    });
  });

  it("turns a relayed Cloudflare challenge into a store block", async () => {
    const { ticket } = await onSaleTicket();
    const reply = await ingest(
      { type: "page", ticket, status: 403, body: challenge },
      { at: t0 + HOUR_MS },
    );
    expect(reply.body).toMatchObject({ result: "blocked" });
    expect(
      await env.DB.prepare("SELECT last_signal FROM store_health WHERE store = 'epic'").first(
        "last_signal",
      ),
    ).toBe("http_403");
  });
});

describe("ingest follow-up re-issue (Epic)", () => {
  const followKey = "epic:us:on_sale:editions:40";
  const pagesAt = async (at: number) =>
    ((await ingest({ type: "due" }, { at })).body as Work).pages.filter(
      (page) => page.entry.key === followKey,
    );

  async function relayFirstPage() {
    await openGate();
    const due = (await ingest({ type: "due" }, { at: t0 + HOUR_MS })).body as Work;
    const { ticket } = due.pages.find((page) => page.entry.key === "epic:us:on_sale:editions:0")!;
    const reply = await ingest(
      { type: "page", ticket, status: 200, body: JSON.stringify(onSalePage(40)) },
      { at: t0 + HOUR_MS },
    );
    return (reply.body.next as { ticket: string; entry: { key: string } }[])[0];
  }

  it("re-issues a follow-up whose ticket expired unused, once per expiry, and settles it when relayed", async () => {
    const lost = await relayFirstPage();
    expect(lost.entry.key).toBe(followKey);
    expect(await pagesAt(t0 + HOUR_MS + 10 * 60_000)).toEqual([]);
    const [again] = await pagesAt(t0 + 2 * HOUR_MS);
    expect(again.ticket).not.toBe(lost.ticket);
    expect(await pagesAt(t0 + 2 * HOUR_MS)).toEqual([]);
    expect(
      (
        await ingest(
          { type: "page", ticket: lost.ticket, status: 200, body: "{}" },
          { at: t0 + 2 * HOUR_MS },
        )
      ).status,
    ).toBe(400);
    const reply = await ingest(
      { type: "page", ticket: again.ticket, status: 200, body: JSON.stringify(onSalePage(40)) },
      { at: t0 + 2 * HOUR_MS },
    );
    expect(reply.body).toMatchObject({ result: "unchanged" });
    expect(await pagesAt(t0 + 2 * HOUR_MS + 31 * 60_000)).toEqual([]);
    const rows = await env.DB.prepare(
      "SELECT name FROM ingest_followup WHERE store = 'epic' AND settled_at IS NULL AND json_extract(job, '$.first') IS NULL",
    ).all<{ name: string }>();
    expect(rows.results.map((row) => row.name)).toEqual([
      expect.stringMatching(
        new RegExp(`^epic:us:\\w+:${t0 + HOUR_MS}:epic:us:on_sale:editions:80$`),
      ),
    ]);
  });

  it("keeps a page's follow-ups when its relay dies after claiming them", async () => {
    await openGate();
    const due = (await ingest({ type: "due" }, { at: t0 + HOUR_MS })).body as Work;
    const { ticket } = due.pages.find((page) => page.entry.key === "epic:us:on_sale:editions:0")!;
    const data = new Proxy(env.DATA, {
      get: (target, property) =>
        property === "put"
          ? (key: string, ...rest: unknown[]) =>
              key.startsWith("ingest/replies/")
                ? Promise.reject(new Error("r2 down"))
                : target.put(key, ...(rest as [string]))
          : Reflect.get(target, property).bind(target),
    });
    const relay = ingest(
      { type: "page", ticket, status: 200, body: JSON.stringify(onSalePage(40)) },
      { at: t0 + HOUR_MS, target: { ...ingestEnv, DATA: data } },
    );
    await expect(relay).rejects.toThrow("r2 down");
    expect(await pagesAt(t0 + 2 * HOUR_MS)).toHaveLength(1);
  });

  it("never issues a settled page again in its sweep, even when another parent plans it", async () => {
    const lost = await relayFirstPage();
    const reply = await ingest(
      { type: "page", ticket: lost.ticket, status: 200, body: JSON.stringify(onSalePage(40)) },
      { at: t0 + HOUR_MS + 60_000 },
    );
    expect(reply.body).toMatchObject({ result: "unchanged" });
    const name = (await env.DB.prepare(
      "SELECT name FROM ingest_followup WHERE name LIKE '%:editions:40'",
    ).first<string>("name"))!;
    const dispatch = `listing:epic:us:${name.split(":")[2]}:second-parent:${t0 + HOUR_MS}`;
    await env.DB.prepare(
      "INSERT INTO listing_dispatch (name, payload, created_at) VALUES (?1, ?2, ?3)",
    )
      .bind(
        dispatch,
        JSON.stringify({
          next: [{ key: followKey, url: "https://store.epicgames.com/graphql" }],
          details: [],
        }),
        t0,
      )
      .run();
    const [sweep] = name.split(":").slice(2, 3) as ["full"];
    await env.DB.batch([
      ...followupClaimStatements(
        env.DB,
        "epic",
        { region: "us", sweep, sweepAt: t0 + HOUR_MS },
        dispatch,
        { key: "second-parent", url: "https://store.epicgames.com/x" },
        t0 + HOUR_MS + 2 * 60_000,
      ),
    ]);
    expect(
      await env.DB.prepare(
        "SELECT issues, settled_at IS NOT NULL AS settled FROM ingest_followup WHERE name = ?1",
      )
        .bind(name)
        .first(),
    ).toEqual({ issues: 1, settled: 1 });
    expect(await pagesAt(t0 + 3 * HOUR_MS)).toEqual([]);
  });

  it("re-issues a sweep start whose relay died after taking its ticket", async () => {
    await openGate();
    const startKey = "epic:us:on_sale:editions:0";
    const due = (await ingest({ type: "due" }, { at: t0 + HOUR_MS })).body as Work;
    const start = due.pages.find((page) => page.entry.key === startKey)!;
    const nonce = (
      JSON.parse(atob(start.ticket.split(".")[0].replace(/-/g, "+").replace(/_/g, "/"))) as {
        n: string;
      }
    ).n;
    await env.DB.prepare("INSERT INTO job_lease (name, leased_until) VALUES (?1, ?2)")
      .bind(`ingest-ticket:${nonce}`, t0 + 2 * HOUR_MS)
      .run();
    const again = (
      (await ingest({ type: "due" }, { at: t0 + 2 * HOUR_MS })).body as Work
    ).pages.filter((page) => page.entry.key === startKey);
    expect(again).toHaveLength(1);
    const reply = await ingest(
      { type: "page", ticket: again[0].ticket, status: 200, body: JSON.stringify(onSalePage(40)) },
      { at: t0 + 2 * HOUR_MS },
    );
    expect(reply.body).toMatchObject({ result: "written" });
  });

  it("keeps a page whose read was blocked, and gives up after four issues", async () => {
    const lost = await relayFirstPage();
    const blocked = await ingest(
      { type: "page", ticket: lost.ticket, status: 403, body: challenge },
      { at: t0 + HOUR_MS + 60_000 },
    );
    expect(blocked.body).toMatchObject({ result: "blocked" });
    await env.DB.prepare("DELETE FROM store_health").run();
    expect(await pagesAt(t0 + 2 * HOUR_MS)).toHaveLength(1);
    await env.DB.prepare(
      "UPDATE ingest_followup SET issues = 4 WHERE name LIKE '%:editions:40'",
    ).run();
    expect(await pagesAt(t0 + 2 * HOUR_MS + 31 * 60_000)).toEqual([]);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM ingest_followup WHERE name LIKE '%:editions:40'",
      ).first("n"),
    ).toBe(0);
  });

  it("saves no follow-ups for a sweep a newer one of its kind replaced", async () => {
    const at = t0 + HOUR_MS;
    const dispatch = "listing:epic:us:hot:old-parent:" + at;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO listing_dispatch (name, payload, created_at) VALUES (?1, ?2, ?3)",
      ).bind(
        dispatch,
        JSON.stringify({
          next: [{ key: followKey, url: "https://store.epicgames.com/graphql" }],
          details: [],
        }),
        at,
      ),
      ...sweepStartStatements(
        env.DB,
        "epic",
        [
          {
            region: "us",
            sweep: "hot",
            sweepAt: at + 2 * HOUR_MS,
            entry: { key: "new-start", url: "https://store.epicgames.com/x" },
          },
        ],
        at + 2 * HOUR_MS,
      ),
    ]);
    await env.DB.batch(
      followupClaimStatements(
        env.DB,
        "epic",
        { region: "us", sweep: "hot", sweepAt: at },
        dispatch,
        { key: "old-parent", url: "https://store.epicgames.com/y" },
        at + 2 * HOUR_MS + 60_000,
      ),
    );
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM ingest_followup WHERE sweep_at = ?1")
        .bind(at)
        .first("n"),
    ).toBe(0);
  });

  it("ends an older sweep's lost pages when a new sweep of its kind starts", async () => {
    await relayFirstPage();
    const due = (await ingest({ type: "due" }, { at: t0 + 3 * HOUR_MS })).body as Work;
    expect(
      due.pages
        .filter((page) => page.entry.key.includes(":on_sale:"))
        .map((page) => page.entry.key),
    ).not.toContain(followKey);
    expect(
      due.pages.filter((page) => page.entry.key === "epic:us:on_sale:editions:0"),
    ).toHaveLength(1);
  });

  it("drops an expired follow-up row if a newer sweep is already running", async () => {
    await openGate();
    const at = t0 + 3 * HOUR_MS;
    await ingest({ type: "due" }, { at });
    const old = {
      region: "us",
      sweep: "hot",
      sweepAt: at - HOUR_MS,
      entry: { key: followKey, url: "https://store.epicgames.com/graphql" },
    };
    const name = "older-epic-followup";
    await env.DB.prepare(
      "INSERT INTO ingest_followup (name, store, region, sweep, sweep_at, job, expires_at, issues) VALUES (?, 'epic', ?, ?, ?, ?, ?, 1)",
    )
      .bind(name, old.region, old.sweep, old.sweepAt, JSON.stringify(old), at - 60_000)
      .run();
    expect(await pagesAt(at + 60_000)).toEqual([]);
    expect(
      await env.DB.prepare("SELECT name FROM ingest_followup WHERE name = ?").bind(name).first(),
    ).toBeNull();
  });
});

describe("ingest pages planned by two parents of one sweep (Humble)", () => {
  const at = t0 + HOUR_MS;
  const target = { ...ingestEnv, INGEST_KEY_HUMBLE: collectorKey };
  const productKey = (slug: string) => `humble:us:product:${slug}`;
  const searchPage = (...slugs: string[]) =>
    `<html>${slugs.map((slug) => `<div data-testid="product-card"><a href="/store/${slug}"></a></div>`).join("")}<p>${slugs.length} of ${slugs.length} products viewed</p></html>`;
  const relay = async (
    ticket: string,
    body: string,
    overrides: Record<string, unknown> = {},
    options: { now?: number; status?: number } = {},
  ) =>
    (
      await ingest(
        { type: "page", ticket, status: options.status ?? 200, body },
        {
          store: "humble",
          at: options.now ?? at,
          target: { ...target, ...overrides },
        },
      )
    ).body as { result: string; next: Work["pages"] };
  const keys = (pages: Work["pages"]) => pages.map((page) => page.entry.key);

  async function dueSortTickets(now = at) {
    const due = (await ingest({ type: "due" }, { store: "humble", at: now, target })).body as Work;
    return ["bestselling", "newest"].map(
      (sort) => due.pages.find((page) => page.entry.key === `humble:us:full:${sort}:1`)!.ticket,
    );
  }

  async function sortTickets(now = at) {
    await env.DATA.delete([
      "ingest/outstanding/humble.json",
      "ingest/outstanding-canary/humble.json",
    ]);
    await openGate("humble");
    return dueSortTickets(now);
  }

  it("hands the second parent only the pages without a used read", async () => {
    const [bestselling, newest] = await sortTickets();
    const first = await relay(bestselling, searchPage("read-game", "waiting-game"));
    expect(keys(first.next)).toEqual([productKey("read-game"), productKey("waiting-game")]);
    const read = await relay(first.next[0].ticket, "<html><title>Age Verification</title></html>");
    expect(read).toMatchObject({ result: "unchanged", next: [] });

    const second = await relay(newest, searchPage("read-game", "waiting-game", "new-game"));
    expect(keys(second.next)).toEqual([productKey("waiting-game"), productKey("new-game")]);
    const waiting = await relay(
      second.next[0].ticket,
      "<html><title>Age Verification</title></html>",
    );
    expect(waiting).toMatchObject({ result: "unchanged" });
  });

  it("drops settled pages when the second parent retries a cached reply", async () => {
    const [bestselling, newest] = await sortTickets();
    const first = await relay(bestselling, searchPage("read-game"));
    expect(keys(first.next)).toEqual([productKey("read-game")]);

    const second = await relay(newest, searchPage("read-game", "new-game"));
    expect(keys(second.next)).toEqual([productKey("read-game"), productKey("new-game")]);

    const settled = await relay(
      first.next[0].ticket,
      "<html><title>Age Verification</title></html>",
    );
    expect(settled).toMatchObject({ result: "unchanged", next: [] });

    const retried = await relay(newest, searchPage("read-game", "new-game"));
    expect(keys(retried.next)).toEqual([productKey("new-game")]);
  });

  it("reissues no tickets for a superseded sweep after a distinct sweep starts, while the distinct sweep reads the page", async () => {
    const firstSweepAt = t0 + 11 * HOUR_MS + 45 * 60_000;
    const secondSweepAt = t0 + 12 * HOUR_MS;
    const overlapAt = secondSweepAt + 5 * 60_000;
    const [bestselling1, newest1] = await sortTickets(firstSweepAt);
    const first = await relay(bestselling1, searchPage("read-game"), {}, { now: firstSweepAt });
    expect(keys(first.next)).toEqual([productKey("read-game")]);
    expect(
      await relay(
        first.next[0].ticket,
        "<html><title>Age Verification</title></html>",
        {},
        { now: firstSweepAt },
      ),
    ).toMatchObject({ result: "unchanged", next: [] });

    const [bestselling2] = await dueSortTickets(secondSweepAt);
    const stale = await relay(newest1, searchPage("read-game", "new-game"), {}, { now: overlapAt });
    expect(keys(stale.next)).toEqual([]);

    const staleRetry = await relay(bestselling1, searchPage("read-game"), {}, { now: overlapAt });
    expect(keys(staleRetry.next)).toEqual([]);

    const fresh = await relay(bestselling2, searchPage("read-game"), {}, { now: overlapAt });
    expect(keys(fresh.next)).toEqual([productKey("read-game")]);
    expect(
      await relay(
        fresh.next[0].ticket,
        "<html><title>Age Verification</title></html>",
        {},
        { now: overlapAt },
      ),
    ).toMatchObject({ result: "unchanged", next: [] });
  });

  it("never reissues a settled or broken page when the second parent retries after an R2 failure, while a distinct sweep reads both", async () => {
    const [bestselling, newest] = await sortTickets();
    const first = await relay(bestselling, searchPage("read-game", "broken-game", "raced-game"));
    expect(keys(first.next)).toEqual([
      productKey("read-game"),
      productKey("broken-game"),
      productKey("raced-game"),
    ]);
    expect(
      await relay(first.next[0].ticket, "<html><title>Age Verification</title></html>"),
    ).toMatchObject({ result: "unchanged", next: [] });
    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await relay(first.next[1].ticket, "error", {}, { status: 500 })).toMatchObject({
        result: "broken",
        next: [],
      });
    } finally {
      alert.mockRestore();
    }

    const failingData = new Proxy(env.DATA, {
      get(source, property) {
        if (property === "put") return () => Promise.reject(new Error("r2 down"));
        const value = Reflect.get(source, property) as unknown;
        return typeof value === "function" ? value.bind(source) : value;
      },
    });
    const secondBody = searchPage("read-game", "broken-game", "raced-game", "new-game");
    await expect(relay(newest, secondBody, { DATA: failingData })).rejects.toThrow("r2 down");

    expect(
      await relay(first.next[2].ticket, "<html><title>Age Verification</title></html>"),
    ).toMatchObject({ result: "unchanged", next: [] });

    const retried = await relay(newest, secondBody);
    expect(keys(retried.next)).toEqual([productKey("new-game")]);
    expect(await relay(newest, secondBody)).toEqual(retried);

    const later = (
      await ingest({ type: "due" }, { store: "humble", at: at + PAGE_TICKET_MS + 1, target })
    ).body as Work;
    expect(keys(later.pages)).toContain(productKey("new-game"));
    expect(keys(later.pages)).not.toContain(productKey("read-game"));
    expect(keys(later.pages)).not.toContain(productKey("broken-game"));
    expect(keys(later.pages)).not.toContain(productKey("raced-game"));

    const nextSweepAt = at + DAY_MS;
    const [bestselling2] = await dueSortTickets(nextSweepAt);
    const nextSweep = await relay(
      bestselling2,
      searchPage("read-game", "broken-game"),
      {},
      { now: nextSweepAt },
    );
    expect(keys(nextSweep.next)).toEqual([productKey("read-game"), productKey("broken-game")]);
    for (const page of nextSweep.next) {
      expect(
        await relay(
          page.ticket,
          "<html><title>Age Verification</title></html>",
          {},
          { now: nextSweepAt },
        ),
      ).toMatchObject({ result: "unchanged", next: [] });
    }
  });

  it("hands out every planned page when D1 fails right after the claim", async () => {
    const [bestselling, newest] = await sortTickets();
    const first = await relay(bestselling, searchPage("read-game"));
    await relay(first.next[0].ticket, "<html><title>Age Verification</title></html>");
    let failNext = false;
    const db = new Proxy(env.DB, {
      get(source, property) {
        if (property === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            const results = await source.batch(statements);
            const claimed = await source
              .prepare(
                "SELECT 1 AS sent FROM listing_dispatch WHERE name LIKE '%:newest:1:%' AND sent_at IS NOT NULL",
              )
              .first("sent");
            failNext = claimed !== null;
            return results;
          };
        }
        if (property === "prepare" && failNext) {
          failNext = false;
          throw new Error("d1 down");
        }
        const value = Reflect.get(source, property) as unknown;
        return typeof value === "function" ? value.bind(source) : value;
      },
    });
    const second = await relay(newest, searchPage("read-game", "new-game"), { DB: db });
    expect(keys(second.next)).toEqual([productKey("read-game"), productKey("new-game")]);
  });
});

describe.each([
  { store: "gmg", key: "gmg:us:ids:58000-60000", budget: 12 },
  { store: "gamebillet", key: "gamebillet:us:full:p1", budget: 2 },
])("$store cached detail attempts", ({ store, key, budget }) => {
  const ids = Array.from({ length: budget + 1 }, (_, i) => `game-${58000 + i}`);
  const hits = ids.map((id, i) => ({
    GameVariantId: 58000 + i,
    Url: `/games/${id}/`,
    Regions: { US: { CurrencyCode: "USD", Rrp: 10, Drp: 9 } },
  }));
  const direct = vi.fn(
    async () => new Response(JSON.stringify({ hits, nbHits: hits.length, exhaustiveNbHits: true })),
  );
  const listing =
    '<div class="total-pages">1 / 2</div>' +
    ids
      .map(
        (id) =>
          `<div class="grid-item grid-item--card"><a href="/${id}" title="Show details for ${id}"></a></div>`,
      )
      .join("");
  const target = { ...ingestEnv, [`INGEST_KEY_${store.toUpperCase()}`]: collectorKey };
  const at = t0 + 1000;
  let ticket: string;
  const relay = (now: number) =>
    ingest(
      { type: "page", ticket, status: 200, body: listing },
      { store, target, direct, at: now },
    );
  const attempts = async () =>
    (
      await env.DB.prepare(
        "SELECT product_id, attempts, attempted_at FROM listing_signal WHERE store = ? ORDER BY product_id",
      )
        .bind(store)
        .all()
    ).results;
  const expected = ids.map((product_id, i) => ({
    product_id,
    attempts: i < budget ? 1 : 0,
    attempted_at: i < budget ? at : null,
  }));

  beforeEach(async () => {
    direct.mockClear();
    await env.DATA.delete([
      `ingest/outstanding/${store}.json`,
      `ingest/outstanding-canary/${store}.json`,
    ]);
    await env.DB.prepare("DELETE FROM listing_signal WHERE store = ?").bind(store).run();
    await openGate(store);
    const due = (await ingest({ type: "due" }, { store, target, direct })).body as Work;
    ticket = due.pages.find((page) => page.entry.key === key)!.ticket;
  });

  it("repairs an interrupted attempt write once at the original time", async () => {
    await env.DB.prepare(`CREATE TRIGGER interrupt_attempt BEFORE UPDATE OF attempts ON listing_signal
      WHEN NEW.attempts > OLD.attempts BEGIN SELECT RAISE(ABORT, 'attempt interrupted'); END`).run();
    try {
      await expect(relay(at)).rejects.toThrow("attempt interrupted");
    } finally {
      await env.DB.prepare("DROP TRIGGER interrupt_attempt").run();
    }
    expect(await attempts()).toEqual(
      ids.map((product_id) => ({ product_id, attempts: 0, attempted_at: null })),
    );
    const retry = await relay(at + 1000);
    expect(retry.status).toBe(200);
    expect(await attempts()).toEqual(expected);
    const details = (retry.body.next as Work["pages"]).filter((page) =>
      page.entry.key.includes(":product:"),
    );
    expect(details.map((page) => page.entry.key)).toEqual(
      ids.slice(0, budget).map((id) => `${store}:us:product:${id}`),
    );
    expect((await relay(at + 2000)).body).toEqual(retry.body);
    expect(direct).toHaveBeenCalledTimes(store === "gmg" ? 1 : 0);
    expect(await attempts()).toEqual(expected);
  });

  it("keeps outstanding tickets without reissuing or charging a completed product", async () => {
    const accepted = await relay(at);
    expect(await attempts()).toEqual(expected);
    const pages = accepted.body.next as Work["pages"];
    const product = pages.find((page) => page.entry.key.endsWith(":product:game-58000"))!;
    const body =
      store === "gmg"
        ? '<script>var games = {"Currency":"USD","platforms":[{"Drms":[{"Editions":[{"Url":"/games/game-58000/","IsSellable":false}]}]}]}</script>'
        : '<title>Game</title><div class="buy-block">Sold Out</div>';
    const read = await ingest(
      { type: "page", ticket: product.ticket, status: 200, body },
      { store, target, direct, at: at + 1000 },
    );
    expect(read.status).toBe(200);
    const remaining = pages.filter((page) => page !== product);
    const replay = await relay(at + 2000);
    expect(replay.body.next).toHaveLength(remaining.length);
    expect(replay.body).toEqual({ ...accepted.body, next: remaining });
    expect(await attempts()).toEqual([
      { product_id: ids[0], attempts: 0, attempted_at: null },
      ...expected.slice(1),
    ]);
  });
});

describe("ingest cached reply settled filtering (GameBillet)", () => {
  it("drops settled listing pages on cached retry while keeping detail tickets and failing open on D1 error", async () => {
    const at = t0 + HOUR_MS;
    const target = { ...ingestEnv, INGEST_KEY_GAMEBILLET: collectorKey };
    const keys = (pages: Work["pages"]) => pages.map((page) => page.entry.key);
    const send = async (ticket: string, body: string, overrides: Record<string, unknown> = {}) =>
      (
        await ingest(
          { type: "page", ticket, status: 200, body },
          { store: "gamebillet", at, target: { ...target, ...overrides } },
        )
      ).body as { result: string; next: Work["pages"] };

    await env.DATA.delete([
      "ingest/outstanding/gamebillet.json",
      "ingest/outstanding-canary/gamebillet.json",
    ]);
    await openGate("gamebillet");
    const due = (await ingest({ type: "due" }, { store: "gamebillet", at, target })).body as Work;
    const start = due.pages.find((page) => page.entry.key === "gamebillet:us:full:p1")!.ticket;
    const first = await send(start, gamebilletListing);
    expect(first.next).toHaveLength(3);
    const [nextListing, ...details] = first.next;
    expect(nextListing.entry.key).toBe("gamebillet:us:full:p2");

    const alert = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await send(nextListing.ticket, gamebilletListing)).toMatchObject({
        result: "broken",
        next: [],
      });
    } finally {
      alert.mockRestore();
    }

    const retried = await send(start, gamebilletListing);
    expect(keys(retried.next)).toEqual(keys(details));

    const failingDb = new Proxy(env.DB, {
      get(source, property) {
        if (property === "prepare") {
          return (sql: string) => {
            if (sql.includes("FROM ingest_followup")) throw new Error("d1 down");
            return source.prepare(sql);
          };
        }
        const value = Reflect.get(source, property) as unknown;
        return typeof value === "function" ? value.bind(source) : value;
      },
    });
    const lookupError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failOpen = await send(start, gamebilletListing, { DB: failingDb });
      expect(keys(failOpen.next)).toEqual(keys(first.next));
    } finally {
      lookupError.mockRestore();
    }
  });
});

describe("ingest observation order (Epic)", () => {
  it("refuses a relay after its ticket's 30-minute window, so a late older page cannot roll back a newer price", async () => {
    await openGate();
    const key = "epic:us:on_sale:editions:0";
    const older = ((await ingest({ type: "due" }, { at: t0 + HOUR_MS })).body as Work).pages.find(
      (page) => page.entry.key === key,
    )!;
    const newer = (
      (await ingest({ type: "due" }, { at: t0 + 3 * HOUR_MS })).body as Work
    ).pages.find((page) => page.entry.key === key)!;
    const cheaper = onSalePage(40);
    for (const element of cheaper.data.Catalog.searchStore.elements) {
      element.price.totalPrice.discountPrice = 2999;
      element.price.totalPrice.fmtPrice.discountPrice = "$29.99";
    }
    expect(
      (
        await ingest(
          { type: "page", ticket: newer.ticket, status: 200, body: JSON.stringify(cheaper) },
          { at: t0 + 3 * HOUR_MS },
        )
      ).body,
    ).toMatchObject({
      result: "written",
    });
    const late = await ingest(
      { type: "page", ticket: older.ticket, status: 200, body: JSON.stringify(onSalePage(40)) },
      { at: t0 + 3 * HOUR_MS + 1_000 },
    );
    expect(late.status).toBe(400);
    const final = await env.DB.prepare(
      "SELECT final_minor FROM price_current WHERE store = 'epic' AND product_id = ?",
    )
      .bind("0".repeat(32))
      .first("final_minor");
    expect(final).toBe(2999);
  });
});

describe("ingest canary identity (Epic)", () => {
  it("fails when the home line answers for a different offer than the one asked", async () => {
    const ticket = ((await ingest({ type: "due" })).body as Work).canary!.ticket;
    const responses: Record<string, { status: number; body: string }> = {
      [EPIC_CANARY_LISTING.key]: { status: 200, body: JSON.stringify(onSalePage(25)) },
    };
    const elements = freeGamesUs.data.Catalog.searchStore.elements.filter(
      (e) => e.price.totalPrice.originalPrice > 0,
    );
    for (const element of elements) {
      const other = { ...structuredClone(elements[0]), id: "f".repeat(32) };
      responses[`epic:canary:offer:${element.id}`] = {
        status: 200,
        body: JSON.stringify({ data: { Catalog: { catalogOffer: other } } }),
      };
    }
    const reply = (await ingest({ type: "canary", ticket, responses })).body;
    expect(reply).toMatchObject({ passed: false });
    expect(reply.failures).toContain(
      "f0a333114190492c84a9decd2bb43875: feed 1499/0, home line another offer",
    );
  });
});

describe("ingest arrival clock", () => {
  it("checks ticket expiry when the body has arrived, not when the request started", async () => {
    await openGate();
    const due = (await ingest({ type: "due" }, { at: t0 + HOUR_MS })).body as Work;
    const { ticket } = due.pages[0];
    const text = JSON.stringify({
      type: "page",
      ticket,
      status: 200,
      body: JSON.stringify(onSalePage(40)),
    });
    const started = t0 + HOUR_MS + 29 * 60_000;
    const signature = await signIngest(collectorKey, started, "epic", text);
    const request = new Request("https://game-data-api.test/v1/ingest/epic", {
      method: "POST",
      headers: { "X-GDA-Timestamp": String(started), "X-GDA-Signature": signature },
      body: text,
    });
    const times = [started, started + 2 * 60_000];
    const response = await handleIngest(
      request,
      ingestEnv,
      "epic",
      () => times.shift() ?? started + 2 * 60_000,
      directFeed,
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "bad_ticket" } });
  });
});

describe("ingest gate epochs (Epic)", () => {
  const sweptAt = t0 + HOUR_MS;
  const setGate = (enabledAt: number | null) =>
    env.DB.prepare("UPDATE store_canary SET enabled_at = ?1 WHERE store = 'epic'")
      .bind(enabledAt)
      .run();
  const pagesAt = async (at: number) =>
    ((await ingest({ type: "due" }, { at })).body as Work).pages;
  const priced = () =>
    env.DB.prepare("SELECT COUNT(*) AS n FROM price_current WHERE store = 'epic'").first("n");

  async function onSaleRead() {
    await openGate();
    const page = (await pagesAt(sweptAt)).find(
      ({ entry }) => entry.key === "epic:us:on_sale:editions:0",
    )!;
    return { type: "page", ticket: page.ticket, status: 200, body: JSON.stringify(onSalePage(40)) };
  }

  /** The D1 binding, with `race` run just before the price batch commits. */
  function racing(race: () => Promise<unknown>) {
    let gated = false;
    const DB = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") {
          return (sql: string) => {
            gated ||= sql.includes("canary_gate_");
            return target.prepare(sql);
          };
        }
        if (property === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (gated) await race();
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return { ...ingestEnv, DB };
  }

  it("refuses a page issued before the gate closed and opened again", async () => {
    const read = await onSaleRead();
    await setGate(sweptAt + 10 * 60_000);
    const late = await ingest(read, { at: sweptAt + 20 * 60_000 });
    expect(late).toMatchObject({ status: 409, body: { error: { code: "stale_ticket" } } });
    expect(await priced()).toBe(0);
  });

  it("commits nothing when the gate closes and opens again mid-relay", async () => {
    const read = await onSaleRead();
    const target = racing(() => setGate(sweptAt + 1));
    const raced = await ingest(read, { at: sweptAt, target });
    expect(raced).toMatchObject({ status: 409, body: { error: { code: "canary_gate_closed" } } });
    expect(await priced()).toBe(0);
  });

  it("issues no sweep pages while the gate is closed, and keeps them for when it opens", async () => {
    await openGate();
    const full = (pages: Work["pages"]) =>
      pages.map(({ entry }) => entry.key).filter((key) => !key.includes(":on_sale:"));
    const started = full(await pagesAt(sweptAt));
    expect(started).toHaveLength(18);
    await setGate(null);
    expect(await pagesAt(sweptAt + 10 * 60_000)).toEqual([]);
    for (let hour = 1; hour <= 5; hour += 1)
      expect(await pagesAt(sweptAt + hour * HOUR_MS), `closed hour ${hour}`).toEqual([]);

    const reopenedAt = sweptAt + 6 * HOUR_MS;
    await setGate(reopenedAt);
    const again = await pagesAt(reopenedAt + 1);
    expect(full(again).sort()).toEqual(started.sort());
    const page = again.find(({ entry }) => entry.key === "epic:us:on_sale:editions:0")!;
    const relayed = await ingest(
      { type: "page", ticket: page.ticket, status: 200, body: JSON.stringify(onSalePage(40)) },
      { at: reopenedAt + 2 },
    );
    expect(relayed).toMatchObject({ status: 200, body: { result: "written" } });
  });

  it("never hands out a saved ticket from before the gate last opened", async () => {
    const read = await onSaleRead();
    await setGate(sweptAt + 5 * 60_000);
    const pages = await pagesAt(sweptAt + 10 * 60_000);
    expect(pages.map(({ ticket }) => ticket)).not.toContain(read.ticket);
  });

  it.each([1, 60_000])(
    "preserves another relay's claim even in the same millisecond (offset %i)",
    async (offset) => {
      const read = await onSaleRead();
      const name = `listing:epic:us:hot:epic:us:on_sale:editions:0:${sweptAt}`;
      await env.DB.prepare(
        "INSERT INTO listing_dispatch (name, payload, created_at, sent_at, claim_owner) VALUES (?1, ?2, ?3, ?3, 'winner')",
      )
        .bind(name, JSON.stringify({ next: [], details: [] }), sweptAt + offset)
        .run();
      const target = racing(() => setGate(null));
      expect((await ingest(read, { at: sweptAt + 60_000, target })).status).toBe(409);
      expect(
        await env.DB.prepare("SELECT sent_at, claim_owner FROM listing_dispatch WHERE name = ?1")
          .bind(name)
          .first(),
      ).toEqual({ sent_at: sweptAt + offset, claim_owner: "winner" });
    },
  );

  it("does not report another batch failure as a closed gate", async () => {
    const read = await onSaleRead();
    const target = racing(async () => {
      await setGate(null);
      throw new Error("D1_ERROR: storage was reset");
    });
    await expect(ingest(read, { at: sweptAt, target })).rejects.toThrow("storage was reset");
  });
});

describe("ingest state left by races (Epic)", () => {
  it("leaves no slugs or follow-up plan behind a read that lost the gate", async () => {
    await openGate();
    const at = t0 + HOUR_MS;
    const due = (await ingest({ type: "due" }, { at })).body as Work;
    const { ticket } = due.pages.find(({ entry }) => entry.key === "epic:us:on_sale:editions:0")!;
    let gated = false;
    const DB = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare") {
          return (sql: string) => {
            gated ||= sql.includes("canary_gate_");
            return target.prepare(sql);
          };
        }
        if (property === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (gated) await target.prepare("UPDATE store_canary SET enabled_at = NULL").run();
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const body = JSON.stringify(onSalePage(40));
    const lost = await ingest(
      { type: "page", ticket, status: 200, body },
      { at, target: { ...ingestEnv, DB } },
    );
    expect(lost.status).toBe(409);
    for (const table of ["store_product_slug", "listing_dispatch"])
      expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first("n"), table).toBe(0);
  });

  it("never replaces a newer first canary ticket with an older one", async () => {
    let newer: Work["canary"] = null;
    const DATA = new Proxy(env.DATA, {
      get(target, property) {
        if (property === "get") {
          return async (key: string) => {
            const stored = await target.get(key);
            // Another hour's run asks, and saves its ticket, right after this one saw none.
            if (key.startsWith("ingest/outstanding-canary/") && newer === null)
              newer = ((await ingest({ type: "due" }, { at: t0 + HOUR_MS })).body as Work).canary;
            return stored;
          };
        }
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await ingest({ type: "due" }, { at: t0, target: { ...ingestEnv, DATA } });
    expect(newer).not.toBeNull();
    const later = (await ingest({ type: "due" }, { at: t0 + HOUR_MS + 60_000 })).body as Work;
    expect(later.canary).toEqual(newer);
  });
});
