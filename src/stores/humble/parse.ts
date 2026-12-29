import { currencyExponent } from "../../prices/money";
import type { ListingParse, Offer, OfferMeta, ParseResult, Region } from "../../prices/types";
import { htmlAttribute } from "../home-page";
import { selectByIdentity } from "../select";
import { groupedNumber } from "../shared";
import { flightRows, flightText, objects, resolve } from "./flight";
import {
  HUMBLE_PRODUCT_ID,
  SEARCH_RESULT_CAP,
  productEntry,
  searchEntry,
  type HumbleSort,
} from "./plan";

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
  if (
    typeof money.centAmount !== "number" ||
    !Number.isSafeInteger(money.centAmount) ||
    money.centAmount < 0
  )
    return "bad_amount";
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
function priceOffer(
  productId: string,
  displayPrice: Record<string, unknown>,
  rows: ReadonlyMap<string, unknown>,
  region: Region,
  meta: OfferMeta,
): Offer | Rejected {
  const current = cents(resolve(rows, displayPrice.currentPrice), region);
  if (typeof current === "string") return { productId, reason: current };
  const omitted =
    displayPrice.basePrice === undefined ||
    displayPrice.basePrice === null ||
    displayPrice.basePrice === "$undefined";
  const baseValue = omitted ? undefined : resolve(rows, displayPrice.basePrice);
  if (!omitted && (baseValue === undefined || typeof baseValue === "string"))
    return { productId, reason: "unresolved_base" };
  const base = omitted ? current : cents(baseValue, region);
  if (typeof base === "string") return { productId, reason: `base_${base}` };
  if (current > base) return { productId, reason: "final_above_full" };
  if (displayPrice.isSale === true && current === base)
    return { productId, reason: "sale_without_list_price" };
  if (base === 0) return { productId, status: "no_price", meta };
  if (current === 0 && displayPrice.isSale !== true)
    return { productId, reason: "unconfirmed_free_price" };
  const discounted = current < base;
  const until =
    typeof displayPrice.validUntil === "string" ? Date.parse(displayPrice.validUntil) : NaN;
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

export function parseEmbeddedPrices(html: string, region: Region): ParseResult {
  const rows = flightRows(flightText(html));
  const offers = new Map<string, Offer>();
  const rejected: Rejected[] = [];
  const seen = new Set<string>();
  for (const row of rows.values()) {
    for (const object of objects(row)) {
      const displayPrice = resolve(rows, object.displayPrice);
      if (
        displayPrice === null ||
        typeof displayPrice !== "object" ||
        Array.isArray(displayPrice)
      ) {
        const page = resolve(rows, object.storePage) as Record<string, unknown> | undefined;
        const unresolvedSlug =
          typeof object.slug === "string"
            ? object.slug
            : typeof page?.slug === "string"
              ? page.slug
              : undefined;
        if (
          typeof object.displayPrice === "string" &&
          object.displayPrice.startsWith("$") &&
          unresolvedSlug &&
          !seen.has(unresolvedSlug)
        ) {
          seen.add(unresolvedSlug);
          rejected.push({
            productId: unresolvedSlug.slice(0, 100),
            reason: "unresolved_display_price",
          });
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
      if (
        object.isAvailableInThisCountry === false ||
        storePage?.disallowedInThisCountry === true
      ) {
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
 * page-read can capture a search page before the results hydrate (2026-12-05: 9 of 40 pages of the
 * 01:46 sweep, and the 18:47 canary read): five or six such cards and the footer's own `/store/`
 * links, which sit after the last card and must never count as products.
 */
function isPlaceholderCard(block: string): boolean {
  const pulse = block.indexOf("animate-pulse");
  if (pulse === -1) return false;
  const link = block.indexOf('data-testid="product-link"');
  return link === -1 || pulse < link;
}

function cardSlug(block: string): string | undefined {
  // The split starts inside the card's opening div and can include links after its closing div.
  let depth = 1;
  const links: { marked: boolean; slug?: string }[] = [];
  for (const [tag] of block.matchAll(/<div\b|<\/div>|<a\s[^>]*>/g)) {
    if (tag === "<div") depth += 1;
    else if (tag === "</div>") {
      depth -= 1;
      if (depth === 0) break;
    } else {
      const slug = /\shref="\/store\/([^"?#]+)"/.exec(tag)?.[1];
      const marked = htmlAttribute(tag, "data-testid") === "product-link";
      if (marked || slug !== undefined) links.push({ marked, slug });
    }
  }
  const selected = selectByIdentity(
    links,
    links.some((link) => link.marked),
    (link) => link.marked,
    (a, b) => a.slug === b.slug,
  );
  return selected.kind === "match" ? selected.value.slug : undefined;
}

export function parseSearchCards(html: string): {
  slugs: string[];
  cards: number;
  placeholders: number;
  results: number | null;
} {
  const slugs: string[] = [];
  const blocks = html.split('data-testid="product-card"').slice(1);
  let placeholders = 0;
  for (const block of blocks) {
    if (isPlaceholderCard(block)) {
      placeholders += 1;
      continue;
    }
    const slug = cardSlug(block);
    if (slug !== undefined && HUMBLE_PRODUCT_ID.test(slug) && !slugs.includes(slug))
      slugs.push(slug);
  }
  // "50 of 14636 products viewed" (the page's own counter; "1000 results" elsewhere is UI copy).
  const results = /\b\d[\d,]* of (\d[\d,]*) products viewed\b/.exec(html)?.[1];
  return {
    slugs,
    cards: blocks.length - placeholders,
    placeholders,
    results: results === undefined ? null : groupedNumber(results),
  };
}

/**
 * A search page only discovers products: its cards' list prices and discount badges are not
 * reliable (on 2026-12-03 page 1 rendered two discounted games, $38.99 of $59.99 and $30.00 of
 * $59.99, without their badges), so every card's price is read from its product page, in the same
 * sweep.
 */
export function parseSearchPage(
  html: string,
  region: Region,
  sort: HumbleSort,
  page: number,
): ListingParse {
  const { slugs, cards, placeholders, results } = parseSearchCards(html);
  if (placeholders > 0) throw new Error("humble search page still loading");
  if (cards === 0 && results === null)
    throw new Error("humble search page without cards or counter");
  const next = slugs.map((slug) => productEntry(region, slug));
  if (page === 1 && cards > 0) {
    // The counter renders late (missing on 2026-12-03 in one of three reads); the catalogue
    // (14,636) is far past the 1,000-result reach, so without it the whole reach is planned.
    const size = PAGE_SIZES.find((candidate) => cards <= candidate) ?? cards;
    const pages = Math.ceil(Math.min(results ?? SEARCH_RESULT_CAP, SEARCH_RESULT_CAP) / size);
    for (let other = 2; other <= pages; other += 1) next.push(searchEntry(region, sort, other));
  }
  return {
    offers: [],
    rejected: [],
    total: page === 1 && slugs.length === 0 && results !== null ? results : undefined,
    next,
  };
}

export function isAgeGate(html: string): boolean {
  return /<title>Age Verification\b/.test(html);
}

export function hasFlight(html: string): boolean {
  return html.includes("self.__next_f.push(");
}
