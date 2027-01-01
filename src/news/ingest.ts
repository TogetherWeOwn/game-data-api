import type { WorkerEnv } from "../env";
import { normalizeItem, statedRights, titleKey, type Classify } from "./content";
import { readFeed, type FeedRead } from "./fetch";
import {
  apiUrl,
  combineRights,
  permalink,
  rssUrl,
  type FeedItem,
  type Fetch,
  type Rights,
} from "./steam";
import {
  claim,
  DAY_MS,
  readMatches,
  reservationKey,
  save,
  type Alias,
  type Host,
  type ItemWrite,
  type Restriction,
} from "./storage";

const FULL_INTERVAL = 6 * 60 * 60_000;
const MINUTE = 60_000;

export interface IngestDeps {
  fetch: Fetch;
  now: () => number;
  jitter: () => number;
  digest?: (body: string) => Promise<string>;
  classify?: Classify;
}

const keyOf = (title: string, date: number) => JSON.stringify([titleKey(title), date]);

function matchAliases(
  app: number,
  rss: readonly FeedItem[],
  api: readonly FeedItem[],
  existing: Awaited<ReturnType<typeof readMatches>>,
  removed: ReadonlySet<string>,
): { matches: Map<string, FeedItem>; removedAliases: Alias[] } {
  const identities = new Map<string, Set<string>>();
  const byId = new Set<string>();
  const record = (key: string, event: string) => {
    const ids = identities.get(key) ?? new Set<string>();
    ids.add(event);
    identities.set(key, ids);
    byId.add(event);
  };
  for (const prior of existing.items)
    record(JSON.stringify([prior.title_key, prior.published_at]), prior.event_id);
  for (const item of rss) record(keyOf(item.title, item.publishedAt), item.id);
  for (const event of existing.removed) byId.add(event);
  const known = new Map(existing.aliases.map((alias) => [alias.gid, alias.event]));
  const byKey = new Map<string, number>();
  const byGid = new Map<string, number>();
  for (const item of api) {
    const key = keyOf(item.title, item.publishedAt);
    byKey.set(key, (byKey.get(key) ?? 0) + 1);
    byGid.set(item.id, (byGid.get(item.id) ?? 0) + 1);
  }
  const matches = new Map<string, FeedItem>();
  const removedAliases: Alias[] = [];
  const ambiguous = new Set<string>();
  for (const item of api) {
    if (byGid.get(item.id) !== 1) continue;
    const direct = permalink(item.url, app)?.id;
    const prior = known.get(item.id);
    if (prior && direct && prior !== direct) continue;
    if (direct && removed.has(direct)) {
      removedAliases.push({ gid: item.id, event: direct });
      continue;
    }
    const key = keyOf(item.title, item.publishedAt);
    const possible = identities.get(key);
    const unique =
      byKey.get(key) === 1 && possible?.size === 1 ? possible.values().next().value : undefined;
    const event = prior ?? direct ?? unique;
    if (!event || (!prior && !byId.has(event)) || ambiguous.has(event)) continue;
    if (matches.has(event)) {
      matches.delete(event);
      ambiguous.add(event);
    } else {
      matches.set(event, item);
    }
  }
  return { matches, removedAliases };
}

export async function hostReady(db: D1Database, host: Host, now: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT value FROM steam_news_controls WHERE key = ?")
    .bind(host)
    .first<number>("value");
  return row === null || row <= now;
}

async function reserveApiRead(db: D1Database, now: number): Promise<boolean> {
  const key = `api:${new Date(now).toISOString().slice(0, 10)}`;
  return (
    (await db
      .prepare(`
    INSERT INTO steam_news_controls (key, value) VALUES (?1, 1)
    ON CONFLICT(key) DO UPDATE SET value = value + 1 WHERE value < 600
    RETURNING value
  `)
      .bind(key)
      .first()) !== null
  );
}

async function observeHost(
  db: D1Database,
  host: Host,
  read: FeedRead,
  now: number,
  jitter: number,
) {
  if (
    read.status !== 429 &&
    read.status !== 403 &&
    !(read.status && read.status >= 500 && read.retryAfter > now)
  )
    return;
  await db
    .prepare(`INSERT INTO steam_news_controls (key, value) VALUES (?1, ?2)
    ON CONFLICT(key) DO UPDATE SET value = max(value, excluded.value)`)
    .bind(host, Math.max(read.retryAfter, now + 5 * MINUTE) + jitter)
    .run();
}

