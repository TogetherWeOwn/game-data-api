// Five synthetic stores for the refresh call replay (#389). No name, id or price comes from a real store.
// A price depends only on the seed, the product, the region and the time, so two runs see the same store.

export const HOUR = 3_600_000;
export const STORES = ["steam", "xbox", "gog", "psn", "ea"];

/** 0 to 1, from the parts alone. */
export function chance(...parts) {
  let hash = 0x811c9dc5;
  const text = parts.join("|");
  for (let at = 0; at < text.length; at += 1)
    hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193);
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return ((hash ^ (hash >>> 16)) >>> 0) / 2 ** 32;
}

/** The bucket rule of src/prices/engine.ts, needed to give some Xbox buckets several parts. */
function bucketOf(id) {
  let hash = 0x811c9dc5;
  for (let at = 0; at < id.length; at += 1) hash = Math.imul(hash ^ id.charCodeAt(at), 0x01000193);
  return (hash >>> 0) % 128;
}

const list = (count, make) => Array.from({ length: count }, (_, n) => make(n));

function xboxProducts() {
  const wanted = list(128, (bucket) => (bucket % 8 === 3 ? 220 : 8));
  const ids = [];
  for (let n = 0; wanted.some((left) => left > 0); n += 1) {
    const id = `9SYN${n.toString(36).toUpperCase().padStart(8, "0")}`;
    if (wanted[bucketOf(id)] > 0) {
      wanted[bucketOf(id)] -= 1;
      ids.push(id);
    }
  }
  return ids.sort();
}

const gog = (from, count) => list(count, (n) => String(1_500_000_000 + from + n * 7));
const psn = (letter, count) =>
  list(
    count,
    (n) => `UP9000-SYNT${String(n).padStart(5, "0")}_00-SYN${letter}${String(n).padStart(12, "0")}`,
  );

export const PRODUCTS = {
  steam: list(2000, (n) => String(10_000 + n * 7)),
  xbox: xboxProducts(),
  gog: { game: gog(0, 1150), dlc: gog(100_000, 220), pack: gog(200_000, 80) },
  psn: { ps5: psn("A", 80), ps4: psn("B", 80), addOns: psn("C", 40) },
  ea: list(25, (n) => `series-${n % 9}/game-${n}`),
};
const PSN_ALL = Object.values(PRODUCTS.psn).flat();
const PSN_GRIDS = {
  "3f772501-f6f8-49b7-abac-874a88ca4897": null, // deals
  "4cbf39e2-5749-4970-ba81-93a489e4570c": PRODUCTS.psn.ps5,
  "30e3fe35-8f2d-4496-95bc-844f56952e3c": PRODUCTS.psn.ps4,
  "51c9aa7a-c0c7-4b68-90b4-328ad11bf42e": PRODUCTS.psn.addOns,
};
const PSN_PAGE = 100;
const GAME_PASS = PRODUCTS.xbox.filter((_, n) => n % 60 === 0);

const ZERO_DECIMALS = new Set(["JPY", "KRW"]);
const CURRENCY = {
  steam: { us: "USD", gb: "GBP", de: "EUR", jp: "JPY", br: "BRL", ca: "CAD" },
  xbox: { us: "USD", gb: "GBP", de: "EUR", jp: "JPY", br: "BRL", ca: "CAD" },
  gog: { us: "USD", gb: "GBP", de: "EUR", jp: "USD", br: "BRL", ca: "CAD" },
  psn: { us: "USD", gb: "GBP", de: "EUR", jp: "JPY", kr: "KRW" },
  ea: {
    us: "USD",
    ca: "CAD",
    gb: "GBP",
    de: "EUR",
    pl: "PLN",
    se: "SEK",
    dk: "DKK",
    no: "NOK",
    au: "AUD",
    nz: "NZD",
    jp: "JPY",
    kr: "KRW",
    br: "BRL",
  },
};
const text = (minor, currency) =>
  ZERO_DECIMALS.has(currency) ? String(minor) : (minor / 100).toFixed(2);
