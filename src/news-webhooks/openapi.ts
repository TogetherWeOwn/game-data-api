import { officialNewsPost } from "../news/openapi";

type KeyOperation = (
  summary: string, schema: unknown, extra?: Record<string, unknown>, status?: string, more?: Record<string, unknown>,
) => { responses: Record<string, unknown> };

const text = { type: "string" };
const uuid = { type: "string", format: "uuid" };
const secret = { ...text, pattern: "^[0-9a-f]{64}$" };
const dateTime = { ...text, format: "date-time" };
const endpoint = { ...text, format: "uri", maxLength: 1024 };
const object = <T>(properties: T & object) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const idParameter = { in: "path", name: "id", required: true, schema: uuid };
const subscription = object({
  id: uuid, gameId: uuid, endpoint, createdAt: dateTime, verifiedAt: { ...dateTime, type: ["string", "null"] },
});
const view = object({ data: subscription });
const steamNewsPost = {
  ...officialNewsPost,
  properties: { ...officialNewsPost.properties, source: { const: "Steam" } },
};
const error = (description: string) => ({
  description, content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
});

export function newsWebhookOpenApiPaths(keyOp: KeyOperation) {
  return {
    "/v1/news-webhooks": {
      get: keyOp("List news webhooks for this API key", object({ data: { type: "array", items: subscription } })),
      post: keyOp("Register an official-news webhook", object({ data: subscription, signingSecret: secret, challenge: secret }), {
        description: "Pro and Business. Subscribe to future official announcements for one catalog game. Use a public HTTPS URL with no credentials, query or fragment. Save the signing secret from this response.",
        requestBody: { required: true, content: { "application/json": { schema: object({ gameId: uuid, endpoint }) } } },
      }, "201", {
        "404": error("No game with that ID."),
        "409": error("That receiver is already registered for the game or the key reached its registration cap."),
      }),
    },
    "/v1/news-webhooks/{id}/verify": {
      post: keyOp("Verify ownership of a news receiver", view, {
        parameters: [idParameter],
        description: "Serve a 2xx response at /.well-known/gda-news-webhooks/{id} on your receiver origin with the registration challenge in X-GDA-Webhook-Challenge.",
      }, "200", { "422": error("The receiver did not prove ownership.") }),
    },
    "/v1/news-webhooks/{id}": {
      delete: keyOp("Delete a news webhook for this API key", null, { parameters: [idParameter] }, "204", {
        "204": { description: "Subscription deleted." }, "404": error("No subscription with that ID on this API key."),
      }),
    },
  };
}

export const gameNewsPublishedWebhook = {
  post: {
    summary: "A newly published official update matched a verified subscription",
    description: "Verify HMAC-SHA256 with the registration signing secret as UTF-8 over the timestamp, a dot and the raw body bytes. Check timestamp freshness and deduplicate by event ID. A retry signs the current allowed item with the original event ID.",
    parameters: [
      { in: "header", name: "X-GDA-Event-Id", required: true, schema: text },
      { in: "header", name: "X-GDA-Timestamp", required: true, schema: { ...text, description: "Unix seconds at the time of this attempt." } },
      { in: "header", name: "X-GDA-Signature", required: true, schema: { ...text, pattern: "^v1=[a-f0-9]{64}$" } },
    ],
    requestBody: { required: true, content: { "application/json": { schema: object({
      id: text, type: { const: "game.news.published" }, subscriptionId: uuid, gameId: uuid, item: steamNewsPost,
    }) } } },
    responses: { "2XX": { description: "Delivered." } },
  },
};
