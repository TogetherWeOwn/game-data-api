import {
  API_ERRORS,
  apiErrorDoc,
  HISTORICAL_LOWS_DENIAL,
  SALE_CALENDAR_DENIAL,
  type ApiErrorCode,
} from "./api-errors";
import { ATTRIBUTION, BOARDS, MARKETS, PLATFORM, boardLookupUrl } from "./age-ratings/boards";
import { PRICE_ALERT_LIMITS } from "./alerts/limits";
import { MAX_MAPPING_BATCH_BYTES, MAX_MAPPING_BATCH_IDS } from "./catalog/model";
import {
  EXAMPLE_GAME,
  EXAMPLE_GAME_ID,
  PUBLIC_API_ORIGIN,
  STEAM_WINTER_SALE_2026,
} from "./public-api";
import { PLANS, publicPlans } from "./plans";
import { SALE_CALENDAR_PATH } from "./prices/sale-calendar";
import { REQUIREMENTS_PATH } from "./requirements/route";

const id = EXAMPLE_GAME_ID;
const relationshipGameId = "437c448b-52ee-4ed1-8c08-eac3d87c2384";
const keyId = "abcdefghijklmnop";
const at = "2026-12-01T12:00:00.000Z";
const reset = "2027-01-01T00:00:00.000Z";
const productId = EXAMPLE_GAME.steamAppId;
const igdb_url = EXAMPLE_GAME.igdbUrl;
const store = "steam";
const region = "us";
const product = { store, productId };
const storeUrl = `https://store.steampowered.com/app/${productId}/`;
const price = {
  currency: "USD",
  exponent: 2,
  initialMinor: 5999,
  finalMinor: 3999,
  discountPercent: 33,
};
const provenance = {
  store,
  storeUrl,
  route: "store_api",
  fetchStep: "direct",
  fetchedAt: at,
  apiSellable: true,
  sourceRef: `steam:${productId}`,
};
const low = { finalMinor: price.finalMinor, since: at, sinceExact: true };
const lowStore = { ...product, storeName: "Steam", storeUrl };
const historicalLow = { ...lowStore, finalMinor: price.finalMinor, observedAt: at };
const historicalCurrency = {
  currency: "USD",
  exponent: 2,
  allTime: { ...historicalLow, finalMinor: 2999, observedAt: "2025-11-28T12:00:00.000Z" },
  days90: historicalLow,
};
const historicalStore = { ...lowStore, ...historicalCurrency, saleEvent: null };
const winterSaleWithoutLow = { ...STEAM_WINTER_SALE_2026, low: null };
const paidLows: ErrorExample = [
  "entitlement_required",
  HISTORICAL_LOWS_DENIAL.message,
  HISTORICAL_LOWS_DENIAL.help,
];
const unknownSale: ErrorExample = ["sale_event_not_found", "No started sale event matches that ID"];
const priceAge = { fetched_at: at, checked_ago_seconds: 900 };
const current = { status: "priced", price, changedAt: at, checkedAt: at, ...priceAge };
const offer = {
  region,
  ...current,
  lows: { currency: "USD", trackedSince: at, allTime: low, months12: low, months3: low },
  provenance,
};
const storeOffer = { ...product, storeName: "Steam", storeUrl, ...offer };
const retail = { ...product, prices: [offer] };
const game = { data: { id, slug: "elden-ring", external_ids: { steam: [productId] }, igdb_url } };
const mappingHit = { provider: store, external_id: productId };
const mappingMiss = { provider: "gog", external_id: "9999999999" };
const ratingExample = {
  game_id: "00000000-0000-4000-8000-000000000003",
  platform: PLATFORM,
  attribution: ATTRIBUTION,
};
const ratingScopes = BOARDS.map((board) => ({ board, market: MARKETS[board] }));
const pcRatings = [
  {
    rating: "Mature 17+",
    descriptors: [
      "Blood and Gore",
      "Intense Violence",
      "Nudity",
      "Strong Language",
      "Strong Sexual Content",
      "Use of Drugs and Alcohol",
    ],
    source_url: "https://www.esrb.org/ratings/36949/cyberpunk-2077/",
  },
  {
    rating: "PEGI 18",
    descriptors: ["Violence", "Bad language", "Sex", "In-game purchases"],
    source_url: boardLookupUrl("PEGI", "Cyberpunk 2077"),
  },
  { rating: "USK 18", descriptors: [], source_url: "https://usk.de/usktitle/48018/" },
];
const gamePrices = {
  id,
  igdb_url,
  offers: [storeOffer],
  summary: [
    {
      region,
      currency: "USD",
      exponent: 2,
      lowest: {
        ...product,
        finalMinor: price.finalMinor,
        initialMinor: price.initialMinor,
        discountPercent: price.discountPercent,
        ...priceAge,
      },
      historicalLow: { ...product, finalMinor: price.finalMinor, since: at },
    },
  ],
};
const batchGamePrices = {
  ...gamePrices,
  offers: [{ ...storeOffer, lows: { ...offer.lows, months12: null, months3: null } }],
};
const ranks = {
  ranks: {
    label:
      "Ranks and trend scores: Game Data API, computed from our own samples of Steam player counts",
    notice: "Not affiliated with or endorsed by Valve.",
  },
};
const steam_trend = { direction: null, sample_count_24h: 21, observed_days_7d: 2, sampled_at: at };
const ranked = {
  rank: 20,
  game_id: id,
  steam_appid: Number(productId),
  rank_change_1d: 2,
  rank_change_7d: null,
  trend: null,
  steam_trend,
};
const blend = {
  rank: 12,
  game_id: id,
  steam_appid: Number(productId),
  score: 76.5,
  rank_change_24h: 3,
  rank_change_7d: null,
  score_change_24h: 1.5,
  score_change_7d: null,
  steam_trend,
};
const global = {
  global: {
    label:
      "Global score and ranks: Game Data API, blended from our own Steam player sampling and IGDB popularity ranks",
    notice: "Not affiliated with or endorsed by Valve or IGDB.",
  },
};
const chart = "steam-most-played";
const source = {
  label: "Steam Most Played",
  url: "https://store.steampowered.com/charts/mostplayed",
};
const accountId = `acct_${keyId}`;
const limits = {
  requestsPerMinute: PLANS.free.requestsPerMinute,
  monthlyQuota: PLANS.free.monthlyQuota,
};
const key = {
  id: keyId,
  prefix: `gda_live_${keyId}`,
  name: "My integration",
  last4: "abcd",
  status: "active",
  createdAt: at,
  expiresAt: null,
  revokedAt: null,
};
const issued = { ...key, secret: "shown-once-in-the-real-response" };
const alertId = "00000000-0000-4000-8000-000000000002";
const alertRequest = {
  endpoint: "https://hooks.example.com/price",
  gameId: id,
  store,
  region,
  currency: price.currency,
  targetMinor: 4000,
};
const alert = { ...alertRequest, id: alertId, dropPercent: null, createdAt: at, verifiedAt: at };
const alertEvent = {
  id: `evt_1_${alertId}`,
  type: "price.drop",
  alertId,
  observedAt: at,
  gameId: id,
  store,
  productId,
  storeUrl,
  region,
  currency: price.currency,
  previousMinor: price.initialMinor,
  finalMinor: price.finalMinor,
};

