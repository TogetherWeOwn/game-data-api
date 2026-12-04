import { zapagamesAdapter } from "../stores/zapagames/adapter";
import { rockstarAdapter } from "../stores/rockstar/adapter";
import { playsumAdapter } from "../stores/playsum/adapter";
import { fireFlowerAdapter } from "../stores/fireflower/adapter";
import { allyouplayAdapter } from "../stores/allyouplay/adapter";
import { eshopAdapter } from "../stores/eshop/adapter";
import { bnetAdapter } from "../stores/battlenet/adapter";
import { discoverAdapter } from "../stores/discover/adapter";
import { fanaticalAdapter } from "../stores/fanatical/adapter";
import { dreamgameAdapter } from "../stores/dreamgame/adapter";
import { gamebilletAdapter } from "../stores/gamebillet/adapter";
import { gamersgateAdapter } from "../stores/gamersgate/adapter";
import { gamesplanetAdapter } from "../stores/gamesplanet/adapter";
import { epicAdapter } from "../stores/epic/adapter";
import { fortunaAdapter } from "../stores/fortuna/adapter";
import { eaAdapter } from "../stores/ea";
import { gamesporiumAdapter } from "../stores/gamesporium/adapter";
import { gmgAdapter } from "../stores/gmg/adapter";
import { gogAdapter } from "../stores/gog/adapter";
import { humbleAdapter } from "../stores/humble/adapter";
import { indieGalaAdapter } from "../stores/indiegala/adapter";
import { joyBuggyAdapter } from "../stores/joybuggy/adapter";
import { planetPlayAdapter } from "../stores/planetplay/adapter";
import { nuuvemAdapter } from "../stores/nuuvem/adapter";
import { macGameStoreAdapter } from "../stores/macgamestore/adapter";
import { neweggAdapter } from "../stores/newegg/adapter";
import { muveAdapter } from "../stores/muve/adapter";
import { psnAdapter } from "../stores/psn/adapter";
import { twoGameAdapter } from "../stores/twogame/adapter";
import { ubisoftAdapter } from "../stores/ubisoft";
import { wingamestoreAdapter } from "../stores/wingamestore/adapter";
import { xboxAdapter } from "../stores/xbox/adapter";
import { zoomAdapter } from "../stores/zoom/adapter";
import { steamAdapter } from "./steam";
import type { MemberPrice, Offer, StoreAdapter } from "./types";

export const ADAPTERS: Readonly<Record<string, StoreAdapter>> = {
  steam: steamAdapter,
  gog: gogAdapter,
  "2game": twoGameAdapter,
  gmg: gmgAdapter,
  fanatical: fanaticalAdapter,
  epic: epicAdapter,
  ubisoft: ubisoftAdapter,
  ea: eaAdapter,
  xbox: xboxAdapter,
  eshop: eshopAdapter,
  battlenet: bnetAdapter,
  psn: psnAdapter,
  humble: humbleAdapter,
  allyouplay: allyouplayAdapter,
  dreamgame: dreamgameAdapter,
  gamesplanet: gamesplanetAdapter,
  indiegala: indieGalaAdapter,
  joybuggy: joyBuggyAdapter,
  planetplay: planetPlayAdapter,
  nuuvem: nuuvemAdapter,
  macgamestore: macGameStoreAdapter,
  newegg: neweggAdapter,
  wingamestore: wingamestoreAdapter,
  gamersgate: gamersgateAdapter,
  gamebillet: gamebilletAdapter,
  fortuna: fortunaAdapter,
  discover: discoverAdapter,
  muve: muveAdapter,
  gamesporium: gamesporiumAdapter,
  fireflower: fireFlowerAdapter,
  playsum: playsumAdapter,
  rockstar: rockstarAdapter,
  zapagames: zapagamesAdapter,
  zoom: zoomAdapter,
};

export function bucketCheckKey(bucket: number): string {
  return `bucket:${bucket}`;
}

export function adapterFor(store: string): StoreAdapter | null {
  return Object.hasOwn(ADAPTERS, store) ? ADAPTERS[store] : null;
}

/**
 * Products are spread over a fixed number of refresh buckets by a hash of their id, so a
 * product's bucket never depends on list order or list size. With the top 10,000 Steam apps a
 * bucket holds about 78 products, which fits one 100-id store request.
 */
export const BUCKETS = 128;

/** Every bucket is refreshed once per cycle; the hourly scheduler takes 1/CYCLE_HOURS of them. */
export const CYCLE_HOURS = 6;

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** A price not confirmed for this long is served as stale, without an amount. */
export const STALE_AFTER_MS = 72 * HOUR_MS;

/** How many products each store tracks (ranked by the store's own listing). */
export const TRACKED_PRODUCTS = 10_000;

export function bucketOf(productId: string): number {
  // FNV-1a, 32-bit.
  let hash = 0x811c9dc5;
  for (let index = 0; index < productId.length; index += 1) {
    hash ^= productId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % BUCKETS;
}

/** Canonical text of everything that makes a price different. Equal keys mean no change. */
export function stateKey(offer: Offer): string {
  if (offer.status !== "priced") {
    return offer.status;
  }
  return [
    "priced",
    offer.currency,
    offer.initialMinor,
    offer.finalMinor,
    offer.discountPercent,
    offer.saleEndsAt ?? "",
  ].join("|") + memberKey(offer.member);
}

/** Empty without a member price, so keys from stores that have none never change. */
function memberKey(member: MemberPrice | null | undefined): string {
  return member ? `|member:${member.program}:${member.priceMinor}:${member.endsAt ?? ""}` : "";
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function utcDay(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

export function manifestKey(store: string): string {
  return `manifests/${store}/top.json`;
}

export interface ProductManifest {
  store: string;
  generatedAt: number;
  /** When the first list for this store was built; carried forward by every rebuild. */
  firstGeneratedAt: number;
  /** Product ids, hottest first. */
  productIds: string[];
  sources: { listing: string; pages: number; added: number }[];
}
