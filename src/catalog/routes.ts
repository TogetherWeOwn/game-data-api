import { HttpError, json } from "../http";
import { isIgdbImageId } from "../images/model";
import { createImageUrlSigner, type ImageUrlSigner } from "../images/signing";
import { sha256Hex } from "../keys";
import { cachedRead } from "../read-cache";
import { requireEntitlement, type Route, type RouteContext } from "../routes";
import { igdbAttribution, igdbGameUrl } from "./attribution";
import { isProvider, normalizeExternalId, searchName } from "./model";
import { getProductRelationships } from "./relationships";
import { getGame, readGameMetadata, searchGames, type CatalogGame, type Selector } from "./repository";

const storeAttribution = {
  steam: { label: "Steam", url: "https://store.steampowered.com/" },
  gog: { label: "GOG", url: "https://www.gog.com/" },
} as const;

const GAME_ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;

/** A lower-case catalog game ID (UUID). */
export const isGameId = (id: string): boolean => GAME_ID.test(id);

async function imageUrls(cover: unknown, screenshots: unknown, signImage: ImageUrlSigner | null) {
  if (!signImage) return { cover_url: null, screenshot_urls: [] };
  const [cover_url, screenshot_urls] = await Promise.all([
    isIgdbImageId(cover) ? signImage("t_cover_big", cover) : null,
    Array.isArray(screenshots)
      ? Promise.all(screenshots.filter(isIgdbImageId).map((id) => signImage("t_screenshot_med", id))) : [],
  ]);
  return { cover_url, screenshot_urls };
}

async function gameView(game: CatalogGame, display: boolean, internal: boolean, signImage: ImageUrlSigner | null) {
  const externalIds: Record<string, string[]> = {};
  for (const { provider, external_id } of game.mappings) {
    (externalIds[provider] ??= []).push(external_id);
  }
  const storedMetadata = readGameMetadata(game);
  const { igdb_game_url, cover_image_id, screenshot_image_ids, ...metadata } = storedMetadata ?? {};
  // An IGDB ID is a cross-reference on public plans, so it needs a store ID to map to.
  if (!internal && game.mappings.every(({ provider }) => provider === "igdb")) delete externalIds.igdb;
  const mapping = { id: game.id, slug: game.slug, external_ids: externalIds, igdb_url: igdbGameUrl(igdb_game_url) };
  if (!display) return mapping;

  const igdb = igdbAttribution(igdb_game_url);
  return {
    ...mapping,
    ...(externalIds.igdb || game.display_source === "igdb" ? { attribution: igdb } : {}),
    display: {
      name: game.display_name,
      source: game.display_source,
      usage: "attribution-display-only",
      attribution: game.display_source === "igdb" ? igdb : storeAttribution[game.display_source],
      metadata: storedMetadata === null ? null : {
        ...metadata,
        ...(game.display_source === "igdb" ? await imageUrls(cover_image_id, screenshot_image_ids, signImage) : {}),
      },
    },
  };
}

function imageSigner(c: RouteContext): Promise<ImageUrlSigner | null> {
  return createImageUrlSigner(c.env.IGDB_IMAGE_SIGNING_KEY, c.url.origin);
}

let imageKeyVersion: { key: string; fingerprint: string } | undefined;

async function imageVersion(key: string | undefined): Promise<string | null> {
  if (!key) return null;
  if (imageKeyVersion?.key !== key) imageKeyVersion = { key, fingerprint: await sha256Hex(key) };
  return imageKeyVersion.fingerprint;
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
  const image = display ? await imageVersion(c.env.IGDB_IMAGE_SIGNING_KEY) : null;
  return cachedRead(c, ["game", selector, display, image], Date.now(), async () => {
    const game = await getGame(c.db, selector);
    if (!game) throw new HttpError(404, "game_not_found", "Game not found");
    if ("slug" in selector && selector.slug !== game.slug) {
      const suffix = display ? "?view=display" : "";
      // Store associations can change when IGDB corrects a mapping.
      return new Response(null, {
        status: 307,
        headers: { Location: `/v1/games/slug/${game.slug}${suffix}`, "Cache-Control": "no-store" },
      });
    }
    const internal = c.principal.entitlements.has("display");
    return { body: { data: await gameView(game, display, internal, display ? await imageSigner(c) : null) } };
  });
}

async function search(c: RouteContext): Promise<Response> {
  const q = c.url.searchParams.get("q")?.trim() ?? "";
  const limit = c.url.searchParams.get("limit") ?? "20";
  if (!q || q.length > 128) throw new HttpError(400, "invalid_query", "q must be between 1 and 128 characters");
  if (!/^(?:[1-9]|[1-4][0-9]|50)$/.test(limit)) {
    throw new HttpError(400, "invalid_limit", "limit must be an integer from 1 to 50");
  }
  const image = await imageVersion(c.env.IGDB_IMAGE_SIGNING_KEY);
  return cachedRead(c, ["games", searchName(q), limit, image], Date.now(), async () => {
    const games = await searchGames(c.db, q, Number(limit));
    const signImage = await imageSigner(c);
    return { body: { data: await Promise.all(games.map((game) => gameView(game, true, true, signImage))) } };
  });
}

export const catalogRoutes: Route[] = [
  { method: "GET", pattern: "/v1/games", auth: "key", replicaRead: true, entitlement: "display", handler: search },
  {
    method: "GET", pattern: "/v1/games/:id/relationships", auth: "key", replicaRead: true,
    entitlement: "product_relationships",
    handler: async (c) => {
      const id = c.params.id.toLowerCase();
      if (!isGameId(id)) throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
      const data = await getProductRelationships(c.db, id);
      if (!data) throw new HttpError(404, "game_not_found", "Game not found");
      return json({ data });
    },
  },
  {
    method: "GET", pattern: "/v1/games/:id", auth: "key", replicaRead: true,
    handler: async (c) => {
      const id = c.params.id.toLowerCase();
      if (!isGameId(id)) {
        throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
      }
      return lookup(c, { id });
    },
  },
  {
    method: "GET", pattern: "/v1/games/slug/:slug", auth: "key", replicaRead: true,
    handler: async (c) => {
      const slug = c.params.slug;
      if (slug.length > 80 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
        throw new HttpError(400, "invalid_slug", "slug must be a catalog slug");
      }
      return lookup(c, { slug });
    },
  },
  {
    method: "GET", pattern: "/v1/games/external/:provider/:externalId", auth: "key", replicaRead: true,
    handler: async (c) => {
      const { provider, externalId } = c.params;
      if (!isProvider(provider)) throw new HttpError(400, "invalid_provider", "Unknown external ID provider");
      const external_id = normalizeExternalId(provider, externalId);
      if (!external_id) throw new HttpError(400, "invalid_external_id", "Invalid external ID for this provider");
      if (provider === "igdb") requireEntitlement(c, "display");
      return lookup(c, { provider, external_id });
    },
  },
];
