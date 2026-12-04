import { ALL_REGIONS } from "../offers/stores";
import { ADAPTERS } from "../prices/engine";

type KeyOperation = (
  summary: string, schema: unknown, extra?: Record<string, unknown>, status?: string, more?: Record<string, unknown>,
) => { responses: Record<string, unknown> };

const text = { type: "string" };
const nullableText = { type: ["string", "null"] };
const uuid = { type: "string", format: "uuid" };
const amount = { type: "integer", minimum: 0 };
const uri = { type: "string", format: "uri" };
const dateTime = { type: "string", format: "date-time" };
const secret = { type: "string", pattern: "^[0-9a-f]{64}$" };
const object = <T>(properties: T & object) => ({ type: "object", properties, required: Object.keys(properties) });
const error = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
});
const idParameter = { in: "path", name: "id", required: true, schema: uuid };
const alertMissing = { "404": error("No alert with that ID on this API key (`alert_not_found`).") };
const region = { type: "string", enum: [...ALL_REGIONS].sort() };
const ruleFields = {
  endpoint: { ...uri, maxLength: 1024, description: "Public HTTPS URL on port 443, without credentials, query, or fragment." },
  gameId: uuid,
  store: { type: "string", enum: Object.values(ADAPTERS).filter((adapter) => adapter.apiSellable).map((adapter) => adapter.store) },
  region,
  currency: { type: "string", pattern: "^[A-Z]{3}$" },
  dropPercent: { type: "integer", minimum: 1, maximum: 100, description: "Minimum percentage drop from the previous observed final price." },
  targetMinor: { ...amount, maximum: Number.MAX_SAFE_INTEGER, description: "New price at or below this target, from a previous price above it. ISO 4217 minor units." },
};

const rule = object({
  ...ruleFields, id: uuid, gameId: { ...uuid, ...nullableText }, store: { ...ruleFields.store, ...nullableText, enum: [...ruleFields.store.enum, null] },
  dropPercent: { ...ruleFields.dropPercent, type: ["integer", "null"] }, targetMinor: { ...ruleFields.targetMinor, type: ["integer", "null"] },
  createdAt: dateTime, verifiedAt: { ...dateTime, ...nullableText },
});
const event = object({
  id: text, type: { const: "price.drop" }, alertId: uuid, observedAt: dateTime, gameId: { ...uuid, ...nullableText },
  store: text, productId: text, storeUrl: uri, region, currency: text, previousMinor: amount, finalMinor: amount,
});
const log = object({
  id: text, alertId: uuid, event, state: { enum: ["pending", "delivered", "dead_letter", "cancelled"] }, attempts: amount,
  lastAttemptAt: { type: ["integer", "null"], description: "Epoch milliseconds." },
  lastHttpStatus: { type: ["integer", "null"] }, lastError: nullableText,
  finishedAt: { type: ["integer", "null"], description: "Epoch milliseconds." },
});

export function priceAlertOpenApiPaths(keyOp: KeyOperation) {
  return {
    "/v1/price-alerts": {
      get: keyOp("List price alerts for this API key", object({
        data: { type: "array", items: rule },
        limits: object({ subscriptions: amount, deliveriesPerDay: amount }),
      })),
      post: keyOp("Register a paid price-drop webhook", object({ data: rule, signingSecret: secret, challenge: secret }), {
        description: "Starter, Pro and Business. Choose a catalog game, a store, or both, and one threshold. Use the returned challenge to verify the receiver. Save the signing secret from this response.",
        requestBody: {
          required: true, content: { "application/json": { schema: {
            type: "object", required: ["endpoint", "region", "currency"], properties: ruleFields,
            anyOf: [{ required: ["gameId"] }, { required: ["store"] }],
            oneOf: [{ required: ["dropPercent"] }, { required: ["targetMinor"] }],
          } } },
        },
      }, "201", {
        "400": error("Invalid filter, threshold or endpoint."),
        "404": error("No game with that ID (`game_not_found`)."),
        "409": error("The key reached its registration cap (`price_alert_limit`)."),
      }),
    },
    "/v1/price-alerts/{id}/verify": {
      post: keyOp("Verify ownership of a price alert receiver", object({ data: rule }), {
        parameters: [idParameter],
        description: "At the endpoint's HTTPS origin, serve GET /.well-known/gda-price-alerts/{id} with a 2xx response and the registration challenge in X-GDA-Webhook-Challenge. A verified rule starts matching future observations.",
      }, "200", { ...alertMissing, "422": error("The receiver did not prove ownership (`price_alert_verification_failed`).") }),
    },
    "/v1/price-alerts/{id}": {
      delete: keyOp("Delete a price alert for this API key", object({ id: uuid, deleted: { const: true } }),
        { parameters: [idParameter] }, "200", alertMissing),
    },
    "/v1/price-alerts/deliveries": {
      get: keyOp("Read this API key's price alert delivery log", object({
        data: { type: "array", items: log }, nextCursor: nullableText,
      }), {
        description: "Returns up to 50 events newest first, retained for 30 days. Retries reuse the same event ID and payload.",
        parameters: [{ in: "query", name: "cursor", schema: { ...text, pattern: "^[1-9][0-9]*$" }, description: "Pass the previous response's nextCursor." }],
      }, "200", { "400": error("Invalid delivery cursor.") }),
    },
  };
}

export const priceAlertWebhooks = {
  priceDrop: {
    post: {
      summary: "A price drop matched an active rule",
      description: "Verify the v1 signature by computing HMAC-SHA256 with the registration signing secret as UTF-8 over the timestamp, a dot, and the raw body bytes. Deduplicate deliveries by event ID.",
      parameters: [
        { in: "header", name: "X-GDA-Event-Id", required: true, schema: text },
        { in: "header", name: "X-GDA-Timestamp", required: true, schema: { ...text, description: "Unix seconds at the time of this attempt." } },
        { in: "header", name: "X-GDA-Signature", required: true, schema: { ...text, pattern: "^v1=[0-9a-f]{64}$" } },
      ],
      requestBody: { required: true, content: { "application/json": { schema: event } } },
      responses: { "2XX": { description: "Delivered." } },
    },
  },
};
