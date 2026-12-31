import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DAY_MS } from "../../src/prices/engine";
import { refreshListingEntry } from "../../src/prices/listing";
import { readCurrentPrices } from "../../src/prices/read";
import { gamebilletAdapter } from "../../src/stores/gamebillet/adapter";
import { wingamestoreAdapter } from "../../src/stores/wingamestore/adapter";

const start = Date.parse("2026-12-01T00:00:00Z");
const end = start + DAY_MS;
const ids = ["101", "102", "103", "104", "105", "106"];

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
    const listing = (cards: string[], at: number, DB = env.DB, sweep: "full" | "hot" = "full") =>
      refreshListingEntry(
        { ...env, DB },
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
        async () =>
          new Response(
            (win
              ? `<span id="list-results-total">${cards.length} MATCHING GAMES</span>`
              : '<div class="total-pages">1 / 1</div>') + cards.join(""),
          ),
        () => at,
      );
    const salePage = (id: string, requestedAt: number, arrives = requestedAt, DB = env.DB) =>
      refreshListingEntry(
        { ...env, DB },
        adapter,
        {
          kind: "price.detail",
          store,
          region: "us",
          entry: adapter.detailRequest!(id, us),
          sweepAt: start,
          requestedAt,
        },
        async () =>
          new Response(
            win
              ? `<script type="application/ld+json">{"@type":"Product","sku":"${id}","name":"Sample",
           "offers":{"availability":"InStock","priceCurrency":"USD","price":"10.00"}}</script>
           <div id="price-bar"><span class="price"><span class="was"><i>$</i>20.00</span><em><i>$</i>10.00</em></span></div>
           <div id="time-bar"><span class="countdown-timer" data-ets="${end / 1000}"></span></div>`
              : `<title>Sample</title><span class="activate-product">ACTIVATES IN US</span>
           <div class="buy-block"><a id="add-to-cart-button-${id}">Add to cart <ins>-50%</ins></a>
           <span>$10.00</span><del>$20.00</del><span class="countdown-timer"></span>
           <script>ConvertUTCTimeToLocalTime('12/02/2026 00:00:00 UTC')</script></div>`,
          ),
        () => arrives,
      );
    const prices = async (now: number) =>
      [...(await readCurrentPrices(env, adapter, ids, ["us"], now)).values()].flat();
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
    function beforeCommit(run: () => Promise<unknown>) {
      let pending = true;
      return new Proxy(env.DB, {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (key !== "batch") return typeof value === "function" ? value.bind(target) : value;
          return async (statements: D1PreparedStatement[]) => {
            if (pending) {
              pending = false;
              await run();
            }
            return target.batch(statements);
          };
        },
      });
    }

    it("blocks an older product read even when the exact listing lands after its preflight", async () => {
      await listing([card("101", true)], start);
      const db = beforeCommit(async () => {
        expect((await listing([card("101")], end)).changes).toBe(1);
      });
      expect((await salePage("101", end - 1, end + 1, db)).changes).toBe(0);
      expect(await signal()).toMatchObject({ read_at: end, attempts: 0, attempted_at: null });
      expect(await prices(end + 1)).toMatchObject([{ price: { finalMinor: 2000 } }]);
    });

    it("keeps a newer unchanged product validation when the older listing commits last", async () => {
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
      await listing([card("101")], start);
      const db = beforeCommit(async () => {
        expect((await listing([card("101")], start + 2, env.DB, "hot")).changes).toBe(0);
      });
      expect((await listing([card("101").replace("20.00", "30.00")], start + 1, db)).changes).toBe(
        0,
      );
      expect(await signal()).toMatchObject({ read_at: start + 2 });
      expect(await confirmed()).toEqual({});
      expect(await prices(start + 3)).toMatchObject([{ price: { finalMinor: 2000 } }]);
    });

    it.each(["full", "hot"] as const)(
      "preserves pending attempts and backoff after a newer %s page",
      async (sweep) => {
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

    it("keeps a validated sale in a mixed check and does not confirm a newly ambiguous amount", async () => {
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
      expect(await signal()).toMatchObject({ read_at: start + 2, attempts: 1 });
    });

    it("leaves ambiguous cards and discounts to the existing detail budget", async () => {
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
