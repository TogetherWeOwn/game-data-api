import { applyD1Migrations, createExecutionContext, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { importIgdbGames, resolveExternalGameId } from "../src/catalog/repository";
import worker from "../src/index";
import { PUBLISHER_SOURCES } from "../src/news/publisher-sources";
import { NEWS_CRON } from "../src/news/queue";
import { apiUrl, OFFICIAL_FEED, rssUrl } from "../src/news/steam";
import { SLOT_MS } from "../src/news/storage";
import { admin, BASE, createAccount } from "./helpers";

const game = "286ab9bd-0000-4000-8000-000000000001";
const pin = PUBLISHER_SOURCES.arenanet;
const app = Number(pin.game.externalId);
const start = Date.UTC(2026, 11, 4, 16);
const published = new Date(start - 60_000).toUTCString();
const inserted = "Guild Wars 2 winter update";
const edited = "Guild Wars 2 balance update";
const original = "Guild Wars 2 event preview";
const steam = (id) => `https://store.steampowered.com/news/app/${app}/view/${id}`;
const publisher = (id) => `${pin.channel}/news/${id}/`;

function publisherItem(id, title) {
  return `<item><title>${title}</title><link>${publisher(id)}</link><pubDate>${published}</pubDate>
    <dc:creator>The Guild Wars 2 Team</dc:creator><category>Launcher</category></item>`;
}

function steamItem(id, title, description = "") {
  return `<item><title>${title}</title><link>${steam(id)}</link><pubDate>${published}</pubDate>
    <description>${description}</description>
    <feedname>${OFFICIAL_FEED}</feedname><appid>${app}</appid></item>`;
}

async function poll(slot, items, publisherFeed, newsitems = []) {
  const messages = [];
  const bindings = {
    ...env,
    STEAM_NEWS: "canary",
    PUBLISHER_NEWS: "canary",
    STEAM_NEWS_QUEUE: {
      async send(body) {
        messages.push({ body, timestamp: new Date(slot), attempts: 1, ack: vi.fn() });
      },
    },
  };
  const xml = (body) =>
    new Response(body, { headers: { "Content-Type": "application/rss+xml", ETag: '"1"' } });
  vi.spyOn(Date, "now").mockReturnValue(slot);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (url === pin.feed && publisherFeed) return publisherFeed;
    if (url === pin.feed)
      return xml(`<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"
        xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>
        <link>${pin.channel}</link><language>${pin.locale}</language>
        <atom:link rel="self" href="${pin.feed}"/>
        ${publisherItem("winter", inserted)}${publisherItem("balance", edited)}</channel></rss>`);
    if (url === rssUrl(app))
      return xml(`<rss version="2.0"><channel><link>https://store.steampowered.com/news/app/${app}/</link>
        <language>en-us</language><generator>Steam News RSS</generator>${items.join("")}</channel></rss>`);
    if (url === apiUrl(app)) return Response.json({ appnews: { appid: app, newsitems } });
    throw new Error(`Unexpected feed ${url}`);
  });
  try {
    await worker.scheduled({ cron: NEWS_CRON, scheduledTime: slot }, bindings);
    await worker.queue({ queue: "test-news", messages }, bindings);
  } finally {
    vi.restoreAllMocks();
  }
}

