import { FetchFailure, type ListingParse, type Offer, type OfferMeta, type PlanEntry, type Region, type ResponseClass } from "../../prices/types";
import { editionFromTitle, isRecord, parseJson, pricedOffer } from "../shared";
import { JOYBUGGY_MAX_PAGES, JOYBUGGY_PAGE_SIZE, JOYBUGGY_PRODUCT_ID, JOYBUGGY_SLUG, joyBuggyPageEntry, joyBuggyPageOf } from "./plan";

/*
 * GET /api/v1/product/products?skip=&limit=
 *   → [{ _id, productId, title, slug, editionName, platformId, region, price, salePrice,
 *        saleStartDate, saleEndDate, isSaleActive, isActive, gn_stock, ... }]
 * One row per product (its listed platform); `price` is the regular USD price and `salePrice`
 * the price while `isSaleActive`. Sale dates carry no time zone (the storefront reads them in the
 * buyer's local time), so no sale end is recorded.
 *
 * `region` is the key's activation territory as the distributor names it. Only worldwide and North
 * American keys are US offers: "ROW" (rest of world) territories, EU, EFIGS and the like may
 * exclude the US, so those products are recorded as unavailable here. `gn_stock` 0 is out of stock
 * (the product page offers "Reserve Now" instead of "Add to Cart").
 */
const US_TERRITORY = /^(?:GLBL|WW|NA|US|EU_NA|WORLDWIDE|GLOBAL)\b/i;

type Rejection = { productId: string; reason: string };

function parseRow(row: Record<string, unknown>, region: Region): Offer | Rejection {
  const productId = typeof row.productId === "string" ? row.productId : "";
  if (!JOYBUGGY_PRODUCT_ID.test(productId)) return { productId: productId || "(missing id)", reason: "bad_id" };
  if (typeof row.title !== "string" || row.title.trim() === "") return { productId, reason: "missing_title" };
  const title = row.title.trim();
  const edition = typeof row.editionName === "string" && row.editionName.trim() !== "" ? row.editionName.trim() : editionFromTitle(title);
  const meta: OfferMeta = { title, kind: edition === undefined ? "game" : "edition", ...(edition && { edition }) };
  if (typeof row.slug === "string" && JOYBUGGY_SLUG.test(row.slug)) meta.slug = row.slug;
  if (row.isActive === false || row.gn_stock === 0) return { productId, status: "unavailable", meta };
  if (typeof row.region !== "string" || !US_TERRITORY.test(row.region.trim())) return { productId, status: "unavailable", meta };
  const { price, salePrice } = row;
  if (typeof price !== "number" || !(price > 0)) return { productId, reason: "bad_price" };
  let sale: { major: number } | null = null;
  if (row.isSaleActive === true) {
    if (typeof salePrice !== "number" || salePrice < 0) return { productId, reason: "bad_sale_price" };
    sale = { major: salePrice };
  }
  const offer = pricedOffer(productId, region.currency, price, sale, meta);
  return typeof offer === "string" ? { productId, reason: offer } : offer;
}

/** One catalog page. Throws when the body is not a product list (a changed API, an error page). */
export function parseJoyBuggyPage(body: string, region: Region): ListingParse & { count: number } {
  const rows = parseJson(body);
  if (!Array.isArray(rows)) throw new FetchFailure("joybuggy: not a product list", false);
  const offers: Offer[] = [];
  const rejected: Rejection[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const parsed: Offer | Rejection = isRecord(row) ? parseRow(row, region) : { productId: "(not an object)", reason: "bad_entry" };
    if (seen.has(parsed.productId)) continue;
    seen.add(parsed.productId);
    if ("reason" in parsed) rejected.push(parsed);
    else offers.push(parsed);
  }
  return { offers, rejected, count: rows.length };
}

/** A page and, until a page comes back empty, the next one (an empty page ends the sweep). */
export function parseJoyBuggyListing(body: string, region: Region, entry: PlanEntry): ListingParse {
  const page = joyBuggyPageOf(entry.key);
  if (page === null) throw new Error(`not a joybuggy listing key: ${entry.key}`);
  const { count, ...parsed } = parseJoyBuggyPage(body, region);
  if (count > JOYBUGGY_PAGE_SIZE) throw new FetchFailure("joybuggy: oversized page", false);
  if (count === 0) return { ...parsed, confirmedEmpty: true };
  if (page >= JOYBUGGY_MAX_PAGES) throw new FetchFailure("joybuggy: page chain too long", false);
  return { ...parsed, next: [joyBuggyPageEntry(region, page + 1)] };
}

/** The product endpoint's regular and sale price on each platform, in major units. */
export function parseJoyBuggyDetail(body: string): { price: number; salePrice: number | null }[] {
  const detail = parseJson(body);
  if (!isRecord(detail) || !Array.isArray(detail.platforms)) return [];
  return detail.platforms.flatMap((platform) =>
    isRecord(platform) && typeof platform.price === "number"
      ? [{ price: platform.price, salePrice: typeof platform.salePrice === "number" ? platform.salePrice : null }]
      : [],
  );
}

/** The API answers JSON (a list page or a product object); anything else is a block page. */
export function classifyJoyBuggy(response: { status: number; location: string | null; body: string }): ResponseClass {
  const start = response.body.trimStart()[0];
  if (response.status === 200) return start === "[" || start === "{" ? "ok" : "blocked";
  if (response.status === 404 && start === "{") return "broken";
  return "blocked";
}
