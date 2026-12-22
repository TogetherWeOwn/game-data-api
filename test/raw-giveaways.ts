import type { ParseResult, PlanEntry, Region, StoreAdapter } from "../src/prices/types";

const US: Region = { code: "us", currency: "USD" };
const DE: Region = { code: "de", currency: "EUR" };
const FR: Region = { code: "fr", currency: "EUR" };

const hex = (n: number, width: number) => n.toString(16).padStart(width, "0");
const FANATICAL_PARAMS = new URLSearchParams({
  page: "0",
  numericFilters: '["release_date>=0","release_date<1262304000"]',
}).toString();

interface RawGiveaway {
  region: Region;
  id: (n: number) => string;
  /** The listing request for the body. Without one, the body is a batch or product response. */
  entry?: (id: string) => PlanEntry;
  productUuid?: string;
  body: (id: string, sale: string) => string;
}

/**
 * A giveaway of a 19.99 game as each store sends it, for the stores whose adapters read the sale
 * price from a JSON number. `sale` goes into the text as characters, because JSON.stringify cannot
 * write a number that is already rounded to 0.
 */
export const RAW_GIVEAWAYS: Record<string, RawGiveaway> = {
  steam: {
    region: US,
    id: (n) => String(991000 + n),
    body: (id, sale) =>
      `{"${id}":{"success":true,"data":{"price_overview":{"currency":"USD","initial":1999,"final":${sale},"discount_percent":100,"initial_formatted":"$19.99","final_formatted":"$0.00"}}}}`,
  },
  battlenet: {
    region: US,
    id: (n) => String(881000 + n),
    entry: () => ({
      key: "battlenet|family|US|diablo-iv",
      url: "https://us.shop.battle.net/en-us/family/diablo-iv",
    }),
    body: (id, sale) =>
      `1:{"slug":"game-${id}","title":"Game","productIds":[${id}],"price":{"currency":"USD","fullAmount":"$$19.99","discountAmount":null,"rawDiscountAmount":19.99,"raw":${sale},"discountPercentage":100,"virtualCurrency":false}}`,
  },
  epic: {
    region: US,
    id: (n) => hex(661000 + n, 32),
    entry: () => ({
      key: "epic:us:full:editions:0",
      url: "https://store.epicgames.com/graphql",
    }),
    body: (id, sale) =>
      `{"data":{"Catalog":{"searchStore":{"paging":{"count":40,"total":1},"elements":[{"id":"${id}","title":"Game","price":{"totalPrice":{"discountPrice":${sale},"originalPrice":1999,"discount":1999,"currencyCode":"USD","currencyInfo":{"decimals":2},"fmtPrice":{"originalPrice":"$19.99","discountPrice":"$0.00"}}},"promotions":null,"effectiveDate":"2023-05-23T17:00:00.000Z","expiryDate":null}]}}}}`,
  },
  psn: {
    region: US,
    id: (n) => `UP0000-PPSA${21000 + n}_00-SYNTHETIC${String(n).padStart(7, "0")}`,
    body: (id, sale) =>
      `{"data":{"productRetrieve":{"id":"${id}","name":"Game","webctas":[{"type":"ADD_TO_CART","price":{"basePrice":"$19.99","basePriceValue":1999,"currencyCode":"USD","discountText":"-100%","discountedPrice":"$0.00","discountedValue":${sale},"isFree":false,"isTiedToSubscription":false,"serviceBranding":["NONE"]}}]}}}`,
  },
  humble: {
    region: US,
    id: (n) => `raw-game-${n}`,
    entry: (id) => ({
      key: `humble:us:product:${id}`,
      url: `https://www.humblebundle.com/store/${id}`,
    }),
    body: (id, sale) =>
      `<html><script>self.__next_f.push([1,"1:{\\"slug\\":\\"${id}\\",\\"displayPrice\\":{\\"currentPrice\\":{\\"currencyCode\\":\\"USD\\",\\"centAmount\\":${sale},\\"fractionDigits\\":2},\\"basePrice\\":{\\"currencyCode\\":\\"USD\\",\\"centAmount\\":1999,\\"fractionDigits\\":2},\\"isSale\\":true}}\\n"])</script></html>`,
  },
  fanatical: {
    region: US,
    id: (n) => `game/raw-game-${n}`,
    entry: () => ({
      key: "fanatical:us:full:0-1262304000p0",
      url: "https://w2m9492ddv-dsn.algolia.net/1/indexes/*/queries",
      init: { body: JSON.stringify({ requests: [{ params: FANATICAL_PARAMS }] }) },
    }),
    body: (id, sale) =>
      `{"results":[{"page":0,"nbHits":1,"hits":[{"slug":"${id.slice(5)}","type":"game","on_sale":true,"price":{"USD":${sale}},"fullPrice":{"USD":19.99}}]}]}`,
  },
  fortuna: {
    region: US,
    id: (n) => `raw-game-${n}`,
    entry: (id) => ({
      key: "fortuna:us:prices:0:0",
      url: "https://api.fortuna",
      known: { [id]: { id, title: id, slug: id } },
    }),
    body: (id, sale) =>
      `[{"product_title":"${id}","base_srp":19.99,"discounted_srp":${sale},"discount_rate":100,"currency_code":"USD"}]`,
  },
  discover: {
    region: DE,
    id: (n) => `raw-game-${n}`,
    productUuid: "00000000-0000-4000-8000-000000000001",
    body: (_id, sale) =>
      `{"sellableProductDetail":{"productId":"00000000-0000-4000-8000-000000000001","isOutOfStock":false,"skus":[{"pricing":{"price":1999,"currency":"EUR","discount":100,"finalPrice":${sale},"promotionEndDate":null},"availableCountries":["DE"]}]}}`,
  },
  ubisoft: {
    region: FR,
    id: (n) => hex(0x1000 + n, 24),
    entry: () => ({ key: "ubisoft:fr:games", url: "https://store.ubisoft.com" }),
    // The paid second hit satisfies the page's own currency check.
    body: (id, sale) =>
      `{"nbHits":2,"hits":[{"id":"${id}","name":"Game","product_type":"Games","availability":1,"price":{"EUR":${sale}},"default_price":{"EUR":19.99},"promotion_percentage":100},{"id":"${hex(1, 24)}","name":"Paid","product_type":"Games","availability":1,"price":{"EUR":9.99},"default_price":{"EUR":9.99}}]}`,
  },
};

export function parseRawGiveaway(
  adapter: StoreAdapter,
  id: string,
  sale: string,
  now: number,
): ParseResult {
  const { region, entry, productUuid, body } = RAW_GIVEAWAYS[adapter.store];
  const text = body(id, sale);
  if (adapter.mode === "batch") return adapter.parseBatch(text, [id], region);
  if (entry) return adapter.parseListing(text, region, entry(id));
  return adapter.parseDetail!(
    text,
    region,
    adapter.detailRequest!(id, region, { productUuid }),
    now,
  );
}
