import { IGDB_URL } from "./attribution";
import { MAX_MAPPING_BATCH_BYTES, MAX_MAPPING_BATCH_IDS, PROVIDERS } from "./model";
import { PRODUCT_KINDS, PRODUCT_NAMESPACES, RELATIONSHIPS, RELATIONSHIP_STORES } from "./relationships";

const text = { type: "string" };
const gameId = { type: "string", format: "uuid" };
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
const mapping = {
  type: "object",
  required: ["id", "slug", "external_ids"],
  properties: {
    id: gameId,
    slug: text,
    igdb_url: igdbUrlSchema,
    external_ids: {
      type: "object", propertyNames: { enum: PROVIDERS }, additionalProperties: names,
      description: "Cross-store identifier mapping. The optional igdb key is an identifier reference only.",
    },
  },
};
const game = {
  ...mapping,
  properties: {
    ...mapping.properties,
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

const storeId = {
  type: "object",
  required: ["provider", "external_id"],
  properties: { provider: { type: "string", enum: PROVIDERS.filter((provider) => provider !== "igdb") }, external_id: text },
};

const pathParam = (name: string, schema: object = text) => ({ name, in: "path", required: true, schema });
const view = {
  name: "view", in: "query", "x-internal": true, description: "The display view requires the display entitlement.",
  schema: { type: "string", enum: ["mapping", "display"], default: "mapping" },
};
const gameResult = { type: "object", required: ["data"], properties: { data: game } };

function object(properties: Record<string, unknown>) {
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

const product = object({
  namespace: { enum: PRODUCT_NAMESPACES },
  id: text,
  kind: { enum: PRODUCT_KINDS },
});
const relationshipsResult = object({
  data: object({
    game_id: { ...gameId, description: "Current canonical catalog ID, including when requested through an older ID." },
    relationships: {
      type: "array", items: object({
        store: { enum: RELATIONSHIP_STORES },
        relation: {
          enum: RELATIONSHIPS,
          description: "dlc_for identifies separately purchasable DLC, edition_of identifies a variant of the base game, and contains identifies a member of an edition or bundle.",
        },
        subject: product,
        object: product,
        source_url: { type: "string", format: "uri", description: "Official storefront listing for the subject." },
        source_market: { const: "US" },
        checked_on: { type: "string", format: "date" },
      }),
    },
  }),
});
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
  const relationships = keyOp("Find official store product relationships for a game", relationshipsResult, {
    description: "Starter, Pro and Business. Returns observed DLC, edition and bundle edges from supported stores. An empty list means no verified edges for this game. The observation market and date do not imply current availability.",
    parameters: [pathParam("id", gameId)],
  });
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
    "/v1/games/{id}": lookup("Find a game by catalog ID", [pathParam("id", gameId)]),
    "/v1/games/{id}/relationships": {
      get: {
        ...relationships,
        responses: {
          ...relationships.responses,
          "400": { description: "Invalid catalog game ID." },
          "404": { description: "Unknown catalog game ID." },
        },
      },
    },
    "/v1/games/mappings": {
      post: keyOp("Resolve a batch of store product IDs to game mappings", {
        type: "object", required: ["items"],
        properties: {
          items: {
            type: "array", minItems: 1, maxItems: MAX_MAPPING_BATCH_IDS,
            description: "One item per submitted ID, in input order, including duplicates. Hits use the current canonical game.",
            items: {
              ...storeId,
              required: [...storeId.required, "mapping"],
              properties: {
                ...storeId.properties,
                mapping: { oneOf: [mapping, { type: "null" }], description: "Null when the product has no mapping." },
                error: { type: "string", const: "game_not_found", description: "Present when mapping is null." },
              },
            },
          },
        },
      }, {
        description: `One metered request on any plan. Submit store IDs only. The JSON body may be up to ${MAX_MAPPING_BATCH_BYTES} bytes. Credit identifiers to IGDB.com when a mapping includes an IGDB reference.`,
        requestBody: {
          required: true,
          content: { "application/json": { schema: {
            type: "object", required: ["ids"],
            properties: { ids: { type: "array", minItems: 1, maxItems: MAX_MAPPING_BATCH_IDS, items: storeId } },
          } } },
        },
      }),
    },
    "/v1/games/slug/{slug}": lookup("Find a game by slug", [pathParam("slug")], true),
    "/v1/games/external/{provider}/{externalId}": lookup("Find a game by store or IGDB ID", [
      { ...pathParam("provider", { type: "string", enum: PROVIDERS, "x-internal-enum": ["igdb"] }), description: "Direct lookup by IGDB ID requires the display entitlement." },
      pathParam("externalId"),
    ]),
  };
}
