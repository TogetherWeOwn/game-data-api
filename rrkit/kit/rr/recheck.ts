import { beforeAll, beforeEach, it } from "vitest";
import { clear, links, match, out, review, reviews, setup } from "./world";
import { consistent, judge, products, reseed } from "./gen";
/** full: every game has a name slug. mixed: about half. none: only generated slugs. */
export function recheck(mode: "full" | "mixed" | "none") {
  beforeAll(() => setup(mode === "none", mode === "mixed")); beforeEach(clear);
  for (const strip of [false, true]) it(`${mode} ${strip ? "no parent" : "parent"}`, async () => {
    const cat = "parent", store = "fanatical";
    reseed(388 + cat.length * 7 + store.length);
    const ps = products(cat, 4000, store);
    // The control is the same product without its parent.
    if (strip) for (const p of ps) { p.parent = undefined; for (const r of p.rows) delete r.parentSlug; }
    const rows = ps.flatMap((p) => p.rows), L: Map<string, string>[] = [], Q: Map<string, string>[] = [];
    const look = async () => { L.push(await links(store)); Q.push(await reviews(store)); };
    await match(store, rows); await look(); await review("eager"); await look(); await match(store, rows); await look(); await review("first"); await look(); await match(store, rows); await look();
    const res = ps.map((p, i) => { const id = p.rows[0].productId;
      return [i, p.rows[0].title, p.parent ?? "", p.own ? 1 : 0, p.rows[0].slug, L.map((l) => l.get(id) ?? "-"), L.map((l) => judge(p, l.get(id))), Q.map((q) => q.get(id) ?? ""), consistent(p) ? 1 : 0]; });
    for (let i = 0; i < res.length; i += 100) out("r90", mode, strip ? "noparent" : "parent", JSON.stringify(res.slice(i, i + 100)));
  }, 170_000);
}
