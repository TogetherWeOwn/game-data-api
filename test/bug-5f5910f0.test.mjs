import { applyD1Migrations, createExecutionContext, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  importIgdbGames,
  importStoreGames,
  resolveExternalGameId,
} from "../src/catalog/repository";
import worker from "../src/index";
import { pollSteam } from "../src/news/ingest";
import { PUBLISHER_SOURCES } from "../src/news/publisher-sources";
import { pollPublisherNews } from "../src/news/publisher-store";
import { OFFICIAL_FEED, rssUrl } from "../src/news/steam";
import { admin, BASE, createAccount } from "./helpers";

const pin = PUBLISHER_SOURCES.arenanet;
const original = Number(pin.game.externalId);
const other = 1284211;
const title = "Guild Wars 2 patch 2.4 fixes balance";
const publisherUrl = "https://www.guildwars2.com/en/news/balance-patch/";
const originalUrl = `https://store.steampowered.com/news/app/${original}/view/10`;
const otherUrl = `https://store.steampowered.com/news/app/${other}/view/11`;
const published = Date.UTC(2025, 11, 4, 15, 55);
const slot = Date.UTC(2025, 11, 4, 16);
const now = () => slot + 1000;

function rss(xml) {
  return new Response(xml, { headers: { "content-type": "application/rss+xml" } });
}

async function publishSteam(app, url, date) {
  const feed = `<rss version="2.0"><channel>
    <link>https://store.steampowered.com/news/app/${app}/</link>
    <language>en-us</language><generator>Steam News RSS</generator>
    <item><title>${title}</title><link>${url}</link><pubDate>${new Date(date).toUTCString()}</pubDate></item>
  </channel></rss>`;
  const row = { appid: app, feedname: OFFICIAL_FEED, gid: "900", url, title, date: date / 1000 };
  const result = await pollSteam(env, app, slot, {
    now,
    jitter: () => 0,
    fetch: async (input) =>
      input === rssUrl(app)
        ? rss(feed)
        : Response.json({ appnews: { appid: app, newsitems: [row] } }),
  });
  expect(result).toBe("ok");
}

async function completeAfterMerge(otherPublished) {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const { key } = await createAccount({ plan: "starter" });
  const games = [
    { external_id: String(original), name: pin.game.title },
    { external_id: String(other), name: "Guild Wars 2 Legacy Edition" },
  ];
  await importStoreGames(env.DB, "steam", games);
  const id = await resolveExternalGameId(env.DB, "steam", original);
  async function news() {
    const request = new Request(`${BASE}/v1/games/${id}/news`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    const response = await worker.fetch(
      request,
      { ...env, NEWS_PAID_READ: "on" },
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    const { data } = await response.json();
    return Object.fromEntries(data.map((post) => [post.source_url, post]));
  }

  const feed = `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"
    xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>
    <link>${pin.channel}</link><language>${pin.locale}</language><atom:link rel="self" href="${pin.feed}"/>
    <item><title>${title}</title><link>${publisherUrl}</link><pubDate>${new Date(published).toUTCString()}</pubDate>
    <dc:creator>The Guild Wars 2 Team</dc:creator><category>Launcher</category></item>
  </channel></rss>`;
  expect(await pollPublisherNews(env.DB, "arenanet", { now, fetch: async () => rss(feed) })).toBe(
    "ok",
  );
  expect((await news())[publisherUrl]).toMatchObject({ title, published_at: published });
  await publishSteam(original, originalUrl, published);
  await publishSteam(other, otherUrl, otherPublished);
  expect(Object.keys(await news())).toEqual([originalUrl]);

  await importIgdbGames(env.DB, [
    {
      external_id: "7890",
      name: pin.game.title,
      metadata: { first_release_date: null, genres: [], platforms: [] },
      external_ids: games.map(({ external_id }) => ({ provider: "steam", external_id })),
    },
  ]);

  const path = "/v1/admin/news/publisher-takedowns";
  const opened = await admin(path, "POST", {
    id: "balance",
    assigned_to: "support",
    received_at: Date.now(),
    source_url: publisherUrl,
  });
  expect(opened.status).toBe(201);
  expect(await opened.json()).toMatchObject({ data: { source: "arenanet", removal: null } });
  expect(await news()).toMatchObject({
    [originalUrl]: { title, published_at: published },
    [otherUrl]: { title, published_at: otherPublished },
  });

  const completed = await admin(`${path}/balance/complete`, "POST", {
    completed_by: "support",
    verification_ref: "verified",
  });
  expect(completed.status).toBe(200);
  const posts = await news();
  expect(posts[publisherUrl]).toEqual({ source_url: publisherUrl });
  expect(posts[otherUrl]).toMatchObject({ title, published_at: otherPublished });
  return posts[originalUrl];
}

it("removes the only exact Steam match when the merged post is one minute older", async () => {
  const post = await completeAfterMerge(published - 60_000);
  expect(post).toEqual({ source_url: originalUrl });
});

describe("publisher takedown after a catalog merge", () => {
  let post;
  beforeAll(async () => {
    post = await completeAfterMerge(published);
    expect(post).toMatchObject({ source_url: originalUrl });
  });

  it("bug 5f5910f0: keeps both Steam posts readable when the merge adds a second exact match", () => {
    expect(post).toMatchObject({ source_url: originalUrl, title, published_at: published });
  });
});
