import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { refreshListingEntry } from "../../src/prices/listing";
import { eaAdapter, eaDetailRequest } from "../../src/stores/ea";

// Reviewer's probe. Reference model: a read changes a product only if it is newer than the last read that priced or dropped it.
// A refused zero says nothing. No read here is an outage, so the store must never pause.
const US = { code: "us", currency: "USD" };
const t0 = Date.parse("2026-12-25T12:00:00Z");
const GAME = "need-for-speed/first-game";
const BAD = `${GAME}:bad`;
const p = (base: string, sale: string, d: number) => ({ displayTotal: base, displayTotalWithDiscount: sale, discountPercentage: d, currency: "USD" });
const KINDS = { sale: p("$19.99", "$4.99", 75), full: p("$19.99", "$19.99", 0), refused: p("$19.99", "$0.00", 0), drop: undefined } as const;
type Kind = keyof typeof KINDS;
const names = Object.keys(KINDS) as Kind[];
const page = (kind: Kind) => JSON.stringify({ slug: "first-game", name: GAME, platformDetails: [{ slug: "EA-APP", editions: [
  { slug: "good", price: KINDS.sale }, ...(kind === "drop" ? [] : [{ slug: "bad", price: KINDS[kind] }])] }] });
const read = (kind: Kind, at: number) => refreshListingEntry(env, eaAdapter,
  { store: "ea", region: "us", entry: eaDetailRequest(GAME, US), sweepAt: t0, kind: "price.detail" }, async () => new Response(page(kind)), () => at);
function* perms(a: number[]): Generator<number[]> { if (a.length < 2) yield a; else for (const x of a) for (const r of perms(a.filter((y) => y !== x))) yield [x, ...r]; }

export function run(n: number, part: number, parts: number, take: number) {
  beforeAll(() => applyD1Migrations(env.DB, env.TEST_MIGRATIONS));
  it(`n=${n} part ${part}/${parts}`, { timeout: 600_000 }, async () => {
    const wrong: string[] = []; let cases = 0, index = 0;
    for (let code = 0; code < names.length ** n; code++) {
      const kinds = Array.from({ length: n }, (_, i) => names[Math.floor(code / names.length ** i) % names.length]);
      for (const order of perms([...kinds.keys()])) {
        index++;
        if ((index * 7919) % 1000 >= take * 1000 || index % parts !== part) continue;
        cases++;
        await env.DB.batch(["price_current", "game_price_snapshot", "price_check", "store_health", "listing_dispatch", "price_refresh_day"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
        let mark = -1, want: number | null = null;
        for (const i of order) {
          await read(kinds[i], t0 + i * 60_000);
          if (kinds[i] !== "refused" && i > mark) { mark = i; if (kinds[i] !== "drop") want = kinds[i] === "sale" ? 499 : 1999; }
        }
        const got = await env.DB.prepare("SELECT final_minor FROM price_current WHERE product_id = ?").bind(BAD).first<number>("final_minor");
        const paused = await env.DB.prepare("SELECT state FROM store_health WHERE store='ea' AND state <> 'ok'").first();
        if (got !== want || paused) wrong.push(`${kinds} order ${order}: got ${got} want ${want}${paused ? " PAUSED" : ""}`);
      }
    }
    console.log(`RR| n=${n} part ${part} cases ${cases} wrong ${wrong.length} ${wrong.slice(0, 4).join(" ; ")}`);
    expect(cases).toBeGreaterThan(50);
    expect(wrong).toEqual([]);
  });
}
