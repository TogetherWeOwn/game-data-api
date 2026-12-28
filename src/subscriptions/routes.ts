import { isGameId } from "../catalog/routes";
import { HttpError, json } from "../http";
import { readProvider } from "../provider";
import type { Route, RouteContext } from "../routes";
import {
  PLANS,
  PLATFORMS,
  REGION,
  SERVICES,
  type Plan,
  type Platform,
  type Service,
} from "./model";

export const SUBSCRIPTION_PAGE_SIZE = 100;

interface MembershipRow {
  game_id: string;
  igdb_id: string;
  service: Service;
  region: string;
  plan: Plan;
  platform: Platform;
  provider: string;
  store_id: string;
  source_url: string;
  store_concept_id: string | null;
  streaming_supported: number | null;
  first_seen: number;
  verified_at: number;
}

const verifiedAt = `CASE WHEN verified.service = 'ea-play' THEN coalesce((
  SELECT last_verified FROM subscription_refreshes
  WHERE service = 'ea-play' AND region = ?2 AND complete = 1
), verified.last_verified) ELSE verified.last_verified END AS verified_at`;

function view(row: MembershipRow) {
  return {
    game_id: row.game_id,
    igdb_id: row.igdb_id,
    service: row.service,
    region: row.region,
    plan: row.plan,
    platform: row.platform,
    store: row.provider,
    store_id: row.store_id,
    source_url: row.source_url,
    ...(row.store_concept_id === null ? {} : { store_concept_id: row.store_concept_id }),
    ...(row.streaming_supported === null
      ? {}
      : { streaming_supported: row.streaming_supported === 1 }),
    first_seen: new Date(row.first_seen).toISOString(),
    last_verified: new Date(row.verified_at).toISOString(),
  };
}

function region(url: URL): string {
  if ((url.searchParams.get("region") ?? REGION).toUpperCase() !== REGION) {
    throw new HttpError(400, "invalid_region", "Subscriptions are available for region US");
  }
  return REGION;
}

function cursorFor(row: MembershipRow, platform: string): string {
  return btoa(JSON.stringify([row.service, platform, row.platform, row.plan, row.store_id]))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function readCursor(raw: string, service: Service, platform: string): [string, string, string] {
  let value: unknown;
  if (raw.length <= 384 && /^[\w-]+$/.test(raw)) {
    try {
      value = JSON.parse(atob(raw.replace(/-/g, "+").replace(/_/g, "/")));
    } catch {}
  }
  if (
    !Array.isArray(value) ||
    value.length !== 5 ||
    value[0] !== service ||
    value[1] !== platform ||
    !PLATFORMS.includes(value[2]) ||
    (platform && value[2] !== platform) ||
    !PLANS.includes(value[3]) ||
    typeof value[4] !== "string" ||
    !/^[\w/-]{1,200}$/.test(value[4])
  ) {
    throw new HttpError(
      400,
      "invalid_cursor",
      "Use a cursor returned for this service and platform filter",
    );
  }
  return [value[2], value[3], value[4]];
}

async function listService(c: RouteContext): Promise<Response> {
  const service = c.params.service as Service;
  if (!SERVICES.includes(service))
    throw new HttpError(404, "subscription_service_not_found", "Subscription service not found");
  const market = region(c.url);
  const filter = readProvider(c.url.searchParams.get("platform"), (value) =>
    PLATFORMS.find((platform) => platform === value),
  );
  if (filter.kind === "unreadable")
    throw new HttpError(400, "invalid_platform", "Unknown subscription platform");
  const platform = filter.kind === "missing" ? "" : filter.value;
  const raw = c.url.searchParams.get("cursor");
  const cursor = raw ? readCursor(raw, service, platform) : ["", "", ""];
  const { results } = await c.db
    .prepare(`
    SELECT verified.*, ${verifiedAt} FROM mapped_subscription_memberships AS verified
    WHERE service = ?1 AND region = ?2 AND (platform, plan, store_id) > (?3, ?4, ?5)
      ${platform ? "AND platform = ?7" : ""}
    ORDER BY platform, plan, store_id LIMIT ?6
  `)
    .bind(service, market, ...cursor, SUBSCRIPTION_PAGE_SIZE + 1, ...(platform ? [platform] : []))
    .all<MembershipRow>();
  const data = results.slice(0, SUBSCRIPTION_PAGE_SIZE);
  return json({
    data: data.map(view),
    next:
      results.length > SUBSCRIPTION_PAGE_SIZE ? cursorFor(data[data.length - 1], platform) : null,
  });
}

async function listGame(c: RouteContext): Promise<Response> {
  const id = c.params.id.toLowerCase();
  if (!isGameId(id)) throw new HttpError(400, "invalid_game_id", "id must be a catalog game ID");
  const market = region(c.url);
  const canonical = await c.db
    .prepare("SELECT coalesce(merged_into, id) AS id FROM games WHERE id = ?")
    .bind(id)
    .first<string>("id");
  if (!canonical) throw new HttpError(404, "game_not_found", "Game not found");
  const { results } = await c.db
    .prepare(`
    WITH identities AS (SELECT ?1 AS id UNION ALL SELECT id FROM games WHERE merged_into = ?1), keys AS (
      SELECT provider, external_id FROM game_external_ids WHERE game_id IN (SELECT id FROM identities)
      UNION ALL
      SELECT 'appstore', app_id FROM app_store_game_ids WHERE game_id IN (SELECT id FROM identities)
    ), candidates AS (
      SELECT service, region, platform, plan, store_id FROM keys
      CROSS JOIN subscription_memberships AS membership USING (provider)
      WHERE membership.store_id = keys.external_id AND membership.region = ?2
      UNION
      SELECT service, region, platform, plan, store_id FROM keys
      CROSS JOIN subscription_memberships AS membership USING (provider)
      WHERE keys.provider = 'psn' AND membership.store_concept_id = keys.external_id AND membership.region = ?2
    )
    SELECT verified.*, ${verifiedAt} FROM candidates
    CROSS JOIN mapped_subscription_memberships AS verified USING (service, region, platform, plan, store_id)
    WHERE verified.game_id = ?1
    ORDER BY verified.service, verified.platform, verified.plan, verified.store_id
  `)
    .bind(canonical, market)
    .all<MembershipRow>();
  return json({ data: results.map(view) });
}

export const subscriptionRoutes: Route[] = [
  {
    method: "GET",
    pattern: "/v1/subscriptions/:service/games",
    auth: "key",
    entitlement: "display",
    replicaRead: true,
    handler: listService,
  },
  {
    method: "GET",
    pattern: "/v1/games/:id/subscriptions",
    auth: "key",
    entitlement: "display",
    replicaRead: true,
    handler: listGame,
  },
];
