import { version } from "../package.json";
import { priceAlertOpenApiPaths, priceAlertWebhooks } from "./alerts/openapi";
import { availabilityOpenApiPaths } from "./availability/openapi";
import { gameNewsPublishedWebhook, newsWebhookOpenApiPaths } from "./news-webhooks/openapi";
import { IGDB_URL } from "./catalog/attribution";
import { catalogOpenApiPaths, igdbAttributionSchema } from "./catalog/openapi";
import { subscriptionOpenApiPaths } from "./subscriptions/openapi";
import { ageRatingOpenApiPaths } from "./age-ratings/openapi";
import { requirementsOpenApiPaths } from "./requirements/openapi";
import { EXPORT_KINDS, NDJSON, SNAPSHOT_ID } from "./exports/storage";
import { globalOpenApiPaths } from "./global/openapi";
import { gameNewsOperation, gameNewsResponse } from "./news/openapi";
import { offerOpenApiPaths, priceAgeProperties } from "./offers/openapi";
import { ALL_REGIONS } from "./offers/stores";
import { addOpenApiExamples } from "./openapi-examples";
import { ADAPTERS } from "./prices/engine";
import {
  MAX_SALE_CALENDAR_DAYS,
  MAX_SALE_CALENDAR_EVENTS,
  SALE_CALENDAR_PATH,
  SALE_STATES,
} from "./prices/sale-calendar";
import { IGDB_IMAGE_ID, IGDB_IMAGE_SIZES, IMAGE_CLIENT_CACHE_CONTROL } from "./images/model";
import { IMAGE_EXPIRY, IMAGE_URL_TTL_SECONDS } from "./images/signing";
import {
  LISTING_SIGNUP_SOURCES,
  WINTER_SALE_OPENING,
  WINTER_SALE_SIGNUP_SOURCE,
} from "./signup-source";
import { POSTMAN_QUICKSTART_PATH } from "./site/postman";
import { STEAM_WATCHLIST_PATH } from "./site/steam-watchlist";
import { PRICE_ALERT_RECEIVER_PATH } from "./site/price-alert-example";
import { PRICE_EXPORT_SAMPLE_PATH } from "./site/price-export-sample";
import { COMPANY, CONTACT_EMAIL } from "./site/html";
import { SDK_REVISION, SDK_TARBALL } from "./site/sdk";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const jsonContent = (schema: unknown) => ({ "application/json": { schema } });

const databaseBusy = {
  description:
    "The database is temporarily busy (`temporarily_unavailable`). Honor `Retry-After` when supplied.",
  headers: {
    "Retry-After": { description: "Seconds to wait before retrying.", schema: { type: "integer" } },
  },
  content: jsonContent(ref("Error")),
};

const quotaUpgradeHeader = {
  description:
    "Set on metered Free and Starter responses at 80% or 100% of the monthly quota. The value is a pricing URL in angle brackets, followed by plan and threshold parameters.",
  schema: { type: "string" },
  example: '<https://api.example.com/pricing?upgrade=pro#plan-pro>; plan="Pro"; threshold=80',
};

const errorResponses = {
  "401": {
    description: "Missing, malformed, unknown, revoked or expired API key.",
    headers: { "WWW-Authenticate": { schema: { type: "string" } } },
    content: jsonContent(ref("Error")),
  },
  "403": {
    description: "Account suspended, or the plan lacks a required entitlement.",
    content: jsonContent(ref("Error")),
  },
  "429": {
    description:
      "Per-key rate limit (`rate_limited`, retry after `Retry-After` seconds), monthly account quota (`quota_exceeded`, resets at the start of the next UTC month; Free and Starter get the next plan in `error.message` and its pricing URL in `error.help`), or too many requests with unrecognised keys from one IP (`too_many_auth_attempts`). Over-limit requests are refused, never billed; the API does not use 402.",
    headers: {
      "Retry-After": {
        description: "Seconds until the request can succeed.",
        schema: { type: "integer" },
      },
      "X-Quota-Upgrade": quotaUpgradeHeader,
    },
    content: jsonContent(ref("Error")),
  },
  "503": {
    ...databaseBusy,
    description:
      "The database or request admission is temporarily unavailable. Honor `Retry-After` when supplied.",
  },
};

const limitHeaders = {
  "RateLimit-Limit": {
    description: "Requests per minute for this key.",
    schema: { type: "integer" },
  },
  "RateLimit-Remaining": {
    description: "Upper bound on requests left in the current minute.",
    schema: { type: "integer" },
  },
  "RateLimit-Reset": {
    description: "Seconds until the minute window resets.",
    schema: { type: "integer" },
  },
  "X-Quota-Limit": {
    description: "Monthly request quota for the account.",
    schema: { type: "integer" },
  },
  "X-Quota-Remaining": {
    description: "Upper bound on requests left this month.",
    schema: { type: "integer" },
  },
  "X-Quota-Upgrade": quotaUpgradeHeader,
  "X-Quota-Reset": {
    description: "When the monthly quota resets (UTC).",
    schema: { type: "string", format: "date-time" },
  },
  "X-Request-Id": { description: "Reference for support.", schema: { type: "string" } },
};

const conflict = (codes: string) => ({
  "409": { description: `Conflict: ${codes}.`, content: jsonContent(ref("Error")) },
});
const notFound = {
  "404": {
    description: "No such key on this account (`key_not_found`).",
    content: jsonContent(ref("Error")),
  },
};

const keyOp = (
  summary: string,
  okSchema: unknown,
  extra: Record<string, unknown> = {},
  okStatus = "200",
  more: Record<string, unknown> = {},
  metered = true,
) => ({
  summary,
  security: [{ apiKey: [] }],
  ...extra,
  responses: {
    [okStatus]: {
      description: "Success",
      headers: metered ? limitHeaders : { "X-Request-Id": limitHeaders["X-Request-Id"] },
      content: jsonContent(okSchema),
    },
    ...errorResponses,
    ...more,
  },
});

const adminOp = (
  summary: string,
  okSchema: unknown,
  extra: Record<string, unknown> = {},
  okStatus = "200",
  more: Record<string, unknown> = {},
) => ({
  summary,
  tags: ["admin"],
  security: [{ adminToken: [] }],
  ...extra,
  responses: {
    [okStatus]: { description: "Success", content: jsonContent(okSchema) },
    "401": { description: "Bad admin token.", content: jsonContent(ref("Error")) },
    "404": {
      description: "Not found, or admin is disabled in this environment.",
      content: jsonContent(ref("Error")),
    },
    "503": databaseBusy,
    ...more,
  },
});

