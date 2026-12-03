import { majorToMinor } from "../../prices/money";
import type { Offer, OfferMeta, ParseResult, PlanEntry, Region } from "../../prices/types";
import { GMG_PRODUCT_ID, gmgRegion, gmgSliceEntry, gmgSliceOfKey } from "./plan";

/*
 * Field meanings, checked against rendered product pages 2026-12-03:
 *   Rrp = the was-price (page `OldPrice`), Drp = the public price (page `Price`),
 *   Mrp = the XP-member price (page `MrpPrice`; not public, ignored).
 * The index is rebuilt about once a day, so a sale that started or ended since then shows its
 * old price here; the product page (read over the home line when an entry changes) is current.
 */

type Json = Record<string, unknown>;

function object(value: unknown): Json | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null;
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** `/games/<slug>/` → `<slug>`. */
export function gmgSlugOfPath(path: unknown): string | null {
  const match = typeof path === "string" ? /^\/games\/([^/]+)\/$/.exec(path) : null;
  return match !== null && GMG_PRODUCT_ID.test(match[1]) ? match[1] : null;
}

function discountPercent(initialMinor: number, finalMinor: number): number {
  return initialMinor === 0 ? 0 : Math.round(((initialMinor - finalMinor) * 100) / initialMinor);
}

function metaOf(hit: Json): OfferMeta {
  const meta: OfferMeta = { kind: hit.IsDlc === true ? "dlc" : "game" };
  if (typeof hit.DisplayName === "string" && hit.DisplayName.trim() !== "") meta.title = hit.DisplayName.trim();
  if (typeof hit.SteamAppId === "string" && /^[1-9][0-9]{0,9}$/.test(hit.SteamAppId)) meta.steamAppId = hit.SteamAppId;
  return meta;
}

function offerOfHit(hit: Json, region: Region, index: string): Offer | { productId: string; reason: string } {
  const productId = gmgSlugOfPath(hit.Url);
  if (productId === null) {
    return { productId: String(hit.GameVariantId ?? "?"), reason: `unusable url ${JSON.stringify(hit.Url)}` };
  }
  const meta = metaOf(hit);
  const entry = object(object(hit.Regions)?.[index]);
  if (entry === null || entry.IsExcludeFromCurrentCountry === true || entry.ReleaseDateStatus === "OutOfStock") {
    return { productId, status: "unavailable", meta };
  }
  if (entry.CurrencyCode !== region.currency) {
    return { productId, reason: `currency ${JSON.stringify(entry.CurrencyCode)}` };
  }
  if (entry.IsComingSoon === true || entry.IsHideDrp === true || hit.IsFreeToPlay === true) {
    return { productId, status: "no_price", meta };
  }
  const initialMinor = typeof entry.Rrp === "number" ? majorToMinor(entry.Rrp, region.currency) : null;
  const finalMinor = typeof entry.Drp === "number" ? majorToMinor(entry.Drp, region.currency) : null;
  if (initialMinor === null || finalMinor === null) {
    return { productId, reason: `unreadable price ${JSON.stringify(entry.Rrp)}/${JSON.stringify(entry.Drp)}` };
  }
  if (finalMinor > initialMinor) {
    return { productId, reason: `price ${finalMinor} above was-price ${initialMinor}` };
  }
  if (initialMinor === 0) {
    return { productId, status: "no_price", meta };
  }
  return {
    productId,
    status: "priced",
    currency: region.currency,
    initialMinor,
    finalMinor,
    discountPercent: discountPercent(initialMinor, finalMinor),
    // The index does not say when a sale ends; the product page does.
    saleEndsAt: initialMinor > finalMinor ? undefined : null,
    meta,
  };
}

/** Splits an over-cap slice in two; a one-id slice cannot split. */
function halves(region: Region, from: number, until: number): PlanEntry[] | null {
  if (until - from < 2) {
    return null;
  }
  const middle = from + Math.floor((until - from) / 2);
  return [gmgSliceEntry(region, from, middle), gmgSliceEntry(region, middle, until)];
}

/**
 * One GameVariantId slice of a region's index. A slice over Algolia's 1,000-hit cap returns no
 * offers (the page is incomplete) and hands its two halves to the same sweep as `next`.
 */
