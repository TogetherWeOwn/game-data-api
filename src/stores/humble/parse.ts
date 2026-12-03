import { currencyExponent } from "../../prices/money";
import type { Offer, OfferMeta, ParseResult, PlanEntry, Region } from "../../prices/types";
import { flightRows, flightText, objects, resolve } from "./flight";
import { HUMBLE_PRODUCT_ID, SEARCH_RESULT_CAP, productEntry, searchEntry, type HumbleSort } from "./plan";

type Rejected = ParseResult["rejected"][number];

interface Money {
  type?: unknown;
  centAmount?: unknown;
  currencyCode?: unknown;
  fractionDigits?: unknown;
}

function cents(value: unknown, region: Region): number | string {
  if (value === null || typeof value !== "object") return "missing_amount";
  const money = value as Money;
  if (money.currencyCode !== region.currency) return `currency_${String(money.currencyCode)}`;
  if (money.fractionDigits !== currencyExponent(region.currency)) return "fraction_digits";
  if (typeof money.centAmount !== "number" || !Number.isSafeInteger(money.centAmount) || money.centAmount < 0) return "bad_amount";
  return money.centAmount;
}

function kindOf(productType: unknown, dlc: unknown): OfferMeta["kind"] | undefined {
  if (dlc === true) return "dlc";
  if (typeof productType !== "string") return undefined;
  if (/bundle/i.test(productType)) return "bundle";
  if (/dlc/i.test(productType)) return "dlc";
  if (/software/i.test(productType)) return "software";
  if (/game/i.test(productType)) return "game";
  return undefined;
}

/**
 * One product's `displayPrice` (commercetools money: cents, currency, fraction digits). The list
 * price is omitted, or points at the current price, when there is no sale; `validUntil` ends a sale.
 */
function priceOffer(productId: string, displayPrice: Record<string, unknown>, rows: ReadonlyMap<string, unknown>, region: Region, meta: OfferMeta): Offer | Rejected {
  const current = cents(resolve(rows, displayPrice.currentPrice), region);
  if (typeof current === "string") return { productId, reason: current };
  const baseValue = resolve(rows, displayPrice.basePrice);
  const base = baseValue === undefined || baseValue === null ? current : cents(baseValue, region);
  if (typeof base === "string") return { productId, reason: `base_${base}` };
  if (current > base) return { productId, reason: "final_above_full" };
  if (base === 0) return { productId, status: "no_price", meta };
  const discounted = current < base;
  const until = typeof displayPrice.validUntil === "string" ? Date.parse(displayPrice.validUntil) : NaN;
  return {
    productId,
    status: "priced",
    currency: region.currency,
    initialMinor: base,
    finalMinor: current,
    discountPercent: discounted ? Math.floor((100 * (base - current)) / base) : 0,
    saleEndsAt: discounted && Number.isSafeInteger(until) ? until : null,
    meta,
  };
}

/**
 * Every product with a price in a server-rendered page: the store front's feeds, or a product
 * page (its own price, and any feed it shows). The first price seen for a slug wins.
 */
export function parseEmbeddedPrices(html: string, region: Region): ParseResult {
  const rows = flightRows(flightText(html));
  const offers = new Map<string, Offer>();
  const rejected: Rejected[] = [];
  const seen = new Set<string>();
  for (const row of rows.values()) {
    for (const object of objects(row)) {
      const displayPrice = resolve(rows, object.displayPrice);
      if (displayPrice === null || typeof displayPrice !== "object" || Array.isArray(displayPrice)) continue;
      const storePage = resolve(rows, object.storePage) as Record<string, unknown> | undefined;
      const slug = typeof object.slug === "string" ? object.slug : storePage?.slug;
      if (typeof slug !== "string" || seen.has(slug)) continue;
      seen.add(slug);
      if (!HUMBLE_PRODUCT_ID.test(slug)) {
        rejected.push({ productId: slug.slice(0, 100), reason: "bad_slug" });
        continue;
      }
      const title = object.title ?? storePage?.title;
      const meta: OfferMeta = { slug };
      if (typeof title === "string" && title.trim()) meta.title = title.trim().slice(0, 512);
      const kind = kindOf(object.productType ?? storePage?.productType, storePage?.dlc);
      if (kind) meta.kind = kind;
      if (object.isAvailableInThisCountry === false || storePage?.disallowedInThisCountry === true) {
        offers.set(slug, { productId: slug, status: "unavailable", meta });
        continue;
      }
      const offer = priceOffer(slug, displayPrice as Record<string, unknown>, rows, region, meta);
      if ("reason" in offer) rejected.push(offer);
      else offers.set(slug, offer);
    }
  }
  return { offers: [...offers.values()], rejected };
}

/** The smallest page the search renders (25 or 50 cards a page). */
const MIN_FULL_PAGE = 25;

/** The product slugs a rendered search page links to, in page order, and its result count. */
export function parseSearchCards(html: string): { slugs: string[]; rejected: Rejected[]; results: number | null } {
  const slugs: string[] = [];
  const rejected: Rejected[] = [];
  for (const block of html.split('data-testid="product-card"').slice(1)) {
    const slug = /href="\/store\/([^"?#]+)"/.exec(block)?.[1];
    if (slug === undefined || slugs.includes(slug)) continue;
    if (HUMBLE_PRODUCT_ID.test(slug)) slugs.push(slug);
    else rejected.push({ productId: slug.slice(0, 100), reason: "bad_slug" });
  }
  // "50 of 14636 products viewed" (the page's own counter; "1000 results" elsewhere is UI copy).
  const results = /\b\d[\d,]* of (\d[\d,]*) products viewed\b/.exec(html)?.[1];
  return { slugs, rejected, results: results === undefined ? null : Number(results.replace(/,/g, "")) };
}

/**
 * A search page only discovers products: its cards' list prices and discount badges are not
 * reliable (on 2026-12-03 page 1 rendered two discounted games, $38.99 of $59.99 and $30.00 of
 * $59.99, without their badges), so every card's price is read from its product page, in the
 * same sweep. Page 1 plans the sort's other pages, up to the 1,000-result cap.
 */
export function parseSearchPage(
  html: string,
  region: Region,
  sort: HumbleSort,
  page: number,
): ParseResult & { total?: number; next: PlanEntry[] } {
  const { slugs, rejected, results } = parseSearchCards(html);
  const next = slugs.map((slug) => productEntry(region, slug));
  // The page renders 25 or 50 cards (by viewport); fewer on page 1 means every result is on it.
  if (page === 1 && results !== null && slugs.length >= MIN_FULL_PAGE) {
    const pages = Math.ceil(Math.min(results, SEARCH_RESULT_CAP) / slugs.length);
    for (let other = 2; other <= pages; other += 1) next.push(searchEntry(region, sort, other));
  }
  // `total` lets the runner call an empty page a block, so it is reported only when no card came.
  return { offers: [], rejected, total: slugs.length === 0 && results !== null ? results : undefined, next };
}

/** A product page behind an age check carries no price; it is skipped, not rejected. */
export function isAgeGate(html: string): boolean {
  return /<title>Age Verification\b/.test(html);
}
