import { API_ERRORS } from "../api-errors";
import { igdbAttributionRef, igdbUrlSchema } from "../catalog/openapi";
import { BLEND_SIZE, BLEND_WEIGHTS } from "./blend";
import { IGDB_POPULARITY_TYPES } from "./hourly";
import { CHARTS } from "./steam";

const text = { type: "string" };
const int = { type: "integer" };
const nullableInt = { type: ["integer", "null"] };
const credit = {
  type: "object",
  properties: { label: text, url: { type: "string", format: "uri" } },
};
const view = {
  name: "view",
  in: "query",
  "x-internal": true,
  description:
    "`display` requires the display entitlement. It adds raw Steam player counts and, on game rank lookups, available IGDB popularity and Twitch live viewers.",
  schema: { type: "string", enum: ["rank", "display"], default: "rank" },
};
const trend = {
  type: ["object", "null"],
  description:
    "Our trend: the 24 h peak against the average daily peak of the prior 7 days. Null with under 3 days of history.",
  required: ["score", "label", "change_7d_pct"],
  properties: {
    score: { type: "integer", minimum: -100, maximum: 100 },
    label: { enum: ["rising", "steady", "falling"] },
    change_7d_pct: { type: "number" },
  },
};
const steamTrendDescription =
  "Starter, Pro and Business responses include `steam_trend` with the latest Steam sample time, sample count and trend direction. The sample count covers the 24 hours ending at that sample. The direction is null when fewer than three of the previous seven UTC days have samples.";
const steamTrend = {
  type: "object",
  description: steamTrendDescription,
  required: ["direction", "sample_count_24h", "observed_days_7d", "sampled_at"],
  properties: {
    direction: { enum: ["rising", "steady", "falling", null] },
    sample_count_24h: {
      ...int,
      minimum: 0,
      maximum: 64,
      description:
        "Number of retained Steam observations in the 24-hour peak window ending at sampled_at.",
    },
    observed_days_7d: {
      ...int,
      minimum: 0,
      maximum: 7,
      description:
        "Days with at least one observation among the previous seven UTC dates. Missing days contribute no value to the baseline.",
    },
    sampled_at: {
      type: "string",
      format: "date-time",
      description:
        "Time of the latest successful Steam observation, which can differ from the blended snapshot time.",
    },
  },
};
const ranked = {
  type: "object",
  required: ["rank", "steam_appid", "game_id", "rank_change_1d", "rank_change_7d", "trend"],
  properties: {
    rank: {
      type: "integer",
      minimum: 1,
      description: "Our rank by 24 h peak sampled Steam players.",
    },
    steam_appid: int,
    game_id: { type: ["string", "null"], format: "uuid" },
    igdb_url: igdbUrlSchema,
    rank_change_1d: {
      ...nullableInt,
      description:
        "Positions gained since yesterday's daily UTC snapshot. Null with no prior rank.",
    },
    rank_change_7d: {
      ...nullableInt,
      description:
        "Positions gained since the daily UTC snapshot seven days ago. Null with no prior rank.",
    },
    trend,
    steam_trend: steamTrend,
    display: {
      "x-internal": true,
      type: "object",
      description: "Attribution-display only; never for resale. Requires the display entitlement.",
      properties: {
        usage: { const: "attribution-display-only" },
        attribution: credit,
        players: {
          type: "object",
          properties: {
            now: int,
            peak_24h: int,
            peak_7d: int,
            peak_30d: int,
            sampled_at: { type: "string", format: "date-time" },
          },
        },
      },
    },
  },
};
const nullableNumber = { type: ["number", "null"] };
const weights = Object.entries(BLEND_WEIGHTS)
  .map(([source, weight]) => `${source} ${weight}`)
  .join(", ");
