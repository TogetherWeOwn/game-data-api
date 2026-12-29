import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { checkedRewrite, releaseTitleHash, titleKey } from "../src/news/content";
import { pollSteam } from "../src/news/ingest";
import { parsePublisherFeed, readPublisherFeed } from "../src/news/publisher-feed";
import {
  qualifyPublisherPublication,
  resolvePublisherGame,
} from "../src/news/publisher-publication";
import {
  PUBLISHER_SOURCES,
  publisherSourceForFeed,
  type PublisherSourceId,
} from "../src/news/publisher-sources";
import { pollPublisherNews } from "../src/news/publisher-store";
import { readPublisherNewsItem, readSteamNewsItem } from "../src/news/projection";
import { handleNewsQueue } from "../src/news/queue";
import { readGameNews } from "../src/news/read";
import { OFFICIAL_FEED, rssUrl, type Fetch } from "../src/news/steam";
import { backfillSteamReleaseHashes, SLOT_MS } from "../src/news/storage";
import { admin, call, migrate } from "./helpers";

const date = Date.UTC(2026, 11, 4, 16);
const now = date + 60_000;
const etag = 'W/"revision-one"';
const modified = new Date(date).toUTCString();
const reddit = "https://www.reddit.com/r/Guildwars2/comments/example/.json";
const original =
  "These twelve ordinary words in sequence should never appear together in our summary";
const body = `<p>Fixes. Damage: 30 &rarr; 27.</p><p>${original}</p><a href="${reddit}">Community forum</a>
<figure><img src="https://cdn.example/cover.png"><figcaption>Health: 11 to 19.</figcaption></figure>`;
const cases = {
  arenanet: {
    title: "Guild Wars 2 patch 2.4 fixes balance",
    author: "The Guild Wars 2 Team",
    tags: ["Launcher", "News"],
    url: "https://www.guildwars2.com/en/news/balance-patch/?utm_source=rss&amp;utm_medium=news",
  },
  "xbox-wire": {
    title: "State of Decay 3 patch 2.4 fixes balance",
    author: "Mike Nelson, XBOX Wire Editor",
    tags: ["Great Games", "State of Decay 3"],
    url: "https://news.xbox.com/en-us/2026/12/04/state-of-decay-3-balance-patch/",
  },
  "playstation-blog": {
    title: "Marvel’s Wolverine patch 2.4 fixes balance",
    author: "Aaron Jason Espinoza",
    tags: ["Insomniac Games", "Marvel’s Wolverine"],
    url: "https://blog.playstation.com/2026/12/04/marvels-wolverine-balance-patch/",
  },
} satisfies Record<PublisherSourceId, unknown>;

function item(
  source: PublisherSourceId,
  changes: Partial<(typeof cases)[PublisherSourceId]> & { html?: string; extra?: string } = {},
) {
  const row = { ...cases[source], html: body, ...changes };
  return `<item><title>${row.title}</title><link>${row.url}</link><pubDate>${modified}</pubDate>
  <dc:creator>${row.author}</dc:creator>${row.tags.map((tag) => `<category>${tag}</category>`).join("")}
  <content:encoded><![CDATA[${row.html}]]></content:encoded>${changes.extra ?? ""}</item>`;
}

function rss(source: PublisherSourceId, items = item(source), extra = "") {
  const pin = PUBLISHER_SOURCES[source];
  return `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:tdm="https://www.w3.org/ns/tdmrep/">
    <channel><link>${pin.channel}</link><language>${pin.locale}</language><atom:link rel="self" href="${pin.feed}"/>
    ${extra}${items}</channel></rss>`;
}

const clear = {
  gameId: "g-publisher",
  tombstoned: false,
  feedRights: "clear",
  articleRights: "clear",
} as const;
const allSources = Object.keys(cases) as PublisherSourceId[];