async function news(key, gameId = game) {
  const request = new Request(`${BASE}/v1/games/${gameId}/news`, {
    headers: { Authorization: `Bearer ${key}` },
  });
  const response = await worker.fetch(
    request,
    { ...env, NEWS_PAID_READ: "on" },
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  return (await response.json()).data;
}

async function takeDown(id, path = "/v1/admin/news/publisher-takedowns", url = publisher(id)) {
  const opened = await admin(path, "POST", {
    id,
    assigned_to: "support",
    received_at: Date.now(),
    source_url: url,
  });
  expect(opened.status).toBe(201);
  const completed = await admin(`${path}/${id}/complete`, "POST", {
    completed_by: "support",
    verification_ref: "verified",
  });
  expect(completed.status).toBe(200);
  expect(await completed.json()).toMatchObject({
    data: { removal: { source_url: url } },
  });
}

function liveUrls(items, title) {
  return items
    .filter((item) => item.title === title)
    .map((item) => item.source_url)
    .sort();
}

async function setUpPolling() {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const { key } = await createAccount({ plan: "starter" });
  await env.DB.prepare("INSERT INTO global_app (appid, peak_24h) VALUES (?, 100)").bind(app).run();
  return key;
}

async function setUp() {
  const key = await setUpPolling();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source)
      VALUES (?, 'guild-wars-2', 'Guild Wars 2', 'guild wars 2', 'steam')`).bind(game),
    env.DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)",
    ).bind(pin.game.externalId, game),
  ]);
  return key;
}

let afterWinter;
let afterBalance;

beforeAll(async () => {
  const key = await setUp();
  await poll(start, []);
  const publishedNews = await news(key);
  expect(liveUrls(publishedNews, inserted)).toEqual([publisher("winter")]);
  expect(liveUrls(publishedNews, edited)).toEqual([publisher("balance")]);

  const firstMatches = [steamItem(11, edited), steamItem(33, inserted)];
  await poll(start + SLOT_MS, [...firstMatches, steamItem(22, original)]);
  const initial = await news(key);
  expect(liveUrls(initial, inserted)).toEqual([steam(33)]);
  expect(liveUrls(initial, edited)).toEqual([steam(11)]);
  expect(liveUrls(initial, original)).toEqual([steam(22)]);

  await poll(start + 2 * SLOT_MS, [
    ...firstMatches,
    steamItem(22, edited),
    steamItem(44, inserted),
  ]);
  const ambiguous = await news(key);
  expect(liveUrls(ambiguous, inserted)).toEqual([steam(33), steam(44)]);
  expect(liveUrls(ambiguous, edited)).toEqual([steam(11), steam(22)]);

  await takeDown("winter");
  afterWinter = await news(key);
  expect(afterWinter).toContainEqual({ source_url: publisher("winter") });
  expect(liveUrls(afterWinter, edited)).toEqual([steam(11), steam(22)]);

  await takeDown("balance");
  afterBalance = await news(key);
  expect(afterBalance).toContainEqual({ source_url: publisher("balance") });
  expect(afterBalance).toContainEqual(expect.objectContaining({ source_url: steam(11) }));
  expect(afterBalance).toContainEqual(
    expect.objectContaining({ source_url: steam(22), title: edited }),
  );
});

it("keeps both Steam posts when a new post creates a second exact match before a publisher takedown", () => {
  expect(liveUrls(afterWinter, inserted)).toEqual([steam(33), steam(44)]);
});

it("bug 286ab9bd: a publisher takedown keeps both Steam posts when a title edit creates a second exact match", () => {
  expect(liveUrls(afterBalance, edited)).toEqual([steam(11), steam(22)]);
});

describe("after a catalog correction moves the Steam app without a merge", () => {
  async function correctCatalog() {
    const key = await setUpPolling();
    const listing = {
      external_id: "7890",
      name: pin.game.title,
      metadata: { first_release_date: null, genres: [], platforms: [] },
      external_ids: [{ provider: "steam", external_id: pin.game.externalId }],
    };
    await importIgdbGames(env.DB, [listing]);
    const previous = await resolveExternalGameId(env.DB, "steam", app);
    await poll(start, []);
    expect(liveUrls(await news(key, previous), edited)).toEqual([publisher("balance")]);
    const posts = [steamItem(11, edited), steamItem(22, original)];
    await poll(start + SLOT_MS, posts);
    expect(
      await env.DB.prepare(
        "SELECT game_id, appid, event_id FROM publisher_news_steam_matches WHERE source_url = ?",
      )
        .bind(publisher("balance"))
        .first(),
    ).toEqual({ game_id: previous, appid: app, event_id: "11" });

    await importIgdbGames(env.DB, [
      { ...listing, external_ids: [] },
      { ...listing, external_id: "7891" },
    ]);
    const current = await resolveExternalGameId(env.DB, "steam", app);
    expect(current).not.toBe(previous);
    expect(
      await env.DB.prepare("SELECT merged_into FROM games WHERE id IN (?, ?)")
        .bind(previous, current)
        .raw(),
    ).toEqual([[null], [null]]);
    await poll(start + 2 * SLOT_MS, posts);
    expect(
      await env.DB.prepare(
        "SELECT event_id, game_id, title, published_at FROM steam_news_items WHERE appid = ? ORDER BY event_id",
      )
        .bind(app)
        .raw(),
    ).toEqual([
      ["11", current, edited, Date.parse(published)],
      ["22", current, original, Date.parse(published)],
    ]);
    return () => news(key, current);
  }

  async function createTwin() {
    const read = await correctCatalog();
    await poll(start + 3 * SLOT_MS, [steamItem(11, edited), steamItem(22, edited)]);
    expect(liveUrls(await read(), edited)).toEqual([steam(11), steam(22)]);
    return read;
  }

  it("keeps both Steam posts on a publisher takedown after a title edit creates a twin", async () => {
    const read = await createTwin();
    await takeDown("balance");
    const items = await read();
    expect(items).toContainEqual({ source_url: publisher("balance") });
    expect(liveUrls(items, edited)).toEqual([steam(11), steam(22)]);
  });

  it("removes only the targeted Steam post when a twin exists", async () => {
    const read = await createTwin();
    await takeDown("first", "/v1/admin/news/takedowns", steam(11));
    const items = await read();
    expect(items).toContainEqual({ source_url: steam(11) });
    expect(liveUrls(items, edited)).toEqual([steam(22)]);
    expect(items.map((item) => item.source_url)).not.toContain(publisher("balance"));
  });

  it("counts a removed twin when checking a publisher takedown", async () => {
    const read = await createTwin();
    await takeDown("second", "/v1/admin/news/takedowns", steam(22));
    await takeDown("balance");
    const items = await read();
    expect(items).toContainEqual({ source_url: steam(22) });
    expect(items).toContainEqual({ source_url: publisher("balance") });
    expect(liveUrls(items, edited)).toEqual([steam(11)]);
  });

  it("still removes the only exact Steam match on a publisher takedown", async () => {
    const read = await correctCatalog();
    await takeDown("balance");
    const items = await read();
    expect(items).toContainEqual({ source_url: publisher("balance") });
    expect(items).toContainEqual({ source_url: steam(11) });
    expect(liveUrls(items, original)).toEqual([steam(22)]);
  });
});

describe("after a second Steam title edit undoes the clash", () => {
  let beforeReservation;
  let afterReservation;
  let afterRemoval;
  beforeAll(async () => {
    const key = await setUp();
    const post = steamItem(11, edited, "Damage: 30 to 27.");
    const read = async () => (await news(key)).find((item) => item.source_url === steam(11));
    await poll(start, []);
    await poll(start + SLOT_MS, [post, steamItem(22, original)], undefined, [
      {
        appid: app,
        feedname: OFFICIAL_FEED,
        gid: "111",
        url: steam(11),
        title: edited,
        date: Date.parse(published) / 1000,
      },
    ]);
    await poll(start + 2 * SLOT_MS, [post, steamItem(22, edited)]);
    expect(liveUrls(await news(key), edited)).toEqual([steam(11), steam(22)]);
    await poll(start + 3 * SLOT_MS, [post, steamItem(22, original)]);
    beforeReservation = await read();

    const reserved = new Response(null, { status: 304, headers: { "X-Robots-Tag": "noai" } });
    await poll(start + 12 * SLOT_MS, [], reserved);
    afterReservation = await read();

    await takeDown("balance", "/v1/admin/news/takedowns", steam(11));
    afterRemoval = await news(key);
  });

  it("removes derived text from the matching Steam post when the publisher reserves its rights", () => {
    expect(beforeReservation).toMatchObject({
      title: edited,
      changed_value: { metric: "damage", before: "30", after: "27" },
    });
    expect(beforeReservation.summary).toBeTruthy();
    expect(afterReservation).toMatchObject({ title: edited });
    expect(afterReservation).not.toHaveProperty("summary");
    expect(afterReservation).not.toHaveProperty("changed_value");
  });

  it("shows both removal links when the Steam post is taken down", () => {
    expect(afterRemoval).toContainEqual({ source_url: steam(11) });
    expect(afterRemoval).toContainEqual({ source_url: publisher("balance") });
  });
});
