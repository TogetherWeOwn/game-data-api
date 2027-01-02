import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DAY_MS } from "../../src/prices/engine";
import { refreshListingEntry } from "../../src/prices/listing";
import { readCurrentPrices } from "../../src/prices/read";
import { gamebilletAdapter } from "../../src/stores/gamebillet/adapter";
import { wingamestoreAdapter } from "../../src/stores/wingamestore/adapter";

const start = Date.parse("2026-12-01T00:00:00Z");
const end = start + DAY_MS;
const ids = ["101", "102", "103", "104", "105", "106"];
const queue = { send: vi.fn(async () => {}), sendBatch: vi.fn(async () => {}) } as unknown as Queue;
const fixtureCalls = { listing: 0, detail: 0 };
const testEnv = () => ({
  ...env,
  REFRESH_QUEUE: queue,
  PRICE_ALERT_QUEUE: queue,
  STEAM_NEWS_QUEUE: queue,
});

afterAll(() => {
  console.log("Synthetic storefront responses", fixtureCalls, "mock queue calls", {
    send: vi.mocked(queue.send).mock.calls.length,
    sendBatch: vi.mocked(queue.sendBatch).mock.calls.length,
  });
});

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch(
    [
      "price_current",
      "game_price_snapshot",
      "listing_signal",
      "listing_dispatch",
      "price_check",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
});