for (const source of allSources) {
  describe(source, () => {
    it("proves feed, publisher, locale and per-game provenance before a body is read", () => {
      const row = cases[source];
      const xml = rss(
        source,
        [
          item(source, {
            title: `Roundup Featuring ${row.title}`,
            url: row.url.replace("patch/", "roundup/"),
          }),
          item(source, { author: "Other Author", url: row.url.replace("patch/", "guest/") }),
          item(source, { url: reddit }),
          item(source, {
            extra: '<source url="https://press.example/feed/">External press</source>',
            url: row.url.replace("patch/", "reprint/"),
          }),
          item(source, {
            extra: "<language>ja-jp</language>",
            url: row.url.replace("patch/", "japanese/"),
          }),
          item(source),
        ].join(""),
      );
      const feed = parsePublisherFeed(source, xml);
      expect(feed?.rejected).toBe(5);
      expect(feed?.items.map((post) => [post.source, post.title, post.url])).toEqual([
        [source, row.title, row.url.split("?")[0]],
      ]);
      expect(parsePublisherFeed(source, xml.replace('rel="self"', 'rel="related"'))).toBeNull();
      expect(parsePublisherFeed(source, xml.replace("en-US", "es-ES"))).toBeNull();
      expect(parsePublisherFeed(source, rss(source, item(source) + item(source)))).toMatchObject({
        rejected: 2,
        items: [],
      });
    });

    it("shares the checked rewrite, press and media exclusion, and hash-only output", async () => {
      const feedItem = parsePublisherFeed(source, rss(source))!.items[0];
      const digest = vi.fn(async () => "a".repeat(64));
      const outcome = await qualifyPublisherPublication(feedItem, clear, digest);
      expect(digest).toHaveBeenCalledExactlyOnceWith(body);
      expect(outcome).toMatchObject({
        status: "accepted",
        publication: {
          title: cases[source].title,
          content: {
            rights: "clear",
            kind: "patch",
            bodyHash: "a".repeat(64),
            change: { metric: "damage", before: "30", after: "27" },
            summary: "Version 2.4. The patch reports a damage change from 30 to 27.",
          },
        },
      });
      expect(JSON.stringify(outcome)).not.toMatch(
        /cover\.png|Community forum|twelve ordinary words|Health: 11|reddit/,
      );
      expect(checkedRewrite([original, "A verified factual rewrite."], body)).toBe(
        "A verified factual rewrite.",
      );
      expect(checkedRewrite([original], body)).toBeNull();
      const repost = parsePublisherFeed(
        source,
        rss(
          source,
          item(source, {
            html: `<p>Reprinted with permission from an external outlet.</p>${body}`,
          }),
        ),
      )!.items[0];
      digest.mockClear();
      const live = { ...clear, articleRights: "unresolved" } as const;
      expect(await qualifyPublisherPublication(repost, live, digest)).toEqual({
        status: "reprint",
      });
      const syndicated = parsePublisherFeed(
        source,
        rss(
          source,
          item(source, {
            html: `<link rel="canonical" href="https://press.example/reprint">${body}`,
          }),
        ),
      )!.items[0];
      expect(await qualifyPublisherPublication(syndicated, live, digest)).toEqual({
        status: "reprint",
      });
      const excerpt = parsePublisherFeed(
        source,
        rss(
          source,
          item(source, {
            extra:
              "<description><![CDATA[<p>Originally published at PC Gamer.</p>]]></description>",
          }),
        ),
      )!.items[0];
      expect(await qualifyPublisherPublication(excerpt, live, digest)).toEqual({
        status: "reprint",
      });
      expect(digest).not.toHaveBeenCalled();
    });

    it("short-circuits takedowns and reserved bodies", async () => {
      const post = parsePublisherFeed(source, rss(source))!.items[0];
      const unreadable = {
        ...post,
        body: vi.fn(() => {
          throw new Error("body accessed");
        }),
      };
      const digest = vi.fn(async () => "a".repeat(64));
      expect(
        await qualifyPublisherPublication(unreadable, { ...clear, tombstoned: true }, digest),
      ).toEqual({ status: "removed" });
      expect(
        await qualifyPublisherPublication(unreadable, { ...clear, feedRights: "reserved" }, digest),
      ).toMatchObject({
        status: "accepted",
        publication: {
          title: post.title,
          content: { rights: "reserved", bodyHash: null, summary: null, change: null },
        },
      });
      expect(unreadable.body).not.toHaveBeenCalled();
      expect(digest).not.toHaveBeenCalled();
    });
  });
}

it("uses both feed validators and detects rights on 304 and in feed/item metadata", async () => {
  const source = "xbox-wire";
  const pin = PUBLISHER_SOURCES[source];
  const fetcher = vi.fn<Fetch>(async (_url, init) => {
    const headers = new Headers(init.headers);
    expect(init.redirect).toBe("manual");
    if (headers.has("If-None-Match")) {
      expect(headers.get("If-None-Match")).toBe(etag);
      expect(headers.get("If-Modified-Since")).toBe(modified);
      return new Response(null, { status: 304, headers: { "TDM-Reservation": "1" } });
    }
    return new Response(
      rss(source, item(source, { extra: "<tdm:reservation>1</tdm:reservation>" })),
      {
        headers: { "Content-Type": "application/rss+xml", ETag: etag, "Last-Modified": modified },
      },
    );
  });
  const first = (await readPublisherFeed(fetcher, pin.feed, now))!;
  expect(first).toMatchObject({
    status: 200,
    etag,
    last_modified: modified,
    rights: "clear",
    feed: { items: [{ rights: "reserved" }] },
  });
  expect(await readPublisherFeed(fetcher, pin.feed, now, first)).toMatchObject({
    status: 304,
    rights: "reserved",
    unchanged: true,
  });
  expect(
    parsePublisherFeed(source, rss(source, item(source), "<tdm:reservation>1</tdm:reservation>"))
      ?.rights,
  ).toBe("reserved");
});

