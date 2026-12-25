import { env } from "cloudflare:workers";
import { migrate } from "../helpers";
import { importIgdbGames } from "../../src/catalog/repository";
import { linkStoreProducts, storeProductsFromOffers } from "../../src/catalog/storelinks";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { runMapDecisions } from "../../src/catalog/mapdecide";
import { parseHits } from "../../src/stores/fanatical/parse";
export const db = env.DB;
export const PC = "PC (Microsoft Windows)";
export const G: Record<string, [string, string[], number?]> = {
  HD: ["Harrow Deep", [PC], 2004], HDR: ["Harrow Deep Remastered", [PC], 2019],
  TW: ["Tidewright", [PC], 2012], EC: ["Ember Courier", [PC], 2010], EC2: ["Ember Courier II", [PC], 2015],
  SG: ["Saltglass", [PC], 2016], SGW: ["Saltglass: Warden Edition", [PC], 2018],
  PK: ["Tidewright + Harrow Deep", [PC], 2014],
  F1: ["Ferrous", [PC], 2001], F2: ["Ferrous", [PC], 2019],
  O1: ["Orchid", [PC], 2011], O2: ["Orchid", ["PlayStation 2"], 2003],
  NK: ["Nimbus Kart", ["Wii"], 2008], KM: ["Kelpie", ["Mac"], 2013],
  LU: ["Lumen", [PC], 2009], LUP: ["Lumen+", [PC], 2017], RR: ["Rook + Raven", [PC], 2018],
  HLC: ["Harrow Deep: Lost Coast", [PC], 2005], VB: ["Vesper Bundle", [PC], 2020],
  GW: ["Glasswing", [PC], 2010], GWO: ["Glasswing Classic", [PC], 2010],
  AT: ["Absolute Tactics: Daughters of Mercy", [PC], 2022], BA: ["8-Bit Armies", [PC], 2016], FL: ["007 First Light", [PC], 2026], EV: ["1348 Ex Voto", [PC], 2026],
};
export const keys = Object.keys(G);
export const steamOf = (k: string) => String(700000 + keys.indexOf(k));
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export const idKey = new Map<string, string>();
export const keyId = new Map<string, string>();
export async function setup(noSlug = false, mixed = false) {
  await migrate();
  await importIgdbGames(db, keys.map((k, i) => ({ external_id: String(9000 + i), name: G[k][0],
    external_ids: G[k][1].includes(PC) && i % 2 === 0 ? [{ provider: "steam", external_id: steamOf(k) }] : [],
    metadata: { first_release_date: Date.UTC(G[k][2]!, 4) / 1000, genres: [], platforms: G[k][1] } })) as never);
  const { results } = await db.prepare("SELECT external_id e, game_id g FROM game_external_ids WHERE provider='igdb'").all<{ e: string; g: string }>();
  for (const r of results) { const k = keys[Number(r.e) - 9000]; if (k) { idKey.set(r.g, k); keyId.set(k, r.g); } }
  // Glasswing Classic was merged into Glasswing, its slug stays.
  await db.prepare("UPDATE games SET merged_into=? WHERE id=?").bind(keyId.get("GW"), keyId.get("GWO")).run();
  // Name slugs as Steam entries have them. A second game of the same name gets a suffix.
  if (!noSlug) { const used = new Set<string>(); for (const k of keys) { let s = slug(G[k][0]); if (used.has(s)) s += "-2"; used.add(s); if (mixed && keys.indexOf(k) % 2) continue;
    await db.batch([db.prepare("INSERT INTO game_slugs(slug,game_id) VALUES(?,?)").bind(s, keyId.get(k)), db.prepare("UPDATE games SET slug=? WHERE id=?").bind(s, keyId.get(k))]); } }
}
export const STORE = ["fanatical", "humble", "macgamestore"];
let clock = 1_000_000;
export const tick = () => (clock += 1000);
export type Row = { productId: string; title?: string; slug?: string; parentSlug?: string; edition?: string; steamAppId?: string; igdbId?: string; exactTitle?: boolean; noPcOffer?: true };
export async function match(store: string, rows: Row[], at = tick()) {
  if (STORE.includes(store)) await linkStoreProducts(db, store as never, rows, at);
  else await linkResellerProducts(db, store as never, rows as never, at);
}
/** eager: always sure of the option named like the title, else of the first one. */
export async function review(pick: "eager" | "first" = "eager", at = tick(), during?: () => Promise<void>) {
  for (;;) {
    const AI = { run: async (_: string, p: any) => {
      await during?.();
      const t = JSON.parse(/JSON string (".*?[^\\]")\. Several/.exec(p.state)![1]);
      const c = Object.entries(p.questions.game.criteria as Record<string, string>);
      const k = (pick === "eager" && c.find(([, v]) => v.startsWith(t + " ("))?.[0]) || c[0][0];
      return { answers: { game: { choice: k, probabilities: { [k]: 0.99 } } } };
    } };
    const r = await runMapDecisions({ ...(env as any), AI }, at);
    if (!r.decided) return;
  }
}
export async function links(store: string) {
  const { results } = await db.prepare("SELECT external_id e, game_id g FROM game_external_ids WHERE provider=?").bind(store).all<{ e: string; g: string }>();
  return new Map(results.map((r) => [r.e, idKey.get(r.g) ?? "?"]));
}
export async function reviews(store: string) {
  const { results } = await db.prepare("SELECT external_id e, title t, candidates c, decision d, game_id g FROM catalog_map_review WHERE provider=?").bind(store).all<any>();
  return new Map(results.map((r) => [r.e, `${r.t}[${JSON.parse(r.c).map((x: string) => idKey.get(x)).sort()}]${r.d ?? "?"}${r.g ? ":" + idKey.get(r.g) : ""}`]));
}
export async function clear() {
  const p = "provider NOT IN ('igdb','steam','gog','epic')";
  await db.batch([db.prepare(`DELETE FROM catalog_map_review WHERE ${p}`), db.prepare(`DELETE FROM reseller_link_judged WHERE ${p}`), db.prepare(`DELETE FROM game_external_ids WHERE ${p}`)]);
}
/** Through Fanatical's own parser. */
export const page = (hits: { name: string; slug: string; parent_slug?: string }[]) =>
  storeProductsFromOffers(parseHits(hits.map((h) => ({ type: "game", price: { USD: 10 }, fullPrice: { USD: 20 }, ...h })), { code: "us", currency: "USD" }).offers) as Row[];
const orig = console.log; console.log = (...a) => { if (a[0]?.event === undefined) orig(...a); };
export const out = (...a: unknown[]) => orig("RR|" + a.join("|"));