const count = { type: "integer", minimum: 0 };
const utcDay = { type: "string", format: "date" };
const utcTimestamp = { type: "string", format: "date-time" };
const nullableCents = { type: ["integer", "null"] };
const cohortCounts = {
  signupAttempts: count,
  keysIssued: count,
  firstCalls: count,
  paidPlans: count,
  activatedAndPaid: count,
};
const rate = { type: "number", minimum: 0, maximum: 1 };
const funnelProperties = {
  windowDays: { type: "integer" },
  cohort: { type: "string" },
  data: { type: "array", items: { type: "object", properties: { day: utcDay, ...cohortCounts } } },
  saleSignupCohort: {
    type: "object",
    description:
      "Winter Sale guide signups, included in the overall totals and grouped by link creation day in UTC. Days appear after a tagged link is issued.",
    properties: {
      source: { const: WINTER_SALE_SIGNUP_SOURCE },
      openingHours: {
        type: "object",
        description:
          "Accepted tagged new-account links created in the six hours from opening. The start is inclusive and the end is exclusive. Failed email withdrawals are excluded. Pending or unavailable coverage has a null count.",
        properties: {
          from: { const: WINTER_SALE_OPENING.from },
          to: { const: WINTER_SALE_OPENING.to },
          status: { enum: ["pending", "reported", "unavailable"] },
          signupAttempts: { type: ["integer", "null"], minimum: 0 },
        },
      },
      data: {
        type: "array",
        items: {
          type: "object",
          properties: {
            day: utcDay,
            ageDays: {
              ...count,
              description: "Number of UTC date boundaries since the signup cohort day.",
            },
            ...cohortCounts,
            checkoutReached: {
              ...count,
              description:
                "Issued accounts in this cohort with at least one recorded Checkout session, regardless of expiry or payment status.",
            },
            keyIssuanceRate: {
              ...rate,
              description: "Issued accounts divided by signup attempts.",
            },
            activationRate: {
              ...rate,
              description:
                "Accounts with a successful data call divided by issued accounts. Omitted until a key is issued.",
            },
            paidConversionRate: {
              ...rate,
              description:
                "Accounts with a first paid conversion divided by issued accounts. Omitted until a key is issued.",
            },
          },
        },
      },
    },
  },
  listingSignups: {
    type: "array",
    description:
      "New-account signups tagged with a developer listing channel (`?source=` on the listing link), totalled over the 90-day window and included in the overall totals. A channel appears after its first tagged link.",
    items: {
      type: "object",
      properties: {
        source: { enum: [...LISTING_SIGNUP_SOURCES] },
        signupAttempts: count,
        keysIssued: count,
        firstCalls: count,
        checkoutReached: {
          ...count,
          description: "Issued accounts with at least one recorded Checkout session.",
        },
        paidPlans: count,
      },
    },
  },
  quotaUpgrades: {
    type: "array",
    description:
      "Monthly UTC cohorts for months overlapping the 90-day report window. Each checkout is attributed to the highest threshold shown when it started. Starter subscriptions use Stripe's hosted upgrade confirmation.",
    items: {
      type: "object",
      properties: {
        period: { type: "string", examples: ["2026-12"] },
        plan: { enum: ["free", "starter"] },
        threshold: { enum: [80, 100] },
        nudgesShown: count,
        checkoutStarted: count,
        paid: count,
      },
    },
  },
};
const conversionRate = { type: ["number", "null"], minimum: 0, maximum: 1 };
const costComponent = {
  type: ["object", "null"],
  description: "Null when this component's attributable cost is unavailable.",
  properties: {
    usdCents: count,
    basis: { enum: ["billing_attribution", "provider_usage_estimate"] },
  },
};
const scorecardSchema = {
  type: "object",
  properties: {
    asOf: utcTimestamp,
    mode: { enum: ["live", "test"] },
    funnel: {
      type: "object",
      properties: {
        ...funnelProperties,
        week: {
          type: "object",
          properties: {
            fromDay: utcDay,
            throughDay: utcDay,
            counts: { type: "object", properties: cohortCounts },
            keyIssuanceRate: conversionRate,
            activationRate: conversionRate,
            paidConversionRate: conversionRate,
          },
        },
      },
    },
    revenue: {
      type: "object",
      properties: {
        status: { enum: ["available", "unavailable"] },
        reason: { enum: ["configuration_missing", "source_incomplete", null] },
        basis: { const: "gross_list" },
        totalMrrUsdCents: nullableCents,
        byPlan: {
          type: ["array", "null"],
          items: {
            type: "object",
            properties: {
              plan: { enum: ["starter", "pro", "business"] },
              mrrUsdCents: count,
            },
          },
        },
      },
    },
    target: {
      type: "object",
      properties: { monthlyUsdCents: { const: 500000 }, remainingUsdCents: nullableCents },
    },
    cost: {
      type: "object",
      properties: {
        status: { enum: ["available", "partial", "unavailable"] },
        reason: { enum: ["missing", "invalid", "source_error", null] },
        window: {
          type: ["object", "null"],
          properties: {
            start: utcTimestamp,
            end: utcTimestamp,
            infrastructure: costComponent,
            ai: costComponent,
            infrastructureSubtotal: {
              ...costComponent,
              type: "object",
              description:
                "Optional infrastructure subtotal when the full infrastructure cost is unavailable. Excluded from cost coverage.",
            },
          },
        },
      },
    },
    costCoverage: {
      type: "object",
      properties: {
        status: { enum: ["available", "unavailable"] },
        basis: { const: "30_day_cost_run_rate" },
        monthlyCostUsdCents: nullableCents,
        grossMrrLessMonthlyCostUsdCents: nullableCents,
      },
    },
  },
};

const storeSchema = { type: "string", enum: Object.keys(ADAPTERS) };
const productIdParam = {
  description: "Product identifier in the selected store’s format.",
  name: "productId",
  in: "path",
  required: true,
  schema: { type: "string", minLength: 1 },
};
const regionParam = (required: boolean) => ({
  name: "region",
  in: "query",
  required,
  schema: { type: "string", enum: [...ALL_REGIONS].sort() },
});
const priceErrors = {
  "400": {
    description: "Bad region, product id, cursor or limit.",
    content: jsonContent(ref("Error")),
  },
  "404": {
    description: "Unknown store (`unknown_store`) or nothing tracked (`not_tracked`).",
    content: jsonContent(ref("Error")),
  },
};

const sitePage = (summary: string) => ({
  summary,
  tags: ["site"],
  responses: {
    "200": { description: "HTML page", content: { "text/html": { schema: { type: "string" } } } },
  },
});
const body = (schema: unknown, required = true) => ({
  requestBody: { required, content: jsonContent(schema) },
});
const keyIdParam = {
  name: "keyId",
  in: "path",
  required: true,
  schema: { type: "string", pattern: "^[a-z2-7]{16}$" },
};
const accountIdParam = {
  name: "accountId",
  in: "path",
  required: true,
  schema: { type: "string", pattern: "^acct_[a-z2-7]{16}$" },
};
const takedownReference = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$" };
const takedownCaseParam = { name: "caseId", in: "path", required: true, schema: takedownReference };
const takedownTime = { type: "integer", minimum: 1, description: "UTC epoch milliseconds." };
const nullableTakedownTime = { ...takedownTime, type: ["integer", "null"] };
const takedownApp = { type: "integer", minimum: 1, maximum: 0xffffffff };
const announcementUrl = { type: "string", format: "uri", maxLength: 1000 };
const takedownFields = {
  id: takedownReference,
  appid: takedownApp,
  requested_url: announcementUrl,
  requested_gid: { type: ["string", "null"] },
  event_id: { type: ["string", "null"] },
  assigned_to: takedownReference,
  received_at: takedownTime,
  recorded_at: takedownTime,
  escalate_at: takedownTime,
  deadline_at: takedownTime,
  escalated_at: nullableTakedownTime,
  completed_at: nullableTakedownTime,
  completed_by: { ...takedownReference, type: ["string", "null"] },
  verification_ref: { ...takedownReference, type: ["string", "null"] },
  completed_on_time: { type: ["boolean", "null"] },
};
const takedownDetail = {
  type: "object",
  required: ["data"],
  properties: {
    data: {
      type: "object",
      properties: {
        ...takedownFields,
        aliases: { type: "array", items: { type: "string" } },
        removal: { type: ["object", "null"], properties: { source_url: announcementUrl } },
      },
    },
  },
};
const invalidTakedown = {
  "400": {
    description: "Invalid fields or Steam announcement URL.",
    content: jsonContent(ref("Error")),
  },
};
const publisherTakedownCase = {
  type: "object",
  required: ["data"],
  properties: { data: { type: "object" } },
};

const dateTime = { type: "string", format: "date-time" };
const saleEventParam = {
  name: "event",
  in: "query",
  schema: { type: "string" },
  description:
    "Started sale event ID for the requested region. Use an active or historical ID from the sale calendar. Defaults to the latest started event for each store and region.",
};
const calendarEvent = {
  id: { type: "string" },
  name: { type: "string" },
  store: { type: "string" },
  storeName: { type: "string" },
  region: {
    type: ["string", "null"],
    description: "Null means all regions supported by the store.",
  },
  startsAt: dateTime,
  endsAt: dateTime,
  state: { type: "string", enum: SALE_STATES },
  source: {
    type: "object",
    required: ["name", "url"],
    properties: { name: { type: "string" }, url: { type: "string", format: "uri" } },
  },
};
const historyStore = {
  store: { type: "string" },
  storeName: { type: "string" },
  productId: { type: "string" },
  storeUrl: { type: "string", format: "uri" },
};
const historyLow = {
  type: "object",
  required: [...Object.keys(historyStore), "finalMinor", "observedAt"],
  properties: {
    ...historyStore,
    finalMinor: { type: "integer", minimum: 0 },
    observedAt: dateTime,
  },
};
const optionalHistoryLow = { anyOf: [ref("HistoricalLow"), { type: "null" }] };
const historyCurrency = {
  currency: { type: "string" },
  exponent: { type: ["integer", "null"] },
  allTime: ref("HistoricalLow"),
  days90: optionalHistoryLow,
};
const historySale = {
  type: "object",
  required: ["id", "startsAt", "endsAt", "low"],
  properties: {
    id: { type: "string" },
    startsAt: dateTime,
    endsAt: dateTime,
    low: optionalHistoryLow,
  },
};
const storeHistoryLows = {
  type: "object",
  required: [...Object.keys(historyStore), ...Object.keys(historyCurrency), "saleEvent"],
  properties: {
    ...historyStore,
    ...historyCurrency,
    saleEvent: { anyOf: [ref("HistoricalSaleLow"), { type: "null" }] },
  },
};
const historyLowsDescription =
  "Requires Starter, Pro or Business. Each currency uses its own minor units and observations for the requested region. " +
  "All-time means all eligible observations we have recorded, including observations older than your plan's change history window. Collection can start after release and can have gaps. " +
  "Only directly collected public storefront prices qualify. Affiliate-feed and keyed Steam Web API prices are excluded. " +
  "The 90-day window is rolling and includes a price still in effect at its start. Sale lows cover discounted prices during the named event, " +
  "including a discount still in effect at its opening. Ties use the most recent observation. A missing low is null.";