interface Example {
  operationId: string;
  params?: Record<string, string | number | boolean>;
  body?: object;
  response?: object;
  additionalResponses?: Record<string, object>;
  errors?: ErrorExample[];
}

type ErrorExample = [code: ApiErrorCode, message: string, help?: string];
const missing: ErrorExample = [
  "missing_api_key",
  "No API key was sent. Send it as 'Authorization: Bearer <key>'; get a free key at /signup",
  "/docs#authentication",
];
const suspended: ErrorExample = [
  "account_suspended",
  "This account is suspended. Contact support.",
  "/contact",
];
const authLimit: ErrorExample = [
  "too_many_auth_attempts",
  "Too many requests with unrecognised API keys",
];
const managementRate: ErrorExample = [
  "rate_limited",
  "Too many account management requests. Retry after 30 seconds.",
];
const failure: ErrorExample = ["internal_error", "Something went wrong on our side"];
const limiter: ErrorExample = [
  "limiter_unavailable",
  "Request admission is temporarily unavailable",
];
const metered: ErrorExample[] = [
  [
    "rate_limited",
    `Rate limit reached: the Free plan allows ${limits.requestsPerMinute} requests a minute per key. Retry after 30 seconds, or upgrade to Starter for ${PLANS.starter.requestsPerMinute} a minute.`,
    "/pricing",
  ],
  [
    "quota_exceeded",
    `This account has used all ${limits.monthlyQuota.toLocaleString("en-US")} requests of its Free plan for this month; the quota resets at ${reset}. To keep calling now, upgrade to Starter (${PLANS.starter.monthlyQuota.toLocaleString("en-US")} requests a month) from the dashboard.`,
    "/dashboard?plan=starter",
  ],
  limiter,
];
const badGame: ErrorExample = ["invalid_game_id", "id must be a catalog game ID"];
const exampleRequirementsSource = {
  publisher: "Example Publisher",
  url: "https://example.com/game-requirements",
  checked_at: at,
};
const noGame: ErrorExample = ["game_not_found", "Game not found"];
const noChart: ErrorExample = ["chart_not_found", "No data for this chart yet"];
const badLimit: ErrorExample = ["invalid_limit", "limit must be an integer from 1 to 100"];
const noKey: ErrorExample = ["key_not_found", "No key with that id on this account"];
const noAlert: ErrorExample = ["alert_not_found", "No price alert with that ID on this API key"];
const keyRevoked: ErrorExample = ["key_revoked", "This key is already revoked"];
const badJson: ErrorExample = ["invalid_json", "The request body is not valid JSON"];
const tooLarge: ErrorExample = ["body_too_large", "Request bodies are limited to 16384 bytes"];

