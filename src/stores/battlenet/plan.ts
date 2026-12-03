// Fetch plan for the public Battle.net shop (shop.battle.net), no sign-in.
//
// The shop is a Next.js app-router site with no public catalog JSON API; the
// catalog comes in the React Server Components (RSC) flight payload that the
// site itself loads on client navigation (`RSC: 1` request header,
// content-type text/x-component). The same flight data is inlined in the HTML
// as `self.__next_f.push([...])` chunks, so the parser accepts either form
// (Worker fetch with the header, or page-read HTML through the home line).
//
// See test/fixtures/battlenet/README.md for the measured route.

import type { FetchRequest } from "../types";

export interface BnetRegion {
  /** Region code used as NormalizedOffer.region. */
  code: "US" | "EU" | "KR" | "TW";
  host: string;
  locale: string;
  /** Currency the region served to anonymous readers from our IPs (measured
   * 2026-12-02). The parser always takes the currency from the payload. */
  expectedCurrency: string;
}

export const BNET_REGIONS: readonly BnetRegion[] = [
  { code: "US", host: "us.shop.battle.net", locale: "en-us", expectedCurrency: "USD" },
  { code: "EU", host: "eu.shop.battle.net", locale: "en-gb", expectedCurrency: "EUR" },
  { code: "KR", host: "kr.shop.battle.net", locale: "ko-kr", expectedCurrency: "KRW" },
  { code: "TW", host: "tw.shop.battle.net", locale: "zh-tw", expectedCurrency: "TWD" },
];

export function bnetRegion(code: string): BnetRegion {
  const r = BNET_REGIONS.find((x) => x.code === code);
  if (!r) throw new Error(`unknown Battle.net region ${code}`);
  return r;
}

// Requests are plain GETs with no headers or cookies: the collector reads them
// with Camoufox on the home line (page-read --tier home), which follows the
// anonymous SSO probe (oauth.battle.net, optLogin) back to the page like any
// browser and returns HTML with the flight data inlined (verified 2026-12-02:
// /family/diablo-iv → 5 offers). A header-only RSC fetch (`RSC: 1` plus the
// `autoLoginChecked-next=1` cookie) is lighter but needs a non-browser exit,
// which the route does not allow.

const SEP = "|";

export type BnetKey =
  | { page: "home"; region: string }
  | { page: "family"; region: string; family: string }
  | { page: "product"; region: string; family: string; slug: string };

export function encodeKey(k: BnetKey): string {
  const parts = ["battlenet", k.page, k.region];
  if (k.page === "family") parts.push(k.family);
  // Stable ids only: a renamed card keeps its check row.
  if (k.page === "product") parts.push(k.family, k.slug);
  return parts.join(SEP);
}

export function decodeKey(key: string): BnetKey {
  const [store, page, region, a, b] = key.split(SEP);
  if (store !== "battlenet" || !region) throw new Error(`not a Battle.net key: ${key}`);
  if (page === "home") return { page, region };
  if (page === "family" && a) return { page, region, family: a };
  if (page === "product" && a && b) return { page, region, family: a, slug: b };
  throw new Error(`bad Battle.net key: ${key}`);
}

function req(url: string, key: BnetKey): FetchRequest {
  return { url, method: "GET", expect: "html", key: encodeKey(key) };
}

/** Shop home: its navigation lists every game family. Parsing it yields the
 * family requests (see parse.ts), so a full refresh starts here. */
export function homeRequest(regionCode: string): FetchRequest {
  const r = bnetRegion(regionCode);
  return req(`https://${r.host}/${r.locale}`, { page: "home", region: r.code });
}

export function familyRequest(regionCode: string, family: string): FetchRequest {
  const r = bnetRegion(regionCode);
  return req(`https://${r.host}/${r.locale}/family/${encodeURIComponent(family)}`, {
    page: "family",
    region: r.code,
    family,
  });
}

/** Product page, read only for multi-product cards (packs, currency tiers,
 * subscriptions) or when a listing card changed. */
export function productRequest(regionCode: string, family: string, slug: string): FetchRequest {
  const r = bnetRegion(regionCode);
  return req(`https://${r.host}/${r.locale}/product/${encodeURIComponent(slug)}`, {
    page: "product",
    region: r.code,
    family,
    slug,
  });
}

/** Seed requests for a full refresh: one home page per region. Each home
 * parse expands into ~25 family pages (measured 2026-12-02). */
export function planFullRefresh(regions: readonly string[] = BNET_REGIONS.map((r) => r.code)): FetchRequest[] {
  return regions.map(homeRequest);
}

/** Direct family sweep when the family list is already known (skips home). */
export function planFamilies(regionCode: string, families: readonly string[]): FetchRequest[] {
  return families.map((f) => familyRequest(regionCode, f));
}