it("checks body meta and machine-readable AI reservations before computing a digest", async () => {
  const digest = vi.fn(async () => "a".repeat(64));
  const source = "playstation-blog";
  const post = parsePublisherFeed(
    source,
    rss(
      source,
      item(source, {
        html: `<meta name="tdm-reservation" content="1">${body}`,
      }),
    ),
  )!.items[0];
  expect(await qualifyPublisherPublication(post, clear, digest)).toMatchObject({
    status: "accepted",
    publication: {
      content: { rights: "reserved", summary: null, bodyHash: null, change: null },
    },
  });
  expect(digest).not.toHaveBeenCalled();
});

it("treats a Reddit link as plain data and never requests it by feed, discovery, embedded link or redirect", async () => {
  const source = "arenanet";
  const pin = PUBLISHER_SOURCES[source];
  const fetcher = vi.fn<Fetch>(async (url, init) => {
    expect(url).toBe(pin.feed);
    expect(init.redirect).toBe("manual");
    return new Response(null, { status: 302, headers: { Location: reddit } });
  });
  expect(publisherSourceForFeed(reddit)).toBeUndefined();
  expect(readPublisherFeed(fetcher, reddit, now)).toBeNull();
  expect(
    readPublisherFeed(fetcher, `${pin.feed}?next=${encodeURIComponent(reddit)}`, now),
  ).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  expect(await readPublisherFeed(fetcher, pin.feed, now)).toMatchObject({
    status: 302,
    feed: null,
  });
  expect(fetcher).toHaveBeenCalledOnce();
});

it("uses the pinned product mapping and follows catalog merges without matching by title", async () => {
  await migrate();
  const source = "playstation-blog";
  const pin = PUBLISHER_SOURCES[source];
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES
      ('g-news-keeper','news-keeper', 'Other display title', 'other', 'steam'),
      ('g-news-alias','news-alias', ?, ?, 'steam')`).bind(pin.game.title, pin.game.title),
    env.DB.prepare("UPDATE games SET merged_into = 'g-news-keeper' WHERE id = 'g-news-alias'"),
  ]);
  expect(await resolvePublisherGame(env.DB, source)).toBeNull();
  await env.DB.prepare(
    "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES (?, ?, 'g-news-alias')",
  )
    .bind(pin.game.provider, pin.game.externalId)
    .run();
  expect(await resolvePublisherGame(env.DB, source)).toBe("g-news-keeper");
});

async function seedGame(source: PublisherSourceId, gameId: string) {
  await migrate();
  const { provider, externalId, title } = PUBLISHER_SOURCES[source].game;
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO games (id,slug,display_name,search_name,display_source) VALUES (?,?,?,?,'steam') ON CONFLICT(id) DO NOTHING",
    ).bind(gameId, gameId, title, title),
    env.DB.prepare(
      "INSERT INTO game_external_ids (provider,external_id,game_id) VALUES (?,?,?) ON CONFLICT(provider,external_id) DO NOTHING",
    ).bind(provider, externalId, gameId),
  ]);
}

function upstream(source: PublisherSourceId, conditional?: () => Response) {
  return vi.fn<Fetch>(async (url, init) => {
    expect(url).toBe(PUBLISHER_SOURCES[source].feed);
    expect(init.redirect).toBe("manual");
    if (new Headers(init.headers).get("If-None-Match") === etag && conditional)
      return conditional();
    return new Response(rss(source), { headers: { "content-type": "application/rss+xml", etag } });
  });
}

it("only retains facts with unresolved article rights and removes derived data when a 304 adds a reservation", async () => {
  const source = "arenanet";
  const url = cases[source].url.split("?")[0];
  const fetch = upstream(
    source,
    () => new Response(null, { status: 304, headers: { "X-Robots-Tag": "noai" } }),
  );
  let time = now;
  const poll = () => pollPublisherNews(env.DB, source, { fetch, now: () => time });
  await migrate();
  expect(await poll()).toBe("unmapped");
  expect(fetch).not.toHaveBeenCalled();
  expect(
    await env.DB.prepare(
      "SELECT last_checked_at, status FROM publisher_news_sources WHERE source = ?",
    )
      .bind(source)
      .first(),
  ).toEqual({ last_checked_at: time, status: null });
  await seedGame(source, "g-arena-news");
  expect(await poll()).toBe("ok");
  expect(await poll()).toBe("skipped");
  expect(fetch).toHaveBeenCalledOnce();
  expect(await readPublisherNewsItem(env.DB, source, url)).toEqual({
    source: "ArenaNet",
    source_url: url,
    title: cases[source].title,
    kind: "patch",
    published_at: date,
    version: "2.4",
    build: null,
  });
  await env.DB.prepare(
    "UPDATE publisher_news_items SET rights = 'clear', summary = 'An earlier rewrite', body_hash = ? WHERE source = ?",
  )
    .bind("a".repeat(64), source)
    .run();
  time += 60 * 60_000;
  expect(await poll()).toBe("ok");
  expect(
    await env.DB.prepare(
      "SELECT rights, summary, body_hash FROM publisher_news_items WHERE source = ?",
    )
      .bind(source)
      .first(),
  ).toEqual({ rights: "reserved", summary: null, body_hash: null });
});

it("coalesces a later Steam match and preserves both URL tombstones across replay", async () => {
  const source = "xbox-wire";
  const game = "g-xbox-news";
  const keeper = "g-xbox-keeper";
  await seedGame(source, game);
  const fetch = upstream(source);
  let time = now;
  const poll = () => pollPublisherNews(env.DB, source, { fetch, now: () => time });
  expect(await poll()).toBe("ok");
  expect(await readPublisherNewsItem(env.DB, source, cases[source].url)).toMatchObject({
    source: "Xbox Wire",
  });
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO games (id,slug,display_name,search_name,display_source)
      VALUES ('g-xbox-intermediate','xbox-intermediate','Intermediate','intermediate','steam'),(?,'xbox-keeper','Keeper','keeper','steam')`).bind(
      keeper,
    ),
    env.DB.prepare(`UPDATE games SET merged_into = 'g-xbox-intermediate' WHERE id = ?`).bind(game),
    env.DB.prepare(`UPDATE games SET merged_into = ? WHERE id = 'g-xbox-intermediate'`).bind(
      keeper,
    ),
  ]);
  const steamUrl = "https://store.steampowered.com/news/app/123/view/42";
  const insertSteam = () =>
    env.DB.prepare(`INSERT INTO steam_news_items (appid,event_id,game_id,published_at,first_seen_at,
    natural,title,title_key,source_url,kind,facts_kind,api_patch,rights) VALUES (123,'42',?,?,?,0,?,?,?,'patch','patch',0,'clear')`)
      .bind(keeper, date, now, cases[source].title, titleKey(cases[source].title), steamUrl)
      .run();
  await insertSteam();
  expect(await readPublisherNewsItem(env.DB, source, cases[source].url)).toBeNull();
  expect(await readSteamNewsItem(env.DB, 123, "42")).toMatchObject({
    source: "Steam",
    title: cases[source].title,
  });

  const path = "/v1/admin/news/publisher-takedowns";
  const intake = {
    id: "xbox-verified",
    assigned_to: "support",
    received_at: date,
    source_url: cases[source].url,
  };
  expect((await call(path, { method: "POST", body: JSON.stringify(intake) })).status).toBe(401);
  expect((await admin(path, "POST", { ...intake, source_url: reddit })).status).toBe(400);
  const opened = await admin(path, "POST", intake);
  expect(opened.status).toBe(201);
  expect(await opened.json()).toMatchObject({
    data: { deadline_at: Date.UTC(2026, 11, 8, 16), removal: null },
  });
  const response = await admin(`${path}/${intake.id}/complete`, "POST", {
    completed_by: "support",
    verification_ref: "legal-42",
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    data: { removal: { source_url: cases[source].url } },
  });
  expect(await readSteamNewsItem(env.DB, 123, "42")).toEqual({ source_url: steamUrl });
  await insertSteam();
  time += 60 * 60_000;
  expect(await poll()).toBe("ok");
  expect(await readPublisherNewsItem(env.DB, source, cases[source].url)).toEqual({
    source_url: cases[source].url,
  });
  expect(await readSteamNewsItem(env.DB, 123, "42")).toEqual({ source_url: steamUrl });
});

