import type {
  ListingAdapter,
  ListingParse,
  Offer,
  OfferMeta,
  PlanEntry,
  Region,
} from "../../prices/types";
import { classifyHomePage } from "../home-page";
import { editionFromTitle, HOUR_MS, isRecord, parseJson, pricedOffer } from "../shared";

const ORIGIN = "https://store.rockstargames.com";
const LIST = { key: "rockstar:us:games", url: `${ORIGIN}/view-all-games` };
const US = { code: "us", currency: "USD" };
const PRODUCT_ID = /^[1-9][0-9]{0,19}$/;
const DETAIL_SLUG = "buy-red-dead-redemption-2";
const DETAIL = { key: "rockstar:us:rdr2", url: `${ORIGIN}/game/${DETAIL_SLUG}` };

// The store lists these PC SKUs on View All Games and publishes these canonical paths in its sitemap.
const PRODUCT_PAGES = new Map([
  ["14691", "buy-grand-theft-auto-iv"],
  ["19673", "buy-la-noire"],
  ["50210962", "buy-bully-scholarship-edition"],
  ["204185", DETAIL_SLUG],
  ["313535", "buy-red-dead-redemption"],
  ["20325", "buy-grand-theft-auto-the-trilogy"],
  ["20367", "buy-max-payne-3"],
  ["248939", "buy-grand-theft-auto-the-trilogy-the-definitive-edition"],
  ["328603", "buy-gta-v"],
]);

function pageProps(html: string): Record<string, unknown> | undefined {
  const match = /<script\b[^>]*\bid="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  const data = match === null ? undefined : parseJson(match[1]);
  return isRecord(data) && isRecord(data.props) && isRecord(data.props.pageProps)
    ? data.props.pageProps
    : undefined;
}

function skuOffer(
  sku: Record<string, unknown>,
  productId: string,
  region: Region,
  fetchedAt?: number,
): Offer | string {
  const names = sku.gameNames;
  const gameName = isRecord(names) ? names["en-US"] : undefined;
  if (typeof gameName !== "string" || gameName.trim() === "") return "missing title";
  const skuTitle =
    typeof sku.itemTitle === "string" ? sku.itemTitle.split(/\s+PC(?:\s|$)/)[0].trim() : "";
  const title =
    skuTitle.startsWith(`${gameName}: `) && editionFromTitle(skuTitle) !== undefined
      ? skuTitle
      : gameName;
  const edition = editionFromTitle(title);
  const meta: OfferMeta =
    edition === undefined ? { title, kind: "game" } : { title, kind: "edition", edition };
  if (sku.visible === false || sku.purchasable === false)
    return { productId, status: "unavailable", meta };
  if (sku.visible !== true || sku.purchasable !== true) return "missing availability";
  const initial = sku.originalPrice;
  const final = sku.salePrice;
  if (typeof initial !== "number" || typeof final !== "number" || initial <= 0 || final <= 0)
    return "missing paid price";
  const rawEnd = sku.discountEndDate;
  if (final < initial && typeof rawEnd !== "number") return "missing discount end field";
  if (typeof rawEnd === "number" && (!Number.isSafeInteger(rawEnd) || rawEnd < 0))
    return "invalid discount end";
  // Positive absolute timestamps can be expressed in seconds or milliseconds. Zero means no end supplied.
  const end =
    typeof rawEnd === "number" && rawEnd > 0
      ? rawEnd < 10_000_000_000
        ? rawEnd * 1000
        : rawEnd
      : undefined;
  if (final < initial && end !== undefined && fetchedAt !== undefined && end <= fetchedAt)
    return "expired sale price";
  return pricedOffer(
    productId,
    region.currency,
    initial,
    initial === final ? null : { major: final, endsAt: end },
    meta,
  );
}

export function parseRockstarPage(
  html: string,
  region: Region,
  entry: PlanEntry,
  fetchedAt?: number,
): ListingParse {
  const props = pageProps(html);
  const page = props?.page;
  const skus = props?.skus;
  const expectedPage =
    entry.key === LIST.key
      ? isRecord(page) && page.slug === "view-all-games"
      : isRecord(page) && isRecord(page.details) && page.details.slug === DETAIL_SLUG;
  if (!expectedPage || !isRecord(skus)) {
    return { offers: [], rejected: [{ productId: "*", reason: "missing Rockstar page model" }] };
  }
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  const seen = new Set<string>();
  for (const group of Object.values(skus)) {
    if (!Array.isArray(group)) {
      rejected.push({ productId: "*", reason: "missing SKU group" });
      continue;
    }
    for (const sku of group) {
      if (!isRecord(sku)) {
        rejected.push({ productId: "*", reason: "invalid SKU record" });
        continue;
      }
      const id = sku.itemSkuId;
      if (typeof id !== "string" || !PRODUCT_PAGES.has(id)) continue;
      if (sku.country !== region.code.toUpperCase() || sku.currency !== region.currency) {
        rejected.push({ productId: id, reason: "unexpected country or currency" });
        continue;
      }
      if (seen.has(id)) {
        rejected.push({ productId: id, reason: "duplicate SKU" });
        continue;
      }
      seen.add(id);
      // The listing also links out to console shops. Only direct publisher PC downloads have a price here.
      if (
        sku.applicationId !== "ROCKSTAR_STORE" ||
        sku.drm !== "Rockstar Games Launcher" ||
        sku.externalSiteLink !== "" ||
        sku.isPhysical !== false ||
        sku.directFulfillment !== true
      ) {
        rejected.push({ productId: id, reason: "not a Rockstar PC download" });
        continue;
      }
      const offer = skuOffer(sku, id, region, fetchedAt);
      if (typeof offer === "string") rejected.push({ productId: id, reason: offer });
      else offers.push(offer);
    }
  }
  if (offers.length === 0 && rejected.length === 0)
    rejected.push({ productId: "*", reason: "no supported PC SKUs" });
  return { offers, rejected };
}

export const rockstarAdapter: ListingAdapter = {
  store: "rockstar",
  mode: "listing",
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: [US],
  productIdPattern: PRODUCT_ID,
  productUrl(productId) {
    const slug = PRODUCT_PAGES.get(productId);
    return slug === undefined ? LIST.url : `${ORIGIN}/game/${slug}`;
  },
  classify: classifyHomePage,
  listingPlan: () => [LIST],
  parseListing: parseRockstarPage,
  sweepEveryMs: 12 * HOUR_MS,
  saleEndsAreFirm: true,
  async canary(read, now) {
    const listing = parseRockstarPage(await read(LIST), US, LIST, now);
    const detail = parseRockstarPage(await read(DETAIL), US, DETAIL, now);
    const failures = [...listing.rejected, ...detail.rejected].map(
      ({ productId, reason }) => `${productId}: ${reason}`,
    );
    const priced = listing.offers.filter((offer) => offer.status === "priced");
    if (priced.length < 6) failures.push(`only ${priced.length} priced PC downloads`);
    const listed = priced.find((offer) => offer.productId === "204185");
    const own = detail.offers.find((offer) => offer.productId === "204185");
    if (
      listed === undefined ||
      own?.status !== "priced" ||
      listed.initialMinor !== own.initialMinor ||
      listed.finalMinor !== own.finalMinor
    ) {
      failures.push("Red Dead Redemption 2 prices disagree between the listing and product page");
    }
    return {
      failures,
      storeCalls: 2,
      productsChecked: listing.offers.length + detail.offers.length,
    };
  },
  catalogHint(productId, meta) {
    return meta?.title === undefined
      ? null
      : { productId, title: meta.title, edition: meta.edition, exactTitle: true };
  },
};