const examples: Record<string, Example> = {
  "GET /v1/health": {
    operationId: "getHealth",
    response: {
      version: "0.1.0",
      commit: "example-build",
      d1Reachable: true,
      catalog: { steam: { status: "ready", last_completed_at: at, mapped_count: 100 } },
      igdbDump: { status: "disabled: no credentials" },
      prices: {},
      billing: { mode: "off", deploy: "12345.1" },
      battlenetIngestEnabled: false,
      ingestStores: [],
    },
    errors: [
      ["database_unavailable", "Database health check failed"],
      ["schema_unavailable", "Database schema is unavailable"],
    ],
  },
  "GET /v1/openapi.json": {
    operationId: "getOpenApi",
    response: { openapi: "3.1.0", info: { title: "Game Data API", version: "0.1.0" }, paths: {} },
  },
  "GET /v1/status": {
    operationId: "getStatus",
    response: {
      window_start: at,
      window_end: reset,
      endpoints: [{ method: "GET", path: "/v1/health", uptime_pct: 100, p95_latency_ms: 42 }],
      stores: [
        { store, active: true, last_success_at: at, canary: "passing", canary_checked_at: at },
      ],
    },
  },
  "GET /v1/plans": { operationId: "listPlans", response: { data: publicPlans() } },
  [`GET ${REQUIREMENTS_PATH}`]: {
    operationId: "getSystemRequirements",
    params: { appId: "1091500" },
    response: {
      data: {
        steam_app_id: "1091500",
        profiles: [
          {
            tier: { value: "minimum", source: exampleRequirementsSource },
            os: [
              {
                value: { family: "Windows", version: "11", bits: 64 },
                source: exampleRequirementsSource,
              },
            ],
            cpu: [{ value: { clock_ghz: 2.5, cores: 4 }, source: exampleRequirementsSource }],
            gpu: [
              { value: { vram: { amount: 4, unit: "GB" } }, source: exampleRequirementsSource },
            ],
            ram: { value: { amount: 8, unit: "GB" }, source: exampleRequirementsSource },
            storage: {
              value: { amount: 50, unit: "GB", medium: "SSD" },
              source: exampleRequirementsSource,
            },
          },
          {
            tier: { value: "minimum", source: exampleRequirementsSource },
            edition: { value: "Ultimate Edition", source: exampleRequirementsSource },
            product: {
              value: { store: "steam", namespace: "bundle", id: "32470" },
              source: exampleRequirementsSource,
            },
            os: [
              {
                value: { family: "macOS", version: "15.5", or_later: true },
                source: exampleRequirementsSource,
              },
            ],
            cpu: [{ value: { model: "Example chip" }, source: exampleRequirementsSource }],
            ram: { value: { amount: 16, unit: "GB" }, source: exampleRequirementsSource },
            storage: {
              value: {
                amount: 92,
                unit: "GB",
                medium: "SSD",
                storefronts: ["Steam"],
                extra_install_space: true,
              },
              source: exampleRequirementsSource,
            },
            target: {
              value: { fps: 30, resolutions: [{ width: 1440, height: 900 }] },
              source: exampleRequirementsSource,
            },
          },
        ],
      },
    },
    errors: [
      ["invalid_external_id", "Invalid Steam app ID"],
      [
        "entitlement_required",
        "This route needs the 'system_requirements' entitlement on your plan",
      ],
      ["requirements_outside_pilot", "This game is outside the system requirements catalog"],
    ],
  },
  [`GET ${SALE_CALENDAR_PATH}`]: {
    operationId: "listSaleCalendar",
    params: { region, store },
    response: {
      data: [
        {
          ...STEAM_WINTER_SALE_2026,
          name: "Steam Winter Sale 2026",
          store,
          storeName: "Steam",
          region: null,
          state: "upcoming",
          source: {
            name: "Steamworks",
            url: "https://partner.steamgames.com/doc/marketing/upcoming_events/2026_winter_sale",
          },
        },
      ],
      truncated: false,
    },
    errors: [
      ["entitlement_required", SALE_CALENDAR_DENIAL.message, SALE_CALENDAR_DENIAL.help],
      ["region_required", "The sale calendar needs a region"],
      ["invalid_region", "region is not priced by any store"],
      ["invalid_request", "from and to must be UTC dates in YYYY-MM-DD format"],
      ["sale_calendar_unavailable", "The sale calendar is temporarily unavailable"],
    ],
  },
  "GET /v1/exports/{dataset}": {
    operationId: "getBulkExport",
    params: { dataset: "prices" },
    response: {
      status: "ready",
      dataset: "prices",
      format: "ndjson",
      schema_version: 1,
      as_of: at,
      rows: 1000,
      bytes: 390000,
      expires_at: "2026-12-01T12:15:00.000Z",
      download_url: `${PUBLIC_API_ORIGIN}/v1/exports/prices/${id}?expires=1796127300&sig=${"0".repeat(64)}`,
    },
    errors: [
      [
        "entitlement_required",
        "This route needs the 'bulk_exports' entitlement on your plan",
        "/docs#data",
      ],
      ["unknown_export", "Unknown export dataset"],
      ["export_unavailable", "Bulk exports are temporarily unavailable"],
    ],
  },
  "GET /v1/price-alerts": {
    operationId: "listPriceAlerts",
    response: { data: [alert], limits: PRICE_ALERT_LIMITS.starter },
  },
  "POST /v1/price-alerts": {
    operationId: "createPriceAlert",
    body: alertRequest,
    response: {
      data: { ...alert, verifiedAt: null },
      signingSecret: "a".repeat(64),
      challenge: "b".repeat(64),
    },
    errors: [
      ["invalid_request", "Supply exactly one of dropPercent or targetMinor"],
      noGame,
      ["price_alert_limit", "This key can register up to 5 price alerts"],
      badJson,
      tooLarge,
    ],
  },
  "POST /v1/price-alerts/{id}/verify": {
    operationId: "verifyPriceAlert",
    params: { id: alertId },
    response: { data: alert },
    errors: [
      noAlert,
      [
        "price_alert_verification_failed",
        "The endpoint did not return the expected webhook challenge",
      ],
    ],
  },
  "DELETE /v1/price-alerts/{id}": {
    operationId: "deletePriceAlert",
    params: { id: alertId },
    response: { id: alertId, deleted: true },
    errors: [noAlert],
  },
  "GET /v1/price-alerts/deliveries": {
    operationId: "listPriceAlertDeliveries",
    response: {
      data: [
        {
          id: alertEvent.id,
          alertId,
          event: alertEvent,
          state: "delivered",
          attempts: 1,
          lastAttemptAt: Date.parse(at),
          lastHttpStatus: 204,
          lastError: null,
          finishedAt: Date.parse(at),
        },
      ],
      nextCursor: null,
    },
    errors: [["invalid_request", "cursor must be a positive delivery cursor"]],
  },
  "GET /v1/games/{id}": {
    operationId: "getGame",
    params: { id },
    response: game,
    errors: [badGame, noGame],
  },
  "GET /v1/games/{id}/news": {
    operationId: "getGameNews",
    params: { id, kind: "patch", limit: 20 },
    response: {
      game_id: id,
      coverage: { status: "fresh", last_success_at: Date.parse(at) },
      data: [
        {
          source: "Steam",
          source_url: "https://store.steampowered.com/news/app/730/view/123456789",
          title: "Game Update 1.4",
          kind: "patch",
          published_at: Date.parse(at),
          version: "1.4",
          build: null,
          summary: "Update 1.4 reduces the damage value from 30 to 27.",
          changed_value: { metric: "damage", before: "30", after: "27" },
        },
      ],
      next: null,
    },
    additionalResponses: {
      reserved: {
        game_id: id,
        coverage: { status: "fresh", last_success_at: Date.parse(at) },
        data: [
          {
            source: "Steam",
            source_url: "https://store.steampowered.com/news/app/730/view/123456788",
            title: "Hotfix 1.4.1",
            kind: "hotfix",
            published_at: Date.parse(at),
            version: "1.4.1",
            build: null,
          },
        ],
        next: null,
      },
      removed: {
        game_id: id,
        coverage: { status: "stale", last_success_at: Date.parse(at) },
        data: [{ source_url: "https://store.steampowered.com/news/app/730/view/123456787" }],
        next: null,
      },
    },
    errors: [
      badGame,
      noGame,
      ["invalid_news_kind", "kind must be patch, hotfix, event or news"],
      ["invalid_news_cursor", "cursor must be a next cursor for this game and kind"],
      ["invalid_limit", "limit must be an integer from 1 to 100"],
      ["entitlement_required", "This route needs the 'news_read' entitlement on your plan"],
    ],
  },
  "GET /v1/games/{id}/age-ratings": {
    operationId: "getGameAgeRatings",
    params: { id: ratingExample.game_id },
    response: {
      data: {
        ...ratingExample,
        coverage: ratingScopes.map((scope, index) => ({
          ...scope,
          ...pcRatings[index],
          status: "verified",
          checked_at: at,
        })),
      },
    },
    errors: [badGame, noGame],
  },
  "POST /v1/games/{id}/age-ratings": {
    operationId: "requestGameAgeRatings",
    params: { id: ratingExample.game_id },
    response: {
      data: {
        ...ratingExample,
        coverage: ratingScopes.map((scope) => ({ ...scope, status: "pending" })),
      },
    },
    errors: [badGame, noGame],
  },
  "GET /v1/games/{id}/relationships": {
    operationId: "getGameProductRelationships",
    params: { id: relationshipGameId },
    response: {
      data: {
        game_id: relationshipGameId,
        relationships: [
          {
            store: "steam",
            relation: "dlc_for",
            subject: { namespace: "app", id: "2138330", kind: "dlc" },
            object: { namespace: "app", id: "1091500", kind: "base_game" },
            source_url: "https://store.steampowered.com/app/2138330/",
            source_market: "US",
            checked_on: "2026-12-04",
          },
        ],
      },
    },
    errors: [
      badGame,
      noGame,
      [
        "entitlement_required",
        "This route needs the 'product_relationships' entitlement on your plan",
        "/docs#data",
      ],
    ],
  },
  "GET /v1/games/slug/{slug}": {
    operationId: "getGameBySlug",
    params: { slug: game.data.slug },
    response: game,
    errors: [["invalid_slug", "slug must be a catalog slug"], noGame],
  },
  "GET /v1/games/external/{provider}/{externalId}": {
    operationId: "getGameByExternalId",
    params: { provider: store, externalId: productId },
    response: game,
    errors: [
      ["invalid_provider", "Unknown external ID provider"],
      ["invalid_external_id", "Invalid external ID for this provider"],
      noGame,
    ],
  },
  "POST /v1/games/mappings": {
    operationId: "batchGameMappings",
    body: { ids: [mappingHit, mappingMiss] },
    response: {
      items: [
        { ...mappingHit, mapping: game.data },
        { ...mappingMiss, mapping: null, error: "game_not_found" },
      ],
    },
    errors: [
      ["invalid_request", "ids must be a non-empty array of store identifiers"],
      ["too_many_ids", `ids accepts at most ${MAX_MAPPING_BATCH_IDS} store identifiers`],
      ["invalid_provider", "Unknown store ID provider"],
      ["invalid_external_id", "Invalid external ID for this provider"],
      badJson,
      ["body_too_large", `Request bodies are limited to ${MAX_MAPPING_BATCH_BYTES} bytes`],
    ],
  },
  "GET /v1/games/{id}/platforms": {
    operationId: "getGamePlatforms",
    params: { id },
    errors: [badGame, noGame],
    response: {
      data: {
        game_id: id,
        stores: [
          {
            store: "steam",
            product_id: "1091500",
            source: { name: "Steam", url: "https://store.steampowered.com/app/1091500/?cc=us" },
          },
        ],
        platforms: [
          {
            product: { store: "steam", namespace: "app", id: "1091500" },
            platform: "windows",
            source: { name: "Steam", url: "https://store.steampowered.com/app/1091500/" },
          },
        ],
      },
    },
  },
  "GET /v1/games/{id}/availability": {
    operationId: "getGameAvailability",
    params: { id, store: "steam", market: "us", platform: "windows" },
    errors: [
      badGame,
      noGame,
      [
        "entitlement_required",
        "This route needs the 'regional_availability' entitlement on your plan",
        "/docs#data",
      ],
    ],
    response: {
      data: {
        game_id: id,
        coverage: "observed",
        store: "steam",
        market: "us",
        platform: "windows",
        availability: [
          {
            product: { store: "steam", namespace: "app", id: "1091500" },
            market: "us",
            platform: "windows",
            status: "available",
            checked_at: "2026-12-04T23:19:00.000Z",
            source: { name: "Steam", url: "https://store.steampowered.com/app/1091500/?cc=us" },
            purchase: {
              status: "available",
              last_observed_at: "2026-12-05T00:07:00.000Z",
              source: { name: "Steam", url: "https://store.steampowered.com/app/1091500/?cc=us" },
            },
            release: {
              date: "2020-12-09",
              source: {
                kind: "store",
                name: "Steam",
                url: "https://store.steampowered.com/app/1091500/?cc=us",
              },
            },
          },
        ],
      },
    },
  },
  "POST /v1/games/availability": {
    operationId: "batchGameAvailability",
    body: { ids: [id], market: region },
    errors: [
      ["invalid_region", "market must be one supported store region"],
      ["ids_required", "ids must be an array of catalog game IDs"],
      ["too_many_offers", "These games have more than 3000 store offers in us; split the lookup"],
      badJson,
      tooLarge,
      [
        "entitlement_required",
        "This route needs the 'regional_availability' entitlement on your plan",
        "/docs#data",
      ],
    ],
    response: {
      market: region,
      items: [
        {
          id,
          game_id: id,
          availability: [
            {
              store,
              product_id: productId,
              status: "available",
              last_observed_at: at,
              source: { name: "Steam", url: `${storeUrl}?cc=${region}` },
            },
          ],
        },
      ],
    },
  },
  "GET /v1/games/{id}/prices": {
    operationId: "getGamePrices",
    params: { id, region },
    response: { data: { ...gamePrices, region } },
    errors: [badGame, noGame],
  },
  "GET /v1/games/{id}/prices/lows": {
    operationId: "getGameHistoricalLows",
    params: { id, region },
    response: {
      data: {
        id,
        region,
        stores: [historicalStore],
        summary: [{ ...historicalCurrency, saleEvents: [] }],
      },
    },
    errors: [badGame, noGame, paidLows, unknownSale],
  },
  "POST /v1/games/prices": {
    operationId: "batchGamePrices",
    body: { ids: [id], region },
    response: { region, items: [{ id, prices: batchGamePrices }] },
    errors: [["ids_required", "ids must be an array of catalog game IDs"], badJson, tooLarge],
  },
  "GET /v1/deals": {
    operationId: "listDeals",
    params: { region, currency: price.currency, limit: 10 },
    response: { sort: "discount", items: [{ ...storeOffer, gameId: id, igdb_url }], next: null },
    errors: [["currency_required", "max_price and sort=price need a currency"]],
  },
  "GET /v1/ranks": {
    operationId: "listRanks",
    params: { limit: 1 },
    response: {
      data: [{ ...ranked, igdb_url }],
      meta: { limit: 1, offset: 0, as_of: at },
      attribution: ranks,
    },
    errors: [badLimit],
  },
  "GET /v1/games/{id}/rank": {
    operationId: "getGameRank",
    params: { id },
    response: {
      data: {
        game_id: id,
        igdb_url,
        global: { ...blend, as_of: at },
        ranking: ranked,
        charts: [{ chart, period: "2026-12-01", rank: 20, last_week_rank: null, source }],
      },
      attribution: { ...ranks, ...global },
    },
    errors: [badGame, noGame],
  },
  "GET /v1/charts/{chart}": {
    operationId: "getStoreChart",
    params: { chart },
    errors: [
      ["chart_list_retired", API_ERRORS.chart_list_retired[1]],
      ["chart_not_found", "Unknown chart"],
    ],
  },
  "GET /v1/charts/global-top": {
    operationId: "getGlobalTop",
    params: { limit: 1 },
    response: {
      data: { chart: "global-top", as_of: at, entries: [{ ...blend, igdb_url }] },
      meta: { limit: 1, offset: 0 },
      attribution: global,
    },
    errors: [badLimit, noChart],
  },
  "GET /v1/charts/global-trending": {
    operationId: "getGlobalTrending",
    params: { window: "24h", limit: 1 },
    response: {
      data: {
        chart: "global-trending",
        window: "24h",
        as_of: at,
        compared_to: "2026-11-30T12:00:00.000Z",
        entries: [{ ...blend, igdb_url }],
      },
      attribution: global,
    },
    errors: [["invalid_window", "window must be 24h or 7d"], noChart],
  },
  "GET /v1/account": {
    operationId: "getAccount",
    response: {
      account: {
        id: accountId,
        name: "Example Studio",
        email: "dev@example.com",
        plan: "free",
        status: "active",
        limits,
        billing: { customerLinked: false, subscriptionActive: false },
        createdAt: at,
      },
      keyId,
    },
    errors: [managementRate, limiter, ["account_not_found", "No account with that id"]],
  },
  "GET /v1/usage": {
    operationId: "getUsage",
    response: {
      accountId,
      plan: "free",
      period: "2026-12",
      quota: {
        limit: limits.monthlyQuota,
        used: 25,
        reserved: 3,
        remaining: limits.monthlyQuota - 28,
        resetsAt: reset,
      },
      rateLimit: { requestsPerMinute: limits.requestsPerMinute },
      breakdown: { available: true },
    },
    errors: [
      managementRate,
      limiter,
      ["analytics_upstream_error", "Usage analytics are temporarily unavailable"],
      ["analytics_unavailable", "Usage analytics are not configured in this environment"],
    ],
  },
  "GET /v1/keys": {
    operationId: "listKeys",
    response: { data: [key] },
    errors: [managementRate, limiter],
  },
  "POST /v1/keys": {
    operationId: "createKey",
    body: { name: key.name },
    response: { key: issued },
    errors: [
      managementRate,
      limiter,
      badJson,
      tooLarge,
      ["key_limit_reached", "An account can have at most 10 active keys"],
    ],
  },
  "POST /v1/keys/{keyId}/rotate": {
    operationId: "rotateKey",
    params: { keyId },
    body: { graceSeconds: 86400 },
    response: {
      key: { ...issued, id: "pabcdefghijklmno", prefix: "gda_live_pabcdefghijklmno" },
      previousKey: { id: keyId, expiresAt: "2026-12-02T12:00:00.000Z" },
    },
    errors: [
      managementRate,
      limiter,
      badJson,
      tooLarge,
      noKey,
      keyRevoked,
      ["key_already_rotated", "This key was already rotated; rotate its replacement instead"],
      [
        "predecessor_in_grace",
        "This key's predecessor is still in its grace period; revoke it or wait",
      ],
    ],
  },
  "DELETE /v1/keys/{keyId}": {
    operationId: "revokeKey",
    params: { keyId },
    response: { key: { ...key, status: "revoked", revokedAt: at } },
    errors: [
      managementRate,
      limiter,
      noKey,
      keyRevoked,
      ["key_revoke_conflict", "The key could not be revoked. Try again."],
    ],
  },
  "POST /v1/billing/checkout": {
    operationId: "createCheckout",
    body: {
      plan: "starter",
      successUrl: "https://example.com/billing/success",
      cancelUrl: "https://example.com/billing/cancel",
    },
    response: {
      checkoutUrl: "https://checkout.stripe.com/c/pay/cs_example",
      sessionId: "cs_example",
    },
    errors: [
      managementRate,
      limiter,
      ["invalid_plan", "plan must be one of: starter, pro, business"],
      badJson,
      tooLarge,
      ["subscription_exists", "This account already has a subscription"],
      [
        "checkout_on_hold",
        "An earlier payment for this account needs to be checked before a new checkout can open.",
      ],
      ["billing_unavailable", "Billing is not available in this environment"],
      ["billing_busy", "Billing is changing for this account; retry"],
      ["billing_upstream_error", "The payment provider could not be reached"],
    ],
  },
  "GET /v1/prices/{store}": {
    operationId: "listPrices",
    params: { store, region, limit: 1 },
    response: { store, region, items: [{ productId, storeUrl, ...current }], next: productId },
    additionalResponses: { batch: { store, region, items: [retail] } },
    errors: [
      ["region_required", "listing needs a region"],
      ["unknown_store", "Unknown store example"],
    ],
  },
  "GET /v1/prices/{store}/{productId}": {
    operationId: "getPrice",
    params: { ...product, region },
    response: retail,
    errors: [
      ["invalid_product_id", "Invalid steam product id"],
      ["not_tracked", "No steam prices are tracked for 123"],
    ],
  },
  "GET /v1/prices/{store}/{productId}/history": {
    operationId: "getPriceHistory",
    params: { ...product, region, limit: 1 },
    response: {
      ...product,
      region,
      changes: [
        {
          observedAt: at,
          ...priceAge,
          status: current.status,
          price,
          saleEndsAt: null,
          provenance,
        },
      ],
      points: [],
      next: Date.parse(at),
    },
    additionalResponses: {
      noChangesInWindow: { ...product, region, changes: [], points: [], next: null },
      readingWithoutDuration: {
        ...product,
        region,
        changes: [
          {
            observedAt: at,
            ...priceAge,
            status: current.status,
            price,
            saleEndsAt: null,
            provenance,
          },
        ],
        points: [
          {
            observedAt: at,
            status: current.status,
            price,
            saleEndsAt: null,
            conflict: true,
            provenance,
          },
        ],
        next: null,
      },
      unavailable: {
        ...product,
        region,
        changes: [
          {
            observedAt: at,
            ...priceAge,
            status: "unavailable",
            price: null,
            saleEndsAt: null,
            provenance,
          },
        ],
        points: [],
        next: null,
      },
    },
    errors: [
      ["region_required", "history needs a region"],
      ["not_tracked", "No steam prices are tracked for 123 in us"],
    ],
  },
  "GET /v1/prices/{store}/{productId}/lows": {
    operationId: "getProductHistoricalLows",
    params: { ...product, region },
    response: { ...product, region, currencies: [historicalStore] },
    additionalResponses: {
      noObservedSaleLow: {
        ...product,
        region,
        currencies: [{ ...historicalStore, saleEvent: winterSaleWithoutLow }],
      },
      noPricedObservations: { ...product, region, currencies: [] },
    },
    errors: [
      ["region_required", "lows needs a region"],
      ["not_tracked", "No steam prices are tracked for 123 in us"],
      paidLows,
      unknownSale,
    ],
  },
};

