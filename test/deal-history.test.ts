import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { priceRows } from "../src/exports/data";
import { listDeals } from "../src/offers/deals";
import { HOUR_MS } from "../src/prices/engine";
import { migrate } from "./helpers";

const first = Date.parse("2026-12-01T12:00:00Z");
const second = first + HOUR_MS;

async function capture(at: number) {
  const url = new URL("https://fixture.test/v1/deals?store=steam&region=us&currency=USD&limit=2");
  const pages = [];
  for (;;) {
    const { body } = await listDeals(env, url, at);
    pages.push(body.items.map((item) => item.productId));
    if (!body.next) break;
    expect(pages.length).toBeLessThan(2);
    url.searchParams.set("cursor", body.next);
  }

  const drops = [];
  for await (const row of priceRows(env.DB, at, { d1_rows_read: 0 })) {
    drops.push([row.store_product_id, row.previous_minor, row.final_minor]);
  }
  return { at, pages, drops };
}

it("keeps the dated deal pages and price drops separate when older observations arrive late", async () => {
  await migrate();
  const db = env.DB;
  const previous = (id: string) =>
    db
      .prepare(`
    INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency,
      initial_minor, final_minor, discount_percent, state_key, source_route, fetch_step, api_sellable, source_ref)
    VALUES ('steam', ?, 'us', ?, 'priced', 'USD', 2000, 2000, 0, 'full', 'store_api', 'direct', 1, 'fixture')
  `)
      .bind(id, first - HOUR_MS);
  const sale = (id: string, discount: number, end: number | null = null) => [
    db
      .prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source)
      VALUES (?1, ?1, ?1, ?1, 'steam')`)
      .bind(id),
    db
      .prepare(`INSERT INTO game_external_ids (provider, external_id, game_id)
      VALUES ('steam', ?1, ?1)`)
      .bind(id),
    db
      .prepare(`INSERT INTO price_current (store, product_id, region, changed_at, first_seen_at,
      status, currency, initial_minor, final_minor, discount_percent, sale_ends_at, state_key,
      source_route, fetch_step, api_sellable, source_ref)
      VALUES ('steam', ?1, 'us', ?2, ?3, 'priced', 'USD', 2000, ?4, ?5, ?6, 'sale',
        'store_api', 'direct', 1, 'fixture')`)
      .bind(id, first - 1, first - HOUR_MS, 2000 - 20 * discount, discount, end),
  ];

  await db.batch([
    previous("200"),
    ...sale("200", 50),
    previous("100"),
    ...sale("100", 50, second),
    ...sale("300", 75),
  ]);
  const earlier = await capture(first);

  // Both the missing prior price and a higher discount predate the first cutoff.
  // Neither was in the export available then.
  await db.batch([previous("300"), previous("400"), ...sale("400", 90)]);
  const latest = await capture(second);

  // The tie crosses the page boundary. An advertised discount alone proves no drop.
  expect(earlier).toEqual({
    at: first,
    pages: [["300", "100"], ["200"]],
    drops: [
      ["100", 2000, 1000],
      ["200", 2000, 1000],
    ],
  });
  // 100 expires exactly at the cutoff but its observed drop remains in the seven-day file.
  expect(latest).toEqual({
    at: second,
    pages: [["400", "300"], ["200"]],
    drops: [
      ["100", 2000, 1000],
      ["200", 2000, 1000],
      ["300", 2000, 500],
      ["400", 2000, 200],
    ],
  });
});
