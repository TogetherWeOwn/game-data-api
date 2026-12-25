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
  body: (id: string, sale: string, confirmation?: string) => string;
}

/**
 * A giveaway of a 19.99 game as each store sends it, for the stores whose adapters read the sale
 * price from a JSON number. `sale` goes into the text as characters, because JSON.stringify cannot
 * write a number that is already rounded to 0. `confirmation` is the number that confirms the
 * giveaway, for the stores in CONFIRMING_NUMBER.
 */
export const RAW_GIVEAWAYS: Record<string, RawGiveaway> = {
  steam: {
    region: US,
    id: (n) => String(991000 + n),
    body: (id, sale, confirmation = "100") =>
      `{"${id}":{"success":true,"data":{"price_overview":{"currency":"USD","initial":1999,"final":${sale},"discount_percent":${confirmation},"initial_formatted":"$19.99","final_formatted":"$0.00"}}}}`,
  },
  battlenet: {
    region: US,
    id: (n) => String(881000 + n),
    entry: () => ({
      key: "battlenet|family|US|diablo-iv",
      url: "https://us.shop.battle.net/en-us/family/diablo-iv",
    }),
    body: (id, sale, confirmation = "100") =>
      `1:{"slug":"game-${id}","title":"Game","productIds":[${id}],"price":{"currency":"USD","fullAmount":"$$19.99","discountAmount":null,"rawDiscountAmount":19.99,"raw":${sale},"discountPercentage":${confirmation},"virtualCurrency":false}}`,
  },
  epic: {
    region: US,
    id: (n) => hex(661000 + n, 32),
    entry: () => ({
      key: "epic:us:full:editions:0",
      url: "https://store.epicgames.com/graphql",
    }),
    body: (id, sale, confirmation = "1999") =>
      `{"data":{"Catalog":{"searchStore":{"paging":{"count":40,"total":1},"elements":[{"id":"${id}","title":"Game","price":{"totalPrice":{"discountPrice":${sale},"originalPrice":1999,"discount":${confirmation},"currencyCode":"USD","currencyInfo":{"decimals":2},"fmtPrice":{"originalPrice":"$19.99","discountPrice":"$0.00"}}},"promotions":null,"effectiveDate":"2023-05-23T17:00:00.000Z","expiryDate":null}]}}}}`,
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
    body: (id, sale, confirmation = "100") =>
      `[{"product_title":"${id}","base_srp":19.99,"discounted_srp":${sale},"discount_rate":${confirmation},"currency_code":"USD"}]`,
  },
  discover: {
    region: DE,
    id: (n) => `raw-game-${n}`,
    productUuid: "00000000-0000-4000-8000-000000000001",
    body: (_id, sale, confirmation = "100") =>
      `{"sellableProductDetail":{"productId":"00000000-0000-4000-8000-000000000001","isOutOfStock":false,"skus":[{"pricing":{"price":1999,"currency":"EUR","discount":${confirmation},"finalPrice":${sale},"promotionEndDate":null},"availableCountries":["DE"]}]}}`,
  },
  ubisoft: {
    region: FR,
    id: (n) => hex(0x1000 + n, 24),
    entry: () => ({ key: "ubisoft:fr:games", url: "https://store.ubisoft.com" }),
    // The paid second hit satisfies the page's own currency check.
    body: (id, sale, confirmation = "100") =>
      `{"nbHits":2,"hits":[{"id":"${id}","name":"Game","product_type":"Games","availability":1,"price":{"EUR":${sale}},"default_price":{"EUR":19.99},"promotion_percentage":${confirmation}},{"id":"${hex(1, 24)}","name":"Paid","product_type":"Games","availability":1,"price":{"EUR":9.99},"default_price":{"EUR":9.99}}]}`,
  },
};

/** The same giveaway from the stores that send the sale price as text and confirm it by number. */
const TEXT_PRICE_GIVEAWAYS: Record<string, RawGiveaway> = {
  gamersgate: {
    region: US,
    id: (n) => String(12344 + n),
    entry: () => ({
      key: "gamersgate:us:full:p1",
      url: "https://www.gamersgate.com/api/games/?page=1",
    }),
    body: (id, _sale, confirmation = "100") =>
      `{"page_number":"1","number_of_pages":1,"catalog":[{"id":${id},"name":"Test","raw_price":"0.00","price":"$ 0.00","baseprice":"$ 19.99","discount_percent":${confirmation},"currency_code":"USD"}]}`,
  },
  ea: {
    region: US,
    id: (n) => `synthetic/raw-game-${n}`,
    entry: () => ({ key: "ea:list:us:0", url: "https://drop-api.ea.com/games" }),
    body: (id, sale, percentage = "100") =>
      eaListBody([{ id, sale: sale === "0" ? "0.00" : sale, percentage }]),
  },
};

/**
 * Numbers that no store can mean as a discount percentage. JSON.parse reads the ones with a
 * fraction as whole numbers and the ones with a power of 400 as infinite.
 */
export const MALFORMED_PERCENTAGES = [
  "4503599627370496.1",
  "-4503599627370496.1",
  "4.5035996273704961e15",
  "-45035996273704961E-1",
  "9007199254740990.6",
  "2251799813685248.1",
  "2251799813685247.1",
  "9007199254740992.1",
  "1e400",
  "-1e400",
  "-100",
];

/** A $19.99 product in EA's API. `sale` is the text it shows and `percentage` a JSON number. */
export interface EaSale {
  id: string;
  sale: string;
  percentage: string;
}

const eaPrice = ({ sale, percentage }: EaSale) =>
  `{"currency":"USD","displayTotal":"$19.99","displayTotalWithDiscount":"$${sale}","discountPercentage":${percentage}}`;