it.each([true, false])(
  "holds a timestamp-offset release through takedowns and replay (publisher first = %s)",
  async (publisherFirst) => {
    const source = "arenanet";
    const game = "g-arena-news";
    await seedGame(source, game);
    const event = publisherFirst ? "43" : "44";
    const title = `Guild Wars 2 patch 2.${event} fixes balance`;
    const url = `https://www.guildwars2.com/en/news/test-patch-${event}/`;
    const steamUrl = `https://store.steampowered.com/news/app/1284210/view/${event}`;
    await env.DB.prepare("DELETE FROM publisher_news_sources WHERE source = ?").bind(source).run();
    let time = now;
    const fetch: Fetch = async () =>
      new Response(rss(source, item(source, { title, url })), {
        headers: { "content-type": "application/rss+xml" },
      });
    const poll = () => pollPublisherNews(env.DB, source, { fetch, now: () => time });
    if (publisherFirst) {
      expect(await poll()).toBe("ok");
      expect(await readPublisherNewsItem(env.DB, source, url)).toMatchObject({
        source: "ArenaNet",
      });
      time += 60 * 60_000;
    }
    await env.DB.prepare(`INSERT INTO steam_news_items (appid,event_id,game_id,published_at,first_seen_at,
    natural,title,title_key,source_url,kind,facts_kind,api_patch,rights) VALUES (1284210,?,?,?,?,0,?,?,?,'patch','patch',0,'clear')`)
      .bind(event, game, date + 30_000, now, title, titleKey(title), steamUrl)
      .run();
    expect(await poll()).toBe("ok");
    expect(await readPublisherNewsItem(env.DB, source, url)).toBeNull();
    expect(await readSteamNewsItem(env.DB, 1284210, event)).toMatchObject({ title });
    const path = "/v1/admin/news/publisher-takedowns";
    const id = `offset-${event}`;
    expect(
      (
        await admin(path, "POST", {
          id,
          assigned_to: "support",
          received_at: date,
          source_url: url,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await admin(`${path}/${id}/complete`, "POST", {
          completed_by: "support",
          verification_ref: "verified",
        })
      ).status,
    ).toBe(200);
    expect(
      await env.DB.prepare(
        "SELECT visible, title_hash FROM publisher_news_tombstones WHERE source_url = ?",
      )
        .bind(url)
        .first(),
    ).toEqual({
      visible: Number(publisherFirst),
      title_hash: await releaseTitleHash(titleKey(title)),
    });
    const page = await readGameNews(
      env.DB,
      { id: game, limit: 10, kind: null, cursor: null },
      time,
    );
    expect(page?.data.filter((post) => post.source_url === url)).toEqual(
      publisherFirst ? [{ source_url: url }] : [],
    );
    expect(await readSteamNewsItem(env.DB, 1284210, event)).toMatchObject({ title });
    const exactEvent = publisherFirst ? "143" : "144";
    const exactUrl = `https://store.steampowered.com/news/app/1284210/view/${exactEvent}`;
    await env.DB.prepare(`INSERT INTO steam_news_items (appid,event_id,game_id,published_at,first_seen_at,
    natural,title,title_key,title_hash,source_url,kind,facts_kind,api_patch,rights)
    VALUES (1284210,?,?,?,?,0,?,?,?,?,'patch','patch',0,'clear')`)
      .bind(
        exactEvent,
        game,
        date,
        now,
        title,
        titleKey(title),
        await releaseTitleHash(titleKey(title)),
        exactUrl,
      )
      .run();
    expect(await readSteamNewsItem(env.DB, 1284210, exactEvent)).toEqual({ source_url: exactUrl });
    expect(await readSteamNewsItem(env.DB, 1284210, event)).toMatchObject({ title });
    await env.DB.prepare(
      "INSERT INTO steam_news_tombstones (appid,event_id,source_url) VALUES (1284210,?,?)",
    )
      .bind(event, steamUrl)
      .run();
    time += 60 * 60_000;
    expect(await poll()).toBe("ok");
    expect(await readPublisherNewsItem(env.DB, source, url)).toEqual({ source_url: url });
    expect(await readSteamNewsItem(env.DB, 1284210, event)).toEqual({ source_url: steamUrl });
  },
);

it("holds an offset version match to a removed Steam post with a different title", async () => {
  const source = "arenanet";
  const game = "g-arena-news";
  const steamUrl = "https://store.steampowered.com/news/app/1284210/view/49";
  const publisherUrl = "https://www.guildwars2.com/en/news/version-match-2-4/";
  const title = "Release notes for version 2.4";
  await seedGame(source, game);
  await env.DB.prepare("DELETE FROM publisher_news_sources WHERE source = ?").bind(source).run();
  await env.DB.prepare(`INSERT INTO steam_news_items (appid,event_id,game_id,published_at,first_seen_at,natural,title,title_key,
    title_hash,source_url,kind,facts_kind,version,api_patch,rights) VALUES (1284210,'49',?,?,?,0,?,?,?,?,'patch','patch','2.4',0,'clear')`)
    .bind(
      game,
      date + 30_000,
      now,
      title,
      titleKey(title),
      await releaseTitleHash(titleKey(title)),
      steamUrl,
    )
    .run();
  await env.DB.prepare(
    "INSERT INTO steam_news_tombstones (appid,event_id,source_url) VALUES (1284210,'49',?)",
  )
    .bind(steamUrl)
    .run();
  expect(
    await pollPublisherNews(env.DB, source, {
      fetch: async () =>
        new Response(rss(source, item(source, { url: publisherUrl })), {
          headers: { "content-type": "application/rss+xml" },
        }),
      now: () => now,
    }),
  ).toBe("ok");
  expect(
    await env.DB.prepare(
      "SELECT appid, visible FROM publisher_news_steam_matches WHERE source_url = ?",
    )
      .bind(publisherUrl)
      .first(),
  ).toEqual({ appid: null, visible: 0 });
  expect(await readPublisherNewsItem(env.DB, source, publisherUrl)).toBeNull();
});

it.each([true, false])(
  "holds ambiguous exact Steam matches (publisher first = %s)",
  async (publisherFirst) => {
    const source = "arenanet";
    const game = "g-arena-news";
    const event = publisherFirst ? "50" : "51";
    const publisherUrl = `https://www.guildwars2.com/en/news/ambiguous-patch-${event}/`;
    const title = `Guild Wars 2 patch 2.${event} fixes balance`;
    const key = titleKey(title);
    const digest = await releaseTitleHash(key);
    const apps = [1284210, 1284211];
    await seedGame(source, game);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM publisher_news_sources WHERE source = ?").bind(source),
      env.DB.prepare(`INSERT INTO games (id,slug,display_name,search_name,display_source,merged_into)
      VALUES ('g-legacy-news','legacy-news','Legacy edition','legacy edition','steam',?)
      ON CONFLICT(id) DO NOTHING`).bind(game),
    ]);
    const steam = apps.map((app, index) =>
      env.DB.prepare(`INSERT INTO steam_news_items
    (appid,event_id,game_id,published_at,first_seen_at,natural,title,title_key,title_hash,source_url,kind,facts_kind,api_patch,rights)
    VALUES (?,?,?,?,?,0,?,?,?,?,'patch','patch',0,'clear')`).bind(
        app,
        event,
        index === 0 ? game : "g-legacy-news",
        date,
        now,
        title,
        key,
        digest,
        `https://store.steampowered.com/news/app/${app}/view/${event}`,
      ),
    );
    const poll = () =>
      pollPublisherNews(env.DB, source, {
        fetch: async () =>
          new Response(rss(source, item(source, { url: publisherUrl, title })), {
            headers: { "content-type": "application/rss+xml" },
          }),
        now: () => now,
      });
    if (publisherFirst) {
      expect(await poll()).toBe("ok");
      await steam[0].run();
      expect(
        await env.DB.prepare("SELECT appid FROM publisher_news_steam_matches WHERE source_url = ?")
          .bind(publisherUrl)
          .first(),
      ).toEqual({ appid: apps[0] });
      await steam[1].run();
    } else {
      await env.DB.batch(steam);
      expect(await poll()).toBe("ok");
    }
    expect(
      await env.DB.prepare(
        "SELECT appid, event_id, visible FROM publisher_news_steam_matches WHERE source_url = ?",
      )
        .bind(publisherUrl)
        .first(),
    ).toEqual({ appid: null, event_id: null, visible: Number(publisherFirst) });
    const path = "/v1/admin/news/publisher-takedowns";
    const id = `ambiguous-${publisherFirst}`;
    expect(
      (
        await admin(path, "POST", {
          id,
          assigned_to: "support",
          received_at: date,
          source_url: publisherUrl,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await admin(`${path}/${id}/complete`, "POST", {
          completed_by: "support",
          verification_ref: "verified",
        })
      ).status,
    ).toBe(200);
    for (const app of apps)
      expect(await readSteamNewsItem(env.DB, app, event)).toMatchObject({ title });
  },
);

it.each(["steam", "publisher"] as const)(
  "blocks a first-seen copy after a %s takedown",
  async (removedFirst) => {
    const source = "arenanet";
    await seedGame(source, "g-arena-news");
    const app = 1284210;
    const event = removedFirst === "steam" ? "45" : "46";
    const title = `Guild Wars 2 patch 2.${event} fixes balance`;
    const url = `https://www.guildwars2.com/en/news/test-patch-${event}/`;
    const steamUrl = `https://store.steampowered.com/news/app/${app}/view/${event}`;
    await env.DB.prepare("DELETE FROM publisher_news_sources WHERE source = ?").bind(source).run();
    const poll = () =>
      pollPublisherNews(env.DB, source, {
        now: () => now,
        fetch: async () =>
          new Response(rss(source, item(source, { title, url })), {
            headers: { "content-type": "application/rss+xml" },
          }),
      });
    const path =
      removedFirst === "steam" ? "/v1/admin/news/takedowns" : "/v1/admin/news/publisher-takedowns";
    const id = `late-copy-${event}`;
    if (removedFirst === "steam") {
      await env.DB.prepare(`INSERT INTO steam_news_items (appid,event_id,game_id,published_at,first_seen_at,
      natural,title,title_key,source_url,kind,facts_kind,api_patch,rights) VALUES (?,?,'g-arena-news',?,?,0,?,?,?,'patch','patch',0,'clear')`)
        .bind(app, event, date, now, title, titleKey(title), steamUrl)
        .run();
    } else {
      expect(await poll()).toBe("ok");
    }
    const removalUrl = removedFirst === "steam" ? steamUrl : url;
    expect(
      (
        await admin(path, "POST", {
          id,
          assigned_to: "support",
          received_at: date,
          source_url: removalUrl,
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await admin(`${path}/${id}/complete`, "POST", {
          completed_by: "support",
          verification_ref: "verified",
        })
      ).status,
    ).toBe(200);
    const removed =
      removedFirst === "steam"
        ? await env.DB.prepare(
            "SELECT title_hash FROM steam_news_tombstones WHERE appid = ? AND event_id = ?",
          )
            .bind(app, event)
            .first()
        : await env.DB.prepare(
            "SELECT title_hash FROM publisher_news_tombstones WHERE source = ? AND source_url = ?",
          )
            .bind(source, url)
            .first();
    expect(removed).toEqual({ title_hash: await releaseTitleHash(titleKey(title)) });
    if (removedFirst === "steam") {
      expect(await poll()).toBe("ok");
    } else {
      const siblingUrl = `https://store.steampowered.com/news/app/${app}/view/47`;
      const posts = [
        { url: steamUrl, title },
        { url: siblingUrl, title: "An unrelated official event" },
      ];
      const feed = `<rss version="2.0"><channel><link>https://store.steampowered.com/news/app/${app}/</link>
      <language>en-us</language><generator>Steam News RSS</generator>
      ${posts
        .map(
          (post) => `<item><title>${post.title}</title><link>${post.url}</link>
      <pubDate>${modified}</pubDate></item>`,
        )
        .join("")}</channel></rss>`;
      const newsitems = posts.map((post, i) => ({
        ...post,
        appid: app,
        feedname: OFFICIAL_FEED,
        gid: String(900 + i),
        date: Date.parse(modified) / 1_000,
      }));
      await env.DB.prepare("INSERT INTO steam_news_sources (appid, first_success) VALUES (?, ?)")
        .bind(app, date - SLOT_MS)
        .run();
      expect(
        await pollSteam(env, app, Math.floor(now / SLOT_MS) * SLOT_MS, {
          now: () => now,
          jitter: () => 0,
          fetch: async (input) =>
            input === rssUrl(app)
              ? new Response(feed, { headers: { "content-type": "application/rss+xml" } })
              : Response.json({ appnews: { appid: app, newsitems } }),
        }),
      ).toBe("ok");
      const pending = await env.DB.prepare(
        "SELECT event_id FROM steam_news_publications WHERE appid = ?",
      )
        .bind(app)
        .all();
      expect(pending.results).toEqual([{ event_id: "47" }]);
    }
    expect(await readSteamNewsItem(env.DB, app, event)).toEqual({ source_url: steamUrl });
    expect(await readPublisherNewsItem(env.DB, source, url)).toEqual({ source_url: url });
  },
);

it.each([
  { removed: "steam", order: "merge-first", app: 1284213 },
  { removed: "publisher", order: "merge-first", app: 1284214 },
  { removed: "publisher", order: "takedown-first", app: 1284215 },
  { removed: "publisher", order: "hold-first", app: 1284216 },
])("removes the exact copy after $removed takedown ($order)", async ({ removed, order, app }) => {
  const source = "arenanet";
  const game = "g-arena-news";
  const other = `g-merge-${app}`;
  const event = "54";
  const title = `Guild Wars 2 patch 2.${app} fixes balance`;
  const url = `https://www.guildwars2.com/en/news/test-merge-${app}/`;
  const steamUrl = `https://store.steampowered.com/news/app/${app}/view/${event}`;
  await seedGame(source, game);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM publisher_news_sources WHERE source = ?").bind(source),
    env.DB.prepare(
      "INSERT INTO games (id,slug,display_name,search_name,display_source) VALUES (?,?,'Steam edition','steam edition','steam')",
    ).bind(other, other),
    env.DB.prepare(
      "INSERT INTO game_external_ids (provider,external_id,game_id) VALUES ('steam',?,?)",
    ).bind(String(app), other),
  ]);
  let time = now;
  const poll = () =>
    pollPublisherNews(env.DB, source, {
      fetch: async () =>
        new Response(rss(source, item(source, { url, title })), {
          headers: { "content-type": "application/rss+xml" },
        }),
      now: () => time,
    });
  const digest = await releaseTitleHash(titleKey(title));
  const upsertSteam = (titleHash: string | null = digest) =>
    env.DB.prepare(`INSERT INTO steam_news_items (appid,event_id,game_id,published_at,first_seen_at,
    natural,title,title_key,title_hash,source_url,kind,facts_kind,api_patch,rights)
    VALUES (?,?,?,?,?,0,?,?,?,?,'patch','patch',0,'clear')
    ON CONFLICT(appid,event_id) DO UPDATE SET title_hash = excluded.title_hash`)
      .bind(app, event, other, date, now, title, titleKey(title), titleHash, steamUrl)
      .run();
  const read = () => readGameNews(env.DB, { id: game, limit: 100, kind: null, cursor: null }, time);
  await upsertSteam(removed === "publisher" ? null : digest);
  if (order !== "merge-first") {
    expect(await backfillSteamReleaseHashes(env.DB)).toBe(true);
    expect(
      await env.DB.prepare(
        "SELECT title_hash FROM steam_news_items WHERE appid = ? AND event_id = ?",
      )
        .bind(app, event)
        .first("title_hash"),
    ).toBe(digest);
  }
  expect(await poll()).toBe("ok");
  expect((await read())?.data).toContainEqual(expect.objectContaining({ source_url: url, title }));
  const offsetUrl = "https://store.steampowered.com/news/app/1284210/view/55";
  if (order === "hold-first") {
    await env.DB.prepare(`INSERT INTO steam_news_items (appid,event_id,game_id,published_at,first_seen_at,
      natural,title,title_key,title_hash,source_url,kind,facts_kind,api_patch,rights)
      VALUES (1284210,'55',?,?,?,0,?,?,?,?,'patch','patch',0,'clear')`)
      .bind(game, date + 30_000, now, title, titleKey(title), digest, offsetUrl)
      .run();
    expect(await readPublisherNewsItem(env.DB, source, url)).toBeNull();
  }
  const merge = () =>
    env.DB.prepare("UPDATE games SET merged_into = ? WHERE id = ?").bind(game, other).run();
  if (order !== "takedown-first") {
    await merge();
    expect((await read())?.data).toContainEqual(
      expect.objectContaining({ source_url: steamUrl, title }),
    );
    expect((await read())?.data).not.toContainEqual(expect.objectContaining({ source_url: url }));
  }

  const path =
    removed === "steam" ? "/v1/admin/news/takedowns" : "/v1/admin/news/publisher-takedowns";
  const id = `merge-copy-${app}`;
  expect(
    (
      await admin(path, "POST", {
        id,
        assigned_to: "support",
        received_at: date,
        source_url: removed === "steam" ? steamUrl : url,
      })
    ).status,
  ).toBe(201);
  expect(
    (
      await admin(`${path}/${id}/complete`, "POST", {
        completed_by: "support",
        verification_ref: "verified",
      })
    ).status,
  ).toBe(200);
  const relevant = async () =>
    (await read())?.data.filter((post) => post.source_url === url || post.source_url === steamUrl);
  if (order === "takedown-first") {
    await merge();
    expect(await relevant()).toEqual([{ source_url: url }]);
  } else {
    expect(await relevant()).toEqual([{ source_url: url }, { source_url: steamUrl }]);
    expect(await readSteamNewsItem(env.DB, app, event)).toEqual({ source_url: steamUrl });
  }
  expect(await readPublisherNewsItem(env.DB, source, url)).toEqual({ source_url: url });
  time += 60 * 60_000;
  expect(await poll()).toBe("ok");
  await upsertSteam();
  expect(await relevant()).toEqual([{ source_url: url }, { source_url: steamUrl }]);
  if (order === "hold-first")
    expect((await read())?.data).toContainEqual(
      expect.objectContaining({ source_url: offsetUrl, title }),
    );
});

it("bounds the legacy digest update and queues no feed work while rows remain", async () => {
  const game = "g-arena-news";
  await seedGame("arenanet", game);
  await env.DB.prepare(`WITH RECURSIVE seq(id) AS (
    SELECT 1 UNION ALL SELECT id + 1 FROM seq WHERE id < 501
  ) INSERT INTO steam_news_items (appid,event_id,game_id,published_at,first_seen_at,natural,
    title,title_key,source_url,kind,facts_kind,api_patch,rights)
  SELECT 1284217, CAST(id AS TEXT), ?, ?, ?, 0, 'Legacy patch', 'legacy patch',
    'https://store.steampowered.com/news/app/1284217/view/' || id, 'patch','patch',0,'clear' FROM seq`)
    .bind(game, date, now)
    .run();
  const ack = vi.fn();
  const retry = vi.fn();
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("feed requested during backfill"));
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const message = { body: { kind: "publisher.news", slot: date }, ack, retry };
    await handleNewsQueue({ messages: [message] } as unknown as MessageBatch<unknown>, {
      ...env,
      PUBLISHER_NEWS: "canary",
    });
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    fetcher.mockRestore();
    clock.mockRestore();
  }
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS pending FROM steam_news_items WHERE appid = 1284217 AND title_hash IS NULL",
    ).first("pending"),
  ).toBe(1);
  expect(await backfillSteamReleaseHashes(env.DB)).toBe(true);
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS pending FROM steam_news_items WHERE title_hash IS NULL",
    ).first("pending"),
  ).toBe(0);
});