const PSN_TEXT = {
  USD: (amount) => `$${amount}`,
  GBP: (amount) => `£${amount}`,
  EUR: (amount) => `${amount.replace(".", ",")} €`,
  JPY: (amount) => `¥${amount}`,
  KRW: (amount) => `${amount}원`,
};

const PERIOD = 36 * HOUR;
const CUTS = [10, 20, 25, 33, 50, 75];

export function makeWorld(seed) {
  const offset = (store, id) => Math.floor(chance(seed, "offset", store, id) * PERIOD);
  const cut = (store, id, period) =>
    chance(seed, "sale", store, id, period) < 0.25
      ? CUTS[Math.floor(chance(seed, "cut", store, id, period) * CUTS.length)]
      : 0;

  /** What the store charges at that moment. Sales start and end at the edge of a 36 hour period. */
  function price(store, region, id, at) {
    const shift = offset(store, id);
    const period = Math.floor((at + shift) / PERIOD);
    const percent = cut(store, id, period);
    const initial = 499 + 500 * Math.floor(chance(seed, "base", store, id) * 13);
    const final = percent === 0 ? initial : Math.round((initial * (100 - percent)) / 100);
    return {
      currency: CURRENCY[store][region],
      initial,
      final,
      discount: Math.round((1 - final / initial) * 100),
      ends: percent === 0 ? null : (period + 1) * PERIOD - shift,
      rejected: chance("rejected", store, region, id) < 1 / 400,
    };
  }

  /** When the price at that moment began. */
  function changedAt(store, id, at) {
    const shift = offset(store, id);
    const period = Math.floor((at + shift) / PERIOD);
    return cut(store, id, period) === cut(store, id, period - 1)
      ? -Infinity
      : period * PERIOD - shift;
  }

  const onSale = (store, ids, at) => ids.filter((id) => price(store, "us", id, at).ends !== null);

  /** Which store, region and products an address asks for. */
  function identify({ url, body }) {
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname === "store.steampowered.com") {
      if (pathname !== "/api/appdetails") return { store: "steam", page: url };
      return {
        store: "steam",
        region: searchParams.get("cc"),
        products: searchParams.get("appids").split(","),
      };
    }
    if (hostname === "displaycatalog.mp.microsoft.com")
      return {
        store: "xbox",
        region: searchParams.get("market").toLowerCase(),
        products: searchParams.get("bigIds").split(","),
      };
    const page = `${url} ${body ?? ""}`;
    if (hostname === "emerald.xboxservices.com")
      return { store: "xbox", region: searchParams.get("locale").slice(-2).toLowerCase(), page };
    if (hostname === "catalog.gog.com")
      return { store: "gog", region: searchParams.get("countryCode").toLowerCase(), page };
    if (hostname === "api.gog.com") return { store: "gog", region: "us", page };
    if (hostname === "web.np.playstation.com") return { store: "psn", page };
    if (hostname === "drop-api.ea.com")
      return { store: "ea", region: searchParams.get("override-country-code").toLowerCase(), page };
    throw new Error(`no synthetic store for ${hostname}`);
  }

  function steamBody(region, ids, at) {
    const known = new Set(PRODUCTS.steam);
    const scale = CURRENCY.steam[region] === "JPY" ? 100 : 1;
    return Object.fromEntries(
      ids.map((id) => {
        if (!known.has(id)) return [id, { success: false }];
        const { currency, initial, final, discount, rejected } = price("steam", region, id, at);
        return [
          id,
          {
            success: true,
            data: {
              price_overview: {
                currency: rejected ? "XXX" : currency,
                initial: initial * scale,
                final: final * scale,
                discount_percent: discount,
                initial_formatted: "",
                final_formatted: text(final, currency),
              },
            },
          },
        ];
      }),
    );
  }

  function xboxBody(region, ids, at) {
    return {
      Products: ids.map((id) => {
        const { currency, initial, final, rejected } = price("xbox", region, id, at);
        const major = (minor) => Number(text(minor, currency));
        return {
          ProductId: id,
          ProductKind: "Game",
          LocalizedProperties: [{ ProductTitle: `Synthetic ${id}` }],
          DisplaySkuAvailabilities: [
            {
              Availabilities: [
                {
                  Actions: ["Browse", "Purchase"],
                  OrderManagementData: {
                    Price: {
                      CurrencyCode: rejected ? "XXX" : currency,
                      ListPrice: major(final),
                      MSRP: major(initial),
                    },
                  },
                },
              ],
            },
          ],
        };
      }),
    };
  }

  const emeraldDate = (at) => {
    const [date, time] = new Date(at).toISOString().split("T");
    const [year, month, day] = date.split("-");
    return `${month}/${day}/${year} ${time.slice(0, 8)}`;
  };
  function browseBody(region, body, at) {
    const asked = JSON.parse(body);
    const filters = JSON.parse(atob(asked.Filters));
    const ids = filters.Price ? onSale("xbox", PRODUCTS.xbox, at).slice(0, 100) : GAME_PASS;
    const skip = asked.EncodedCT ? JSON.parse(atob(asked.EncodedCT)).SkipCount : 0;
    const next = skip + 25;
    return {
      ids: ids.slice(skip, next),
      json: {
        channels: {
          BROWSE: {
            totalItems: ids.length,
            encodedCT: btoa(
              JSON.stringify({
                HasMore: next < ids.length,
                SkipCount: next,
                TotalCount: ids.length,
              }),
            ),
          },
        },
        productSummaries: ids.slice(skip, next).map((id) => {
          const { currency, initial, final, ends, rejected } = price("xbox", region, id, at);
          return {
            productId: id,
            productKind: "GAME",
            title: `Synthetic ${id}`,
            includedWithPassesProductIds: [],
            specificPrices: {
              purchaseable: [
                {
                  eligibilityInfo: { eligibility: "None" },
                  currency: rejected ? "XXX" : currency,
                  listPrice: Number(text(final, currency)),
                  msrp: Number(text(initial, currency)),
                  ...(ends !== null && { endDateUtc: emeraldDate(ends) }),
                },
              ],
            },
          };
        }),
      },
    };
  }

  function gogBody(params, at) {
    const region = params.get("countryCode").toLowerCase();
    const all = PRODUCTS.gog[params.get("productType").slice(3)];
    const from = (Number(params.get("page")) - 1) * 100;
    const ids = all.slice(from, from + 100);
    return {
      ids,
      json: {
        pages: Math.ceil(all.length / 100),
        productCount: all.length,
        products: ids.map((id) => {
          const { currency, initial, final, rejected } = price("gog", region, id, at);
          const money = (minor) => ({
            amount: text(minor, currency),
            currency: rejected ? "XXX" : currency,
          });
          return {
            id,
            slug: `synthetic-${id}`,
            title: `Synthetic ${id}`,
            productType: "game",
            productState: "default",
            price: { finalMoney: money(final), baseMoney: money(initial) },
          };
        }),
      },
    };
  }

  function psnBody(params, region, at) {
    const asked = JSON.parse(params.get("variables"));
    const show = (minor, currency) => PSN_TEXT[currency](text(minor, currency));
    if (params.get("operationName") !== "categoryGridRetrieve") {
      const id = asked.productId;
      const { currency, initial, final, discount, ends } = price("psn", region, id, at);
      return {
        ids: [id],
        json: {
          data: {
            productRetrieve: {
              id,
              name: `Synthetic ${id}`,
              webctas: [
                {
                  type: "ADD_TO_CART",
                  price: {
                    basePrice: show(initial, currency),
                    basePriceValue: initial,
                    discountedPrice: show(final, currency),
                    discountedValue: final,
                    currencyCode: currency,
                    endTime: ends === null ? null : String(ends),
                    discountText: discount > 0 ? `-${discount}%` : null,
                    isFree: false,
                    isTiedToSubscription: false,
                    serviceBranding: ["NONE"],
                  },
                },
              ],
            },
          },
        },
      };
    }
    // Half of the products stay on the deals grid, so it always has a second page.
    const all =
      PSN_GRIDS[asked.id] ??
      PSN_ALL.filter((id, n) => n % 2 === 0 || price("psn", "us", id, at).ends !== null);
    const ordered = asked.sortBy?.isAscending === false ? all.toReversed() : all;
    const { offset } = asked.pageArgs;
    const size = Math.min(PSN_PAGE, asked.pageArgs.size);
    const ids = ordered.slice(offset, offset + size);
    return {
      ids,
      json: {
        data: {
          categoryGridRetrieve: {
            products: ids.map((id) => {
              const { currency, initial, final, discount, rejected } = price("psn", region, id, at);
              return {
                id,
                name: `Synthetic ${id}`,
                storeDisplayClassification: "FULL_GAME",
                price: {
                  basePrice: rejected ? "1 XXX" : show(initial, currency),
                  discountedPrice: show(final, currency),
                  discountText: discount > 0 ? `-${discount}%` : null,
                  isFree: false,
                  // One deal in ten has a member price that only its product page shows.
                  upsellServiceBranding:
                    discount > 0 && chance(seed, "member", id) < 0.1 ? ["PS_PLUS"] : ["NONE"],
                  upsellText: null,
                },
              };
            }),
            pageInfo: {
              offset,
              size,
              totalCount: all.length,
              isLast: offset + size >= all.length,
            },
          },
        },
      },
    };
  }

  const eaPrice = (region, id, at) => {
    const { currency, initial, final, discount, rejected } = price("ea", region, id, at);
    return {
      displayTotal: rejected ? "not a price" : text(initial, currency),
      displayTotalWithDiscount: text(final, currency),
      discountPercentage: discount,
      currency,
    };
  };
  function eaBody(pathname, params, region, at) {
    if (pathname === "/game/list") {
      const offset = Number(params.get("offset"));
      const ids = PRODUCTS.ea.slice(offset, offset + 20);
      return {
        ids,
        json: {
          totalItems: PRODUCTS.ea.length,
          items: ids.map((id) => {
            const [franchiseSlug, slug] = id.split("/");
            return {
              slug,
              franchiseSlug,
              title: `Synthetic ${id}`,
              price: eaPrice(region, id, at),
            };
          }),
        },
      };
    }
    const slug = pathname.slice("/game/".length);
    const id = PRODUCTS.ea.find((product) => product.endsWith(`/${slug}`));
    return {
      ids: [`${id}:standard`],
      json: {
        slug,
        name: `Synthetic ${id}`,
        platformDetails: [
          {
            slug: "EA-APP",
            editions: [
              { slug: "standard", name: "Standard Edition", price: eaPrice(region, id, at) },
            ],
          },
        ],
      },
    };
  }

  /** The answer at that moment, and the products it prices. */
  function answer({ url, headers = {}, body }, at) {
    const { hostname, pathname, searchParams } = new URL(url);
    const { store, region, products } = identify({ url, body });
    if (store === "steam")
      return products === undefined
        ? { ids: [], json: { success: 1, results_html: "", total_count: 0 } }
        : { ids: products, json: steamBody(region, products, at) };
    if (store === "xbox")
      return products === undefined
        ? browseBody(region, body, at)
        : { ids: products, json: xboxBody(region, products, at) };
    if (hostname === "api.gog.com") return { ids: [], json: { _embedded: { items: [] } } };
    if (store === "gog") return { ...gogBody(searchParams, at), tagged: true };
    if (store === "psn")
      return psnBody(
        searchParams,
        headers["x-psn-store-locale-override"].slice(-2).toLowerCase(),
        at,
      );
    return { ...eaBody(pathname, searchParams, region, at), tagged: true };
  }

  return { answer, changedAt, identify, price };
}
