import { beforeAll, beforeEach, it } from "vitest";
import { importIgdbGames, importStoreGames } from "../../src/catalog/repository";
import { migrate } from "../helpers";
import { clear, db, match, out, page, PC, review } from "./world";
// Normal imports only. Names marked steam come from Steam and IGDB, the others from IGDB alone.
const C: [string, boolean][] = [["Dune Fall", false], ["Veilbound", false], ["Veilbound: Warden Edition", false], ["Cinder Vale", true], ["Cinder Vale Remastered", true], ["Harrow Deep", true],
  ["Tom & Wren", false], ["Écluse Nord", false], ["Iron Quay IV", false], ["Moss Harbor: Tides of Ash", false], ["Briar's Saga", false], ["Kelm", false], ["Kelm", false], ["Dune Fall + Veilbound", false], ["Stone 7", false], ["The Low Road", false], ["Rue Écluse", false], ["Écluse", false]];
const nameOf = new Map<string, string>();
beforeAll(async () => { await migrate();
  const S = C.map(([n, s], i) => [n, s, i] as const).filter(([, s]) => s);
  out("import", importStoreGames.length, importStoreGames.toString().slice(0, 160).replace(/\s+/g, " "));
  await importStoreGames(db, "steam" as never, S.map(([name, , i]) => ({ external_id: String(600000 + i), name, metadata: { first_release_date: null, genres: [], platforms: [PC] } })) as never);
  await importIgdbGames(db, C.map(([name, s], i) => ({ external_id: String(8000 + i), name, external_ids: s ? [{ provider: "steam", external_id: String(600000 + i) }] : [], metadata: { first_release_date: null, genres: [], platforms: [PC] } })) as never);
  const { results } = await db.prepare("SELECT g.id, g.display_name n, g.slug s, group_concat(x.slug) a FROM games g LEFT JOIN game_slugs x ON x.game_id=g.id GROUP BY g.id").all<any>();
  for (const r of results) nameOf.set(r.id, r.n);
  for (const r of results) out("cat", r.n, r.a ?? "no alias"); });
