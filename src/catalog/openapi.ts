import { IGDB_URL } from "./attribution";
import { PROVIDERS } from "./model";

const text = { type: "string" };
const names = { type: "array", items: text };
export const igdbUrlSchema = {
  type: "string", format: "uri",
  description: 'Attribution link to the game when known. Show it as "View on IGDB.com".',
};
export const igdbAttributionRef = { $ref: "#/components/schemas/IgdbAttribution" };
export const igdbAttributionSchema = {
  type: "object",
  description: "Pass this credit through wherever you present IGDB data. Show Data from IGDB with a link to url and include game_url when supplied.",
  required: ["source", "url"],
  properties: {
    source: { const: "IGDB" },
    url: { type: "string", format: "uri", const: IGDB_URL },
    game_url: { type: "string", format: "uri", description: "The game's IGDB page, when known." },
  },
};
const credit = {
  type: "object",
  required: ["label", "url"],
  properties: { label: text, url: { type: "string", format: "uri" } },
};
const game = {
  type: "object",
  required: ["id", "slug", "external_ids"],
  properties: {
    id: { type: "string", format: "uuid" },
    slug: text,
    igdb_url: igdbUrlSchema,
    external_ids: {
      type: "object", propertyNames: { enum: PROVIDERS }, additionalProperties: names,
      description: "Cross-store identifier mapping. The optional igdb key is an identifier reference only.",
    },
    attribution: { ...igdbAttributionRef, "x-internal": true, description: "Present in the entitled display view when the game has IGDB data." },
    display: {
      "x-internal": true,
      type: "object",
      description: "Internal display only. Requires the display entitlement and is included on search or a lookup with view=display.",
      properties: {
        name: text,
        source: { enum: ["igdb", "steam", "gog"] },
        usage: { const: "attribution-display-only" },
        attribution: { oneOf: [igdbAttributionRef, credit] },
        metadata: {
          type: ["object", "null"],
          properties: {
            first_release_date: { type: ["integer", "null"], description: "Unix timestamp in seconds." },
            genres: names,
            platforms: names,
            cover_url: { type: ["string", "null"], format: "uri", description: "Signed, expiring Game Data API URL for the IGDB cover." },
            screenshot_urls: { type: "array", items: { type: "string", format: "uri" }, description: "Signed, expiring Game Data API URLs for IGDB screenshots." },
          },
        },
      },
    },
  },
};

const pathParam = (name: string, schema: object = text) => ({ name, in: "path", required: true, schema });
const view = {
  name: "view", in: "query", "x-internal": true, description: "The display view requires the display entitlement.",
  schema: { type: "string", enum: ["mapping", "display"], default: "mapping" },
};
const gameResult = { type: "object", required: ["data"], properties: { data: game } };
type KeyOperation = (
  summary: string, schema: unknown, extra: Record<string, unknown>,
) => { responses: Record<string, unknown> };

export function catalogOpenApiPaths(keyOp: KeyOperation) {
  function lookup(summary: string, parameters: unknown[], redirect = false) {
    const operation = keyOp(summary, gameResult, { parameters: [...parameters, view] });
    return {
      get: {
        ...operation,
        responses: {
          ...operation.responses,
          "400": { description: "Invalid lookup parameters." },
          "404": { description: "No game matches the identifier." },
          ...(redirect ? {
            "307": {
              description: "Historical slug. Follow the Location header.",
              headers: { Location: { schema: text, example: "/v1/games/slug/elden-ring" } },
            },
          } : {}),
        },
      },
    };
  }
  return {
    "/v1/games": {
      get: keyOp("Search game names by prefix", {
        type: "object", properties: { data: { type: "array", items: game } },
      }, {
        description: "Name search requires the internal display entitlement.",
        parameters: [
          { name: "q", in: "query", required: true, schema: { type: "string", minLength: 1, maxLength: 128 } },
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 50, default: 20 } },
        ],
      }),
    },
    "/v1/games/{id}": lookup("Find a game by catalog ID", [pathParam("id", { type: "string", format: "uuid" })]),
    "/v1/games/slug/{slug}": lookup("Find a game by slug", [pathParam("slug")], true),
    "/v1/games/external/{provider}/{externalId}": lookup("Find a game by store or IGDB ID", [
      { ...pathParam("provider", { type: "string", enum: PROVIDERS, "x-internal-enum": ["igdb"] }), description: "Direct lookup by IGDB ID requires the display entitlement." },
      pathParam("externalId"),
    ]),
  };
}
