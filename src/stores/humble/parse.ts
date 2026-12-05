import { currencyExponent } from "../../prices/money";
import type { ListingParse, Offer, OfferMeta, ParseResult, Region } from "../../prices/types";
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
  // An omitted list price means "no sale"; a reference that does not resolve is a parse failure,
  // never a reason to publish the sale price as the list price.
  const omitted = displayPrice.basePrice === undefined || displayPrice.basePrice === null || displayPrice.basePrice === "$undefined";
  const baseValue = omitted ? undefined : resolve(rows, displayPrice.basePrice);
  if (!omitted && (baseValue === undefined || typeof baseValue === "string")) return { productId, reason: "unresolved_base" };
  const base = omitted ? current : cents(baseValue, region);
  if (typeof base === "string") return { productId, reason: `base_${base}` };
  if (current > base) return { productId, reason: "final_above_full" };
  if (displayPrice.isSale === true && current === base) return { productId, reason: "sale_without_list_price" };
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
      if (displayPrice === null || typeof displayPrice !== "object" || Array.isArray(displayPrice)) {
        // A price reference that does not resolve is a parse failure for that product, never an
        // empty page that would confirm nothing changed.
        const page = resolve(rows, object.storePage) as Record<string, unknown> | undefined;
        const unresolvedSlug = typeof object.slug === "string" ? object.slug : typeof page?.slug === "string" ? page.slug : undefined;
        if (typeof object.displayPrice === "string" && object.displayPrice.startsWith("$") && unresolvedSlug && !seen.has(unresolvedSlug)) {
          seen.add(unresolvedSlug);
          rejected.push({ productId: unresolvedSlug.slice(0, 100), reason: "unresolved_display_price" });
        }
        continue;
      }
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

/** The search renders 25 or 50 cards a page (by viewport). */
const PAGE_SIZES = [25, 50] as const;

/**
 * A card that is still a loading placeholder: its pulsing block comes before any product link.
 * page-read can capture a search page before the results hydrate (2026-12-05: 9 of 40 pages of
 * the 01:46 sweep, and the 18:47 canary read): five or six such cards and the footer's own
 * `/store/` links, which sit after the last card and must never count as products.
 * scripts/collector-lib.mjs (`humbleSearchLoading`) applies the same rule; test/stores/humble.test.ts
 * checks that the two agree.
 */
function isPlaceholderCard(block: string): boolean {
  const pulse = block.indexOf("animate-pulse");
  if (pulse === -1) return false;
  const link = block.indexOf('data-testid="product-link"');
  return link === -1 || pulse < link;
}

/**
 * The product slugs a rendered search page links to, in page order, how many cards it rendered,
 * how many were still loading placeholders, and its result counter. A card whose link is not a
 * plain slug is skipped (not rejected: a search page carries no offers, so one rejection would
 * read as a failed parse).
 */
export function parseSearchCards(html: string): { slugs: string[]; cards: number; placeholders: number; results: number | null } {
  const slugs: string[] = [];
  const blocks = html.split('data-testid="product-card"').slice(1);
  let placeholders = 0;
  for (const block of blocks) {
    if (isPlaceholderCard(block)) {
      placeholders += 1;
      continue;
    }
    const slug = /href="\/store\/([^"?#]+)"/.exec(block)?.[1];
    if (slug !== undefined && HUMBLE_PRODUCT_ID.test(slug) && !slugs.includes(slug)) slugs.push(slug);
  }
  // "50 of 14636 products viewed" (the page's own counter; "1000 results" elsewhere is UI copy).
  const results = /\b\d[\d,]* of (\d[\d,]*) products viewed\b/.exec(html)?.[1];
  return { slugs, cards: blocks.length - placeholders, placeholders, results: results === undefined ? null : Number(results.replace(/,/g, "")) };
}

/**
 * A search page only discovers products: its cards' list prices and discount badges are not
 * reliable (on 2026-12-03 page 1 rendered two discounted games, $38.99 of $59.99 and $30.00 of
 * $59.99, without their badges), so every card's price is read from its product page, in the
 * same sweep. Page 1 plans the sort's other pages up to the 1,000-result reach (or its counter,
 * when it rendered), at the page size it rendered.
 */
export function parseSearchPage(html: string, region: Region, sort: HumbleSort, page: number): ListingParse {
  const { slugs, cards, placeholders, results } = parseSearchCards(html);
  // A page captured before its results rendered discovers nothing and would plan the wrong number
  // of pages: never read it as a short or empty page.
  if (placeholders > 0) throw new Error("humble search page still loading");
  if (cards === 0 && results === null) throw new Error("humble search page without cards or counter");
  const next = slugs.map((slug) => productEntry(region, slug));
  if (page === 1 && cards > 0) {
    // The counter renders late (missing on 2026-12-03 in one of three reads); the catalogue
    // (14,636) is far past the 1,000-result reach, so without it the whole reach is planned.
    const size = PAGE_SIZES.find((candidate) => cards <= candidate) ?? cards;
    const pages = Math.ceil(Math.min(results ?? SEARCH_RESULT_CAP, SEARCH_RESULT_CAP) / size);
    for (let other = 2; other <= pages; other += 1) next.push(searchEntry(region, sort, other));
  }
  // Page 1 reports the total, so an empty first page reads as a block. A later page may run dry
  // when the catalogue shrinks mid-sweep, which is not one.
  return { offers: [], rejected: [], total: page === 1 && slugs.length === 0 && results !== null ? results : undefined, next };
}

/** A product page behind an age check carries no price; it is skipped, not rejected. */
export function isAgeGate(html: string): boolean {
  return /<title>Age Verification\b/.test(html);
}

/** Whether a page carries a Next.js flight stream at all (a store page, not a login or error page). */
export function hasFlight(html: string): boolean {
  return html.includes("self.__next_f.push(");
}