const blendDescription = `Our Global score from 0 to 100: each source's rank r in its pool of n scores 100 * (1 - ln r / ln(n + 1)), and the score is the weighted sum (${weights}; a missing source counts 0). Steam: our rank by sampled 24 h peak players (top 2,000). IGDB: rank in each popularity type (top 500). Twitch is not an input. Snapshots are hourly; changes compare with the snapshots nearest before 24 h and 7 days earlier. A subject outside that earlier top ${BLEND_SIZE.toLocaleString("en-US")} has a null rank change, and its score change is measured from that list's lowest score, so it is a lower bound.`;
const blendEntry = {
  type: "object",
  description: blendDescription,
  required: [
    "rank",
    "game_id",
    "steam_appid",
    "score",
    "rank_change_24h",
    "rank_change_7d",
    "score_change_24h",
    "score_change_7d",
  ],
  properties: {
    rank: {
      type: "integer",
      minimum: 1,
      maximum: BLEND_SIZE,
      description: "Our Global rank by score.",
    },
    game_id: {
      type: ["string", "null"],
      format: "uuid",
      description: "Null for a Steam app with no catalog game yet.",
    },
    igdb_url: igdbUrlSchema,
    steam_appid: { ...nullableInt, description: "The game's best-ranked Steam app, if any." },
    score: { type: "number", minimum: 0, maximum: 100 },
    rank_change_24h: {
      ...nullableInt,
      description: "Positions gained since the snapshot 24 h earlier.",
    },
    rank_change_7d: {
      ...nullableInt,
      description: "Positions gained since the snapshot 7 days earlier.",
    },
    score_change_24h: nullableNumber,
    score_change_7d: nullableNumber,
    steam_trend: {
      ...steamTrend,
      type: ["object", "null"],
      description: `${steamTrendDescription} Null when the entry has no eligible Steam sample (no app, no positive peak, or the latest sample is over 26 hours old).`,
    },
  },
};
const globalChartResponse = (trending: boolean) => ({
  type: "object",
  required: trending ? ["data", "attribution"] : ["data", "meta", "attribution"],
  properties: {
    data: {
      type: "object",
      required: ["chart", "as_of", "entries", ...(trending ? ["window", "compared_to"] : [])],
      properties: {
        chart: { const: trending ? "global-trending" : "global-top" },
        ...(trending
          ? {
              window: { enum: ["24h", "7d"] },
              compared_to: {
                type: ["string", "null"],
                format: "date-time",
                description: "The earlier snapshot; null (and no entries) until one exists.",
              },
            }
          : {}),
        as_of: { type: "string", format: "date-time" },
        entries: { type: "array", items: blendEntry },
      },
    },
    ...(trending
      ? {}
      : {
          meta: {
            type: "object",
            required: ["limit", "offset"],
            properties: { limit: int, offset: int },
          },
        }),
    attribution: { type: "object" },
  },
});
const chartParam = {
  name: "chart",
  in: "path",
  required: true,
  schema: { type: "string", enum: CHARTS },
};
const pathParam = (name: string) => ({
  name,
  in: "path",
  required: true,
  schema: { ...text, format: "uuid" },
});

function beforeFirstSnapshot(operation: unknown) {
  const op = operation as { responses: Record<string, unknown> };
  return {
    ...op,
    responses: {
      ...op.responses,
      "404": {
        description:
          "`chart_not_found`: no fresh Global snapshot yet (before the first hourly snapshot, or none in the last 3 hours).",
        content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
      },
    },
  };
}

type KeyOperation = (
  summary: string,
  schema: unknown,
  extra: Record<string, unknown>,
  status?: string,
) => { responses: Record<string, { description: string }> };
type AdminOperation = (summary: string, schema: unknown) => unknown;

