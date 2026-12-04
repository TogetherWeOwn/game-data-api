import { resolveExternalGameId } from "../catalog/repository";
import { terminals } from "../stores/catalog-map";
import { inspectBody, normalizePreparedItem, prepareItemBody, titleKey, type Content } from "./content";
import type { PublisherItem } from "./publisher-feed";
import { PUBLISHER_RELEASE_WINDOW_MS, PUBLISHER_SOURCES } from "./publisher-sources";
import { combineRights, type Rights } from "./steam";

export interface ReleaseIdentity {
  gameId: string;
  eventId: string;
  titleKey: string;
  publishedAt: number;
  version: string | null;
}

interface PublicationScope {
  gameId: string;
  tombstoned: boolean;
  steamReleases: readonly ReleaseIdentity[];
  feedRights: Rights;
  articleRights: Rights;
}

export interface PublisherPublication {
  gameId: string;
  source: PublisherItem["source"];
  eventId: string;
  sourceUrl: string;
  title: string;
  publishedAt: number;
  content: Content;
}

export async function qualifyPublisherPublication(item: PublisherItem, scope: PublicationScope, digest?: (body: string) => Promise<string>) {
  if (scope.tombstoned) return { status: "removed" } as const;
  // The already-fetched RSS text can establish provenance. Unverified article
  // rights still prevent digesting the body or deriving any public content from it.
  const body = await prepareItemBody(item, scope.feedRights, item.url);
  const excerpt = body.rights === "reserved" ? { rights: body.rights, reprint: false }
    : await inspectBody(item.description(), body.rights, item.url);
  if (body.reprint || excerpt.reprint) return { status: "reprint" } as const;
  const rights = combineRights(body.rights, excerpt.rights, scope.articleRights);
  const sameGame = scope.steamReleases.filter(release => release.gameId === scope.gameId);
  const exact = sameGame.filter(release => release.titleKey === titleKey(item.title) && release.publishedAt === item.publishedAt);
  if (exact.length === 1) return { status: "duplicate", eventId: exact[0].eventId, rights } as const;
  if (exact.length > 1) return { status: "held" } as const;

  const facts = await normalizePreparedItem(item, { rights: "unresolved", text: "", raw: "" }, item.tags);
  // The releases may use different posting clocks. Hold near matches for an
  // explicit identity check instead of joining or emitting a second release.
  if (sameGame.some(release => Math.abs(release.publishedAt - item.publishedAt) <= PUBLISHER_RELEASE_WINDOW_MS &&
      (release.titleKey === titleKey(item.title) || facts.version !== null && release.version === facts.version))) {
    return { status: "held" } as const;
  }
  const publication: PublisherPublication = {
    gameId: scope.gameId, source: item.source, eventId: item.id, sourceUrl: item.url, title: item.title,
    publishedAt: item.publishedAt,
    content: await normalizePreparedItem(item, rights === "clear" ? body : { rights, text: "", raw: "" }, item.tags, digest),
  };
  return { status: "accepted", publication } as const;
}

/** Resolve only the pinned, official storefront identity through the GDA catalog. */
export async function resolvePublisherGame(db: D1Database, source: PublisherItem["source"]): Promise<string | null> {
  const { provider, externalId } = PUBLISHER_SOURCES[source].game;
  const gameId = await resolveExternalGameId(db, provider, externalId);
  return gameId === null ? null : (await terminals(db, [gameId])).get(gameId) ?? null;
}
