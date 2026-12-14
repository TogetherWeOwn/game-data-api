import { igdbAttributionRef, igdbUrlSchema } from "../catalog/openapi";
import { ADAPTERS } from "../prices/engine";
import { BATCH_IDS_MAX } from "../prices/read";
import { DEALS_LIMIT_MAX } from "./deals";
import { ALL_REGIONS } from "./stores";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const text = { type: "string" };
const error = (description: string) => ({
  description,
  content: { "application/json": { schema: ref("Error") } },
});
const region = { type: "string", enum: [...ALL_REGIONS].sort() };
const stores = { type: "string", enum: Object.keys(ADAPTERS) };
const nullableInt = { type: ["integer", "null"] };

export const priceAgeProperties = {
  fetched_at: {
    type: "string",
    format: "date-time",
    description:
      "UTC time of the source fetch that produced this observation. An unchanged confirmation can advance `checkedAt` while this timestamp stays the same.",
  },
  checked_ago_seconds: {
    type: "integer",
    minimum: 0,
    description:
      "Whole seconds since the last successful confirmation, measured when the response was generated. Cached GET responses may be up to 60 seconds old. For price history, the age is measured from the recorded observation.",
  },
};

const offer = {
  type: "object",
  description:
    "One store product's price in one region: the `Price` fields plus the store and its own product page.",
  allOf: [ref("Price")],
  required: ["store", "storeName", "productId", "storeUrl"],
  properties: {
    store: stores,
    storeName: text,
    productId: text,
    edition: {
      type: ["string", "null"],
      description:
        "The product's edition (for example `standard`, `deluxe`), only on a game's prices and only where its catalog entry supplies one for this store, product and region. Absent when not supplied; null when supplied as unknown.",
    },
    platform: {
      type: ["string", "null"],
      description:
        "The platform the product runs on (for example `pc`, `console`), under the same rule as `edition`.",
    },
    storeUrl: {
      type: "string",
      format: "uri",
      description:
        "The store's own product page (no affiliate tag); for a store whose pages need a slug we have not read yet (GOG), its catalog page.",
    },
  },
};
const gamePrices = {
  type: "object",
  required: ["id", "offers", "summary"],
  properties: {
    id: { type: "string", format: "uuid" },
    igdb_url: igdbUrlSchema,
    attribution: { ...igdbAttributionRef, description: "Present when IGDB maps the game." },
    offers: {
      type: "array",
      items: offer,
      description:
        "Resellable offers only; per region: priced first, then by currency and final price.",
    },
    summary: {
      type: "array",
      description:
        "Per region and currency: the cheapest current offer and the lowest all-time price of any offer.",
      items: {
        type: "object",
        required: ["region", "currency", "exponent", "lowest", "historicalLow"],
        properties: {
          region: text,
          currency: text,
          exponent: nullableInt,
          lowest: {
            type: ["object", "null"],
            required: [
              "store",
              "productId",
              "finalMinor",
              "initialMinor",
              "discountPercent",
              ...Object.keys(priceAgeProperties),
            ],
            properties: {
              store: text,
              productId: text,
              finalMinor: { type: "integer" },
              initialMinor: nullableInt,
              discountPercent: nullableInt,
              ...priceAgeProperties,
            },
          },
          historicalLow: {
            type: ["object", "null"],
            properties: {
              store: text,
              productId: text,
              finalMinor: { type: "integer" },
              since: { type: ["string", "null"], format: "date-time" },
            },
          },
        },
      },
    },
  },
};

type KeyOperation = (
  summary: string,
  schema: unknown,
  extra: Record<string, unknown>,
) => { responses: Record<string, unknown> };

const withErrors = (
  operation: { responses: Record<string, unknown> },
  errors: Record<string, unknown>,
) => ({
  ...operation,
  responses: { ...operation.responses, ...errors },
});

