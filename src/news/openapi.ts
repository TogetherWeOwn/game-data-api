import { NEWS_CURSOR_MAX, NEWS_DEFAULT_LIMIT, NEWS_FRESH_MS, NEWS_KINDS, NEWS_MAX_LIMIT } from "./read";

const text = { type: "string" };
const uri = { type: "string", format: "uri" };
const epoch = { type: "integer", minimum: 0, description: "UTC epoch milliseconds." };
const kind = { type: "string", enum: NEWS_KINDS };
const cursor = { type: "string", minLength: 1, maxLength: NEWS_CURSOR_MAX, pattern: "^[A-Za-z0-9_-]+$" };
const gameId = { type: "string", format: "uuid" };
const value = { type: "string", pattern: "^\\d{1,6}(?:\\.\\d{1,3})?$" };
const post = {
  type: "object",
  additionalProperties: false,
  required: ["source", "source_url", "title", "kind", "published_at", "version", "build"],
  properties: {
    source: { const: "Steam", description: "Official source name." },
    source_url: uri,
    title: { ...text, description: "The original title, verbatim." },
    kind,
    published_at: epoch,
    version: { type: ["string", "null"] },
    build: { type: ["string", "null"] },
    summary: { ...text, maxLength: 300, description: "An original factual rewrite when the source allows it." },
    changed_value: {
      type: "object", additionalProperties: false, required: ["metric", "before", "after"],
      properties: { metric: { enum: ["damage", "cooldown", "health"] }, before: value, after: value },
    },
  },
};
const removed = {
  type: "object", additionalProperties: false, required: ["source_url"],
  properties: { source_url: uri },
  description: "Only the official link remains after a publisher takedown.",
};

export const gameNewsResponse = {
  type: "object", additionalProperties: false, required: ["game_id", "coverage", "data", "next"],
  properties: {
    game_id: { ...gameId, description: "Canonical GDA catalog game ID." },
    coverage: {
      type: "object", additionalProperties: false, required: ["status", "last_success_at"],
      properties: {
        status: {
          enum: ["untracked", "pending", "stale", "fresh"],
          description: `Untracked means no mapped Steam source is tracked. Pending means tracked sources have yet to succeed. Fresh means every tracked source succeeded within ${NEWS_FRESH_MS / 60_000} minutes. Other tracked coverage is stale.`,
        },
        last_success_at: {
          ...epoch, type: ["integer", "null"],
          description: "Most recent successful check across tracked sources, in UTC epoch milliseconds, or null before a success.",
        },
      },
    },
    data: { type: "array", items: { oneOf: [post, removed] } },
    next: { ...cursor, type: ["string", "null"], description: "Pass this opaque value as cursor for the same requested game ID and kind. Null means the end." },
  },
};

export const gameNewsOperation = {
  description: "Starter, Pro and Business. Each admitted read spends one quota unit. Returns stored official update history, newest first. Ties use descending source event ID in text order, then descending Steam app ID. " +
    "An old catalog ID resolves to its canonical game. Coverage is independent of kind and pagination, so a recently checked game may have an empty page. " +
    "TDM-reserved and unresolved posts carry attributed facts, the original title and the official link. Removed posts appear as link-only entries at the end of unfiltered history. " +
    "Pages reflect current publication and removal state. Responses use Cache-Control: no-store.",
  parameters: [
    { name: "id", in: "path", required: true, schema: gameId },
    { name: "kind", in: "query", schema: kind },
    { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: NEWS_MAX_LIMIT, default: NEWS_DEFAULT_LIMIT } },
    { name: "cursor", in: "query", schema: cursor },
  ],
};

type AdminOperation = (summary: string, schema: unknown, extra?: Record<string, unknown>, status?: string) => {
  responses: Record<string, unknown>;
};

const takedownCase = { type: "object" };
const takedownData = { type: "object", required: ["data"], properties: { data: takedownCase } };
const ticket = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$" };
const caseId = { name: "caseId", in: "path", required: true, schema: ticket };
const requestBody = (required: string[], properties: Record<string, unknown>) => ({
  required: true,
  content: { "application/json": { schema: { type: "object", required, properties } } },
});

export function newsTakedownOpenApiPaths(adminOp: AdminOperation) {
  const intake = adminOp("Record a publisher takedown request", takedownData, {
    requestBody: requestBody(["id", "assigned_to", "received_at", "source_url"], {
      id: ticket, assigned_to: ticket, received_at: epoch, source_url: uri,
      appid: { type: "integer", minimum: 1, maximum: 0xffffffff, description: "Required for an external-post URL." },
    }),
  }, "201");
  return {
    "/v1/admin/news/takedowns": {
      get: adminOp("List open publisher takedowns in deadline order", {
        type: "object", required: ["data"], properties: { data: { type: "array", items: takedownCase } },
      }),
      post: { ...intake, responses: { ...intake.responses, "200": {
        description: "The existing record for the same request.",
        content: { "application/json": { schema: takedownData } },
      } } },
    },
    "/v1/admin/news/takedowns/{caseId}": {
      get: adminOp("Read a publisher takedown case", takedownData, { parameters: [caseId] }),
    },
    "/v1/admin/news/takedowns/{caseId}/complete": {
      post: adminOp("Complete a verified publisher takedown", takedownData, {
        parameters: [caseId],
        requestBody: requestBody(["completed_by", "verification_ref"], {
          completed_by: ticket, verification_ref: ticket, verified_source_url: uri,
        }),
      }),
    },
  };
}
