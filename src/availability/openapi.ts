import { MARKETS, PLATFORMS, STORES } from "./model";

const text = { type: "string" };
const platform = { type: "string", enum: PLATFORMS };
const store = { type: "string", enum: STORES };
const market = { type: "string", enum: MARKETS };
const gameId = { type: "string", format: "uuid" };
const source = { name: text, url: { type: "string", format: "uri" } };

const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: "object", properties, required, additionalProperties: false,
});
const nullable = (schema: object) => ({ oneOf: [schema, { type: "null" }] });
const array = (items: object) => ({ type: "array", items });

const product = object({ store, namespace: { enum: ["app", "product"] }, id: text });
const discovery = object({ product, platform, source: object(source) });
const releaseSource = object({ kind: { enum: ["store", "publisher_announcement"] }, ...source });
const release = nullable({
  oneOf: [
    object({ date: { type: "string", format: "date" }, source: releaseSource }),
    object({ time: { type: "string", format: "date-time" }, source: releaseSource }),
  ],
});
const availability = object({
  product, market, platform,
  status: { enum: ["upcoming", "available", "delisted", "unknown"] },
  checked_at: { type: "string", format: "date-time", description: "When the storefront evidence was checked." },
  source: object(source),
  release,
});

type KeyOperation = (
  summary: string, schema: unknown, extra: Record<string, unknown>,
) => { responses: Record<string, unknown> };

export function availabilityOpenApiPaths(keyOp: KeyOperation) {
  function lookup(summary: string, result: object, description: string, filters: Record<string, object> = {}) {
    const operation = keyOp(summary, object({ data: result }), {
      description,
      parameters: [
        { name: "id", in: "path", required: true, schema: gameId },
        ...Object.entries(filters).map(([name, schema]) => ({ name, in: "query", schema })),
      ],
    });
    return { get: {
      ...operation,
      responses: {
        ...operation.responses,
        "400": { description: "Invalid catalog ID or filter." },
        "404": { description: "No game matches the catalog ID." },
      },
    } };
  }
  return {
    "/v1/games/{id}/platforms": lookup("Discover store-observed platforms",
      object({ game_id: gameId, platforms: array(discovery) }),
      "Available on all plans. Returns one observation per mapped store product and platform."),
    "/v1/games/{id}/availability": lookup("Get regional store availability and release dates",
      object({
        game_id: gameId, coverage: { enum: ["observed", "unknown"] },
        store: nullable(store), market: nullable(market), platform: nullable(platform),
        availability: array(availability),
      }),
      "Requires Starter or higher. Each result describes one exact store product, market and platform. Unknown coverage returns an empty list. Date-only facts have no implied time or timezone. A date-time retains the source offset.",
      { store, market, platform }),
  };
}
