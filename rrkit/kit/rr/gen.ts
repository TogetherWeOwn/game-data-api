import { G, keys, slug, type Row } from "./world";
export type M = { games?: string[]; pack?: [string, string]; amp?: boolean; unknown?: boolean };
export type Prod = { cat: string; rows: Row[]; ms: M[]; parent?: string; own?: boolean; id?: string };
let seed = 1; export const reseed = (n: number) => { seed = n; };
export const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
const pick = <T,>(a: readonly T[]) => a[Math.floor(rnd() * a.length)];
const same: Record<string, string[]> = { F1: ["F1", "F2"], F2: ["F1", "F2"], O1: ["O1", "O2"], O2: ["O1", "O2"], GW: ["GW", "GWO"], GWO: ["GW", "GWO"] };
const single = keys.filter((k) => !["NK", "KM", "PK", "VB"].includes(k));
const plusable = ["HD", "HDR", "TW", "EC", "EC2", "SG", "AT", "BA"];
export function title(): [string, M] {
  const r = rnd();
  if (r < 0.62) {
    const k = pick(single), n = G[k][0], m = { games: same[k] ?? [k] };
    const f = pick([(x: string) => x, (x: string) => x, (x: string) => x + " (EU)", (x: string) => x + "™", (x: string) => x + " - Steam Key", (x: string) => x.toLowerCase(), (x: string) => x + " Deluxe Edition", (x: string) => x + ": Digital Deluxe Edition", (x: string) => x + " 豪華版", (x: string) => x.replace(": ", " - "), (x: string) => x.replace(" II", " 2")]);
    return [f(n), m];
  }
  if (r < 0.70) return [G[pick(plusable)][0], {}].length ? (() => { const k = pick(plusable); return [G[k][0] + pick([" + Season Pass Bundle", " + Soundtrack", " + Artbook Bundle"]), { games: [k] }] as [string, M]; })() : ["", {}];
  if (r < 0.90) { const a = pick(plusable); let b = pick(plusable); while (b === a) b = pick(plusable); const amp = rnd() < 0.3;
    return [G[a][0] + (amp ? pick([" & ", " and ", " / "]) : " + ") + G[b][0] + pick(["", " Pack", " Double Pack", " Bundle", " (Twin Pack)"]), { pack: [a, b], amp }]; }
  return [pick(["Fern Hollow", "Fern Hollow Deluxe Edition", "Moor Lantern", "Fern Hollow (EU)"]), { unknown: true }];
}
export const okTitle = (L: string, m: M): boolean => {
  const inPK = (k: string) => ["TW", "HD", "HDR"].includes(k);
  if (m.unknown) return true;
  if (m.pack) return L === "PK" && m.pack.every(inPK) && m.pack.includes("TW");
  return m.games!.includes(L) || (L === "PK" && m.games!.some(inPK));
};
export const okParent = (L: string, p: string, ms: M[]) => L === p || (same[p] ?? []).includes(L) || ({ HD: ["HDR", "PK"], HDR: ["PK"], TW: ["PK"], SG: ["SGW"] } as Record<string, string[]>)[p]?.includes(L) || false;
export function judge(p: Prod, L: string | undefined): "none" | "ok" | "wrong" | "wrong-amp" | "unnamed" {
  if (L === undefined) return "none";
  const bad = p.ms.filter((m) => !okTitle(L, m));
  // An edition may belong to the remaster that is the parent.
  const viaParent = p.parent === L && L === "HDR" && p.ms.every((m) => m.unknown || m.games?.includes("HD") || m.games?.includes("HDR"));
  if (bad.length > 0 && !viaParent && p.id === undefined) return bad.every((m) => m.amp) ? "wrong-amp" : "wrong";
  if (p.id !== undefined && p.ms.some((m) => m.pack && !okTitle(L, m) && m.pack.includes(L))) return p.ms.every((m) => !m.pack || m.amp) ? "wrong-amp" : "wrong";
  if (p.parent && !p.own && !okParent(L, p.parent, p.ms)) return "wrong";
  if (p.ms.every((m) => m.unknown)) return "unnamed";
  return "ok";
}
/** Everything named leads to one release. */
export const consistent = (p: Prod) => keys.some((L) => !p.ms.every((m) => m.unknown) && judge(p, L) === "ok");
let n = 100000;
export function products(cat: string, count: number, store: string): Prod[] {
  const out: Prod[] = [];
  while (out.length < count) {
    const t = Array.from({ length: cat === "triple" ? 3 : cat === "pair" ? 2 : 1 }, title);
    if (new Set(t.map(([x]) => x)).size < t.length) continue;
    const parent = cat === "parent" ? pick(["HD", "HDR", "TW", "EC", "EC2", "SG", "SGW", "PK", "BA", "LU", "AT"]) : undefined;
    const own = parent !== undefined && rnd() < 0.3, k = keys.find((x) => slug(G[x][0]) === slug(t[0][0]));
    const id = cat === "id" ? pick(plusable) : undefined;
    for (const order of t.length > 1 ? [t, [...t].reverse()] : [t]) {
      const pid = store === "fanatical" ? `game/p${++n}` : store === "gamesplanet" ? `${++n}-1` : String(++n);
      out.push({ cat, ms: order.map(([, m]) => m), parent, own: own && k !== undefined, id, rows: order.map(([x]) => ({ productId: pid, title: x,
        ...(parent && { parentSlug: slug(G[parent][0]), slug: own ? slug(x) : `opaque-${n}` }), ...(id && { igdbId: String(9000 + keys.indexOf(id)) }), ...(store === "gamersgate" && { exactTitle: true }) })) });
    }
  }
  return out;
}