beforeEach(clear);
const back = (g: string | null) => (g ? nameOf.get(g)! : "-");
async function run(name: string, slug: string, parent_slug?: string) {
  const rows = page([{ name, slug, parent_slug }]); const r: string[] = [];
  const look = async () => { const l = await db.prepare("SELECT game_id g FROM game_external_ids WHERE provider='fanatical'").first<string>("g"); const q = await db.prepare("SELECT count(*) c FROM catalog_map_review").first<number>("c"); r.push(back(l) + (q ? "(review)" : "")); };
  for (let i = 0; i < 2; i++) { await match("fanatical", rows); await look(); await review(); await look(); }
  await clear(); return new Set(r).size === 1 ? r[0] : r.join(" > ");
}
const titles = ["Dune Fall", "Dune Fall (EU)", "Dune Fall 豪華版", "Dune Fall Deluxe Edition", "DUNE FALL™", "Dune Fall - Steam Key"];
it("page", async () => { for (const round of [1, 2]) for (const t of titles) for (const s of ["opaque-product", "dune-fall", "dune-fall-eu", "dune-fall-deluxe-edition", "veilbound", "veilbound-eu", "veilbound-warden-edition", "cinder-vale", "cinder-vale-remastered", "dune-fall-veilbound", "not-in-catalogue"]) out("page", round, t, s, "", await run(t, s)); }, 110_000);
it("page genuine", async () => { for (const [t, s, p] of [["Cinder Vale Remastered", "cinder-vale"], ["Cinder Vale (EU)", "cinder-vale-remastered"], ["Cinder Vale", "cinder-vale-remastered"], ["Cinder Vale Remastered (EU)", "cinder-vale", "cinder-vale"], ["Veilbound: Warden Edition (EU)", "veilbound"], ["Veilbound: Warden Edition (EU)", "veilbound-warden-edition", "veilbound"], ["Veilbound (EU)", "veilbound-warden-edition"], ["Cinder Vale (EU)", "cinder-vale"], ["Cinder Vale Deluxe Edition", "cinder-vale-deluxe-edition", "cinder-vale"], ["Dune Fall (EU)", "veilbound", "dune-fall"], ["Dune Fall (EU)", "veilbound", "veilbound"], ["Dune Fall (EU)", "dune-fall", "veilbound"], ["Dune Fall (EU)", "cinder-vale", "dune-fall"], ["Dune Fall", "veilbound", "dune-fall"], ["Dune Fall + Veilbound", "veilbound"], ["Dune Fall + Veilbound", "dune-fall-veilbound"], ["Kelm", "opaque"], ["Kelm", "dune-fall"], ["Kelm (EU)", "dune-fall"]] as [string, string, string?][]) out("page", 0, t, s, p ?? "", await run(t, s, p)); }, 110_000);
it("parent spellings", async () => { for (const p of ["veilbound", "veilbound-warden-edition", "tom-and-wren", "tom-wren", "ecluse-nord", "iron-quay-iv", "iron-quay-4", "moss-harbor", "moss-harbor-tides-of-ash", "briars-saga", "briar-s-saga", "kelm", "stone-7", "the-low-road", "low-road", "veilbound-deluxe-edition", "veilbound-standard-edition", "veilbound-eu", "dune-fall-veilbound", "cinder-vale", "nobody-knows", "rue-ecluse", "ecluse"]) for (const t of ["Dune Fall (EU)", "Dune Fall"]) out("spell", 0, t, "opaque-product", p, await run(t, "opaque-product", p)); }, 110_000);
it("alias control", async () => { for (const [p, n] of [["ecluse-nord", "Écluse Nord"], ["tom-and-wren", "Tom & Wren"], ["iron-quay-4", "Iron Quay IV"]] as const) { const g = [...nameOf].find(([, v]) => v === n)![0];
  for (const st of ["no alias", "alias", "alias removed"]) { if (st === "alias") await db.prepare("INSERT INTO game_slugs(slug,game_id) VALUES(?,?)").bind(p, g).run(); if (st === "alias removed") await db.prepare("DELETE FROM game_slugs WHERE slug=?").bind(p).run();
    out("alias", st, "Dune Fall (EU)", "opaque-product", p, await run("Dune Fall (EU)", "opaque-product", p)); } } }, 110_000);
it("own page under a name-only unrelated parent", async () => { for (const [t, sl] of [["Tom & Wren", "tom-and-wren"], ["Tom & Wren (EU)", "tom-and-wren"], ["Tom & Wren", "tom-wren"], ["Dune Fall", "dune-fall"], ["Dune Fall (EU)", "dune-fall-eu"], ["Écluse Nord", "ecluse-nord"], ["Iron Quay IV", "iron-quay-4"]]) out("own", 0, t, sl, "veilbound", await run(t, sl, "veilbound")); }, 110_000);
it("legit under a name-only parent", async () => { for (const [t, p] of [["Veilbound", "veilbound"], ["Veilbound (EU)", "veilbound"], ["Veilbound Deluxe Edition", "veilbound"], ["Veilbound: Warden Edition", "veilbound"], ["Veilbound: Warden Edition (EU)", "veilbound"], ["Veilbound", "veilbound-warden-edition"], ["Dune Fall + Veilbound", "veilbound"], ["Dune Fall + Veilbound", "dune-fall"], ["Iron Quay 4", "iron-quay-iv"], ["Iron Quay 4 (EU)", "iron-quay-iv"], ["Moss Harbor: Tides of Ash (EU)", "moss-harbor-tides-of-ash"], ["Briar's Saga (EU)", "briars-saga"], ["Écluse Nord (EU)", "ecluse-nord"], ["Tom & Wren (EU)", "tom-wren"], ["Kelm", "kelm"], ["Kelm (EU)", "kelm"], ["Stone 7 (EU)", "stone-7"]]) out("legit", 0, t, "opaque-product", p, await run(t, "opaque-product", p)); }, 110_000);