export function offerOpenApiPaths(keyOp: KeyOperation) {
  const regionParam = {
    name: "region",
    in: "query",
    schema: region,
    description: "One region only (all regions when absent).",
  };
  return {
    "/v1/games/{id}/prices": {
      get: withErrors(
        keyOp(
          "Every resellable store offer for a game: price per region, checked time, lows and store link",
          {
            type: "object",
            required: ["data"],
            properties: {
              data: {
                ...gamePrices,
                required: [...gamePrices.required, "region"],
                properties: { ...gamePrices.properties, region: { type: ["string", "null"] } },
              },
            },
          },
          {
            description:
              "Amounts are integers in ISO 4217 minor units. Responses may be up to 60 seconds old.",
            parameters: [
              {
                name: "id",
                in: "path",
                required: true,
                schema: { type: "string", format: "uuid" },
              },
              regionParam,
            ],
          },
        ),
        {
          "400": error("Bad game ID or region."),
          "404": error("No game has this ID (`game_not_found`)."),
        },
      ),
    },
    "/v1/games/prices": {
      post: withErrors(
        keyOp(
          `Batch lookup of game offers for up to ${BATCH_IDS_MAX} games`,
          {
            type: "object",
            required: ["region", "items"],
            properties: {
              region: { type: ["string", "null"] },
              items: {
                type: "array",
                description: "One per distinct id, in request order.",
                items: {
                  type: "object",
                  required: ["id", "prices"],
                  properties: {
                    id: text,
                    prices: { oneOf: [gamePrices, { type: "null" }] },
                    error: {
                      type: "string",
                      enum: ["game_not_found", "invalid_game_id"],
                      description: "Set when `prices` is null.",
                    },
                  },
                },
              },
            },
          },
          {
            description:
              "One request: rate limited and counted against the monthly quota as one unit, whatever the id count. Lows carry the all-time low only; `months12` and `months3` are null (use `GET /v1/games/{id}/prices` for them).",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["ids", "region"],
                    properties: {
                      ids: {
                        type: "array",
                        items: text,
                        minItems: 1,
                        description: `Catalog game IDs; at most ${BATCH_IDS_MAX} distinct after trimming and lower-casing (repeats are dropped).`,
                      },
                      region,
                    },
                  },
                },
              },
            },
          },
        ),
        {
          "400": error(
            "No ids (`ids_required`), over the limit (`too_many_ids`), no region (`region_required`), more than 3,000 store offers (`too_many_offers`), bad region or JSON.",
          ),
        },
      ),
    },
    "/v1/deals": {
      get: withErrors(
        keyOp(
          "Current discounts on resellable offers, keyset paged",
          {
            type: "object",
            required: ["sort", "items", "next"],
            properties: {
              sort: text,
              items: {
                type: "array",
                items: {
                  ...offer,
                  required: [...offer.required, "gameId"],
                  properties: {
                    ...offer.properties,
                    gameId: { type: ["string", "null"], format: "uuid" },
                    igdb_url: igdbUrlSchema,
                  },
                },
              },
              next: {
                type: ["string", "null"],
                description: "Pass as `cursor` for the next page; null on the last page.",
              },
            },
          },
          {
            description:
              "An offer whose price is stale or changed after the page was chosen is left out, so a page can hold fewer than `limit` items: " +
              "follow `next` until it is null. `gameId` is null when no catalog game maps the product. Responses may be up to 60 seconds old.",
            parameters: [
              { name: "store", in: "query", schema: stores },
              regionParam,
              {
                name: "currency",
                in: "query",
                schema: { type: "string", pattern: "^[A-Z]{3}$" },
                description: "Required with `max_price` or `sort=price`.",
              },
              {
                name: "min_discount",
                in: "query",
                schema: { type: "integer", minimum: 1, maximum: 100, default: 1 },
              },
              {
                name: "max_price",
                in: "query",
                schema: { type: "integer", minimum: 0 },
                description: "Highest final price in minor units of `currency`.",
              },
              {
                name: "sort",
                in: "query",
                schema: {
                  type: "string",
                  enum: ["discount", "price", "recent"],
                  default: "discount",
                },
              },
              {
                name: "limit",
                in: "query",
                schema: { type: "integer", minimum: 1, maximum: DEALS_LIMIT_MAX, default: 50 },
              },
              { name: "cursor", in: "query", schema: text },
            ],
          },
        ),
        {
          "400": error(
            "Bad filter, sort, limit or cursor; `currency_required` for `max_price` or `sort=price` without a currency.",
          ),
        },
      ),
    },
  };
}
