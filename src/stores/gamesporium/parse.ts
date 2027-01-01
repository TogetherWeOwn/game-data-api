import { currencyExponent, decimalTextToMinor, hundredthsToMinor } from "../../prices/money";
import type {
  ListingParse,
  Offer,
  OfferMeta,
  PlanEntry,
  PricedOffer,
  Region,
} from "../../prices/types";
import { isRecord, parseJson, pricedOffer } from "../shared";
import {
  GAMESPORIUM_MAX_PAGES,
  GAMESPORIUM_PAGE_SIZE,
  GAMESPORIUM_PRODUCT_ID,
  gamesporiumPageEntry,
  gamesporiumPageOf,
} from "./plan";

const KINDS: Readonly<Record<string, OfferMeta["kind"]>> = {
  game: "game",
  "base game": "game",
  dlc: "dlc",
  soundtrack: "dlc",
  bundle: "bundle",
  "steam bundle": "bundle",
  "bundle item": "bundle",
};

/** Price fields as major units: `products.json` writes decimal text ("40.49"), `.js` cents. */
function major(value: unknown, currency: string): number | null {
  const minor =
    typeof value === "string"
      ? decimalTextToMinor(value, currency)
      : typeof value === "number"
        ? hundredthsToMinor(value, currency)
        : null;
  const exponent = currencyExponent(currency);
  return minor === null || exponent === null ? null : minor / 10 ** exponent;
}

export function gamesporiumOffer(
  product: Record<string, unknown>,
  productId: string,
  region: Region,
  meta: OfferMeta,
): Offer | string {
  // Shopify always sends variants: a product without them is a cut record, not a product gone.
  if (!Array.isArray(product.variants)) return "missing variants";
  const country = region.code.toUpperCase();
  const matches: Offer[] = [];
  for (const variant of product.variants) {
    if (!isRecord(variant) || typeof variant.option1 !== "string") return "unreadable variant";
    if (variant.option1 !== country) continue;
    const offer = variantOffer(variant, productId, region, meta);
    if (typeof offer === "string") return offer;
    matches.push(offer);
  }
  if (matches.length > 1 && matches.some((offer) => offer.status !== "unavailable"))
    return { productId, status: "no_price", meta };
  return matches[0] ?? { productId, status: "unavailable", meta };
}

/** A compare-at price above the price is the sale's regular price; Shopify names no sale end. */
function variantOffer(
  variant: Record<string, unknown>,
  productId: string,
  region: Region,
  meta: OfferMeta,
): Offer | string {
  if (variant.available === false) return { productId, status: "unavailable", meta };
  // Shopify always says whether a variant is available: without it the record is cut short.
  if (variant.available !== true) return "unreadable availability";
  const price = major(variant.price, region.currency);
  if (price === null) return "unreadable price";
  const noCompare =
    variant.compare_at_price === null ||
    variant.compare_at_price === undefined ||
    variant.compare_at_price === "";
  const compare = noCompare ? null : major(variant.compare_at_price, region.currency);
  if (compare === null && !noCompare) return "unreadable compare-at price";
  return compare !== null && compare > price
    ? pricedOffer(productId, region.currency, compare, { major: price }, meta)
    : pricedOffer(productId, region.currency, price, null, meta);
}

export function parseGamesporiumPage(body: string, region: Region, entry: PlanEntry): ListingParse {
  const json = parseJson(body);
  if (!isRecord(json) || !Array.isArray(json.products)) {
    return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable products page" }] };
  }
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  for (const product of json.products) {
    if (!isRecord(product)) {
      rejected.push({ productId: entry.key, reason: "unreadable product record" });
      continue;
    }
    const productId = typeof product.handle === "string" ? product.handle : "";
    const title = typeof product.title === "string" ? product.title.trim() : "";
    if (!GAMESPORIUM_PRODUCT_ID.test(productId) || title === "") {
      rejected.push({
        productId: productId || entry.key,
        reason: "product without handle or title",
      });
      continue;
    }
    const kind = KINDS[String(product.product_type).toLowerCase()];
    const offer = gamesporiumOffer(product, productId, region, {
      title,
      slug: productId,
      ...(kind ? { kind } : {}),
    });
    if (typeof offer === "string") rejected.push({ productId, reason: offer });
    else offers.push(offer);
  }
  const { page } = gamesporiumPageOf(entry.key);
  const full = json.products.length >= GAMESPORIUM_PAGE_SIZE && page < GAMESPORIUM_MAX_PAGES;
  return { offers, rejected, next: full ? [gamesporiumPageEntry(region, page + 1)] : [] };
}

export function parseGamesporiumProduct(
  body: string,
  productId: string,
  region: Region,
): PricedOffer | string {
  const json = parseJson(body);
  if (!isRecord(json)) return "unreadable product";
  if (json.handle !== productId) return `answered for ${String(json.handle)}`;
  const offer = gamesporiumOffer(json, productId, region, {});
  if (typeof offer === "string") return offer;
  return offer.status === "priced" ? offer : `product ${offer.status}`;
}
