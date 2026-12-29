import {
  FetchFailure,
  type ListingParse,
  type Offer,
  type OfferMeta,
  type PlanEntry,
  type Region,
} from "../../prices/types";
import { writtenFraction } from "../../prices/money";
import { alwaysFreeOffer, editionFromTitle, isRecord, parseJson, pricedOffer } from "../shared";
import {
  PLANETPLAY_MAX_PAGES,
  PLANETPLAY_PAGE_SIZE,
  PLANETPLAY_PRODUCT_ID,
  planetPlayPageEntry,
  planetPlayPageOf,
} from "./plan";

/*
 * GET /assets/search?page=&size=&country=&hideNonSellable=true&sortBy=title&sortOrder=asc
 *   → { assets: [{ id, title, assetType, price, discountedPrice, currency, soldOut, ... }], filters }
 * `price` is the regular price, `discountedPrice` the price now and `discount.value` the amount off,
 * all in major units of `currency`; a product with no price yet has both prices null or absent.
 * `soldOut` or `outOfStock` means it cannot be bought now. The listing carries no sale end (only the
 * per-product endpoint has `discount.expiresAt`), so sales are written without one and the sweep runs
 * every 3 h.
 */

const KINDS: Readonly<Record<string, OfferMeta["kind"]>> = {
  game: "game",
  gameItem: "dlc",
  bundle: "bundle",
};

/** Titles carry the key's platform in brackets ("Scorn (Steam)"); the catalog title has none. */
const PLATFORM_SUFFIX = /\s*\((?:Steam|Epic|GOG|Mac)\)\s*$/i;

export function planetPlayTitle(title: string): string {
  return title.replace(PLATFORM_SUFFIX, "").trim();
}

/** Whether the store's own discount is the whole regular price, compared digit for digit. */
function takesOffWholePrice(asset: Record<string, unknown>, price: number): boolean {
  const { discount } = asset;
  if (!isRecord(discount) || typeof discount.value !== "number") return false;
  const [off, offScale] = writtenFraction(discount, "value", discount.value);
  const [regular, regularScale] = writtenFraction(asset, "price", price);
  return off * regularScale === regular * offScale;
}

function parseAsset(
  asset: Record<string, unknown>,
  region: Region,
): Offer | { productId: string; reason: string } | null {
  const productId = typeof asset.id === "string" ? asset.id : "";
  if (!PLANETPLAY_PRODUCT_ID.test(productId))
    return { productId: productId || "(missing id)", reason: "bad_id" };
  const kind = typeof asset.assetType === "string" ? KINDS[asset.assetType] : undefined;
  if (kind === undefined) return null;
  const title = typeof asset.title === "string" ? planetPlayTitle(asset.title) : "";
  if (title === "") return { productId, reason: "missing_title" };
  const edition = kind === "game" ? editionFromTitle(title) : undefined;
  const meta: OfferMeta = {
    title,
    kind: edition === undefined ? kind : "edition",
    ...(edition && { edition }),
  };
  if (asset.soldOut === true || asset.outOfStock === true)
    return { productId, status: "unavailable", meta };
  if (asset.price == null && asset.discountedPrice == null)
    return { productId, status: "no_price", meta };
  if (asset.currency !== region.currency)
    return { productId, reason: `currency_${String(asset.currency)}` };
  const { price, discountedPrice } = asset;
  if (
    typeof price !== "number" ||
    typeof discountedPrice !== "number" ||
    price < 0 ||
    discountedPrice < 0
  ) {
    return { productId, reason: "bad_price" };
  }
  // Both prices at zero without a discount: a game that is always free.
  if (price === 0 && discountedPrice === 0 && asset.discount == null)
    return alwaysFreeOffer(productId, region.currency, meta);
  const offer = pricedOffer(
    productId,
    region.currency,
    price,
    discountedPrice === price ? null : { major: discountedPrice },
    meta,
    { allowFree: takesOffWholePrice(asset, price) },
  );
  return typeof offer === "string" ? { productId, reason: offer } : offer;
}

export function parsePlanetPlayPage(
  body: string,
  region: Region,
): ListingParse & { count: number } {
  const page = parseJson(body);
  if (!isRecord(page) || !Array.isArray(page.assets))
    throw new FetchFailure("planetplay: not a catalog page", false);
  const offers: Offer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const asset of page.assets) {
    if (!isRecord(asset)) {
      rejected.push({ productId: "(not an object)", reason: "bad_entry" });
      continue;
    }
    const parsed = parseAsset(asset, region);
    if (parsed === null || seen.has(parsed.productId)) continue;
    seen.add(parsed.productId);
    if ("reason" in parsed) rejected.push(parsed);
    else offers.push(parsed);
  }
  return { offers, rejected, count: page.assets.length };
}

/**
 * A page can be short mid-catalog (the store drops products it does not sell in the country after
 * paging), so a short page is not the end.
 */
export function parsePlanetPlayListing(
  body: string,
  region: Region,
  entry: PlanEntry,
): ListingParse {
  const pageNumber = planetPlayPageOf(entry.key);
  if (pageNumber === null) throw new Error(`not a planetplay listing key: ${entry.key}`);
  const { count, ...parsed } = parsePlanetPlayPage(body, region);
  if (count > PLANETPLAY_PAGE_SIZE) throw new FetchFailure("planetplay: oversized page", false);
  if (count === 0) return { ...parsed, confirmedEmpty: true };
  if (pageNumber >= PLANETPLAY_MAX_PAGES)
    throw new FetchFailure("planetplay: page chain too long", false);
  return { ...parsed, next: [planetPlayPageEntry(region, pageNumber + 1)] };
}
