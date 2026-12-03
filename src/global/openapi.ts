import { igdbAttributionRef } from "../catalog/openapi";
import { IGDB_POPULARITY_TYPES } from "./hourly";
import { CHARTS } from "./steam";

const text = { type: "string" };
const int = { type: "integer" };
const nullableInt = { type: ["integer", "null"] };
const credit = { type: "object", properties: { label: text, url: { type: "string", format: "uri" } } };
const view = {
  name: "view", in: "query",
  description: "`display` requires the display entitlement. It adds raw Steam player counts and, on game rank lookups, available IGDB popularity.",
  schema: { type: "string", enum: ["rank", "display"], default: "rank" },
};
const trend = {
  type: ["object", "null"],
  description: "Our trend: the 24 h peak against the average daily peak of the prior 7 days. Null with under 3 days of history.",
  properties: {
    score: { type: "integer", minimum: -100, maximum: 100 },
    label: { enum: ["rising", "steady", "falling"] },
    change_7d_pct: { type: "number" },
  },
};
const ranked = {
  type: "object",
  required: ["rank", "steam_appid", "game_id", "rank_change_1d", "rank_change_7d", "trend"],
  properties: {
    rank: { type: "integer", minimum: 1, description: "Our rank by 24 h peak sampled Steam players." },
    steam_appid: int,
    game_id: { type: ["string", "null"], format: "uuid" },
    rank_change_1d: { ...nullableInt, description: "Positions gained since yesterday's snapshot (top 2,000 only)." },
    rank_change_7d: { ...nullableInt, description: "Positions gained since the snapshot 7 days ago (top 2,000 only)." },
    trend,
    display: {
      type: "object",
      description: "Attribution-display only; never for resale. Requires the display entitlement.",
      properties: {
        usage: { const: "attribution-display-only" },
        attribution: credit,
        players: {
          type: "object",
          properties: { now: int, peak_24h: int, peak_7d: int, peak_30d: int, sampled_at: { type: "string", format: "date-time" } },
        },
      },
    },
  },
};
const chartParam = { name: "chart", in: "path", required: true, schema: { type: "string", enum: CHARTS } };
const pathParam = (name: string) => ({ name, in: "path", required: true, schema: text });

type KeyOperation = (summary: string, schema: unknown, extra: Record<string, unknown>) => unknown;
type AdminOperation = (summary: string, schema: unknown) => unknown;

export function globalOpenApiPaths(keyOp: KeyOperation, adminOp: AdminOperation) {
  return {
    "/v1/ranks": {
      get: keyOp("Global ranks and trend scores from our own Steam player sampling", {
        type: "object",
        properties: {
          data: { type: "array", items: ranked },
          meta: { type: "object", properties: { limit: int, offset: int, as_of: { type: "string", format: "date-time" } } },
          attribution: { type: "object" },
        },
      }, {
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
          { name: "offset", in: "query", schema: { type: "integer", minimum: 0, maximum: 4_900, default: 0 } },
          view,
        ],
      }),
    },
    "/v1/games/{id}/rank": {
      get: keyOp("A game's Global rank, trend and official chart positions", {
        type: "object",
        properties: {
          data: {
            type: "object",
            properties: {
              game_id: { type: "string", format: "uuid" },
              ranking: { oneOf: [ranked, { type: "null" }] },
              charts: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    chart: { enum: CHARTS }, period: { type: "string", format: "date" }, rank: int,
                    last_week_rank: nullableInt, source: credit,
                  },
                },
              },
              display_popularity: {
                type: "object",
                description: "IGDB popularity for internal display only. Requires view=display and the display entitlement.",
                required: ["usage", "attribution", "igdb"],
                properties: {
                  usage: { const: "attribution-display-only" },
                  attribution: igdbAttributionRef,
                  igdb: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: { type: { enum: Object.values(IGDB_POPULARITY_TYPES) }, rank: int, value: { type: "number" } },
                    },
                  },
                },
              },
            },
          },
          attribution: { type: "object", properties: { igdb: { ...igdbAttributionRef, description: "Present for attributed IGDB popularity in the entitled display view." } } },
        },
      }, { parameters: [pathParam("id"), view] }),
    },
    "/v1/charts/{chart}": {
      get: keyOp("The latest official Steam chart: positions as credited facts", {
        type: "object",
        properties: {
          data: {
            type: "object",
            properties: {
              chart: { enum: CHARTS },
              period: { type: "string", format: "date" },
              fetched_at: { type: "string", format: "date-time" },
              entries: {
                type: "array",
                items: {
                  type: "object",
                  properties: { rank: int, steam_appid: int, game_id: { type: ["string", "null"] }, last_week_rank: nullableInt },
                },
              },
            },
          },
          attribution: { type: "object" },
        },
      }, { parameters: [chartParam] }),
    },
    "/v1/ranks/status": {
      get: adminOp("Global sampler status: Steam calls and D1 rows written per day", { type: "object" }),
    },
  };
}