export async function pollSteam(
  env: WorkerEnv,
  app: number,
  slot: number,
  deps: IngestDeps,
): Promise<string> {
  const db = env.DB;
  const startedAt = deps.now();
  if (!(await hostReady(db, "rss", startedAt))) return "paused";
  const gameId = await db
    .prepare(`
    SELECT coalesce(g.merged_into, g.id) AS id
    FROM game_external_ids e JOIN games g ON g.id = e.game_id
    WHERE e.provider = 'steam' AND e.external_id = ?
  `)
    .bind(String(app))
    .first<string>("id");
  if (!gameId) return "unmapped";
  const source = await claim(db, app, slot, startedAt);
  if (!source) return "skipped";

  const apiDue = source.api_due_at <= startedAt;
  const conditional = !apiDue && startedAt - source.full_at < FULL_INTERVAL ? source : undefined;
  const rss = await readFeed(deps.fetch, rssUrl(app), app, "rss", startedAt, conditional);
  const jitter = Math.floor(deps.jitter() * MINUTE);
  await observeHost(db, "rss", rss, startedAt, jitter);
  const rssItems = (rss.feed?.items ?? []).filter((item) => item.publishedAt <= startedAt);
  const knownRss = await readMatches(db, app, rssItems, [], []);
  const knownEvents = new Set([...knownRss.items.map((row) => row.event_id), ...knownRss.removed]);
  const recent = (item: FeedItem) => item.publishedAt > startedAt - 30 * MINUTE;
  const needsVerification = rssItems.some((item) => recent(item) && !knownEvents.has(item.id));
  const api =
    (apiDue || needsVerification) &&
    rss.feed &&
    (await hostReady(db, "api", startedAt)) &&
    (await reserveApiRead(db, startedAt))
      ? await readFeed(deps.fetch, apiUrl(app), app, "api", startedAt)
      : null;
  if (api) await observeHost(db, "api", api, startedAt, jitter);
  const priorRights =
    source.rights === "unresolved" && rss.feed && api?.feed ? "clear" : source.rights;
  const rights = combineRights(priorRights, rss.rights, api?.rights ?? "clear");
  const apiFeed = (api?.feed?.items ?? []).filter((item) => item.publishedAt <= startedAt);
  const canonicalApi = apiFeed.flatMap((item) => permalink(item.url, app) ?? []);
  const existing = apiFeed.length
    ? await readMatches(db, app, rssItems, apiFeed, canonicalApi)
    : knownRss;
  const current = new Map(existing.items.map((row) => [row.event_id, row]));
  const removed = new Set(existing.removed);
  const knownAliases = new Set(existing.aliases.map((alias) => alias.gid));
  const held: string[] = [];
  // Once a post is stored its row keeps the reservation, so an operator can release it there.
  const stated = async (host: Host, item: FeedItem, stored: boolean): Promise<Rights> => {
    if (stored) return statedRights(item, rights);
    const key = reservationKey(app, host, item.id);
    const own = existing.held.has(key) ? "reserved" : await statedRights(item, rights);
    if (own === "reserved") held.push(key);
    return own;
  };
  const apiItems = await Promise.all(
    apiFeed.map(async (item) => ({
      ...item,
      rights: await stated("api", item, knownAliases.has(item.id)),
    })),
  );
  const { matches: byEvent, removedAliases: aliases } = matchAliases(
    app,
    rssItems,
    apiItems,
    existing,
    removed,
  );
  const restrictions: Restriction[] = [];
  const apiRights = new Map<string, Rights>();
  for (const [event, item] of byEvent) {
    aliases.push({ gid: item.id, event });
    if (removed.has(event)) continue;
    const prior = current.get(event)?.rights;
    const itemRights = combineRights(rights, prior === "reserved" ? prior : "clear", item.rights);
    if (itemRights !== "clear") restrictions.push({ event, rights: itemRights });
    apiRights.set(event, itemRights);
  }
  const items: ItemWrite[] = [];
  let unconfirmed = 0;
  let verifyAgain = false;
  for (const item of rssItems) {
    if (removed.has(item.id)) continue;
    const apiItem = byEvent.get(item.id);
    const prior = current.get(item.id);
    const own = await stated("rss", item, prior !== undefined);
    if (!apiItem && !prior) {
      unconfirmed++;
      verifyAgain ||= recent(item);
      continue;
    }
    const previousRights =
      prior?.rights === "unresolved" && apiItem ? "clear" : (prior?.rights ?? "clear");
    const itemRights = combineRights(
      rights,
      previousRights,
      apiRights.get(item.id) ?? "clear",
      own,
    );
    const apiPatch = apiItem ? apiItem.tags.includes("patchnotes") : prior?.api_patch === 1;
    const classify =
      prior || (source.first_success !== null && item.publishedAt > source.first_success)
        ? deps.classify
        : undefined;
    const content = await normalizeItem(
      item,
      itemRights,
      apiPatch ? ["patchnotes"] : [],
      deps.digest,
      classify,
      prior,
    );
    items.push({ item, content, apiPatch });
  }
  const successful = rss.feed !== null || rss.unchanged;
  const status = rss.feed
    ? "ok"
    : rss.unchanged
      ? "unchanged"
      : rss.status === 200
        ? "invalid"
        : "failed";
  const now = deps.now();
  const apiDelay = api?.feed ? DAY_MS : 60 * MINUTE;
  await save(db, {
    source,
    gameId,
    now,
    startedAt,
    status,
    successful,
    full: rss.feed !== null,
    rights,
    items,
    aliases,
    restrictions,
    held,
    unconfirmed,
    verifyAgain,
    rssStatus: rss.status,
    apiStatus: api ? (api.status ?? 0) : null,
    rejected: (rss.feed?.rejected ?? 0) + (api?.feed?.rejected ?? 0),
    retryAt: successful
      ? 0
      : Math.max(
          rss.retryAfter,
          now + Math.min(60, 2 ** Math.min(source.failures, 6)) * MINUTE + jitter,
        ),
    apiDueAt: api ? Math.max(api.retryAfter, now + apiDelay + jitter) : source.api_due_at,
    etag: rss.etag,
    modified: rss.last_modified,
  });
  return status;
}