export function parseGmgSlice(body: string, region: Region, entry: PlanEntry): ParseResult & { total?: number; next?: PlanEntry[] } {
  const { index } = gmgRegion(region);
  const slice = gmgSliceOfKey(entry.key);
  const page = object(parseJson(body));
  if (slice === null || page === null || !Array.isArray(page.hits) || !Number.isSafeInteger(page.nbHits)) {
    return { offers: [], rejected: [{ productId: entry.key, reason: "not an index slice" }] };
  }
  const total = page.nbHits as number;
  // Algolia may estimate counts; only an exhaustive count equal to the hits returned is complete.
  // Both flags where present must say exhaustive, and at least one must be present.
  const flags = [page.exhaustiveNbHits, object(page.exhaustive)?.nbHits].filter((flag) => flag !== undefined);
  const exhaustive = flags.length > 0 && flags.every((flag) => flag === true);
  if (total < 0 || total < page.hits.length) {
    return { offers: [], rejected: [{ productId: entry.key, reason: `inconsistent count ${total} for ${page.hits.length} hits` }] };
  }
  if (!exhaustive || total > page.hits.length) {
    const next = halves(region, slice.from, slice.until);
    return next === null
      ? { offers: [], rejected: [{ productId: entry.key, reason: `${total} hits in one id` }] }
      : { offers: [], rejected: [], next };
  }
  const result: ParseResult & { total?: number } = { offers: [], rejected: [], total };
  const seen = new Set<string>();
  for (const raw of page.hits) {
    const hit = object(raw);
    if (hit === null) {
      result.rejected.push({ productId: entry.key, reason: "hit is not an object" });
      continue;
    }
    const id = hit.GameVariantId;
    if (!Number.isSafeInteger(id) || (id as number) < slice.from || (id as number) >= slice.until) {
      result.rejected.push({ productId: entry.key, reason: `GameVariantId ${JSON.stringify(id)} outside the slice` });
      continue;
    }
    const offer = offerOfHit(hit, region, index);
    if ("reason" in offer) {
      result.rejected.push(offer);
    } else if (seen.has(offer.productId)) {
      result.rejected.push({ productId: offer.productId, reason: "listed twice" });
    } else {
      seen.add(offer.productId);
      result.offers.push(offer);
    }
  }
  return result;
}

/** The balanced `{…}` starting at `start` (string contents skipped), or null. */
function balancedObject(html: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  for (let index = start; index < html.length; index += 1) {
    const char = html[index];
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return html.slice(start, index + 1);
    }
  }
  return null;
}

/**
 * Script text with comments and the contents of strings and template literals blanked to spaces,
 * so only code remains and every offset still matches the original.
 */
function codeMask(code: string): string {
  const out = code.split("");
  let index = 0;
  const blank = (from: number, to: number) => {
    for (let at = from; at < to; at += 1) if (out[at] !== "\n") out[at] = " ";
  };
  while (index < code.length) {
    const char = code[index];
    if (char === "/" && code[index + 1] === "/") {
      const end = code.indexOf("\n", index);
      const stop = end === -1 ? code.length : end;
      blank(index, stop);
      index = stop;
    } else if (char === "/" && code[index + 1] === "*") {
      const end = code.indexOf("*/", index + 2);
      const stop = end === -1 ? code.length : end + 2;
      blank(index, stop);
      index = stop;
    } else if (char === '"' || char === "'" || char === "`") {
      let at = index + 1;
      while (at < code.length && code[at] !== char) at += code[at] === "\\" ? 2 : 1;
      const stop = Math.min(at + 1, code.length);
      blank(index, stop);
      index = stop;
    } else {
      index += 1;
    }
  }
  return out.join("");
}

/**
 * The product data a GMG page assigns in executable script (`var games = {…};`): the first
 * assignment in a JavaScript <script>, as code (not in a comment, string or template literal), whose object parses and has the
 * expected shape.
 */
export function gmgProductPageData(html: string): Json | null {
  for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(script[1])?.[1].toLowerCase();
    if (type !== undefined && type !== "text/javascript" && type !== "application/javascript" && type !== "module") continue;
    // The declaration must be code; its object is then read from the original text.
    for (const marker of codeMask(script[2]).matchAll(/\bvar\s+games\s*=\s*(?=\{)/g)) {
      const text = balancedObject(script[2], marker.index + marker[0].length);
      const data = text === null ? null : object(parseJson(text));
      if (data !== null && typeof data.Currency === "string" && Array.isArray(data.platforms)) {
        return data;
      }
    }
  }
  return null;
}