it("keeps hourly publisher polls after a 200 or conditional 304 with Retry-After", async () => {
  const source = "arenanet";
  const hour = 60 * 60_000;
  await seedGame(source, "g-arena-news");
  await env.DB.prepare("DELETE FROM publisher_news_sources WHERE source = ?").bind(source).run();
  const poll = (time: number, response: Response) =>
    pollPublisherNews(env.DB, source, { now: () => time, fetch: async () => response });

  const feed = new Response(rss(source, ""), {
    headers: { "Content-Type": "application/rss+xml", etag, "Retry-After": "7200" },
  });
  const unchanged = new Response(null, {
    status: 304,
    headers: { "Retry-After": new Date(date + 3 * hour).toUTCString() },
  });
  expect(await poll(now, feed)).toBe("ok");
  expect(await poll(date + hour, unchanged)).toBe("ok");
  expect(await poll(date + 2 * hour, new Response(null, { status: 304 }))).toBe("ok");
});

it("caps publisher feed backoff at one day", async () => {
  const source = "arenanet";
  await seedGame(source, "g-arena-news");
  await env.DB.prepare("DELETE FROM publisher_news_sources WHERE source = ?").bind(source).run();
  expect(
    await pollPublisherNews(env.DB, source, {
      now: () => now,
      fetch: async () =>
        new Response(null, { status: 429, headers: { "Retry-After": "1000000000" } }),
    }),
  ).toBe("upstream");
  expect(
    await env.DB.prepare("SELECT next_at FROM publisher_news_sources WHERE source = ?")
      .bind(source)
      .first("next_at"),
  ).toBe(now + 86_400_000);
});
