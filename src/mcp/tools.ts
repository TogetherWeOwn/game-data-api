import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { igdbGameUrl } from "../catalog/attribution";
import { PROVIDERS, isProvider, normalizeExternalId } from "../catalog/model";
import { getGame, readGameMetadata } from "../catalog/repository";
import { BLEND_SIZE } from "../global/blend";
import { globalChart } from "../global/routes";
import { HttpError } from "../http";
import { CURSOR_MAX_LENGTH, DEALS_LIMIT_MAX, type listDeals } from "../offers/deals";
import type { gamePrices as pricesView } from "../offers/game";
import { deals, gamePrices } from "../offers/routes";
import { STORE_NAMES, storeName } from "../offers/stores";
import { priceHistory, type PriceHistory } from "../prices/read";
import type { RouteContext } from "../routes";

type Query = Record<string, string | number | undefined>;

function readContext(c: RouteContext, params: Record<string, string>, query: Query): RouteContext {
  const url = new URL(c.url.origin);
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(name, String(value));
  }
  return { ...c, params, url };
}

function toolError(code: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ code, message }) }] };
}

function tool<S extends z.ZodObject>(
  name: string,
  description: string,
  schema: S,
  read: (c: RouteContext, args: z.output<S>) => Promise<Record<string, unknown>>,
) {
  const definition: Tool = {
    name,
    description,
    inputSchema: z.toJSONSchema(schema, { io: "input" }) as Tool["inputSchema"],
    annotations: { readOnlyHint: true, openWorldHint: false },
  };
  return {
    definition,
    async call(c: RouteContext, args: unknown): Promise<CallToolResult> {
      const validated = schema.safeParse(args ?? {});
      if (!validated.success) {
        return toolError(
          "invalid_arguments",
          validated.error.issues
            .map(({ path, message }) => (path.length ? `${path.join(".")}: ${message}` : message))
            .join("; "),
        );
      }
      try {
        const data = await read(c, validated.data);
        return { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
      } catch (error) {
        if (error instanceof HttpError && error.status < 500)
          return toolError(error.code, error.message);
        console.error({ code: "mcp_tool_failed", tool: name, requestId: c.requestId });
        return toolError(
          "internal_error",
          `The tool could not complete the request. Reference: ${c.requestId}`,
        );
      }
    },
  };
}

const region = z
  .string()
  .regex(/^[a-z]{2}$/)
  .describe("Two-letter lowercase store region, for example us or gb.");
const gameId = z
  .string()
  .regex(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i)
  .describe("Game Data API game UUID from game_mappings, search_deals or a Global chart.");
const store = z.enum(Object.keys(STORE_NAMES));
const productId = z.string().min(1).max(255);
const limit = (max: number) => z.int().min(1).max(max).optional();

async function gameForProduct(c: RouteContext, provider: string, product: string) {
  if (!isProvider(provider) || provider === "igdb") return null;
  const external_id = normalizeExternalId(provider, product);
  return external_id ? getGame(c.env.DB, { provider, external_id }) : null;
}

function publicOffer<T extends { provenance: { storeUrl: string } }>({ provenance, ...offer }: T) {
  return { ...offer, storeUrl: provenance.storeUrl };
}

export const gameTools = [
  tool(
    "current_prices",
    "Get sellable current offers and price lows for a game in a store region.",
    z.strictObject({ game_id: gameId, region }),
    async (c, { game_id, ...query }) => {
      const response = await gamePrices(readContext(c, { id: game_id }, query));
      const { data } = await response.json<{ data: ReturnType<typeof pricesView> }>();
      return {
        game_id: data.id,
        region: query.region,
        igdb_url: data.igdb_url,
        offers: data.offers.map(publicOffer),
        summary: data.summary,
      };
    },
  ),
  tool(
    "price_history",
    "Get sellable observed price changes for one store product and region, newest first, plus points: readings that hold only at their own time. Pass next as before to continue.",
    z.strictObject({
      store,
      product_id: productId,
      region,
      limit: limit(100).default(50),
      before: z.int().nonnegative().optional(),
    }),
    async (c, { store, product_id, ...query }) => {
      const [response, game] = await Promise.all([
        priceHistory(readContext(c, { store, productId: product_id }, query)),
        gameForProduct(c, store, product_id),
      ]);
      const data = await response.json<PriceHistory>();
      return {
        store: data.store,
        storeName: storeName(data.store),
        productId: data.productId,
        region: data.region,
        game_id: game?.id,
        igdb_url: igdbGameUrl(game ? readGameMetadata(game)?.igdb_game_url : undefined),
        changes: data.changes.map(publicOffer),
        points: data.points.map(publicOffer),
        next: data.next,
      };
    },
  ),
  tool(
    "global_ranks",
    "List games by Game Data API Global popularity score, including rank and score changes over 24 hours and 7 days.",
    z.strictObject({
      limit: limit(100).default(20),
      offset: z
        .int()
        .min(0)
        .max(BLEND_SIZE - 1)
        .optional(),
    }),
    async (c, query) =>
      (await globalChart(readContext(c, {}, query), "global-top")).json<Record<string, unknown>>(),
  ),
  tool(
    "global_trends",
    "List games with the biggest increases in our Global popularity score over 24 hours or 7 days.",
    z.strictObject({ limit: limit(100).default(20), window: z.enum(["24h", "7d"]).optional() }),
    async (c, query) =>
      (await globalChart(readContext(c, {}, query), "global-trending")).json<
        Record<string, unknown>
      >(),
  ),
  tool(
    "game_mappings",
    "Look up a game by store product ID and return its Game Data API UUID and cross-store product IDs. IGDB IDs are credited to IGDB.com.",
    z.strictObject({
      provider: z.enum(PROVIDERS.filter((provider) => provider !== "igdb")),
      product_id: productId,
    }),
    async (c, { provider, product_id }) => {
      const game = await gameForProduct(c, provider, product_id);
      if (!game)
        throw new HttpError(404, "game_not_found", "No game mapping for that store product");
      const external_ids: Record<string, string[]> = {};
      for (const { provider, external_id } of game.mappings)
        (external_ids[provider] ??= []).push(external_id);
      return {
        game_id: game.id,
        external_ids,
        igdb_url: igdbGameUrl(readGameMetadata(game)?.igdb_game_url),
      };
    },
  ),
  tool(
    "search_deals",
    "Find current sellable discounts. Use next as cursor with the same filters to continue, even when a page is empty.",
    z.strictObject({
      store: store.optional(),
      region: region.optional(),
      currency: z
        .string()
        .regex(/^[A-Z]{3}$/)
        .optional(),
      min_discount: z.int().min(1).max(100).optional(),
      max_price: z
        .int()
        .nonnegative()
        .describe("Maximum price in currency minor units. Requires currency.")
        .optional(),
      sort: z
        .enum(["discount", "price", "recent"])
        .describe("Price order requires currency.")
        .optional(),
      limit: limit(DEALS_LIMIT_MAX).default(20),
      cursor: z.string().min(1).max(CURSOR_MAX_LENGTH).optional(),
    }),
    async (c, query) => {
      const response = await deals(readContext(c, {}, query));
      const { sort, items, next } =
        await response.json<Awaited<ReturnType<typeof listDeals>>["body"]>();
      return { sort, items: items.map(publicOffer), next };
    },
  ),
];

export const toolsByName = new Map(gameTools.map((tool) => [tool.definition.name, tool]));