function editionsOf(data: Json): Json[] {
  const editions: Json[] = [];
  for (const platform of Array.isArray(data.platforms) ? data.platforms : []) {
    for (const drm of Array.isArray(object(platform)?.Drms) ? (object(platform)!.Drms as unknown[]) : []) {
      for (const edition of Array.isArray(object(drm)?.Editions) ? (object(drm)!.Editions as unknown[]) : []) {
        const found = object(edition);
        if (found !== null) editions.push(found);
      }
    }
  }
  return editions;
}

function campaignEnd(edition: Json): number | undefined {
  const campaign = object(edition.CampaignInfo);
  if (campaign === null || campaign.IsBaseCampaign === true || typeof campaign.EndDate !== "string") {
    return undefined;
  }
  const end = Date.parse(campaign.EndDate);
  return Number.isFinite(end) ? end : undefined;
}

/**
 * A product page read over the owner home line. GMG prices a page in the visitor's country, so
 * only a page whose currency is the region's counts; the home line is in the US.
 */
export function parseGmgProductPage(html: string, region: Region, entry: PlanEntry): ParseResult {
  const productId = /:product:(.+)$/.exec(entry.key)?.[1] ?? entry.key;
  const fail = (reason: string): ParseResult => ({ offers: [], rejected: [{ productId, reason }] });
  const data = gmgProductPageData(html);
  if (data === null) {
    return fail("no product data on the page");
  }
  if (data.Currency !== region.currency) {
    return fail(`page priced in ${JSON.stringify(data.Currency)}`);
  }
  const edition = editionsOf(data).find((candidate) => gmgSlugOfPath(candidate.Url) === productId);
  if (edition === undefined) {
    return fail("product not on its own page");
  }
  const meta: OfferMeta = {};
  if (typeof edition.GameName === "string") meta.title = edition.GameName;
  if (typeof edition.Name === "string" && edition.Name !== "Standard Edition") meta.edition = edition.Name;
  if (typeof edition.SteamAppId === "string" && /^[1-9][0-9]{0,9}$/.test(edition.SteamAppId)) meta.steamAppId = edition.SteamAppId;
  if (edition.IsOutOfStock === true || edition.IsSellable === false) {
    return { offers: [{ productId, status: "unavailable", meta }], rejected: [] };
  }
  if (edition.IsComingSoon === true || edition.IsFreeToPlay === true) {
    return { offers: [{ productId, status: "no_price", meta }], rejected: [] };
  }
  const finalMinor = typeof edition.Price === "number" ? majorToMinor(edition.Price, region.currency) : null;
  const initialMinor = typeof edition.OldPrice === "number" ? majorToMinor(edition.OldPrice, region.currency) : null;
  if (finalMinor === null) {
    return fail(`unreadable price ${JSON.stringify(edition.Price)}`);
  }
  if (initialMinor === null) {
    return fail(`unreadable was-price ${JSON.stringify(edition.OldPrice)}`);
  }
  if (initialMinor < finalMinor) {
    return fail(`price ${finalMinor} above was-price ${initialMinor}`);
  }
  const discounted = initialMinor > finalMinor;
  return {
    offers: [{
      productId,
      status: "priced",
      currency: region.currency,
      initialMinor,
      finalMinor,
      discountPercent: discountPercent(initialMinor, finalMinor),
      saleEndsAt: discounted ? campaignEnd(edition) : null,
      meta,
    }],
    rejected: [],
  };
}

export interface GmgSearchConfig {
  appId: string;
  searchKey: string;
}

/** The Algolia app id and search-only key any GMG page ships in `window.GMGSettings`. */
export function parseGmgSearchConfig(html: string): GmgSearchConfig | null {
  const appId = /algoliaAppId:\s*'([A-Z0-9]{6,20})'/.exec(html)?.[1];
  const searchKey = /algoliaApiKey:\s*'([a-f0-9]{32})'/.exec(html)?.[1];
  return appId && searchKey ? { appId, searchKey } : null;
}