export function globalOpenApiPaths(keyOp: KeyOperation, adminOp: AdminOperation) {
  const retiredChart = keyOp(
    "Retired official Steam chart list",
    { $ref: "#/components/schemas/Error" },
    {
      deprecated: true,
      description: API_ERRORS.chart_list_retired[1],
      parameters: [chartParam],
    },
    String(API_ERRORS.chart_list_retired[0]),
  );
  retiredChart.responses["410"].description = "The chart list is gone (`chart_list_retired`).";

  return {
    "/v1/ranks": {
      get: keyOp(
        "Global ranks and trend scores from our own Steam player sampling",
        {
          type: "object",
          required: ["data", "meta", "attribution"],
          properties: {
            data: { type: "array", items: ranked },
            meta: {
              type: "object",
              required: ["limit", "offset", "as_of"],
              properties: {
                limit: int,
                offset: int,
                as_of: { type: "string", format: "date-time" },
              },
            },
            attribution: { type: "object" },
          },
        },
        {
          description: steamTrendDescription,
          parameters: [
            {
              name: "limit",
              in: "query",
              schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
            },
            {
              name: "offset",
              in: "query",
              schema: { type: "integer", minimum: 0, maximum: 4_900, default: 0 },
            },
            view,
          ],
        },
      ),
    },
    "/v1/games/{id}/rank": {
      get: keyOp(
        "A game's Global rank, trend and official chart positions",
        {
          type: "object",
          required: ["data", "attribution"],
          properties: {
            data: {
              type: "object",
              required: ["game_id", "global", "ranking", "charts"],
              properties: {
                game_id: { type: "string", format: "uuid" },
                igdb_url: igdbUrlSchema,
                global: {
                  oneOf: [
                    {
                      ...blendEntry,
                      required: [...blendEntry.required, "as_of"],
                      properties: {
                        ...blendEntry.properties,
                        as_of: { type: "string", format: "date-time" },
                      },
                    },
                    { type: "null" },
                  ],
                  description:
                    "Our blended Global score and rank; null outside the current top 1,000 or before the first snapshot.",
                },
                ranking: { oneOf: [ranked, { type: "null" }] },
                charts: {
                  type: "array",
                  description:
                    "The game's best position on each latest official Steam chart within the last 14 days. Each position includes the Steam chart's date, name and link. Empty when none are available.",
                  maxItems: CHARTS.length,
                  items: {
                    type: "object",
                    required: ["chart", "period", "rank", "last_week_rank", "source"],
                    properties: {
                      chart: { enum: CHARTS },
                      period: {
                        type: "string",
                        format: "date",
                        description: "Steam's UTC rollup date or the start of the chart week.",
                      },
                      rank: { ...int, minimum: 1 },
                      last_week_rank: nullableInt,
                      source: { ...credit, required: ["label", "url"] },
                    },
                  },
                },
                display_popularity: {
                  "x-internal": true,
                  type: "object",
                  description:
                    "IGDB popularity for internal display only. Requires view=display and the display entitlement.",
                  required: ["usage", "attribution", "igdb"],
                  properties: {
                    usage: { const: "attribution-display-only" },
                    attribution: igdbAttributionRef,
                    igdb: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          type: { enum: Object.values(IGDB_POPULARITY_TYPES) },
                          rank: int,
                          value: { type: "number" },
                        },
                      },
                    },
                    twitch: {
                      type: "object",
                      description:
                        'Twitch\'s top-100 category position and live viewers and channels summed over the 1,000 most-watched live streams, read hourly. Credit "Live on Twitch" with the supplied link.',
                      properties: {
                        rank: int,
                        live_viewers: int,
                        live_channels: int,
                        updated_at: { type: "string", format: "date-time" },
                        attribution: credit,
                      },
                    },
                  },
                },
              },
            },
            attribution: {
              type: "object",
              properties: {
                igdb: {
                  ...igdbAttributionRef,
                  "x-internal": true,
                  description:
                    "Present for attributed IGDB popularity in the entitled display view.",
                },
              },
            },
          },
        },
        { description: steamTrendDescription, parameters: [pathParam("id"), view] },
      ),
    },
    "/v1/charts/{chart}": { get: retiredChart },
    "/v1/charts/global-top": {
      get: beforeFirstSnapshot(
        keyOp("Our Global top list by blended score", globalChartResponse(false), {
          description: steamTrendDescription,
          parameters: [
            {
              name: "limit",
              in: "query",
              schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
            },
            {
              name: "offset",
              in: "query",
              schema: { type: "integer", minimum: 0, maximum: BLEND_SIZE - 1, default: 0 },
            },
          ],
        }),
      ),
    },
    "/v1/charts/global-trending": {
      get: beforeFirstSnapshot(
        keyOp(
          "Rising games: the largest Global score gains over 24 h or 7 days. Until a snapshot from that far back exists (the first 24 h or 7 days after launch), this answers 200 with `compared_to: null` and no entries.",
          globalChartResponse(true),
          {
            description: steamTrendDescription,
            parameters: [
              {
                name: "window",
                in: "query",
                schema: { type: "string", enum: ["24h", "7d"], default: "24h" },
              },
              {
                name: "limit",
                in: "query",
                schema: { type: "integer", minimum: 1, maximum: 100, default: 50 },
              },
            ],
          },
        ),
      ),
    },
    "/v1/ranks/status": {
      get: adminOp("Global sampler status: Steam calls and D1 rows written per day", {
        type: "object",
      }),
    },
  };
}