const exportDataset = { type: "string", enum: EXPORT_KINDS };
const exportParam = { name: "dataset", in: "path", required: true, schema: exportDataset };
const exportNotFound = {
  description: "Unknown dataset or unavailable file.",
  content: jsonContent(ref("Error")),
};
const exportUnavailable = {
  description: "Bulk exports are temporarily unavailable (`export_unavailable`).",
  content: jsonContent(ref("Error")),
};
const nullableDateTime = { type: ["string", "null"], format: "date-time" };
const priceStatus = { type: "string", enum: ["priced", "no_price", "unavailable", "stale"] };
const low = {
  type: ["object", "null"],
  required: ["finalMinor", "since", "sinceExact"],
  properties: { finalMinor: { type: "integer" }, since: dateTime, sinceExact: { type: "boolean" } },
};
const currentPrice = {
  status: priceStatus,
  price: ref("Money"),
  changedAt: dateTime,
  checkedAt: {
    ...dateTime,
    description: "UTC time of the latest successful confirmation for this product and region.",
  },
  ...priceAgeProperties,
};
const currentPriceDisplay =
  "After more than 72 hours without a successful confirmation, offers (including HOT titles) have `status: stale` and `price: null`, with their store links still provided. " +
  "The next successful confirmation makes an available price visible again. " +
  "An offer is also stale from its recorded sale end until a read finds a price without that ended sale. Current prices come from live store observations. History and archives are never used as current prices. " +
  "A price we may not resell has `status: no_price` and `price: null`, with its store link still provided, and never appears as a low.";
const managementLimit = {
  ...errorResponses["429"],
  description:
    "The account's shared limit of 120 account management requests per minute was reached (`rate_limited`), or too many key lookups came from the same IP (`too_many_auth_attempts`).",
};
const managementUnavailable = {
  description: "Account management is temporarily unavailable (`limiter_unavailable`).",
  headers: errorResponses["429"].headers,
  content: jsonContent(ref("Error")),
};
const managementOp = (summary: string, schema: unknown, extra = {}, okStatus = "200", more = {}) =>
  keyOp(
    summary,
    schema,
    extra,
    okStatus,
    { "429": managementLimit, "503": managementUnavailable, ...more },
    false,
  );

