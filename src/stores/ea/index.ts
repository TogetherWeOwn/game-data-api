import type { ListingAdapter, Region } from "../../prices/types";
import { parseEaGameDetail, parseEaListing } from "./parse";
import { EA_PRODUCT_ID, EA_REGIONS, eaDetailRequest, eaListingPlan, eaProductUrl } from "./plan";

export { parseEaGameDetail, parseEaListing, parseEaSubscriptionPage, type SubscriptionAvailability } from "./parse";
export {
  EA_LISTING_CAP,
  EA_PRODUCT_ID,
  EA_REGIONS,
  EA_SUBSCRIPTION_ID,
  eaDetailRequest,
  eaGameId,
  eaProductUrl,
  eaListingPlan,
  eaSubscriptionPlan,
  type EaSubscriptionLevel,
} from "./plan";

/**
 * PRICE-EA: EA app prices from drop-api.ea.com, the JSON API behind EA's own store pages
 * (store_api, fetched directly). Listing sweep per region (lowest edition per game); the
 * engine reads `/game/{slug}` for games whose entry changed, for every edition and add-on.
 */
export function createEaAdapter(options: { regions?: readonly Region[] } = {}): ListingAdapter {
  return {
    store: "ea",
    route: "store_api",
    fetchStep: "direct",
    apiSellable: true,
    regions: options.regions ?? EA_REGIONS,
    mode: "listing",
    listingPlan: eaListingPlan,
    parseListing: (body, region) => parseEaListing(body, region),
    detailRequest: eaDetailRequest,
    parseDetail: parseEaGameDetail,
    productIdPattern: EA_PRODUCT_ID,
    productUrl: (productId) => eaProductUrl(productId),
  };
}
