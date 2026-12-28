import type { WorkerEnv } from "../env";
import {
  inspectBody,
  normalizeItem,
  normalizePreparedItem,
  prepareItemBody,
  textRights,
  titleKey,
  type Classify,
} from "./content";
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
  save,
  type Alias,
  type ItemWrite,
  type Restriction,
} from "./storage";

type Host = "rss" | "api";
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
  const knownByEvent = new Map(knownRss.items.map((row) => [row.event_id, row]));
  const knownRemoved = new Set(knownRss.removed);
  const recent = (item: FeedItem) => item.publishedAt > startedAt - 30 * MINUTE;
  const needsVerification = rssItems.some((item) => {
    if (knownRemoved.has(item.id)) return false;
    const prior = knownByEvent.get(item.id);
    if (!prior) return item.official || recent(item);
    return prior.rights === "unresolved" && prior.has_alias === 0 && recent(item);
  });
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
  const apiItems = (api?.feed?.items ?? []).filter((item) => item.publishedAt <= startedAt);
  const links = new Map<string, FeedItem>();
  const direct = new Map<string, number>();
  for (const item of apiItems) {
    const link = permalink(item.url, app);
    if (!link) continue;
    direct.set(link.id, (direct.get(link.id) ?? 0) + 1);
    links.set(item.id, { ...item, ...link });
  }
  const canonicalApi = [...links.values()];
  const existing = apiItems.length
    ? await readMatches(db, app, rssItems, apiItems, canonicalApi)
    : knownRss;
  const current = new Map(existing.items.map((row) => [row.event_id, row]));
  const removed = new Set(existing.removed);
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
    const combined = combineRights(
      rights,
      prior === "reserved" ? prior : "clear",
      item.rights,
      textRights(item.title),
    );
    const itemRights =
      combined === "clear" ? (await inspectBody(item.body(), combined)).rights : combined;
    if (itemRights !== "clear") restrictions.push({ event, rights: itemRights });
    apiRights.set(event, itemRights);
  }
  const items: ItemWrite[] = [];
  const afterFirstPoll = (item: FeedItem) =>
    source.first_success !== null && item.publishedAt > source.first_success;
  let unconfirmed = 0;
  let verifyAgain = false;
  for (const item of rssItems) {
    if (removed.has(item.id)) continue;
    const apiItem = byEvent.get(item.id);
    const prior = current.get(item.id);
    if (!item.official && !apiItem && !prior) {
      unconfirmed++;
      verifyAgain ||= recent(item);
      continue;
    }
    const awaitingApi =
      !apiItem && (!prior || (prior.rights === "unresolved" && prior.has_alias === 0));
    if (awaitingApi) verifyAgain ||= recent(item);
    const policy = apiRights.get(item.id) ?? combineRights(rights, prior?.rights ?? "unresolved");
    const body = await prepareItemBody(item, policy === "reserved" ? policy : rss.rights);
    const itemRights = combineRights(policy, body.rights);
    const apiPatch = apiItem ? apiItem.tags.includes("patchnotes") : prior?.api_patch === 1;
    const classify = prior || afterFirstPoll(item) ? deps.classify : undefined;
    const content = await normalizePreparedItem(
      item,
      itemRights === "clear" ? body : { rights: itemRights, text: "", raw: "" },
      apiPatch ? ["patchnotes"] : [],
      deps.digest,
      classify,
      prior,
    );
    items.push({ item, content, apiPatch });
  }
  const rssIds = new Set(rssItems.map((item) => item.id));
  const knownAliases = new Map(existing.aliases.map((alias) => [alias.gid, alias.event]));
  for (const original of apiItems) {
    const item = links.get(original.id);
    if (
      !item ||
      (!apiDue && afterFirstPoll(item)) ||
      direct.get(item.id) !== 1 ||
      current.has(item.id) ||
      removed.has(item.id) ||
      rssIds.has(item.id) ||
      knownAliases.has(original.id) ||
      apiItems.filter((row) => row.id === original.id).length !== 1
    )
      continue;
    const apiPatch = original.tags.includes("patchnotes");
    const content = await normalizeItem(item, rights, original.tags, deps.digest);
    items.push({ item, content, apiPatch, backfill: true });
    aliases.push({ gid: original.id, event: item.id });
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
