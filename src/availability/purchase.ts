import { storeName } from "../offers/stores";
import type { ProductPrice } from "../prices/read";

type PurchaseStatus = "available" | "not_sold" | "unknown";
type PurchaseSource = { name: string; url: string };

export function purchase(status: PurchaseStatus, lastObservedAt: string, source: PurchaseSource) {
  return { status, last_observed_at: lastObservedAt, source };
}

export function priceObservation(store: string, price: ProductPrice | undefined) {
  if (!price?.checkedAt || !price.provenance.apiSellable ||
      (price.provenance.route !== "store_api" && price.provenance.route !== "scrape")) return null;
  const source = { name: storeName(store), url: price.provenance.storeUrl };
  if (price.status === "priced" && price.price?.finalMinor != null) {
    return purchase("available", price.checkedAt, source);
  }
  // Steam reports an explicit negative for the requested app. Xbox also records omitted IDs
  // as unavailable, and other adapters can mix missing listings or stock with unavailability.
  const notSold = price.status === "unavailable" && price.provenance.route === "store_api" && store === "steam";
  return purchase(notSold ? "not_sold" : "unknown", price.checkedAt, source);
}
