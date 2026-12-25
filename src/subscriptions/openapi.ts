import { PLANS, PLATFORMS, REGION, SERVICES } from "./model";

const text = { type: "string" };
const properties = {
  game_id: { ...text, format: "uuid" },
  igdb_id: {
    ...text,
    description: "IGDB.com identifier used only to join this store membership to a game.",
  },
  service: { ...text, enum: SERVICES },
  region: { ...text, const: REGION },
  plan: { ...text, enum: PLANS },
  platform: { ...text, enum: PLATFORMS },
  store: { ...text, enum: ["xbox", "ea", "ubisoft", "psn", "appstore"] },
  store_id: text,
  store_concept_id: {
    ...text,
    description: "PlayStation's concept identifier, shared by editions when supplied.",
  },
  streaming_supported: {
    type: "boolean",
    description: "Storefront streaming support when reported.",
  },
  source_url: { ...text, format: "uri" },
  first_seen: {
    ...text,
    format: "date-time",
    description:
      "First observation in the current membership period. For game-pass, the first observation of the retained row, which does not change when a game leaves and returns.",
  },
  last_verified: {
    ...text,
    format: "date-time",
    description: "Last successful storefront observation.",
  },
};
const data = {
  type: "array",
  items: {
    type: "object",
    additionalProperties: false,
    properties,
    required: Object.keys(properties).filter(
      (key) => key !== "store_concept_id" && key !== "streaming_supported",
    ),
  },
};
const region = {
  name: "region",
  in: "query",
  description: "US storefront. Case-insensitive.",
  schema: { ...text, pattern: "^[Uu][Ss]$", default: REGION },
};
const response = (paged: boolean) => ({
  type: "object",
  required: paged ? ["data", "next"] : ["data"],
  properties: {
    data,
    ...(paged
      ? {
          next: {
            type: ["string", "null"],
            description: "Pass as cursor with the same service and platform.",
          },
        }
      : {}),
  },
});
type KeyOperation = (
  summary: string,
  schema: unknown,
  extra: Record<string, unknown>,
  status: string,
  errors: Record<string, unknown>,
) => unknown;

export function subscriptionOpenApiPaths(keyOp: KeyOperation) {
  const errors = {
    "400": { description: "Invalid filter or identifier." },
    "404": { description: "Unknown service or game." },
  };
  return {
    "/v1/subscriptions/{service}/games": {
      get: keyOp(
        "List verified US subscription memberships from a service",
        response(true),
        {
          description:
            "Requires the internal display entitlement. Each row represents one store ID, plan and platform. Results are ordered by platform, plan and store ID, with up to 100 rows per page.",
          parameters: [
            { name: "service", in: "path", required: true, schema: { ...text, enum: SERVICES } },
            region,
            { name: "platform", in: "query", schema: { ...text, enum: PLATFORMS } },
            { name: "cursor", in: "query", schema: { ...text, maxLength: 384 } },
          ],
        },
        "200",
        errors,
      ),
    },
    "/v1/games/{id}/subscriptions": {
      get: keyOp(
        "List verified US subscription memberships for a catalog game",
        response(false),
        {
          description:
            "Requires the internal display entitlement. The game identifier is the Game Data API UUID.",
          parameters: [
            { name: "id", in: "path", required: true, schema: { ...text, format: "uuid" } },
            region,
          ],
        },
        "200",
        errors,
      ),
    },
  };
}
