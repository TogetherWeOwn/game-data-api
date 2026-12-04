import { ATTRIBUTION, BOARDS, MARKETS, PLATFORM } from "./boards";

type KeyOperation = (
  summary: string, schema: unknown, extra: Record<string, unknown>, status?: string, errors?: Record<string, unknown>,
) => object;

export function ageRatingOpenApiPaths(keyOp: KeyOperation) {
  const schema = {
    type: "object",
    required: ["data"],
    properties: {
      data: {
        type: "object",
        required: ["game_id", "platform", "attribution", "coverage"],
        properties: {
          game_id: { type: "string", format: "uuid" },
          platform: { type: "string", const: PLATFORM },
          attribution: { type: "string", const: ATTRIBUTION },
          coverage: {
            type: "array", minItems: 3, maxItems: 3,
            items: {
              type: "object",
              required: ["board", "market", "status"],
              properties: {
                board: { type: "string", enum: BOARDS },
                market: { type: "string", enum: Object.values(MARKETS) },
                status: { type: "string", enum: ["verified", "pending", "unknown"] },
                rating: { type: "string", description: "Board rating as text, present for verified coverage." },
                descriptors: { type: "array", items: { type: "string" }, description: "Short official labels, present for verified coverage." },
                rating_date: { type: "string", format: "date", description: "The board's rating date when published." },
                source_url: { type: "string", format: "uri", description: "Official rating record or title-specific board search used for verification." },
                checked_at: { type: "string", format: "date-time", description: "When the board lookup last completed, if available." },
              },
            },
          },
        },
      },
    },
  };
  const parameters = [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }];
  const errors = {
    "400": { description: "Invalid game ID." },
    "404": { description: "No current catalog game has this ID." },
  };
  return {
    "/v1/games/{id}/age-ratings": {
      get: keyOp("Read board age ratings for one game", schema, {
        parameters,
        description: `Starter and up. Coverage is for supported Windows PC releases. ${ATTRIBUTION} Include the attribution wherever you display a rating. Unknown coverage means a verified match is unavailable. Pending coverage is awaiting its first check. Use POST on this path to request or renew checks.`,
      }, "200", errors),
      post: keyOp("Request board age ratings for one game", schema, {
        parameters,
        description: "Starter and up. Request an initial check or renew interest in a supported game for 120 days. Accepts no body and returns current coverage. Checks run asynchronously, at release when applicable, and about every 90 days while interest is active. Unsupported games return unknown coverage.",
      }, "200", errors),
    },
  };
}
