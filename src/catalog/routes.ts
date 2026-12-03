import { HttpError, json } from "../http";
import { isIgdbImageId } from "../images/model";
import { createImageUrlSigner, type ImageUrlSigner } from "../images/signing";
import { requireEntitlement, type Route, type RouteContext } from "../routes";
import { isProvider, normalizeExternalId } from "./model";
import { getGame, searchGames, type CatalogGame, type Selector } from "./repository";

const attribution = {
  igdb: { label: "IGDB.com", url: "https://www.igdb.com/" },
  steam: { label: "Steam", url: "https://store.steampowered.com/" },
  gog: { label: "GOG", url: "https://www.gog.com/" },
} as const;

async function displayMetadata(game: CatalogGame, signImage: ImageUrlSigner | null) {
  if (game.display_metadata === null) return null;
  const metadata = JSON.parse(game.display_metadata);
  if (game.display_source !== "igdb") return metadata;
  const { cover_image_id: cover, screenshot_image_ids: screenshots, ...fields } = metadata;
  if (!signImage) return { ...fields, cover_url: null, screenshot_urls: [] };
  const [cover_url, screenshot_urls] = await Promise.all([
    isIgdbImageId(cover) ? signImage("t_cover_big", cover) : null,
    Array.isArray(screenshots)
      ? Promise.all(screenshots.filter(isIgdbImageId).map((id) => signImage("t_screenshot_med", id))) : [],
  ]);
  return { ...fields, cover_url, screenshot_urls };
}

async function gameView(game: CatalogGame, display: boolean, signImage: ImageUrlSigner | null) {
  const externalIds: Record<string, string[]> = {};
  for (const { provider, external_id } of game.mappings) {
    (externalIds[provider] ??= []).push(external_id);
  }
  return {
    id: game.id,
    slug: game.slug,
    external_ids: externalIds,
    ...(externalIds.igdb ? { attribution: { ids: attribution.igdb } } : {}),
    ...(display ? {
      display: {
        name: game.display_name,
        usage: "attribution-display-only",
        source: game.display_source,
        attribution: attribution[game.display_source],
        metadata: await displayMetadata(game, signImage),
      },
    } : {}),
  };
}

function imageSigner(c: RouteContext): Promise<ImageUrlSigner | null> {
  return createImageUrlSigner(c.env.IGDB_IMAGE_SIGNING_KEY, c.url.origin);
}

function displayRequested(c: RouteContext): boolean {
  const view = c.url.searchParams.get("view");
  if (view === null || view === "mapping") return false;
  if (view !== "display") throw new HttpError(400, "invalid_view", "view must be mapping or display");
  requireEntitlement(c, "display");
  return true;
}

async function lookup(c: RouteContext, selector: Selector): Promise<Response> {
  const display = displayRequested(c);
  const game = await getGame(c.env.DB, selector);
  if (!game) throw new HttpError(404, "game_not_found", "Game not found");
  if ("slug" in selector && selector.slug !== game.slug) {
    const suffix = display ? "?view=display" : "";
    // Store associations can change when IGDB corrects a mapping.
    return new Response(null, {
      status: 307,
      headers: { Location: `/v1/games/slug/${game.slug}${suffix}`, "Cache-Control": "no-store" },
    });
  }
  return json({ data: await gameView(game, display, display ? await imageSigner(c) : null) });
}

async function search(c: RouteContext): Promise<Response> {
  const q = c.url.searchParams.get("q")?.trim() ?? "";
  const limit = c.url.searchParams.get("limit") ?? "20";
  if (!q || q.length > 128) throw new HttpError(400, "invalid_query", "q must be between 1 and 128 characters");
  if (!/^(?:[1-9]|[1-4][0-9]|50)$/.test(limit)) {
    throw new HttpError(400, "invalid_limit", "limit must be an integer from 1 to 50");
  }
  const games = await searchGames(c.env.DB, q, Number(limit));
  const signImage = await imageSigner(c);
  return json({ data: await Promise.all(games.map((game) => gameView(game, true, signImage))) });
}

export const catalogRoutes: Route[] = [
  { method: "GET", pattern: "/v1/games", auth: "key", entitlement: "display", handler: search },
  {
    method: "GET", pattern: "/v1/games/:id", auth: "key",
    handler: async (c) => {
      const id = c.params.id.toLowerCase();
      if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)) {
        throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
      }
      return lookup(c, { id });
    },
  },
  {
    method: "GET", pattern: "/v1/games/slug/:slug", auth: "key",
    handler: async (c) => {
      const slug = c.params.slug;
      if (slug.length > 80 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
        throw new HttpError(400, "invalid_slug", "slug must be a catalog slug");
      }
      return lookup(c, { slug });
    },
  },
  {
    method: "GET", pattern: "/v1/games/external/:provider/:externalId", auth: "key",
    handler: async (c) => {
      const { provider, externalId } = c.params;
      if (!isProvider(provider)) throw new HttpError(400, "invalid_provider", "Unknown external ID provider");
      const external_id = normalizeExternalId(provider, externalId);
      if (!external_id) throw new HttpError(400, "invalid_external_id", "Invalid external ID for this provider");
      return lookup(c, { provider, external_id });
    },
  },
];