describe.each([wingamestoreAdapter, gamebilletAdapter])(
  "$store exact listing prices",
  (adapter) => {
    const {
      store,
      regions: [us],
    } = adapter;
    const win = store === "wingamestore";
    const page = adapter.listingPlan(us)[0];
    const budget = win ? 3 : 2;
    const card = (id: string, sale = false) => {
      const price = sale ? "10.00" : "20.00";
      return win
        ? `<li id="searchpage1-prod-${id}" class="prodband">
           <a class="click-box" href="https://www.wingamestore.com/product/${id}/sample/" title="Sample"></a>
           <div class="cost${sale ? " onsale" : ""}">
             ${sale ? '<span class="percentoff">-50<i>%</i></span>' : ""}
             <span class="price"><em><i>$</i>${price}</em></span>
           </div></li>`
        : `<div class="grid-item grid-item--card">
           <a href="/${id}" title="Show details for Sample"></a>
           <a href="/addproducttocart/catalog/${id}/1/1">${sale ? "Sale 50%" : "Buy Now"}</a>
           <span>$${price}</span></div>`;
    };
    const listingHtml = (cards: string[]) =>
      (win
        ? `<span id="list-results-total">${cards.length} MATCHING GAMES</span>`
        : '<div class="total-pages">1 / 1</div>') + cards.join("");
    const listing = (cards: string[], at: number, DB = env.DB, sweep: "full" | "hot" = "full") =>
      refreshListingEntry(
        { ...testEnv(), DB },
        adapter,
        {
          kind: "price.listing",
          store,
          region: "us",
          entry: sweep === "full" ? page : adapter.hotListingPlan!(us)[0],
          sweep,
          sweepAt: at,
          first: true,
        },
        async () => {
          fixtureCalls.listing++;
          return new Response(listingHtml(cards));
        },
        () => at,
      );
    const salePage = (
      id: string,
      requestedAt: number,
      arrives = requestedAt,
      DB = env.DB,
      activation = "US",
      price = "10.00",
    ) =>
      refreshListingEntry(
        { ...testEnv(), DB },
        adapter,
        {
          kind: "price.detail",
          store,
          region: "us",
          entry: adapter.detailRequest!(id, us),
          sweepAt: start,
          requestedAt,
        },
        async () => {
          fixtureCalls.detail++;
          return new Response(
            win
              ? `<script type="application/ld+json">{"@type":"Product","sku":"${id}","name":"Sample",
           "offers":{"availability":"InStock","priceCurrency":"USD","price":"${price}"}}</script>
           <div id="price-bar"><span class="price"><span class="was"><i>$</i>20.00</span><em><i>$</i>${price}</em></span></div>
           <div id="time-bar"><span class="countdown-timer" data-ets="${end / 1000}"></span></div>`
              : `<title>Sample</title><span class="activate-product">ACTIVATES IN ${activation}</span>
           <div class="buy-block"><a id="add-to-cart-button-${id}">Add to cart <ins>-${100 - Number(price) * 5}%</ins></a>
           <span>$${price}</span><del>$20.00</del><span class="countdown-timer"></span>
           <script>ConvertUTCTimeToLocalTime('12/02/2026 00:00:00 UTC')</script></div>`,
          );
        },
        () => arrives,
      );
    const pricesByProduct = (now: number) =>
      readCurrentPrices(testEnv(), adapter, ids, ["us"], now);
    const prices = async (now: number) => [...(await pricesByProduct(now)).values()].flat();
    const confirmed = async () =>
      JSON.parse(
        (await env.DB.prepare("SELECT confirmed FROM price_check WHERE store = ? AND check_key = ?")
          .bind(store, page.key)
          .first<string>("confirmed"))!,
      );

    it("clears every ended sale beyond the detail budget and confirms unchanged prices after 72h", async () => {
      const sale = await listing(
        ids.map((id) => card(id, true)),
        start,
      );
      expect(sale.changes).toBe(0);
      expect(sale.details).toHaveLength(budget);
      for (const id of ids) expect((await salePage(id, start + 1)).changes).toBe(1);
      expect((await prices(end - 1)).map((p) => p.price?.finalMinor)).toEqual(ids.map(() => 1000));
      expect((await prices(end)).map((p) => p.status)).toEqual(ids.map(() => "stale"));

      const regular = ids.map((id) => card(id));
      const result = await listing(regular, end);
      const current = await prices(end);
      expect({
        changes: result.changes,
        details: result.details.length,
        priced: current.filter((p) => p.status === "priced").length,
      }).toEqual({ changes: ids.length, details: 0, priced: ids.length });
      expect((await listing(regular, end)).changes).toBe(0);
      expect((await salePage(ids[0], end - 1, end + 1)).changes).toBe(0);
      const later = end + 4 * DAY_MS;
      expect(await listing(regular, later)).toMatchObject({
        changes: 0,
        priceRowsWritten: 0,
        details: [],
      });
      expect(await confirmed()).toEqual(Object.fromEntries(ids.map((id) => [id, later])));
      for (const price of await prices(later))
        expect(price).toMatchObject({
          status: "priced",
          price: { initialMinor: 2000, finalMinor: 2000, discountPercent: 0 },
          changedAt: new Date(end).toISOString(),
          checkedAt: new Date(later).toISOString(),
        });
      expect(await env.DB.prepare("SELECT count(*) AS n FROM game_price_snapshot").first("n")).toBe(
        2 * ids.length,
      );
    });

    const signal = () =>
      env.DB.prepare(
        "SELECT * FROM listing_signal WHERE store = ? AND region = 'us' AND product_id = '101'",
      )
        .bind(store)
        .first();

    // The first batch is the price commit, after the preliminary signal reads.
    function beforeCommit(run: () => Promise<unknown>, interrupt = false) {
      let pending = true;
      return new Proxy(env.DB, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (key !== "batch") return typeof value === "function" ? value.bind(target) : value;
          return async (statements: D1PreparedStatement[]) => {
            if (pending) {
              pending = false;
              await run();
              if (interrupt) {
                await target.batch(statements);
                throw new Error("interrupted");
              }
            }
            return target.batch(statements);
          };
        },
      });
    }

    it.each([0, 1])("keeps a pending legacy hot sale ahead by %i ms", async (offset) => {
      await salePage("101", start - 1);
      const sale = card("101", true);
      await listing([sale], start);
      const at = start + 1;
      const db = beforeCommit(async () => {
        await listing([sale], at + offset, env.DB, "hot");
        // Main leaves an unchanged pending signal untouched, with no confirmation.
        await env.DB.prepare("UPDATE listing_signal SET last_listed_at = ?").bind(start).run();
        const hot = await env.DB.prepare("SELECT confirmed FROM price_check WHERE check_key = ?")
          .bind(adapter.hotListingPlan!(us)[0].key)
          .first("confirmed");
        expect(hot).toBe("{}");
      });
      expect((await listing([card("101")], at, db)).changes).toBe(0);
      expect(await signal()).toMatchObject({ read_at: null, attempts: 1, attempted_at: start });
      expect(await confirmed()).toEqual({});
      expect((await listing([sale], at + 2)).details).toEqual([]);
      expect((await listing([sale], end)).details).toHaveLength(1);
    });

    it.each(["after", "in flight", "interrupted"])(
      "rejects a tied detail %s reconfirmation",
      async (mode) => {
        await salePage("101", start - 1);
        await listing([card("101")], start);
        const at = start + 1;
        const exact = () => listing([card("101")], at);
        if (mode === "after") await exact();
        if (mode === "interrupted") {
          await expect(
            listing(
              [card("101")],
              at,
              beforeCommit(async () => {}, true),
            ),
          ).rejects.toThrow("interrupted");
          await exact();
        }
        const db = mode === "in flight" ? beforeCommit(exact) : env.DB;
        expect((await salePage("101", at, at + 1, db)).changes).toBe(0);
        expect((await salePage("101", at, at + 2)).changes).toBe(0);
        expect(await prices(at + 2)).toMatchObject([{ price: { finalMinor: 2000 } }]);
        expect((await listing([card("101", true)], at + 3)).details).toHaveLength(1);
        expect((await salePage("101", at + 3, at + 4)).changes).toBe(1);
      },
    );

    // Restore main's strict read_at comparison in both preflight and snapshot SQL.
    const legacyDB = () =>
      new Proxy(env.DB, {
        get(target, key) {
          if (key === "prepare")
            return (sql: string) =>
              target.prepare(
                sql.replace(/ OR \(last_listed_at = \?\d+ AND signal_key GLOB 'exact:\*'\)/g, ""),
              );
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

    it.each(["legacy", "current"])(
      "protects a reconfirmation through a pending sale (%s detail)",
      async (handler) => {
        const db = handler === "legacy" ? legacyDB() : env.DB;
        const at = start + 3;
        await salePage("101", at - 3);
        await listing([card("101")], at - 2);
        await listing([card("101")], at);
        const sale = card("101", true).replace("10.00", "12.00").replace("50", "40");
        await listing([sale], at + 1);
        const pending = await signal();
        const delayed = await salePage("101", at, at + 2, db);
        expect(pending).toMatchObject({
          signal_key: "priced|USD|1200|1200|40|",
          signal_since: at + 1,
          attempts: 1,
        });
        expect(delayed.changes).toBe(0);
        expect(await signal()).toEqual(pending);
        expect(await prices(at + 2)).toMatchObject([{ price: { finalMinor: 2000 } }]);
        expect((await salePage("101", at + 1, at + 3, db, "US", "12.00")).changes).toBe(1);
        expect(await prices(at + 3)).toMatchObject([{ price: { finalMinor: 1200 } }]);
        expect(await signal()).toMatchObject({ read_at: at + 1, read_offset: 0 });
      },
    );

    it("blocks a tied legacy detail and accepts the next millisecond", async () => {
      const legacy = legacyDB();
      const state = async () => {
        const tables = [
          "listing_signal",
          "price_current",
          "game_price_snapshot",
          "price_check",
          "listing_dispatch",
        ];
        const rows = await env.DB.batch(
          tables.map((table) => env.DB.prepare(`SELECT * FROM ${table}`)),
        );
        return rows.map((result) => result.results);
      };

      await salePage("101", start - 1);
      await listing([card("101")], start);
      const at = start + 2;
      await listing([card("101")], at);
      const before = await state();
      expect(await signal()).toMatchObject({ last_listed_at: at, read_at: at + 1, read_offset: 1 });
      expect((await salePage("101", at, at + 1, legacy)).changes).toBe(0);
      expect(await state()).toEqual(before);
      expect(await prices(at + 1)).toMatchObject([{ price: { finalMinor: 2000 } }]);

      expect((await salePage("101", at + 1, at + 2, legacy)).changes).toBe(1);
      expect(await signal()).toMatchObject({ read_at: at + 1, read_offset: 0 });
      expect(await prices(at + 2)).toMatchObject([{ price: { finalMinor: 1000 } }]);
    });

    it("guards a reconfirmed exact key against a delayed legacy signal and attempt", async () => {
      await salePage("101", start - 1);
      await listing([card("101")], start);
      await listing([card("101")], start + 2, env.DB, "hot");
      // Main can still dispatch a staged job and charge its attempt without checking the key.
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE listing_signal SET signal_key = 'sale', signal_since = ? WHERE signal_since < ?",
        ).bind(start + 1, start + 1),
        env.DB.prepare("UPDATE listing_signal SET attempts = attempts + 1, attempted_at = ?").bind(
          start + 1,
        ),
      ]);
      expect(await signal()).toMatchObject({
        signal_key: expect.stringMatching(/^exact:/),
        attempts: 0,
        attempted_at: null,
        last_listed_at: start + 2,
        read_at: start + 3,
      });
      expect((await salePage("101", start + 1, start + 3)).changes).toBe(0);
      expect(await prices(start + 3)).toMatchObject([{ price: { finalMinor: 2000 } }]);
    });

    it.each([0, 1000])("bounds validation reads with %i older checks", async (count) => {
      await salePage("101", start - 1);
      await listing([card("101", true)], start);
      await env.DB.prepare(`INSERT INTO price_check(store,region,check_key,checked_at,last_success_at,confirmed,confirmed_count)
        SELECT ?1,'us',?1||':us:hot:p'||(key+2),1,1,'{"101":1}',1 FROM json_each(?2)`)
        .bind(store, JSON.stringify(Array(count).fill(0)))
        .run();
      let reads: number[] | undefined;
      const db = new Proxy(env.DB, {
        get(target, key) {
          if (key === "batch")
            return async (statements: D1PreparedStatement[]) => {
              const results = await target.batch(statements);
              reads ??= results.map((r) => r.meta.rows_read);
              return results;
            };
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      expect((await listing([card("101")], start + 1, db)).changes).toBe(1);
      console.log(store, count, "price batch rows read", reads);
      // The exact validation follows the slug write in the first batch.
      expect(reads?.[1]).toBeLessThanOrEqual(10);
    });

    it.each([0, 1])("respects a legacy hot sale confirmation ahead by %i ms", async (offset) => {
      const sale = card("101", true);
      await listing([sale], start);
      await salePage("101", start + 1);
      expect(await prices(start + 1)).toMatchObject([
        { price: { finalMinor: 1000, initialMinor: 2000 } },
      ]);
      const at = start + 2;
      const db = beforeCommit(async () => {
        await listing([sale], at + offset, env.DB, "hot");
        const hot = await env.DB.prepare("SELECT confirmed FROM price_check WHERE check_key = ?")
          .bind(adapter.hotListingPlan!(us)[0].key)
          .first<string>("confirmed");
        expect(JSON.parse(hot!)).toEqual({ "101": at + offset });
        // Legacy workers confirmed unchanged signals without advancing last_listed_at.
        await env.DB.prepare(
          "UPDATE listing_signal SET last_listed_at = ? WHERE product_id = '101'",
        )
          .bind(start)
          .run();
      });
      const result = await listing([card("101")], at, db);
      expect({
        changes: result.changes,
        confirmed: await confirmed(),
        prices: (await prices(at + 2)).map((p) => [p.price?.finalMinor, p.price?.initialMinor]),
      }).toEqual({
        changes: 0,
        confirmed: {},
        prices: [[1000, 2000]],
      });
      expect((await listing([card("101")], at + 3)).changes).toBe(1);
    });

    it.each(["stale", "delayed", "delayed tie", "tie", "interrupted"])(
      "drops %s sale detail superseded by an exact price",
      async (mode) => {
        await salePage("101", start);
        const at = start + 1;
        const exact = () =>
          listing([card("101")], mode.includes("tie") ? at : at + 1, env.DB, "hot");
        const stale = (db = env.DB) => listing([card("101", true)], at, db);
        if (mode === "interrupted") {
          await expect(stale(beforeCommit(async () => {}, true))).rejects.toThrow("interrupted");
        }
        if (!mode.startsWith("delayed")) await exact();
        const result = await stale(mode.startsWith("delayed") ? beforeCommit(exact) : env.DB);
        expect({ details: result.details, state: await signal() }).toMatchObject({
          details: [],
          state: { attempts: 0, attempted_at: null, signal_key: expect.stringMatching(/^exact:/) },
        });
        expect((await stale()).details).toEqual([]);
      },
    );

    it("blocks an older product read even when the exact listing lands after its preflight", async () => {
      if (!win) await salePage("101", start - 1);
      await listing([card("101", true)], start);
      const db = beforeCommit(async () => {
        expect((await listing([card("101")], end)).changes).toBe(1);
      });
      expect((await salePage("101", end - 1, end + 1, db)).changes).toBe(0);
      expect(await signal()).toMatchObject({ read_at: end + 1, attempts: 0, attempted_at: null });
      expect(await prices(end + 1)).toMatchObject([{ price: { finalMinor: 2000 } }]);
    });

    it("keeps a newer unchanged product validation when the older listing commits last", async () => {
      if (!win) await salePage("102", start - 1);
      await listing([card("101", true)], start);
      await salePage("101", start + 1);
      const db = beforeCommit(async () => {
        expect((await salePage("101", start + 3)).changes).toBe(0);
      });
      const result = await listing([card("101"), card("102")], start + 2, db);
      expect(await signal()).toMatchObject({ read_at: start + 3, signal_since: start });
      expect(await confirmed()).toEqual({ "102": start + 2 });
      expect(result.changes).toBe(1);
      expect((await prices(start + 4)).map((p) => p.price?.finalMinor).sort()).toEqual([
        1000, 2000,
      ]);
    });

    it("keeps a newer exact confirmation on another page without writing an intervening price", async () => {
      if (!win) await salePage("101", start - 1);
      await listing([card("101")], start);
      const db = beforeCommit(async () => {
        expect((await listing([card("101")], start + 2, env.DB, "hot")).changes).toBe(0);
      });
      expect((await listing([card("101").replace("20.00", "30.00")], start + 1, db)).changes).toBe(
        0,
      );
      expect(await signal()).toMatchObject({ read_at: start + 3 });
      expect(await confirmed()).toEqual({});
      expect(await prices(start + 3)).toMatchObject([{ price: { finalMinor: 2000 } }]);
    });

    it.each(["full", "hot"] as const)(
      "preserves pending attempts and backoff after a newer %s page",
      async (sweep) => {
        if (!win) await salePage("101", start - 1);
        const sale = card("101", true);
        await listing([sale], start);
        const at = sweep === "full" ? start : end;
        const db = beforeCommit(async () => {
          // A newer success can omit the product, or retry its unchanged signal on another page.
          await listing([sweep === "full" ? card("102") : sale], at + 2, env.DB, sweep);
        });
        expect((await listing([card("101")], at + 1, db)).changes).toBe(0);
        expect(await signal()).toMatchObject({
          read_at: null,
          signal_since: start,
          attempts: sweep === "full" ? 1 : 2,
          attempted_at: sweep === "full" ? start : at + 2,
        });
        expect(await confirmed()).not.toHaveProperty("101");
        expect((await listing([sale], at + 3)).details).toEqual([]);
      },
    );

    it("keeps backoff when a newer hot listing repeats the sale before a delayed regular listing commits", async () => {
      if (!win) await salePage("101", start - 1);
      const sale = card("101", true);
      expect((await listing([sale], start)).details).toEqual([adapter.detailRequest!("101", us)]);
      const db = beforeCommit(async () => {
        expect((await listing([sale], start + 2, env.DB, "hot")).details).toEqual([]);
      });
      const result = await listing([card("101")], start + 1, db);
      expect({
        changes: result.changes,
        confirmed: await confirmed(),
        signal: await signal(),
      }).toMatchObject({
        changes: 0,
        confirmed: {},
        signal: { signal_since: start, read_at: null, attempts: 1, attempted_at: start },
      });
      expect(await confirmed()).not.toHaveProperty("101");
      if (win) expect(await prices(start + 3)).toEqual([]);
      else expect(await prices(start + 3)).toMatchObject([{ price: { finalMinor: 1000 } }]);
    });

    if (store === "gamebillet") {
      it("preserves a non-US activation result until a detail read confirms US activation", async () => {
        const regular = card("101");
        const detail = adapter.detailRequest!("101", us);
        expect((await salePage("101", start, start, env.DB, "EU")).changes).toBe(1);
        expect(await prices(start)).toMatchObject([{ status: "unavailable", price: null }]);

        const result = await listing([regular], start + 1);
        expect({
          changes: result.changes,
          details: result.details,
          confirmed: await confirmed(),
          prices: (await prices(start + 1)).map(({ status, price }) => [
            status,
            price?.finalMinor ?? null,
          ]),
        }).toEqual({
          changes: 0,
          details: [detail],
          confirmed: {},
          prices: [["unavailable", null]],
        });

        expect((await salePage("101", start + 2)).changes).toBe(1);
        expect((await listing([regular], end)).changes).toBe(1);
        expect(await prices(end)).toMatchObject([
          { status: "priced", price: { finalMinor: 2000 } },
        ]);
      });

      it("rechecks activation at commit when a detail result arrives after listing planning", async () => {
        if (!win) await salePage("101", start - 1);
        if (!win) await salePage("102", start - 1);
        const regular = card("101");
        const db = beforeCommit(async () => {
          expect((await salePage("101", start, start, env.DB, "EU")).changes).toBe(1);
        });
        expect((await listing([regular, card("102")], start + 1, db)).changes).toBe(1);
        expect(await confirmed()).toEqual({ "102": start + 1 });
        const current = await pricesByProduct(start + 1);
        expect(current.get("101")).toMatchObject([{ status: "unavailable", price: null }]);
        expect(current.get("102")).toMatchObject([
          { status: "priced", price: { finalMinor: 2000 } },
        ]);

        expect((await listing([regular], start + 2)).details).toEqual([
          adapter.detailRequest!("101", us),
        ]);
      });
    }

    it("does not reconfirm a signal changed while a mixed listing was in flight", async () => {
      if (!win) await salePage("101", start - 1);
      const sale = card("102", true);
      await listing([sale], start);
      await salePage("102", start + 1);
      const db = beforeCommit(async () => {
        await listing([sale.replace("10.00", "11.00")], start + 3, env.DB, "hot");
      });
      await listing([card("101"), sale], start + 2, db);
      expect(await confirmed()).toEqual({ "101": start + 2 });
    });

    it("does not confirm a regular card over a competing price at the same instant", async () => {
      await salePage("101", start);
      await listing([card("101")], start);
      expect(await confirmed()).toEqual({});
      expect(await prices(start)).toMatchObject([{ price: { finalMinor: 1000 } }]);
      expect((await listing([card("101")], start + 1)).changes).toBe(1);
    });

    it("keeps a validated sale in a mixed check and does not confirm a newly ambiguous amount", async () => {
      if (!win) await salePage("101", start - 1);
      const regular = card("101");
      const sale = card("102", true);
      await listing([regular, sale], start);
      await salePage("102", start + 1);
      expect(await listing([regular, sale], start + 2)).toMatchObject({ changes: 0, details: [] });
      expect(await confirmed()).toEqual({ "101": start + 2, "102": start + 2 });
      const unclear = win
        ? regular.replace(
            '<span class="price">',
            '<span class="percentoff">-?</span><span class="price">',
          )
        : regular.replace("Buy Now", "Sale 0%");
      const next = await listing([unclear, sale], start + 3);
      expect(next.details).toEqual([adapter.detailRequest!("101", us)]);
      expect(await confirmed()).toEqual({ "102": start + 3 });
      expect(await signal()).toMatchObject({ read_at: start + 3, read_offset: 1, attempts: 1 });
    });

    it.each([
      "<s>$30.00</s>",
      "<s>Was $30.00</s>",
      "<strike>Previous price</strike>",
      "<span>Was $30.00</span>",
      " Was <i>€</i>30.00",
      " Was 30.00 USD",
      " Was 30",
      win ? "</span></div><div><span>Was &#36;30.00" : "</div><div>Was &#36;30.00",
      '<span style="text-decoration: line-through">Previous price</span>',
    ])("preserves an active timed sale when the listing includes %s", async (extra) => {
      await salePage("101", start);
      const before = await prices(start);
      expect(before).toMatchObject([{ price: { finalMinor: 1000 } }]);
      const closing = win ? "</em>" : "</span>";
      const cards = [card("101").replace(closing, closing + extra)];
      const result = await listing(cards, start + 1);
      const parsed = adapter.parseListing(listingHtml(cards), us, page);
      expect(parsed.exactPriceIds).toEqual(new Set());
      expect(result.changes).toBe(0);
      expect(await prices(start + 1)).toEqual(before);
    });

    it("leaves ambiguous cards and discounts to the existing detail budget", async () => {
      if (!win) await salePage("105", start - 1);
      const regular = card("101");
      const ambiguous = win
        ? regular.replace('class="cost"', 'class="cost onsale"')
        : regular.replace("Buy Now", "Sale 0%");
      const malformed = win
        ? card("102").replace("<em>", '<span class="was"><i>$</i>30.00</span><em>')
        : card("102").replace("</div>", '<del class="previous-price">$30.00</del></div>');
      const conflicting = win
        ? card("106").replace("</em>", "</em><em><i>$</i>30.00</em>")
        : card("106").replace("</span>", "</span><span>$30.00</span>");
      const result = await listing(
        [
          ambiguous,
          malformed,
          card("103"),
          card("103", true),
          card("104", true),
          card("105"),
          conflicting,
        ],
        start,
      );
      expect(result.details).toHaveLength(budget);
      expect(result.changes).toBe(1);
      expect(await confirmed()).toEqual({ "105": start });
      expect(await signal()).toMatchObject({ read_at: null });
      expect((await listing([ambiguous, malformed], start + 1)).details).toEqual([]);
    });
  },
);
