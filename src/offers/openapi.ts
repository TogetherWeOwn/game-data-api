import { igdbAttributionRef } from "../catalog/openapi";
import { ADAPTERS } from "../prices/engine";
import { ALL_REGIONS } from "./stores";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const text = { type: "string" };
const error = (description: string) => ({ description, content: { "application/json": { schema: ref("Error") } } });
const region = { type: "string", enum: [...ALL_REGIONS].sort() };
const stores = { type: "string", enum: Object.keys(ADAPTERS) };
const nullableInt = { type: ["integer", "null"] };

const offer = {
  type: "object",
  description: "One store product's price in one region: the `Price` fields plus the store and its own product page.",
  allOf: [ref("Price")],
  required: ["store", "storeName", "productId", "storeUrl"],
  properties: { store: stores, storeName: text, productId: text, storeUrl: { type: "string", format: "uri", description: "The store's own product page (no affiliate tag); for a store whose pages need a slug we have not read yet (GOG), its catalog page." } },
};
const gamePrices = {
  type: "object",
  required: ["id", "offers", "summary"],
  properties: {
    id: { type: "string", format: "uuid" },
    attribution: { ...igdbAttributionRef, description: "Present when IGDB maps the game. Show \"View on IGDB.com\" linking `game_url` when supplied." },
    offers: { type: "array", items: offer, description: "Resellable offers only; per region: priced first, then by currency and final price." },
    summary: {
      type: "array",
      description: "Per region and currency: the cheapest current offer and the lowest all-time price of any offer.",
      items: {
        type: "object",
        required: ["region", "currency", "exponent", "lowest", "historicalLow"],
        properties: {
          region: text, currency: text, exponent: nullableInt,
          lowest: { type: ["object", "null"], properties: { store: text, productId: text, finalMinor: { type: "integer" }, initialMinor: nullableInt, discountPercent: nullableInt } },
          historicalLow: { type: ["object", "null"], properties: { store: text, productId: text, finalMinor: { type: "integer" }, since: { type: ["string", "null"], format: "date-time" } } },
        },
      },
    },
  },
};

type KeyOperation = (summary: string, schema: unknown, extra: Record<string, unknown>) => { responses: Record<string, unknown> };

const withErrors = (operation: { responses: Record<string, unknown> }, errors: Record<string, unknown>) => ({
  ...operation, responses: { ...operation.responses, ...errors },
});

export function offerOpenApiPaths(keyOp: KeyOperation) {
  const regionParam = { name: "region", in: "query", schema: region, description: "One region only (all regions when absent)." };
  return {
    "/v1/games/{id}/prices": {
      get: withErrors(
        keyOp("Every resellable store offer for a game: price per region, checked time, lows and store link", {
          type: "object", required: ["data"],
          properties: {
            data: {
              ...gamePrices, required: [...gamePrices.required, "region"],
              properties: { ...gamePrices.properties, region: { type: ["string", "null"] } },
            },
          },
        }, {
          description: "Amounts are integers in ISO 4217 minor units. Responses may be up to 60 seconds old.",
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }, regionParam],
        }),
        { "400": error("Bad game ID or region."), "404": error("No game has this ID (`game_not_found`).") },
      ),
    },
  };
}