export function eaListBody(sales: EaSale[]): string {
  const items = sales.map(
    (sale) =>
      `{"slug":"${sale.id.slice(10)}","title":"Game","isFreeToPlay":false,"franchiseSlug":"synthetic","price":${eaPrice(sale)}}`,
  );
  return `{"totalItems":${sales.length},"items":[${items.join(",")}]}`;
}

/** The detail page of one game. Edition ids look like game:edition and add-on ids like game/addon. */
export function eaDetailBody(gameId: string, sales: EaSale[]): string {
  const slug = (sale: EaSale) => sale.id.slice(gameId.length + 1);
  const editions = sales
    .filter(({ id }) => id[gameId.length] === ":")
    .map(
      (sale) => `{"slug":"${slug(sale)}","name":"Edition","isFree":false,"price":${eaPrice(sale)}}`,
    );
  const addons = sales
    .filter(({ id }) => id[gameId.length] === "/")
    .map(
      (sale) =>
        `{"slug":"${slug(sale)}","title":"Add-on","addonType":{"slug":"expansion"},"price":${eaPrice(sale)}}`,
    );
  return `{"slug":"${gameId.slice(10)}","name":"Game","isFreeToPlay":false,"platformDetails":[{"slug":"EA-APP","editions":[${editions.join(",")}]}],"addonsInfo":{"items":[${addons.join(",")}]}}`;
}

const GIVEAWAYS = { ...RAW_GIVEAWAYS, ...TEXT_PRICE_GIVEAWAYS };

/** The number each store sends to confirm the giveaway: a percentage, or Epic's cents off. */
export const CONFIRMING_NUMBER: Readonly<Record<string, number>> = {
  steam: 100,
  battlenet: 100,
  epic: 1999,
  fortuna: 100,
  discover: 100,
  ubisoft: 100,
  gamersgate: 100,
  ea: 100,
};

/** JSON literals for a whole number of at least two digits. JSON.parse returns it for every one. */
export function literalsReadAs(whole: number): { exact: string[]; rounded: string[] } {
  const digits = String(whole);
  const zeros = "0".repeat(20);
  const nines = "9".repeat(20);
  const scientific = `${digits[0]}.${digits.slice(1)}`;
  const shortest = (write: (repeat: number) => string) => {
    let repeat = 1;
    while (Number(write(repeat)) !== whole) repeat += 1;
    return write(repeat);
  };
  return {
    exact: [
      digits,
      `${digits}.0`,
      `${digits}.${zeros}`,
      `${scientific}e${digits.length - 1}`,
      `0.${digits}E+${digits.length}`,
      `${digits}${zeros}e-20`,
    ],
    rounded: [
      `${whole - 1}.${nines}`,
      `${digits}.${zeros}1`,
      `${scientific}${zeros}1e${digits.length - 1}`,
      `0.${whole - 1}${nines}E+${String(whole - 1).length}`,
      `${whole - 1}${nines}e-20`,
      `${digits}${zeros}1e-21`,
      shortest((repeat) => `${whole - 1}.${"9".repeat(repeat)}`),
      shortest((repeat) => `${digits}.${"0".repeat(repeat)}1`),
    ],
  };
}

/** Epic's amounts are whole numbers of 10^-decimals major units. Raw amounts are kept as text. */
export interface EpicAmounts {
  id: string;
  currency: string;
  decimals: number;
  originalPrice: string;
  discount?: string;
  shown: string;
  sale?: { discountPrice: string; shown: string };
}

/** A search page or free-games feed. Each offer is a giveaway unless it has a `sale`. */
export function epicBody(offers: EpicAmounts[]): string {
  const elements = offers.map(
    ({ id, currency, decimals, originalPrice, discount = originalPrice, shown, sale }) =>
      `{"id":"${id}","title":"Game","price":{"totalPrice":{"discountPrice":${sale?.discountPrice ?? "0"},"originalPrice":${originalPrice},"discount":${discount},"currencyCode":"${currency}","currencyInfo":{"decimals":${decimals}},"fmtPrice":{"originalPrice":"${shown}","discountPrice":"${sale?.shown ?? "0"}"}}},"promotions":null,"effectiveDate":"2023-05-23T17:00:00.000Z","expiryDate":null}`,
  );
  return `{"data":{"Catalog":{"searchStore":{"paging":{"count":40,"total":${offers.length}},"elements":[${elements.join(",")}]}}}}`;
}

/** A Steam giveaway in Japan. Steam sends ¥1 as 100. */
export function steamYenBody(id: string, initial: string, yen: number): string {
  return `{"${id}":{"success":true,"data":{"price_overview":{"currency":"JPY","initial":${initial},"final":0,"discount_percent":100,"initial_formatted":"¥ ${yen}","final_formatted":"¥ 0"}}}}`;
}

export function rawGiveaway(store: string, n: number, confirmation?: string) {
  const { region, id } = GIVEAWAYS[store];
  return { region, id: id(n), body: GIVEAWAYS[store].body(id(n), "0", confirmation) };
}

export function parseRawGiveaway(
  adapter: StoreAdapter,
  id: string,
  sale: string,
  now: number,
  confirmation?: string,
  edit = (body: string) => body,
): ParseResult {
  const { region, entry, productUuid, body } = GIVEAWAYS[adapter.store];
  const text = edit(body(id, sale, confirmation));
  if (adapter.mode === "batch") return adapter.parseBatch(text, [id], region);
  if (entry) return adapter.parseListing(text, region, entry(id));
  return adapter.parseDetail!(
    text,
    region,
    adapter.detailRequest!(id, region, { productUuid }),
    now,
  );
}