export interface OpenApiMedia {
  schema?: object;
  example?: unknown;
  examples?: Record<string, { value: unknown }>;
}

export interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  security?: Record<string, unknown>[];
  parameters?: {
    name: string;
    in: string;
    required?: boolean;
    description?: string;
    schema?: object;
    example?: string | number | boolean;
  }[];
  requestBody?: { required?: boolean; content: Record<string, OpenApiMedia> };
  responses?: Record<
    string,
    { description: string; headers?: object; content?: Record<string, OpenApiMedia> }
  >;
}

function errorExamples(operation: OpenApiOperation, example: Example) {
  const keyAuth = operation.security?.some((scheme) => "apiKey" in scheme);
  const quota = Object.values(operation.responses ?? {}).some((response) =>
    Object.hasOwn(response.headers ?? {}, "RateLimit-Limit"),
  );
  const errors = [
    ...(keyAuth ? [missing, suspended, authLimit] : []),
    ...(quota ? metered : []),
    ...(example.errors ?? []),
    failure,
  ];
  const byStatus: Record<string, Record<string, { value: object }>> = {};
  for (const [code, message, help = apiErrorDoc(code)] of errors) {
    const status = API_ERRORS[code][0];
    (byStatus[status] ??= {})[code] = {
      value: { error: { code, message, referenceId: id, help: PUBLIC_API_ORIGIN + help } },
    };
  }
  return byStatus;
}

