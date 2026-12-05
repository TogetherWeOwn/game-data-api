import { resolveExternalGameId } from "../catalog/repository";
import { terminals } from "../stores/catalog-map";
import { inspectBody, normalizePreparedItem, prepareItemBody, type Content } from "./content";
import type { PublisherItem } from "./publisher-feed";
import { PUBLISHER_SOURCES } from "./publisher-sources";
import { combineRights, type Rights } from "./steam";

interface PublicationScope {
  gameId: string;
  tombstoned: boolean;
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