export function openApiDocument(publicStatus = true, newsPaidRead = false, newsWebhooks = false) {
  const storeParam = {
    name: "store",
    description: `Not every store listed is live yet.${publicStatus ? " See /status for the current list." : ""}`,
    in: "path",
    required: true,
    schema: storeSchema,
  };
  const document = {
    openapi: "3.1.0",
    info: {
      title: "Game Data API",
      version,
      termsOfService: "/terms",
      contact: { name: COMPANY, email: CONTACT_EMAIL, url: "/contact" },
      description:
        "Official-store prices, price history, game catalog mappings and rankings from TWO Gaming LLC. " +
        "Authenticate with `Authorization: Bearer gda_<env>_...`. Authenticated requests normally count against the key's per-minute rate limit and the account's monthly quota. " +
        "`/v1/account`, `/v1/usage`, all `/v1/keys` operations and `/v1/billing/checkout` use a separate limit of 120 requests per minute shared by all keys on the account. These management requests are nonbillable and work at zero remaining data quota. " +
        `Data from [IGDB](${IGDB_URL}) is available for internal display only. Public plans receive IGDB IDs only as references within cross-store mappings. Use a game's \`igdb_url\`, when supplied, for its "View on IGDB.com" link.`,
    },
    externalDocs: { description: "Game Data API documentation and attribution", url: "/docs" },
    servers: [{ url: "/" }],
    components: {
      securitySchemes: {
        apiKey: {
          type: "http",
          scheme: "bearer",
          description: "API key: gda_test_... on staging, gda_live_... on production.",
        },
        adminToken: {
          type: "http",
          scheme: "bearer",
          description: "Operator token for /v1/admin.",
        },
        imageSignature: {
          type: "apiKey",
          in: "query",
          name: "sig",
          description: "HMAC signature supplied in an entitled catalog image URL.",
        },
        exportSignature: {
          type: "apiKey",
          in: "query",
          name: "sig",
          description: "HMAC signature supplied in the signed export URL.",
        },
      },
      schemas: {
        IgdbAttribution: igdbAttributionSchema,
        Money: {
          type: ["object", "null"],
          required: ["currency", "exponent", "initialMinor", "finalMinor", "discountPercent"],
          properties: {
            currency: { type: "string" },
            exponent: { type: "integer" },
            initialMinor: { type: ["integer", "null"] },
            finalMinor: { type: ["integer", "null"] },
            discountPercent: { type: ["integer", "null"] },
          },
        },
        Provenance: {
          type: "object",
          required: [
            "store",
            "storeUrl",
            "route",
            "fetchStep",
            "fetchedAt",
            "apiSellable",
            "sourceRef",
          ],
          properties: {
            store: { type: "string" },
            storeUrl: {
              type: "string",
              format: "uri",
              description: "The store's own product page (no affiliate tag).",
            },
            route: { type: "string", enum: ["store_api", "scrape", "affiliate_feed"] },
            fetchStep: { type: "string", enum: ["direct", "home_proxy"] },
            fetchedAt: dateTime,
            apiSellable: { type: "boolean" },
            sourceRef: { type: "string" },
          },
        },
        Price: {
          type: "object",
          description: `A regional price. Amounts are in currency minor units (10^exponent per unit). Unavailable and no-price offers have a null price. ${currentPriceDisplay}`,
          required: ["region", ...Object.keys(currentPrice), "lows", "provenance"],
          properties: {
            region: { type: "string" },
            ...currentPrice,
            lows: {
              type: ["object", "null"],
              required: ["currency", "trackedSince", "allTime", "months12", "months3"],
              properties: {
                currency: { type: "string" },
                trackedSince: nullableDateTime,
                allTime: low,
                months12: low,
                months3: low,
              },
            },
            provenance: ref("Provenance"),
          },
        },
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message", "referenceId"],
              properties: {
                code: {
                  type: "string",
                  examples: ["invalid_api_key", "rate_limited", "quota_exceeded"],
                },
                message: { type: "string" },
                referenceId: {
                  type: "string",
                  description:
                    "Matches the X-Request-Id response header. Uses Cloudflare's Ray ID when available.",
                },
                help: {
                  type: "string",
                  format: "uri",
                  description:
                    "Customer error documentation or a direct link to take the next step, such as key recovery or a plan upgrade.",
                },
              },
            },
          },
        },
        CustomerError: {
          allOf: [
            ref("Error"),
            {
              type: "object",
              properties: {
                error: {
                  type: "object",
                  required: ["help"],
                  properties: { help: { type: "string", format: "uri" } },
                },
              },
            },
          ],
        },
        Limits: {
          type: "object",
          required: ["requestsPerMinute", "monthlyQuota"],
          properties: { requestsPerMinute: { type: "integer" }, monthlyQuota: { type: "integer" } },
        },
        Plan: {
          type: "object",
          required: [
            "id",
            "name",
            "requestsPerMinute",
            "monthlyQuota",
            "purchasable",
            "bulkExports",
            "priceHistoryDays",
            "historicalLows",
            "regionalAvailability",
            "systemRequirements",
            "ageRatings",
          ],
          properties: {
            id: { type: "string", enum: ["free", "starter", "pro", "business"] },
            name: { type: "string" },
            requestsPerMinute: { type: "integer" },
            monthlyQuota: { type: "integer" },
            purchasable: { type: "boolean" },
            bulkExports: {
              type: "boolean",
              description: "Whether the plan includes bulk exports.",
            },
            priceHistoryDays: {
              type: ["integer", "null"],
              description:
                "Days of observed price changes available. Null means all stored history.",
            },
            historicalLows: {
              type: "boolean",
              description: "Whether the plan can call the historical low endpoints.",
            },
            regionalAvailability: {
              type: "boolean",
              description:
                "Whether the plan can look up store availability and release dates by market.",
            },
            systemRequirements: {
              type: "boolean",
              description: "Whether the plan can call the publisher system requirements endpoint.",
            },
            ageRatings: {
              type: "boolean",
              description: "Whether the plan can call the board age-rating endpoints.",
            },
          },
        },
        HistoricalLow: historyLow,
        HistoricalSaleLow: historySale,
        StoreHistoricalLows: storeHistoryLows,
        Account: {
          type: "object",
          required: ["id", "name", "email", "plan", "status", "limits", "billing", "createdAt"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            email: { type: ["string", "null"] },
            plan: { type: "string" },
            status: { type: "string", enum: ["active", "suspended"] },
            limits: ref("Limits"),
            billing: {
              type: "object",
              required: ["customerLinked", "subscriptionActive"],
              properties: {
                customerLinked: { type: "boolean" },
                subscriptionActive: { type: "boolean" },
              },
            },
            createdAt: { type: "string", format: "date-time" },
          },
        },
        ApiKey: {
          type: "object",
          required: [
            "id",
            "prefix",
            "name",
            "last4",
            "status",
            "createdAt",
            "expiresAt",
            "revokedAt",
          ],
          properties: {
            id: { type: "string" },
            prefix: { type: "string", description: "Public identifier, safe to log." },
            name: { type: ["string", "null"] },
            last4: { type: "string" },
            status: { type: "string", enum: ["active", "revoked"] },
            createdAt: { type: "string", format: "date-time" },
            expiresAt: { type: ["string", "null"], format: "date-time" },
            revokedAt: { type: ["string", "null"], format: "date-time" },
          },
        },
        IssuedApiKey: {
          allOf: [
            ref("ApiKey"),
            {
              type: "object",
              required: ["secret"],
              properties: { secret: { type: "string", description: "Shown once. Store it now." } },
            },
          ],
        },
        Usage: {
          type: "object",
          required: ["accountId", "plan", "period", "quota", "rateLimit", "breakdown"],
          properties: {
            accountId: { type: "string" },
            plan: { type: "string" },
            period: { type: "string", examples: ["2026-12"] },
            quota: {
              type: "object",
              required: ["limit", "used", "reserved", "remaining", "resetsAt"],
              properties: {
                limit: { type: "integer" },
                used: {
                  type: "integer",
                  description:
                    "Requests spent this month. These are counted requests that can no longer be handed back, so the figure only grows within a month. Requests in leases that may still be returned are in `reserved` until the lease settles.",
                },
                reserved: {
                  type: "integer",
                  description:
                    "Requests in leases that may still be returned, including any already served from them. Not part of `used`. A lease that is handed back settles within seconds of its expiry, moving its served requests into `used` and crediting back the rest. A lease used up completely, or one whose return never arrives, is not handed back, so it moves into `used` about two minutes after expiry, once the account next makes a data request that needs a new lease. During a steady stream of requests, the most recent requests therefore show in `reserved` for about two minutes before moving into `used`. Reserved requests count against the monthly cap.",
                },
                remaining: {
                  type: "integer",
                  description:
                    "Available quota: `limit` minus `used` minus `reserved`, with a minimum of zero. A returned lease makes its unused requests available again.",
                },
                resetsAt: {
                  type: "string",
                  format: "date-time",
                  description: "Start of the next calendar month in UTC.",
                },
              },
            },
            rateLimit: {
              type: "object",
              required: ["requestsPerMinute"],
              properties: { requestsPerMinute: { type: "integer" } },
            },
            upgrade: {
              type: "object",
              description: "Upgrade guidance for Free or Starter at 80% and at the monthly cap.",
              required: ["threshold", "nextPlan", "url", "action"],
              properties: {
                threshold: { enum: [80, 100] },
                nextPlan: { enum: ["starter", "pro"] },
                url: { type: "string", format: "uri" },
                action: { enum: ["checkout", "subscription", "contact"] },
              },
            },
            breakdown: {
              type: "object",
              required: ["available"],
              description:
                "Per-route metering from Analytics Engine when `breakdown=true` (lags by about a minute).",
              properties: {
                available: { type: "boolean" },
                since: dateTime,
                rows: { type: "array", items: { type: "object", additionalProperties: true } },
              },
            },
          },
        },
      },
    },
    webhooks: {
      ...priceAlertWebhooks,
      ...(newsWebhooks ? { gameNewsPublished: gameNewsPublishedWebhook } : {}),
    },
    paths: {
      "/docs": { get: sitePage("API documentation and data attribution") },
      "/docs/coverage": { get: sitePage("Free plan catalog and price coverage guide") },
      "/docs/mcp": { get: sitePage("Model Context Protocol documentation") },
      [POSTMAN_QUICKSTART_PATH]: {
        get: {
          summary: "Download the Steam Sale Postman collection",
          tags: ["site"],
          responses: {
            "200": {
              description: "Postman Collection v2.1 JSON as an attachment",
              headers: { "Content-Disposition": { schema: { type: "string" } } },
              content: jsonContent({ type: "object" }),
            },
          },
        },
      },
      [PRICE_ALERT_RECEIVER_PATH]: {
        get: {
          summary: "Download the price-drop webhook receiver example",
          tags: ["site"],
          responses: {
            "200": {
              description: "Standalone Cloudflare Worker module",
              headers: { "Content-Disposition": { schema: { type: "string" } } },
              content: { "text/plain": { schema: { type: "string" } } },
            },
          },
        },
      },
      [PRICE_EXPORT_SAMPLE_PATH]: {
        get: {
          summary: "Download the Node.js Steam price export sample",
          tags: ["site"],
          responses: {
            "200": {
              description: "Node.js sample source as an attachment",
              headers: { "Content-Disposition": { schema: { type: "string" } } },
              content: { "text/plain": { schema: { type: "string" } } },
            },
          },
        },
      },
      [STEAM_WATCHLIST_PATH]: {
        get: {
          summary: "Download the Node.js Steam watchlist example",
          tags: ["site"],
          responses: {
            "200": {
              description: "Node.js sample source as an attachment",
              headers: { "Content-Disposition": { schema: { type: "string" } } },
              content: { "text/plain": { schema: { type: "string" } } },
            },
          },
        },
      },
      "/sdk/{revision}/{file}": {
        get: {
          summary: "Download a versioned TypeScript SDK artifact linked from the docs",
          tags: ["site"],
          parameters: [
            {
              name: "revision",
              in: "path",
              required: true,
              description: "SHA-256 of SHA256SUMS.",
              schema: { type: "string", pattern: SDK_REVISION.source },
            },
            {
              name: "file",
              in: "path",
              required: true,
              schema: {
                type: "string",
                oneOf: [{ pattern: SDK_TARBALL.source }, { enum: ["openapi.json", "SHA256SUMS"] }],
              },
            },
          ],
          responses: {
            "200": {
              description: "Client tarball, matching OpenAPI snapshot, or checksums",
              content: {
                "application/gzip": {},
                "application/json": { schema: { type: "object" } },
                "text/plain": { schema: { type: "string" } },
              },
            },
            "404": {
              description: "SDK release file not found",
              content: jsonContent(ref("Error")),
            },
          },
        },
      },
      "/status": { get: sitePage("Public service status") },
      "/": { get: sitePage("Landing page with pricing") },
      "/steam-winter-sale": { get: sitePage("Steam Winter Sale developer guide") },
      "/sitemap.xml": {
        get: {
          summary: "Production sitemap for public site pages",
          tags: ["site"],
          responses: {
            "200": {
              description: "XML sitemap",
              content: { "application/xml": { schema: { type: "string" } } },
            },
            "404": {
              description: "Sitemap unavailable outside production",
              content: jsonContent(ref("Error")),
            },
          },
        },
      },
      "/pricing": { get: sitePage("Plans and limits") },
      "/about": { get: sitePage("About and data sources") },
      "/contact": { get: sitePage("Contact") },
      "/terms": { get: sitePage("API Terms") },
      "/privacy": { get: sitePage("Privacy Notice") },
      "/signup": {
        get: sitePage("Signup and email sign-in form"),
        post: sitePage(
          "Send a single-use sign-in link (form post; 5 a minute per IP, 3 an hour per email)",
        ),
      },
      "/signup/verify": {
        get: sitePage("Confirm a sign-in link (no state change)"),
        post: sitePage(
          "Spend a sign-in link: create the free account or sign in, and show a new API key once",
        ),
      },
      "/dashboard": {
        get: sitePage("Key, usage and plan dashboard (uses the customer's API key)"),
      },
      "/dashboard/billing": {
        get: sitePage("Request a billing link for an existing Stripe subscription"),
        post: sitePage("Email a single-use billing link to the subscriber's account address"),
      },
      "/dashboard/billing/verify": {
        get: sitePage("Confirm a billing link without spending it"),
        post: sitePage(
          "Verify the billing link in the requesting browser and open the account's Stripe customer portal",
        ),
      },
      "/assets/signup.js": {
        get: {
          summary: "Sign-in confirm script",
          tags: ["site"],
          responses: {
            "200": {
              description: "JavaScript",
              content: { "text/javascript": { schema: { type: "string" } } },
            },
          },
        },
      },
      "/assets/dashboard.js": {
        get: {
          summary: "Dashboard script",
          tags: ["site"],
          responses: {
            "200": {
              description: "JavaScript",
              content: { "text/javascript": { schema: { type: "string" } } },
            },
          },
        },
      },
      "/assets/site.css": {
        get: {
          summary: "Site stylesheet",
          tags: ["site"],
          responses: {
            "200": { description: "CSS", content: { "text/css": { schema: { type: "string" } } } },
          },
        },
      },
      "/assets/share.png": {
        get: {
          summary: "Link preview image",
          tags: ["site"],
          responses: {
            "200": {
              description: "PNG",
              content: { "image/png": { schema: { type: "string", format: "binary" } } },
            },
          },
        },
      },
      "/favicon.svg": {
        get: {
          summary: "Site icon",
          tags: ["site"],
          responses: {
            "200": {
              description: "SVG",
              content: { "image/svg+xml": { schema: { type: "string" } } },
            },
          },
        },
      },
      "/favicon.ico": {
        get: {
          summary: "Site icon for older browsers",
          tags: ["site"],
          responses: {
            "200": {
              description: "ICO",
              content: { "image/x-icon": { schema: { type: "string", format: "binary" } } },
            },
          },
        },
      },
      ...catalogOpenApiPaths(keyOp),
      ...subscriptionOpenApiPaths(keyOp),
      ...availabilityOpenApiPaths(keyOp),
      ...ageRatingOpenApiPaths(keyOp),
      ...requirementsOpenApiPaths(keyOp),
      ...offerOpenApiPaths(keyOp),
      ...priceAlertOpenApiPaths(keyOp),
      ...(newsWebhooks ? newsWebhookOpenApiPaths(keyOp) : {}),
      ...globalOpenApiPaths(keyOp, adminOp),
      ...(newsPaidRead
        ? {
            "/v1/games/{id}/news": {
              get: keyOp("Official update history", gameNewsResponse, gameNewsOperation),
            },
          }
        : {}),
      "/v1/img/{size}/{image_id}": {
        get: {
          summary: "Get a mirrored IGDB image using a signed catalog URL",
          security: [{ imageSignature: [] }],
          parameters: [
            {
              name: "size",
              in: "path",
              required: true,
              schema: { type: "string", enum: IGDB_IMAGE_SIZES },
            },
            {
              name: "image_id",
              in: "path",
              required: true,
              schema: { type: "string", pattern: IGDB_IMAGE_ID.source },
            },
            {
              name: "expires",
              in: "query",
              required: true,
              schema: { type: "string", pattern: IMAGE_EXPIRY.source },
              description: `Signed expiration in Unix seconds. URLs are valid for up to ${IMAGE_URL_TTL_SECONDS / 60} minutes.`,
            },
          ],
          responses: {
            "200": {
              description: "JPEG image. Show the catalog's IGDB attribution when displaying it.",
              headers: {
                "Cache-Control": { schema: { const: IMAGE_CLIENT_CACHE_CONTROL } },
                "X-Image-Cache": {
                  description: "HIT for the edge cache, R2 for the mirror, MISS for a new fill.",
                  schema: { enum: ["HIT", "R2", "MISS"] },
                },
              },
              content: { "image/jpeg": {} },
            },
            "400": {
              description: "Invalid image size or image ID.",
              content: jsonContent(ref("Error")),
            },
            "403": {
              description: "Image signature is missing, invalid or expired.",
              content: jsonContent(ref("Error")),
            },
            "404": {
              description: "Image unseen in the catalog or missing on IGDB.",
              content: jsonContent(ref("Error")),
            },
            "429": {
              description: "Per-IP limit on uncached requests in this Cloudflare location.",
              headers: { "Retry-After": { schema: { type: "integer" } } },
              content: jsonContent(ref("Error")),
            },
            "502": {
              description: "Image could not be mirrored. Retry later.",
              content: jsonContent(ref("Error")),
            },
          },
        },
      },
      "/v1/health": {
        get: {
          summary: "Service health",
          responses: {
            "200": {
              description: "Healthy",
              content: jsonContent({
                type: "object",
                required: [
                  "version",
                  "d1Reachable",
                  "catalog",
                  "igdbDump",
                  "prices",
                  "billing",
                  "battlenetIngestEnabled",
                  "ingestStores",
                ],
                properties: {
                  version: { type: "string" },
                  commit: { type: "string" },
                  d1Reachable: { const: true },
                  battlenetIngestEnabled: {
                    type: "boolean",
                    description:
                      "Whether the Battle.net collector can submit signed ingest requests.",
                  },
                  ingestStores: {
                    type: "array",
                    items: { type: "string" },
                    description:
                      "Collector stores whose signed ingest this deployment accepts, sorted.",
                  },
                  catalog: { type: "object", additionalProperties: true },
                  igdbDump: { type: "object", additionalProperties: true },
                  subscriptions: {
                    type: "object",
                    additionalProperties: {
                      type: "object",
                      required: ["status", "last_verified"],
                      properties: {
                        status: {
                          enum: ["pending", "ready", "pending_confirmation", "incomplete", "stale"],
                          description:
                            "`stale` means the last accepted refresh is more than two refresh intervals old.",
                        },
                        last_verified: { type: ["string", "null"], format: "date-time" },
                      },
                    },
                  },
                  prices: { type: "object", additionalProperties: true },
                  billing: { type: "object", additionalProperties: true },
                },
              }),
            },
            "503": {
              ...databaseBusy,
              description:
                "Unhealthy, or the database is temporarily busy. Honor `Retry-After` when supplied.",
            },
          },
        },
      },
      "/v1/openapi.json": {
        get: {
          summary: "This document",
          responses: {
            "200": {
              description: "OpenAPI 3.1. The example is abbreviated.",
              content: jsonContent({
                type: "object",
                required: ["openapi", "info", "paths"],
                additionalProperties: true,
                properties: {
                  openapi: { type: "string" },
                  info: { type: "object", additionalProperties: true },
                  paths: { type: "object", additionalProperties: true },
                },
              }),
            },
          },
        },
      },
      "/v1/status": {
        get: {
          summary: "Observed 24-hour endpoint uptime, p95 Worker latency and store price freshness",
          responses: {
            "200": {
              description: "Status snapshot. Unavailable measurements are null.",
              content: jsonContent({
                type: "object",
                properties: {
                  window_start: { type: ["string", "null"], format: "date-time" },
                  window_end: { type: ["string", "null"], format: "date-time" },
                  endpoints: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        method: { type: "string" },
                        path: { type: "string" },
                        uptime_pct: { type: ["number", "null"] },
                        p95_latency_ms: { type: ["number", "null"] },
                      },
                    },
                  },
                  stores: {
                    type: ["array", "null"],
                    items: {
                      type: "object",
                      properties: {
                        store: { type: "string" },
                        active: { type: "boolean" },
                        last_success_at: { type: ["string", "null"], format: "date-time" },
                        canary: { enum: ["pending", "passing", "failing", null] },
                        canary_checked_at: { type: ["string", "null"], format: "date-time" },
                      },
                    },
                  },
                },
              }),
            },
            "503": { description: "Both status sources are unavailable." },
          },
        },
      },
      "/v1/plans": {
        get: {
          summary: "List plans and their limits",
          responses: {
            "200": {
              description: "Plans",
              content: jsonContent({
                type: "object",
                required: ["data"],
                properties: { data: { type: "array", items: ref("Plan") } },
              }),
            },
          },
        },
      },
      "/v1/exports/{dataset}": {
        get: keyOp(
          "Get a signed download link for a bulk dataset",
          {
            type: "object",
            required: [
              "status",
              "dataset",
              "format",
              "schema_version",
              "as_of",
              "rows",
              "bytes",
              "expires_at",
              "download_url",
            ],
            properties: {
              status: { const: "ready" },
              dataset: exportDataset,
              format: { const: "ndjson" },
              schema_version: { const: 1 },
              as_of: dateTime,
              rows: { type: "integer", minimum: 0 },
              bytes: { type: "integer", minimum: 0 },
              expires_at: dateTime,
              download_url: { type: "string", format: "uri" },
            },
          },
          {
            description:
              "Available on Pro and Business. The datasets are observed Steam storefront price drops over seven days, our Global ranks and trends, and store ID mappings. Files contain one JSON object per line. Use the same key on the returned link within 15 minutes. A link request, a poll and a download each spend one request.",
            parameters: [exportParam],
          },
          "200",
          {
            "202": {
              description:
                "The dataset is being prepared. Poll this endpoint after `Retry-After` seconds.",
              headers: { ...limitHeaders, "Retry-After": { schema: { type: "integer" } } },
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["status"],
                    properties: { status: { const: "preparing" } },
                  },
                  examples: { default: { value: { status: "preparing" } } },
                },
              },
            },
            "404": exportNotFound,
            "503": exportUnavailable,
          },
        ),
      },
      "/v1/exports/{dataset}/{snapshot}": {
        get: {
          summary: "Download the signed bulk file",
          description:
            "Use the full `download_url` from the bulk export endpoint, including its query string, and the same Pro or Business API key. Stream the response to a file or read one JSON object per line.",
          security: [{ apiKey: [], exportSignature: [] }],
          parameters: [
            exportParam,
            {
              name: "snapshot",
              in: "path",
              required: true,
              schema: { type: "string", pattern: SNAPSHOT_ID.source },
            },
            {
              name: "expires",
              in: "query",
              required: true,
              schema: { type: "integer" },
              description: "Expiry as UTC epoch seconds, supplied in the signed URL.",
            },
            {
              name: "sig",
              in: "query",
              required: true,
              schema: { type: "string", pattern: "^[0-9a-f]{64}$" },
              description: "Signature supplied in the download URL.",
            },
          ],
          responses: {
            "200": {
              description: "NDJSON attachment",
              headers: limitHeaders,
              content: {
                [NDJSON]: {
                  schema: { type: "string" },
                  examples: {
                    mappings: {
                      value:
                        '{"game_id":"00000000-0000-4000-8000-000000000001","store":"steam","store_product_id":"620"}\n',
                    },
                  },
                },
              },
            },
            ...errorResponses,
            "403": {
              description: "Account or plan denied, or an invalid, expired or wrong-key signature.",
              content: jsonContent(ref("Error")),
            },
            "404": exportNotFound,
            "503": exportUnavailable,
          },
        },
      },
      "/v1/account": {
        get: managementOp("The calling key's account", {
          type: "object",
          required: ["account", "keyId"],
          properties: { account: ref("Account"), keyId: { type: "string" } },
        }),
      },
      "/v1/usage": {
        get: {
          summary: "Read monthly quota without spending it, with optional per-route metering.",
          description:
            "`quota.used` is requests spent this month and never decreases within a month. `quota.reserved` is requests in leases that may still be returned; they count against the cap but are not yet in `used`. `used` plus `reserved` does not exceed `quota.limit`, unless the limit was lowered this month. `quota.remaining` is `quota.limit` minus `quota.used` minus `quota.reserved`, with a minimum of zero. `quota.resetsAt` is the start of the next calendar month in UTC, when all three restart.",
          security: [{ apiKey: [] }],
          parameters: [{ name: "breakdown", in: "query", schema: { type: "boolean" } }],
          responses: {
            "200": {
              description: "Success",
              headers: { "X-Request-Id": limitHeaders["X-Request-Id"] },
              content: jsonContent(ref("Usage")),
            },
            "401": errorResponses["401"],
            "403": errorResponses["403"],
            "429": managementLimit,
            "502": {
              description: "Analytics Engine readback failed (`analytics_upstream_error`).",
              content: jsonContent(ref("Error")),
            },
            "503": {
              ...managementUnavailable,
              description:
                "Account management is temporarily unavailable (`limiter_unavailable`), or analytics readback is not configured (`analytics_unavailable`).",
            },
          },
        },
      },
      "/v1/keys": {
        get: managementOp("List the account's keys", {
          type: "object",
          required: ["data"],
          properties: { data: { type: "array", items: ref("ApiKey") } },
        }),
        post: managementOp(
          "Create a key (max 10 active; a rotated key in its grace period does not count)",
          { type: "object", required: ["key"], properties: { key: ref("IssuedApiKey") } },
          body({ type: "object", properties: { name: { type: "string", maxLength: 100 } } }, false),
          "201",
          conflict("`key_limit_reached`"),
        ),
      },
      "/v1/keys/{keyId}/rotate": {
        post: managementOp(
          "Replace a key; the old one keeps working for graceSeconds (default 86400). The old key stops at its deadline for new leases, and in every isolate within 10 seconds of it (30 if the limiter update fails); with 0 the deadline is now. Revoking a replacement also ends its predecessor's grace. Price alerts and news webhooks move to the replacement; the old key can manage them until its deadline.",
          {
            type: "object",
            required: ["key", "previousKey"],
            properties: {
              key: ref("IssuedApiKey"),
              previousKey: {
                type: "object",
                required: ["id", "expiresAt"],
                properties: { id: { type: "string" }, expiresAt: dateTime },
              },
            },
          },
          {
            parameters: [keyIdParam],
            ...body(
              {
                type: "object",
                properties: { graceSeconds: { type: "integer", minimum: 0, maximum: 604800 } },
              },
              false,
            ),
          },
          "201",
          {
            ...conflict("`key_revoked`, `key_already_rotated`, `predecessor_in_grace`"),
            ...notFound,
          },
        ),
      },
      "/v1/keys/{keyId}": {
        delete: managementOp(
          "Revoke a key (takes effect everywhere within 10 seconds, 30 if the limiter update fails)",
          { type: "object", required: ["key"], properties: { key: ref("ApiKey") } },
          { parameters: [keyIdParam] },
          "200",
          { ...conflict("`key_revoked`, `key_revoke_conflict`"), ...notFound },
        ),
      },
      "/v1/billing/checkout": {
        post: managementOp(
          "Start a Stripe Checkout session for a paid plan (test mode except on production with live keys)",
          {
            type: "object",
            required: ["checkoutUrl", "sessionId"],
            properties: { checkoutUrl: { type: "string" }, sessionId: { type: "string" } },
          },
          body({
            type: "object",
            required: ["plan", "successUrl", "cancelUrl"],
            properties: {
              plan: { type: "string", enum: ["starter", "pro", "business"] },
              successUrl: { type: "string", format: "uri" },
              cancelUrl: { type: "string", format: "uri" },
              replaceSessionId: {
                type: "string",
                minLength: 1,
                maxLength: 255,
                description:
                  "After explicit confirmation, send the session ID from openCheckout to close that unpaid session and start a different plan.",
              },
            },
          }),
          "201",
          {
            "409": {
              description:
                "Conflict: `subscription_exists`, `internal_account`, `checkout_pending`, `checkout_processing`, `checkout_on_hold`.",
              content: jsonContent({
                allOf: [
                  ref("Error"),
                  {
                    type: "object",
                    properties: {
                      openCheckout: {
                        type: "object",
                        description:
                          "Open session eligible to be replaced when a different plan was requested.",
                        required: ["sessionId", "plan"],
                        properties: {
                          sessionId: { type: "string" },
                          plan: { type: "string", enum: ["starter", "pro", "business"] },
                        },
                      },
                    },
                  },
                ],
              }),
            },
            "503": {
              ...managementUnavailable,
              description:
                "Account management is temporarily unavailable (`limiter_unavailable`), or checkout is unavailable (`billing_unavailable`, `billing_busy`).",
            },
          },
        ),
      },
      "/v1/billing/webhook": {
        post: {
          summary: "Stripe webhook (signature verified, idempotent per event id)",
          responses: {
            "200": { description: "Received" },
            "400": { description: "Bad signature", content: jsonContent(ref("Error")) },
          },
        },
      },
      "/v1/ingest/{store}": {
        post: {
          summary:
            "Home-line collector ingest (internal: HMAC-signed per store, Worker-issued single-use tickets)",
          parameters: [
            {
              name: "store",
              in: "path",
              required: true,
              schema: { type: "string", enum: ["epic"] },
            },
          ],
          responses: {
            "200": { description: "Due work, a canary step or a relayed read's outcome" },
            "401": { description: "Bad signature", content: jsonContent(ref("Error")) },
            "409": {
              description: "Replayed request, used ticket or closed canary gate",
              content: jsonContent(ref("Error")),
            },
          },
        },
      },
      "/v1/prices/{store}": {
        get: keyOp(
          "Current prices in one region, in product-id order (keyset paged with `after`); or, with `ids`, a batch lookup of up to 100 products",
          {
            oneOf: [
              {
                title: "Listing",
                type: "object",
                required: ["store", "region", "items", "next"],
                properties: {
                  store: { type: "string" },
                  region: { type: "string" },
                  items: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["productId", "storeUrl", ...Object.keys(currentPrice)],
                      properties: {
                        productId: { type: "string" },
                        storeUrl: { type: "string", format: "uri" },
                        ...currentPrice,
                      },
                    },
                  },
                  next: {
                    type: ["string", "null"],
                    description:
                      "When a page reaches the requested limit, pass this product id as `after` to continue. Otherwise null.",
                  },
                },
              },
              {
                title: "Batch lookup (`ids`)",
                type: "object",
                required: ["store", "region", "items"],
                not: { required: ["next"] },
                properties: {
                  store: { type: "string" },
                  region: { type: ["string", "null"] },
                  items: {
                    type: "array",
                    description:
                      "One per distinct id, in request order. A found item has the `GET /v1/prices/{store}/{productId}` body.",
                    items: {
                      type: "object",
                      required: ["store", "productId", "prices"],
                      properties: {
                        store: { type: "string" },
                        productId: { type: "string" },
                        prices: { type: ["array", "null"], items: ref("Price") },
                        error: {
                          type: "string",
                          enum: ["not_tracked", "invalid_product_id"],
                          description: "Set when `prices` is null.",
                        },
                      },
                    },
                  },
                },
              },
            ],
          },
          {
            description:
              "Batch lookup: pass `ids` (comma-separated, or repeated) with up to 100 distinct product ids; duplicates are dropped and `region` is optional (all regions when absent). " +
              "Untracked or malformed ids come back as items with `prices: null` and an `error` code instead of failing the call. `ids` cannot be combined with `after` or `limit`. " +
              "A batch call is one request: it is rate limited and counted against the monthly quota as one unit, whatever the id count. " +
              currentPriceDisplay,
            parameters: [
              storeParam,
              {
                ...regionParam(false),
                description: "Required for the listing; optional with `ids`.",
              },
              {
                name: "ids",
                in: "query",
                description: "Up to 100 distinct product ids, comma-separated.",
                schema: { type: "string" },
                style: "form",
                explode: false,
              },
              { name: "after", in: "query", schema: { type: "string" } },
              {
                name: "limit",
                in: "query",
                schema: { type: "integer", minimum: 1, maximum: 1000 },
              },
            ],
          },
          "200",
          {
            ...priceErrors,
            "400": {
              description:
                "Bad region, cursor or limit; or with `ids`: no ids (`ids_required`), over 100 distinct ids (`too_many_ids`), or `ids` with `after`/`limit` (`invalid_query`).",
              content: jsonContent(ref("Error")),
            },
          },
        ),
      },
      "/v1/prices/{store}/{productId}": {
        get: keyOp(
          "A product's current price per region with checked time, all-time / 12-month / 3-month lows and provenance. Amounts are integers in ISO 4217 minor units.",
          {
            type: "object",
            required: ["store", "productId", "prices"],
            properties: {
              store: { type: "string" },
              productId: { type: "string" },
              prices: { type: "array", items: ref("Price") },
            },
          },
          { parameters: [storeParam, productIdParam, regionParam(false)] },
          "200",
          priceErrors,
        ),
      },
      "/v1/prices/{store}/{productId}/history": {
        get: keyOp(
          "Recorded public price changes in one region, newest first",
          {
            type: "object",
            required: ["store", "productId", "region", "changes", "points", "next"],
            properties: {
              store: { type: "string" },
              productId: { type: "string" },
              region: { type: "string" },
              changes: {
                type: "array",
                items: {
                  type: "object",
                  required: [
                    "observedAt",
                    "status",
                    "price",
                    "saleEndsAt",
                    "provenance",
                    ...Object.keys(priceAgeProperties),
                  ],
                  properties: {
                    observedAt: dateTime,
                    status: priceStatus,
                    price: ref("Money"),
                    saleEndsAt: {
                      ...nullableDateTime,
                      description:
                        "When the store said this discount ends, or null when it gave no end. The observed price is not current after this time.",
                    },
                    provenance: ref("Provenance"),
                    ...priceAgeProperties,
                  },
                },
              },
              points: {
                type: "array",
                description:
                  "Readings that arrived after a newer reading and cannot be ordered against it, and both sides of a disagreement between readings of the same instant, newest first. Each holds only at its own `observedAt`: it never starts a period, never sets the current price, and is not a change. A page lists the points from its oldest change (or the start of your history window on the last page) up to `before`.",
                items: {
                  type: "object",
                  required: [
                    "observedAt",
                    "status",
                    "price",
                    "saleEndsAt",
                    "conflict",
                    "provenance",
                  ],
                  properties: {
                    observedAt: dateTime,
                    status: priceStatus,
                    price: ref("Money"),
                    saleEndsAt: nullableDateTime,
                    conflict: {
                      type: "boolean",
                      description:
                        "True when another reading of the same instant has a different price. That reading is the change or another point at the same `observedAt`.",
                    },
                    provenance: {
                      type: "object",
                      description:
                        "As for a change, except that `route`, `fetchStep`, `apiSellable` and `sourceRef` are null when the read did not record them.",
                      required: [
                        "store",
                        "storeUrl",
                        "route",
                        "fetchStep",
                        "fetchedAt",
                        "apiSellable",
                        "sourceRef",
                      ],
                      properties: {
                        store: { type: "string" },
                        storeUrl: { type: "string", format: "uri" },
                        route: {
                          type: ["string", "null"],
                          enum: ["store_api", "scrape", "affiliate_feed", null],
                        },
                        fetchStep: {
                          type: ["string", "null"],
                          enum: ["direct", "home_proxy", null],
                        },
                        fetchedAt: dateTime,
                        apiSellable: { type: ["boolean", "null"] },
                        sourceRef: { type: ["string", "null"] },
                      },
                    },
                  },
                },
              },
              next: {
                type: ["integer", "null"],
                description:
                  "Exclusive cursor in epoch milliseconds, or null when the history available on your plan ends.",
              },
            },
          },
          {
            description:
              "Free includes 7 days, Starter 90 days, Pro 365 days and Business all recorded changes for the product and region. " +
              "History starts with our first eligible observation and can have gaps. Affiliate-feed and keyed Steam Web API prices are excluded. Pass `next` as `before` to fetch the next page. " +
              "A tracked product with no changes in the plan window returns an empty list. An unavailable observation has `price: null`.",
            parameters: [
              storeParam,
              productIdParam,
              regionParam(true),
              { name: "before", in: "query", schema: { type: "integer", minimum: 0 } },
              {
                name: "limit",
                in: "query",
                schema: { type: "integer", minimum: 1, maximum: 1000, default: 1000 },
              },
            ],
          },
          "200",
          priceErrors,
        ),
      },
      [SALE_CALENDAR_PATH]: {
        get: keyOp(
          "Official store sale calendar",
          {
            type: "object",
            required: ["data", "truncated"],
            properties: {
              data: {
                type: "array",
                maxItems: MAX_SALE_CALENDAR_EVENTS,
                items: {
                  type: "object",
                  required: Object.keys(calendarEvent),
                  properties: calendarEvent,
                },
              },
              truncated: {
                type: "boolean",
                description: "More events match. Narrow the date range or filters.",
              },
            },
          },
          {
            description:
              "Requires Starter or higher. Free keys receive an upgrade link and can retry with the same key after upgrading. " +
              "Steamworks seasonal sales are returned in start-time order. Confirmed upcoming dates are checked daily. " +
              "Windows are start-inclusive and end-exclusive. Use an active or historical event's ID as `event` on either lows route with the same region. " +
              "Calendar dates are UTC and include events that overlap the requested range.",
            parameters: [
              regionParam(true),
              { ...storeParam, in: "query", required: false },
              { name: "state", in: "query", schema: { type: "string", enum: SALE_STATES } },
              {
                name: "from",
                in: "query",
                schema: { type: "string", format: "date" },
                description: "Inclusive UTC date. Defaults to 90 days ago.",
              },
              {
                name: "to",
                in: "query",
                schema: { type: "string", format: "date" },
                description: `Exclusive UTC date. Defaults to ${MAX_SALE_CALENDAR_DAYS} days after from.`,
              },
            ],
          },
        ),
      },
      "/v1/prices/{store}/{productId}/lows": {
        get: keyOp(
          "All-time, 90-day and sale-event lows for one store product, by currency",
          {
            type: "object",
            required: ["store", "productId", "region", "currencies"],
            properties: {
              store: { type: "string" },
              productId: { type: "string" },
              region: { type: "string" },
              currencies: { type: "array", items: ref("StoreHistoricalLows") },
            },
          },
          {
            description:
              historyLowsDescription +
              " An empty currencies list means public history exists without a qualifying priced observation in the requested region.",
            parameters: [storeParam, productIdParam, regionParam(true), saleEventParam],
          },
          "200",
          {
            ...priceErrors,
            "404": {
              description: "Unknown store, untracked product or no matching started sale event.",
              content: jsonContent(ref("Error")),
            },
          },
        ),
      },
      "/v1/games/{id}/prices/lows": {
        get: keyOp(
          "All-time, 90-day and sale-event lows for a catalog game, across stores and by currency",
          {
            type: "object",
            required: ["data"],
            properties: {
              data: {
                type: "object",
                required: ["id", "region", "stores", "summary"],
                properties: {
                  id: { type: "string", format: "uuid" },
                  region: { type: "string" },
                  stores: { type: "array", items: ref("StoreHistoricalLows") },
                  summary: {
                    type: "array",
                    items: {
                      type: "object",
                      required: [...Object.keys(historyCurrency), "saleEvents"],
                      properties: {
                        ...historyCurrency,
                        saleEvents: { type: "array", items: ref("HistoricalSaleLow") },
                      },
                    },
                  },
                },
              },
            },
          },
          {
            description: historyLowsDescription,
            parameters: [
              {
                name: "id",
                in: "path",
                required: true,
                schema: { type: "string", format: "uuid" },
              },
              regionParam(true),
              saleEventParam,
            ],
          },
          "200",
          {
            "400": {
              description: "Invalid game ID or region.",
              content: jsonContent(ref("Error")),
            },
            "404": {
              description: "Unknown game or no matching started sale event.",
              content: jsonContent(ref("Error")),
            },
          },
        ),
      },
      "/v1/prices/status": {
        get: adminOp(
          "Refresh volume, D1 writes, route health and canaries. Use view=stores for one health record per store.",
          { type: "object" },
          {
            parameters: [
              { name: "days", in: "query", schema: { type: "integer", minimum: 1, maximum: 90 } },
              { name: "view", in: "query", schema: { type: "string", enum: ["stores"] } },
            ],
          },
        ),
      },
      "/v1/catalog/mappings/status": {
        get: adminOp(
          "Hourly counts per store of products priced in any region, products mapped to a catalog game, and products on the review list",
          {
            type: "object",
            required: ["computed_at", "stores"],
            properties: {
              computed_at: {
                ...nullableDateTime,
                description: "UTC snapshot time, or null until the first snapshot is available.",
              },
              stores: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    store: { type: "string" },
                    priced: { type: "integer" },
                    mapped: { type: "integer" },
                    mappedPercent: { type: ["number", "null"] },
                    reviewPending: { type: "integer" },
                  },
                },
              },
            },
          },
        ),
      },
      "/v1/catalog/mappings/review/{store}": {
        get: adminOp(
          "Store products left unmapped because their title names several catalog games, with the candidates (keyset paged with `after`)",
          {
            type: "object",
            required: ["data"],
            properties: {
              data: { type: "array", items: { type: "object" } },
              next: { type: ["string", "null"] },
            },
          },
          {
            parameters: [
              { name: "store", in: "path", required: true, schema: { type: "string" } },
              { name: "after", in: "query", schema: { type: "string" } },
            ],
          },
        ),
      },
      "/v1/admin/funnel": {
        get: adminOp("Read signup and quota upgrade milestones over the last 90 days", {
          type: "object",
          properties: funnelProperties,
        }),
      },
      "/v1/admin/news/takedowns": {
        get: adminOp("List up to 100 open publisher takedown cases in deadline order", {
          type: "object",
          properties: {
            data: { type: "array", items: { type: "object", properties: takedownFields } },
          },
        }),
        post: adminOp(
          "Record a publisher takedown request",
          takedownDetail,
          body({
            type: "object",
            required: ["id", "assigned_to", "received_at", "source_url"],
            properties: {
              id: takedownReference,
              assigned_to: takedownReference,
              received_at: takedownTime,
              source_url: announcementUrl,
              appid: { ...takedownApp, description: "Required for a Steam external-post URL." },
            },
          }),
          "201",
          {
            "200": {
              description: "This request was already recorded.",
              content: jsonContent(takedownDetail),
            },
            ...invalidTakedown,
            ...conflict("`takedown_reference_in_use`"),
          },
        ),
      },
      "/v1/admin/news/takedowns/{caseId}": {
        get: adminOp(
          "Read a publisher takedown case and its Steam aliases",
          takedownDetail,
          {
            parameters: [takedownCaseParam],
          },
          "200",
          invalidTakedown,
        ),
      },
      "/v1/admin/news/takedowns/{caseId}/complete": {
        post: adminOp(
          "Complete a verified publisher takedown and remove the news content",
          takedownDetail,
          {
            parameters: [takedownCaseParam],
            ...body({
              type: "object",
              required: ["completed_by", "verification_ref"],
              properties: {
                completed_by: takedownReference,
                verification_ref: takedownReference,
                verified_source_url: {
                  ...announcementUrl,
                  description:
                    "Canonical Steam URL required when the requested external-post alias is unknown.",
                },
              },
            }),
          },
          "200",
          { ...invalidTakedown, ...conflict("`unresolved_news_target`") },
        ),
      },
      "/v1/admin/news/publisher-takedowns": {
        get: adminOp("List open takedown requests for pinned publishers", {
          type: "object",
          required: ["data"],
          properties: { data: { type: "array", items: { type: "object" } } },
        }),
        post: adminOp(
          "Record a pinned publisher news takedown request",
          publisherTakedownCase,
          body({
            type: "object",
            required: ["id", "source_url", "assigned_to", "received_at"],
            properties: {
              id: takedownReference,
              source_url: { type: "string", format: "uri" },
              assigned_to: takedownReference,
              received_at: takedownTime,
            },
          }),
          "201",
          {
            "200": {
              description: "Previously recorded request",
              content: jsonContent(publisherTakedownCase),
            },
          },
        ),
      },
      "/v1/admin/news/publisher-takedowns/{caseId}": {
        get: adminOp("Read a pinned publisher news takedown case", publisherTakedownCase, {
          parameters: [takedownCaseParam],
        }),
      },
      "/v1/admin/news/publisher-takedowns/{caseId}/complete": {
        post: adminOp(
          "Complete a verified takedown for a pinned publisher",
          publisherTakedownCase,
          {
            parameters: [takedownCaseParam],
            ...body({
              type: "object",
              required: ["completed_by", "verification_ref"],
              properties: {
                completed_by: takedownReference,
                verification_ref: takedownReference,
              },
            }),
          },
        ),
      },
      "/v1/admin/scorecard": {
        get: adminOp(
          "Read weekly signup conversion, gross Stripe MRR, and attributable costs",
          scorecardSchema,
        ),
      },
      "/v1/admin/accounts": {
        post: adminOp(
          "Create an account and its first key",
          { type: "object", properties: { account: ref("Account"), key: ref("IssuedApiKey") } },
          body({
            type: "object",
            required: ["name"],
            properties: {
              name: { type: "string" },
              email: { type: "string" },
              plan: { type: "string", enum: ["free", "starter", "pro", "business", "internal"] },
              requestsPerMinute: { type: ["integer", "null"] },
              monthlyQuota: { type: ["integer", "null"] },
            },
          }),
          "201",
        ),
      },
      "/v1/admin/accounts/{accountId}": {
        get: adminOp(
          "Get an account and its keys",
          { type: "object" },
          { parameters: [accountIdParam] },
        ),
        patch: adminOp(
          "Change plan, status or limit overrides",
          { type: "object", properties: { account: ref("Account") } },
          { parameters: [accountIdParam], ...body({ type: "object" }) },
        ),
      },
      "/v1/admin/accounts/{accountId}/keys": {
        post: adminOp(
          "Issue a key for an account",
          { type: "object", required: ["key"], properties: { key: ref("IssuedApiKey") } },
          { parameters: [accountIdParam] },
          "201",
        ),
      },
      "/v1/admin/accounts/{accountId}/keys/{keyId}": {
        delete: adminOp(
          "Revoke an account's key",
          { type: "object", required: ["key"], properties: { key: ref("ApiKey") } },
          { parameters: [accountIdParam, keyIdParam] },
        ),
      },
      "/v1/admin/news-webhooks/deliveries/{id}/retry": {
        post: adminOp(
          "Retry an official-news delivery from the dead-letter queue",
          {
            type: "object",
            required: ["id", "state"],
            additionalProperties: false,
            properties: { id: { type: "string" }, state: { const: "pending" } },
          },
          {
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            description:
              "When news webhooks are enabled, an unexpired dead-letter delivery can be retried once.",
          },
          "202",
          {
            "409": {
              description: "The delivery is unavailable for retry.",
              content: jsonContent(ref("Error")),
            },
          },
        ),
      },
    },
  };
  addOpenApiExamples(document.paths);
  if (!publicStatus) {
    Reflect.deleteProperty(document.paths, "/status");
    Reflect.deleteProperty(document.paths, "/v1/status");
  }
  return document;
}
