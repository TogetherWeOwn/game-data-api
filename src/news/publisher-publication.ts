import { resolveExternalGameId } from "../catalog/repository";
import { terminals } from "../stores/catalog-map";
import { normalizePreparedItem, prepareItemBody, titleKey, type Content } from "./content";
import type { PublisherItem } from "./publisher-feed";
import { PUBLISHER_SOURCES } from "./publisher-sources";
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

const DAY_MS = 86_400_000;
const reprint = /\b(?:(?:reprinted|republished) (?:with permission|from|by)|originally (?:published|posted|appeared) (?:on|at|in)|syndicated (?:from|by)|courtesy of (?:ign|pc gamer|rock paper shotgun))\b/i;

export async function qualifyPublisherPublication(item: PublisherItem, scope: PublicationScope, digest?: (body: string) => Promise<string>) {
  if (scope.tombstoned) return { status: "removed" } as const;
  const sameGame = scope.steamReleases.filter(release => release.gameId === scope.gameId);
  const exact = sameGame.filter(release => release.titleKey === titleKey(item.title) && release.publishedAt === item.publishedAt);
  if (exact.length === 1) return { status: "duplicate", eventId: exact[0].eventId } as const;
  if (exact.length > 1) return { status: "ambiguous" } as const;

  const facts = await normalizePreparedItem(item, { rights: "unresolved", text: "", raw: "" }, item.tags);
  // The releases may use different posting clocks. Hold near matches for an
  // explicit identity check instead of joining or emitting a second release.
  if (sameGame.some(release => Math.abs(release.publishedAt - item.publishedAt) <= DAY_MS &&
      (release.titleKey === titleKey(item.title) || facts.version !== null && release.version === facts.version))) {
    return { status: "ambiguous" } as const;
  }
  const body = await prepareItemBody(item, combineRights(scope.feedRights, scope.articleRights), item.url);
  if (body.reprint || reprint.test(body.text)) return { status: "reprint" } as const;
  const publication: PublisherPublication = {
    gameId: scope.gameId, source: item.source, eventId: item.id, sourceUrl: item.url, title: item.title,
    publishedAt: item.publishedAt, content: await normalizePreparedItem(item, body, item.tags, digest),
  };
  return { status: "accepted", publication } as const;
}

/** Resolve only the pinned, official storefront identity through the GDA catalog. */
export async function resolvePublisherGame(db: D1Database, source: PublisherItem["source"]): Promise<string | null> {
  const { provider, externalId } = PUBLISHER_SOURCES[source].game;
  const gameId = await resolveExternalGameId(db, provider, externalId);
  return gameId === null ? null : (await terminals(db, [gameId])).get(gameId) ?? null;
}