export function addOpenApiExamples(paths: Record<string, Record<string, unknown>>): void {
  for (const [path, methods] of Object.entries(paths)) {
    for (const [method, raw] of Object.entries(methods)) {
      const example = examples[`${method.toUpperCase()} ${path}`];
      if (!example) continue;
      const operation = raw as OpenApiOperation;
      operation.operationId = example.operationId;
      operation.parameters = operation.parameters?.map((parameter) => {
        const value = example.params?.[parameter.name];
        return value === undefined ? parameter : { ...parameter, example: value };
      });
      if (operation.requestBody && example.body) {
        operation.requestBody.content["application/json"].example = example.body;
      }
      for (const [status, response] of Object.entries(operation.responses ?? {})) {
        if (!status.startsWith("2") || !example.response) continue;
        const media = response.content?.["application/json"];
        if (!media || media.examples) continue;
        media.examples = Object.fromEntries(
          Object.entries({ default: example.response, ...example.additionalResponses }).map(
            ([name, value]) => [name, { value }],
          ),
        );
      }
      for (const [status, values] of Object.entries(errorExamples(operation, example))) {
        const previous = operation.responses?.[status];
        (operation.responses ??= {})[status] = {
          ...previous,
          description:
            previous?.description ??
            Object.keys(values)
              .map((code) => `\`${code}\``)
              .join(", "),
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CustomerError" },
              examples: values,
            },
          },
        };
      }
    }
  }
}
