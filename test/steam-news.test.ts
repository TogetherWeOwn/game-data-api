import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { WorkerEnv } from "../src/env";
import { checkedRewrite, inspectBody, normalizeItem, overlaps } from "../src/news/content";
import { pollSteam } from "../src/news/ingest";
import { readSteamNewsDelivery } from "../src/news/projection";
import { NEWS_CRON, scheduleSteamNews } from "../src/news/queue";
import { OFFICIAL_FEED, parseApi, parseRss, rssUrl, type Fetch } from "../src/news/steam";
import { DAY_MS, SLOT_MS } from "../src/news/storage";
import { migrate } from "./helpers";

const NOW = Date.UTC(2026, 11, 4, 21);
const DATE = NOW - 60_000;
const TITLE = "  Devoid of Liberty: 7.2.0 ™  ";
const BODY =
  "<h2>Fixes</h2><p>Damage: 30 &rarr; 27.</p><p>Original publisher prose stays transient.</p>";
const APP = 553850;
const URL = "https://store.steampowered.com/news/app/553850/view/715666559007196081";
const GID = "1849192144178073";
const ETAG = '"revision-1"';
const modified = "Fri, 04 Dec 2026 21:00:00 GMT";
const description = (body: string) => `<description><![CDATA[${body}]]></description>`;

function item(body = BODY, extra = "", url = URL, title = TITLE, date = DATE) {
  return `<item><title>${title}</title><link>${url}</link><pubDate>${new Date(date).toUTCString()}</pubDate>${description(body)}${extra}</item>`;
}

function rss(items = item(), extra = "", lang = "en-us") {
  return `<?xml version="1.0"?><rss version="2.0"><channel><link>https://store.steampowered.com/news/app/${APP}/</link><language>${lang}</language><generator>Steam News RSS</generator>${extra}${items}</channel></rss>`;
}

function jsonRow(fields = {}) {
  return {
    gid: GID,
    appid: APP,
    feedname: OFFICIAL_FEED,
    title: TITLE.trim(),
    date: DATE / 1_000,
    url: `https://steamstore-a.akamaihd.net/news/externalpost/${OFFICIAL_FEED}/${GID}`,
    is_external_url: true,
    contents: "Standalone API format",
    ...fields,
  };
}

function api(items: unknown[] = [jsonRow()]) {
  return { appnews: { appid: APP, newsitems: items } };
}

function response(body = rss(), headers: HeadersInit = {}) {
  return new Response(body, {
    headers: { "content-type": "text/xml", ETag: ETAG, "Last-Modified": modified, ...headers },
  });
}

function json(body = api(), headers: HeadersInit = {}) {
  return Response.json(body, { headers });
}

async function setup() {
  await migrate();
  await env.DB.batch([
    ...[
      "steam_news_cohort",
      "steam_news_polls",
      "steam_news_items",
      "steam_news_sources",
      "steam_news_controls",
      "global_app",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare(
      "DELETE FROM game_external_ids WHERE provider = 'steam' AND (external_id = ? OR game_id = 'g1')",
    ).bind(String(APP)),
    env.DB.prepare("DELETE FROM games WHERE id = 'g1'"),
  ]);
  await env.DB.prepare(
    "INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES ('g1', 'helldivers', 'Helldivers 2', 'helldivers 2', 'steam')",
  ).run();
  await env.DB.prepare(
    "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, 'g1')",
  )
    .bind(String(APP))
    .run();
}

const getItems = () => env.DB.prepare("SELECT * FROM steam_news_items ORDER BY event_id").all();
const getAliases = () => env.DB.prepare("SELECT api_gid, event_id FROM steam_news_aliases").all();

function harness(rssRead: (headers: Headers) => Response, apiRead = () => json()) {
  let now = NOW;
  const fetcher = vi.fn<Fetch>(async (url, init) => {
    expect(init.redirect).toBe("manual");
    return url === rssUrl(APP) ? rssRead(new Headers(init.headers)) : apiRead();
  });
  const digest = vi.fn(async () => "a".repeat(64));
  const classify = vi.fn(async () => null);
  return {
    digest,
    classify,
    fetcher,
    now: () => now,
    at: (next: number) => {
      now = next;
    },
    run: () =>
      pollSteam(env, APP, Math.floor(now / SLOT_MS) * SLOT_MS, {
        fetch: fetcher,
        digest,
        classify,
        now: () => now,
        jitter: () => 0,
      }),
  };
}

describe("official Steam source boundary", () => {
  it("checks the feed name, both app IDs and first-party path before accessing a body's getter", () => {
    const badBody = () => {
      throw new Error("rejected body accessed");
    };
    const mixed = [
      {
        ...jsonRow({ feedname: "pcgamer" }),
        get contents() {
          return badBody();
        },
      },
      {
        ...jsonRow({ feedname: OFFICIAL_FEED.toUpperCase() }),
        get contents() {
          return badBody();
        },
      },
      {
        ...jsonRow({ appid: 730 }),
        get contents() {
          return badBody();
        },
      },
      {
        ...jsonRow({ appid: String(APP) }),
        get contents() {
          return badBody();
        },
      },
      {
        ...jsonRow({ url: "https://evil.example/" }),
        get contents() {
          return badBody();
        },
      },
      {
        ...jsonRow({ url: URL.replace(String(APP), "730") }),
        get contents() {
          return badBody();
        },
      },
      {
        ...jsonRow({ language: "german" }),
        get contents() {
          return badBody();
        },
      },
      jsonRow(),
    ];
    expect(parseApi(api(mixed), APP)?.rejected).toBe(7);
    expect(parseApi(api(mixed), APP)?.items.map((entry) => entry.body())).toEqual([
      "Standalone API format",
    ]);
    expect(parseApi(api(mixed), 730)).toBeNull();
  });

  it("requires a structurally valid RSS feed, app-bound links, and English when declared", () => {
    const wrong = URL.replace(String(APP), "730");
    const variants = [
      item("press prose", "", "https://pcgamer.example/story"),
      item("wrong app prose", "", wrong),
      item("mismatched guid", `<guid>${wrong}</guid>`),
      item("declared German", "<language>de-de</language>"),
      item("explicit press", "<feedname>press</feedname>"),
      item("explicit other app", "<appid>730</appid>"),
      item(),
    ];
    const parsed = parseRss(rss(variants.join("")), APP);
    expect(parsed?.rejected).toBe(6);
    expect(parsed?.items[0].title).toBe(TITLE);
    for (const bad of [
      rss().slice(0, -5),
      rss(item(), "", "russian"),
      rss().replace("Steam News RSS", "Press"),
      '<!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]>' + rss().split("?>")[1],
      rss().replace("</item>", "<unclosed></item>"),
      rss().replace("<channel>", "<unknown>"),
    ]) {
      expect(parseRss(bad, APP)).toBeNull();
    }
  });

  it("normalizes markup, case, punctuation, and entity characters before the 12-word comparison", async () => {
    const candidate = "One, two three four five six seven eight nine ten eleven twelve.";
    const html =
      "<p>ONE, two &#116;hree <b>four</b> five SIX, seven; eight nine ten eleven twelve</p>";
    const { text } = await inspectBody(html, "clear");
    expect(overlaps(candidate, text)).toBe(true);
    expect(overlaps("one two three four five six seven eight nine ten eleven", text)).toBe(false);
    expect(checkedRewrite([candidate, "A shorter independent rewrite."], text)).toBe(
      "A shorter independent rewrite.",
    );
    expect(checkedRewrite(["😀".repeat(301), candidate], text)).toBeNull();
  });
});

describe("Steam news poll replay", () => {
  it("deduplicates RSS and API aliases, keeps verbatim title, and only writes changed item state", async () => {
    await setup();
    let revision = 0;
    const h = harness(
      (headers) => {
        if (revision === 1) {
          expect(headers.get("If-None-Match")).toBe(ETAG);
          expect(headers.get("If-Modified-Since")).toBe(modified);
          return new Response(null, { status: 304 });
        }
        return response(
          rss(item(revision ? BODY.replace("27", "29") : BODY)),
          revision ? { ETag: '"revision-2"' } : {},
        );
      },
      () =>
        json(
          api([
            jsonRow({ feedname: "pcgamer", contents: "BANNED PRESS PROSE" }),
            jsonRow({ appid: 730, contents: "BANNED FOREIGN APP PROSE" }),
            jsonRow(),
          ]),
        ),
    );
    expect(await h.run()).toBe("ok");
    expect(await h.run()).toBe("skipped");
    const first = (await getItems()).results;
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      game_id: "g1",
      title: TITLE,
      kind: "patch",
      version: "7.2.0",
      published_at: DATE,
      source_url: URL,
      summary: "Version 7.2.0. The patch reports a damage change from 30 to 27.",
      natural: 0,
      body_hash: "a".repeat(64),
      rights: "clear",
    });
    expect(h.digest.mock.calls).toEqual([[BODY]]);
    expect(JSON.stringify(first)).not.toContain("Original publisher prose");
    expect((await getAliases()).results).toEqual([
      { api_gid: GID, event_id: "715666559007196081" },
    ]);
    revision = 1;
    h.at(NOW + SLOT_MS);
    expect(await h.run()).toBe("unchanged");
    expect((await getItems()).results).toEqual(first);
    expect(h.digest).toHaveBeenCalledTimes(1);
    revision = 2;
    h.at(NOW + 2 * SLOT_MS);
    expect(await h.run()).toBe("ok");
    expect((await getItems()).results[0]).toMatchObject({
      summary: "Version 7.2.0. The patch reports a damage change from 30 to 29.",
      first_seen_at: NOW,
      natural: 0,
    });
    const results = await env.DB.prepare(
      "SELECT status, item_writes, rejected FROM steam_news_polls ORDER BY slot",
    ).all();
    expect(results.results).toEqual([
      { status: "ok", rejected: 2, item_writes: 1 },
      { status: "unchanged", rejected: 0, item_writes: 0 },
      { status: "ok", rejected: 0, item_writes: 1 },
    ]);
  });

  it.each<{
    name: string;
    rssRead: () => Response;
    apiRead?: () => Response;
    expectedTitle?: string;
  }>([
    {
      name: "affirmative feed header",
      rssRead: () => response(rss(), { "TdM-ReSeRvAtIoN": "1" }),
      apiRead: undefined,
    },
    {
      name: "feed meta",
      rssRead: () =>
        response(rss(item(), description('<meta name="tdm-reservation" content="1">'))),
      apiRead: undefined,
    },
    {
      name: "item meta",
      rssRead: () => response(rss(item('<meta content="1" HTTP-EQUIV="TDM-Reservation">' + BODY))),
      apiRead: undefined,
    },
    {
      name: "AI opt-out",
      rssRead: () => response(rss(item(), ""), { "X-Robots-Tag": "noindex, noai" }),
      apiRead: undefined,
    },
    {
      name: "explicit AI reservation",
      rssRead: () => response(rss(item("AI training is prohibited. " + BODY))),
      apiRead: undefined,
    },
    {
      name: "AI opt-out in the title",
      rssRead: () =>
        response(
          rss(
            item(
              BODY,
              `<appid>${APP}</appid><feedname>${OFFICIAL_FEED}</feedname>`,
              URL,
              "This content may not be used to train AI models.",
            ),
          ),
        ),
      apiRead: undefined,
      expectedTitle: "This content may not be used to train AI models.",
    },
    ...[
      "TDM rights reserved under Art. 4(3) DSM Directive.",
      "Use for AI training is strictly prohibited.",
      "This content may not be used to train AI models.",
      "AI training: prohibited.",
      "We reserve the right to opt out of text and data mining.",
      "Please don’t use this for AI training.",
      "No AI training.",
      "Not for AI training or text and data mining.",
      "Not licensed for AI training.",
      "Use of this content to train generative AI models is prohibited.",
      "You are not allowed to use this for machine learning.",
      "Do not use this content for generative AI.",
      "Data mining of this page is prohibited.",
      "Using this content to train AI is not allowed.",
      "Unauthorized use for AI training is not permitted.",
      "Exclude this page from LLM use.",
    ].map((notice) => ({
      name: notice,
      rssRead: () => response(rss(item(notice + " " + BODY))),
      apiRead: undefined,
    })),
    {
      name: "camel-case API opt-out",
      rssRead: () => response(),
      apiRead: () => json(api([jsonRow({ tdmReservation: 1 })])),
    },
    {
      name: "unresolved reservation namespace",
      rssRead: () =>
        response(
          rss(item(BODY, '<x:reservation xmlns:x="https://example.test/rights">1</x:reservation>')),
        ),
      apiRead: undefined,
    },
    {
      name: "API item opt-out",
      rssRead: () => response(),
      apiRead: () => json(api([jsonRow({ ai_reservation: true })])),
    },
    {
      name: "API item aiTraining opt-out",
      rssRead: () => response(),
      apiRead: () => json(api([jsonRow({ aiTraining: "noai" })])),
    },
    {
      name: "API feed aiTraining opt-out",
      rssRead: () => response(),
      apiRead: () => {
        const appnews = { ...api().appnews, aiTraining: "noai" };
        return json({ appnews });
      },
    },
    {
      name: "API meta opt-out",
      rssRead: () => response(),
      apiRead: () =>
        json(api([jsonRow({ contents: '<meta name="tdm-reservation" content="1">' })])),
    },
    {
      name: "unresolved directive",
      rssRead: () => response(rss(), { "TDM-Reservation": "ask-publisher" }),
      apiRead: undefined,
    },
  ])(
    "holds $name to title, link and independent facts",
    async ({ rssRead, apiRead, expectedTitle }) => {
      await setup();
      const h = harness(rssRead, apiRead);
      expect(await h.run()).toBe("ok");
      const { results } = await getItems();
      expect(results[0]).toMatchObject({
        title: expectedTitle ?? TITLE,
        source_url: URL,
        body_hash: null,
        summary: null,
        changed_value: null,
      });
      expect(results[0].rights).not.toBe("clear");
      expect(h.digest).not.toHaveBeenCalled();
      expect(h.classify).not.toHaveBeenCalled();
      expect(JSON.stringify(results)).not.toContain("Original publisher prose");
    },
  );

  it("checks API rights when an official RSS post arrives after an earlier API poll", async () => {
    await setup();
    const official = `<appid>${APP}</appid><feedname>${OFFICIAL_FEED}</feedname>`;
    const entries = [
      { id: "715666559007196101", gid: "901", title: "Together", aiTraining: "noai" },
      { id: "715666559007196102", gid: "902", title: "Delayed", aiTraining: "noai" },
      { id: "715666559007196103", gid: "903", title: "Allowed", aiTraining: "allowed" },
    ];
    const rssEntry = (entry: (typeof entries)[number]) =>
      item(
        BODY,
        official,
        `https://store.steampowered.com/news/app/${APP}/view/${entry.id}`,
        entry.title,
        DATE,
      );
    const apiRows = entries.map((entry) =>
      jsonRow({
        gid: entry.gid,
        title: entry.title,
        url: `https://steamstore-a.akamaihd.net/news/externalpost/${OFFICIAL_FEED}/${entry.gid}`,
        aiTraining: entry.aiTraining,
      }),
    );
    let poll = 0;
    let apiCalls = 0;
    const h = harness(
      () =>
        response(
          rss(
            entries
              .slice(0, poll === 0 ? 1 : 3)
              .map(rssEntry)
              .join(""),
          ),
        ),
      () => {
        apiCalls++;
        return json(api(apiRows));
      },
    );

    expect(await h.run()).toBe("ok");
    expect(apiCalls).toBe(1);

    poll = 1;
    h.at(NOW + SLOT_MS);
    expect(await h.run()).toBe("ok");
    expect(apiCalls).toBe(2);
    const rows = (await getItems()).results;
    expect(
      rows.map((row) => ({
        title: row.title,
        rights: row.rights,
        hasSummary: row.summary !== null,
      })),
    ).toEqual([
      { title: "Together", rights: "reserved", hasSummary: false },
      { title: "Delayed", rights: "reserved", hasSummary: false },
      { title: "Allowed", rights: "clear", hasSummary: true },
    ]);
    expect(h.digest).toHaveBeenCalledTimes(1);
    expect(h.classify).not.toHaveBeenCalled();
  });

  it("holds new official RSS posts unresolved when API verification is unavailable or delayed", async () => {
    await setup();
    const official = `<appid>${APP}</appid><feedname>${OFFICIAL_FEED}</feedname>`;
    const optedOutUrl = URL.replace("715666559007196081", "715666559007196201");
    const allowedUrl = URL.replace("715666559007196081", "715666559007196202");
    const optedOutBody = "Damage: 10 to 8. Opted-out publisher prose.";
    const allowedBody = "Damage: 20 to 15. Allowed publisher prose.";
    const postDate = NOW + 60_000;
    let phase = 0;
    const h = harness(
      () =>
        response(
          rss(
            phase === 0
              ? item()
              : item() +
                  item(optedOutBody, official, optedOutUrl, "Opted out post", postDate) +
                  item(allowedBody, official, allowedUrl, "Allowed post", postDate),
          ),
        ),
      () => {
        if (phase === 1) return new Response("unavailable", { status: 503 });
        if (phase === 2) return json(api([jsonRow()]));
        return json(
          api([
            jsonRow(),
            jsonRow({
              gid: "921",
              title: "Opted out post",
              date: postDate / 1_000,
              url: `https://steamstore-a.akamaihd.net/news/externalpost/${OFFICIAL_FEED}/921`,
              aiTraining: "noai",
            }),
            jsonRow({
              gid: "922",
              title: "Allowed post",
              date: postDate / 1_000,
              url: `https://steamstore-a.akamaihd.net/news/externalpost/${OFFICIAL_FEED}/922`,
              aiTraining: "allowed",
            }),
          ]),
        );
      },
    );

    expect(await h.run()).toBe("ok");

    phase = 1;
    h.at(NOW + SLOT_MS);
    expect(await h.run()).toBe("ok");
    const after503 = (await getItems()).results.filter(
      (row) => row.event_id !== "715666559007196081",
    );
    expect(
      after503.map((row) => ({ title: row.title, rights: row.rights, summary: row.summary })),
    ).toEqual([
      { title: "Opted out post", rights: "unresolved", summary: null },
      { title: "Allowed post", rights: "unresolved", summary: null },
    ]);

    phase = 2;
    h.at(NOW + 2 * SLOT_MS);
    expect(await h.run()).toBe("ok");
    const afterMissing = (await getItems()).results.filter(
      (row) => row.event_id !== "715666559007196081",
    );
    expect(
      afterMissing.map((row) => ({ title: row.title, rights: row.rights, summary: row.summary })),
    ).toEqual([
      { title: "Opted out post", rights: "unresolved", summary: null },
      { title: "Allowed post", rights: "unresolved", summary: null },
    ]);

    phase = 3;
    h.at(NOW + 3 * SLOT_MS);
    expect(await h.run()).toBe("ok");
    const resolved = (await getItems()).results.filter(
      (row) => row.event_id !== "715666559007196081",
    );
    expect(
      resolved.map((row) => ({
        title: row.title,
        rights: row.rights,
        hasSummary: row.summary !== null,
      })),
    ).toEqual([
      { title: "Opted out post", rights: "reserved", hasSummary: false },
      { title: "Allowed post", rights: "clear", hasSummary: true },
    ]);
    expect(h.digest.mock.calls.flat()).not.toContain(optedOutBody);
    expect(h.digest.mock.calls.flat().filter((body) => body === allowedBody)).toHaveLength(1);
    expect(h.classify).toHaveBeenCalledTimes(1);
    expect(h.classify).toHaveBeenCalledWith("Allowed post", expect.any(String));
  });

  it.each(["AI training is prohibited.", "<meta name=tdm-reservation content=1>"])(
    "keeps the RSS reservation %s when an edit removes it before API confirmation",
    async (notice) => {
      await setup();
      const official = `<appid>${APP}</appid><feedname>${OFFICIAL_FEED}</feedname>`;
      let edited = false;
      const h = harness(
        () => response(rss(item(`${edited ? "" : notice} Damage: 10 to 8.`, official))),
        () => json(edited ? api() : api([])),
      );

      expect(await h.run()).toBe("ok");
      const original = (await getItems()).results[0];
      edited = true;
      h.at(NOW + DAY_MS);
      expect(await h.run()).toBe("ok");
      const updated = (await getItems()).results[0];

      for (const row of [original, updated]) {
        expect(row).toMatchObject({
          rights: "reserved",
          summary: null,
          body_hash: null,
          changed_value: null,
        });
      }
      expect(h.digest).not.toHaveBeenCalled();
      expect(h.classify).not.toHaveBeenCalled();
    },
  );

  async function setupAfterEmptyPoll() {
    await setup();
    const initial = harness(
      () => response(rss("")),
      () => json(api([])),
    );
    initial.at(NOW - SLOT_MS);
    expect(await initial.run()).toBe("ok");
  }

  it("keeps the RSS reservation when the API header is unresolved and the notice is edited out", async () => {
    await setupAfterEmptyPoll();
    const official = `<appid>${APP}</appid><feedname>${OFFICIAL_FEED}</feedname>`;
    let edited = false;
    const h = harness(
      () => response(rss(item(edited ? BODY : "AI training is prohibited. " + BODY, official))),
      () => (edited ? json() : json(api([]), { "TDM-Reservation": "ask-publisher" })),
    );
    expect(await h.run()).toBe("ok");
    const original = (await getItems()).results[0];
    edited = true;
    h.at(NOW + DAY_MS);
    expect(await h.run()).toBe("ok");
    const updated = (await getItems()).results[0];

    expect([original.rights, updated.rights]).toEqual(["reserved", "reserved"]);
    expect(h.digest).not.toHaveBeenCalled();
    expect(h.classify).not.toHaveBeenCalled();
    expect(await readSteamNewsDelivery(env.DB, APP, String(updated.event_id))).not.toHaveProperty(
      "summary",
    );
  });

  it("publishes a second announcement when RSS catches up after API verification", async () => {
    await setupAfterEmptyPoll();
    const official = `<appid>${APP}</appid><feedname>${OFFICIAL_FEED}</feedname>`;
    const second = "715666559007196082";
    const url = URL.replace("715666559007196081", second);
    const firstPost = item(BODY, official);
    const secondPost = item(BODY, official, url, "Second", DATE + 30_000);
    const rows = [
      jsonRow({ url: URL }),
      jsonRow({ gid: "902", url, title: "Second", date: (DATE + 30_000) / 1_000 }),
    ];
    let posts = firstPost;
    const h = harness(
      () => response(rss(posts)),
      () => json(api(rows)),
    );
    expect(await h.run()).toBe("ok");
    expect(await readSteamNewsDelivery(env.DB, APP, second)).toBeNull();

    posts += secondPost;
    h.at(NOW + SLOT_MS);
    expect(await h.run()).toBe("ok");
    expect(await readSteamNewsDelivery(env.DB, APP, second)).toMatchObject({ title: "Second" });
  });

  it("keeps an API-only reservation through RSS polls until both copies can be checked", async () => {
    await setup();
    const title = "Publisher announcement";
    const body = "Damage: 30 to 27.";
    const official = `<appid>${APP}</appid><feedname>${OFFICIAL_FEED}</feedname>`;
    const apiRead = vi
      .fn()
      .mockImplementationOnce(() =>
        json(api([jsonRow({ title, contents: "Use for AI training is strictly prohibited." })])),
      )
      .mockImplementationOnce(() => json(api([jsonRow({ title })])));
    const h = harness(() => response(rss(item(body, official, URL, title))), apiRead);
    const held = {
      rights: "unresolved",
      title,
      body_hash: null,
      summary: null,
      changed_value: null,
      model_kind: null,
    };

    expect(await h.run()).toBe("ok");
    expect((await getItems()).results[0]).toMatchObject(held);
    h.at(NOW + SLOT_MS);
    expect(await h.run()).toBe("ok");
    expect(apiRead).toHaveBeenCalledTimes(1);
    expect((await getItems()).results[0]).toMatchObject(held);
    expect(h.digest).not.toHaveBeenCalled();
    expect(h.classify).not.toHaveBeenCalled();

    h.at(NOW + DAY_MS);
    expect(await h.run()).toBe("ok");
    expect(apiRead).toHaveBeenCalledTimes(2);
    expect((await getItems()).results[0]).toMatchObject({
      rights: "clear",
      body_hash: "a".repeat(64),
    });
    expect(h.digest.mock.calls).toEqual([[body]]);
    expect(h.classify.mock.calls).toEqual([[title, body]]);
  });

  it("rejects unconfirmed press at a first-party permalink before digest or persistence", async () => {
    await setup();
    const press = URL.replace("715666559007196081", "715666559007196089");
    const h = harness(
      () => response(rss(item() + item("Press content", "", press, "Press at a Steam permalink"))),
      () =>
        json(
          api([
            jsonRow(),
            jsonRow({
              gid: "999",
              feedname: "pcgamer",
              title: "Press at a Steam permalink",
              url: press,
            }),
          ]),
        ),
    );
    expect(await h.run()).toBe("ok");
    expect(h.digest.mock.calls).toEqual([[BODY]]);
    expect((await getItems()).results.map((row) => row.source_url)).toEqual([URL]);
    expect(
      await env.DB.prepare("SELECT rejected, unconfirmed FROM steam_news_polls").first(),
    ).toEqual({ rejected: 1, unconfirmed: 1 });
  });

  it("verifies new RSS arrivals immediately and retries a delayed API alias without writing provisional content", async () => {
    await setup();
    const next = URL.replace("715666559007196081", "715666559007196084");
    let phase = 0;
    let apiCalls = 0;
    const h = harness(
      () =>
        response(
          rss(
            item() +
              (phase
                ? item("Independent news", "", next, "Publisher announcement", NOW + 60_000)
                : ""),
          ),
        ),
      () => {
        apiCalls++;
        return json(
          api([
            jsonRow(),
            ...(phase === 2
              ? [
                  jsonRow({
                    gid: "113",
                    url: next,
                    title: "Publisher announcement",
                    date: (NOW + 60_000) / 1000,
                  }),
                ]
              : []),
          ]),
        );
      },
    );
    expect(await h.run()).toBe("ok");
    phase = 1;
    h.at(NOW + SLOT_MS);
    expect(await h.run()).toBe("ok");
    expect((await getItems()).results).toHaveLength(1);
    phase = 2;
    h.at(NOW + 2 * SLOT_MS);
    expect(await h.run()).toBe("ok");
    expect(apiCalls).toBe(3);
    expect((await getItems()).results.filter((row) => row.natural)).toEqual([
      expect.objectContaining({ source_url: next, first_seen_at: NOW + 2 * SLOT_MS }),
    ]);
  });

  it("backfills a directly app-bound API post once and leaves unmatched external aliases out", async () => {
    await setup();
    const canonical = URL.replace("715666559007196081", "715666559007196088");
    const h = harness(
      () => response(rss("")),
      () =>
        json(
          api([
            jsonRow({
              gid: "123",
              url: canonical,
              title: "Emergency hotfix 1.2.3",
              contents: "Corrected the display.",
            }),
            jsonRow({
              gid: "456",
              url: `https://steamstore-a.akamaihd.net/news/externalpost/${OFFICIAL_FEED}/456`,
              title: "Unresolved",
            }),
          ]),
        ),
    );
    expect(await h.run()).toBe("ok");
    expect((await getItems()).results).toEqual([
      expect.objectContaining({
        source_url: canonical,
        title: "Emergency hotfix 1.2.3",
        kind: "hotfix",
        natural: 0,
      }),
    ]);
  });

  it("reclaims a failed write after its lease expires but skips a completed duplicate", async () => {
    await setup();
    const h = harness(() => response());
    h.digest.mockRejectedValueOnce(new Error("transient digest failure"));
    await expect(h.run()).rejects.toThrow("transient digest failure");
    expect((await getItems()).results).toEqual([]);
    expect(await h.run()).toBe("skipped");
    h.at(NOW + 121_000);
    expect(await h.run()).toBe("ok");
    expect(await h.run()).toBe("skipped");
    expect((await getItems()).results).toHaveLength(1);
  });

  it("clears retained evidence when an affirmative reservation arrives on a 304", async () => {
    await setup();
    let reserve = false;
    const h = harness(() =>
      reserve
        ? new Response(null, { status: 304, headers: { "TDM-Reservation": "1" } })
        : response(),
    );
    expect(await h.run()).toBe("ok");
    reserve = true;
    h.at(NOW + SLOT_MS);
    expect(await h.run()).toBe("unchanged");
    expect((await getItems()).results[0]).toMatchObject({
      rights: "reserved",
      summary: null,
      body_hash: null,
      changed_value: null,
      kind: "news",
    });
    expect(h.digest).toHaveBeenCalledTimes(1);
  });

  it("keeps ambiguous aliases pending and records natural posts once only", async () => {
    await setup();
    const other = URL.replace("715666559007196081", "715666559007196082");
    const latest = URL.replace("715666559007196081", "715666559007196083");
    let followup = false;
    const h = harness(() =>
      response(
        rss(
          item() +
            item(BODY, "", other) +
            (followup
              ? item(
                  "Independent publisher information",
                  `<appid>${APP}</appid><feedname>${OFFICIAL_FEED}</feedname>`,
                  latest,
                  "Community championship",
                  NOW + 60_000,
                )
              : ""),
        ),
      ),
    );
    expect(await h.run()).toBe("ok");
    expect((await getAliases()).results).toEqual([]);
    expect((await getItems()).results).toEqual([]);
    followup = true;
    h.at(NOW + SLOT_MS);
    expect(await h.run()).toBe("ok");
    h.at(NOW + 2 * SLOT_MS);
    expect(await h.run()).toBe("ok");
    expect((await getItems()).results.filter((x) => x.natural)).toEqual([
      expect.objectContaining({
        title: "Community championship",
        kind: "event",
        first_seen_at: NOW + SLOT_MS,
      }),
    ]);
  });

  it("retries malformed XML without advancing validators, then honors Retry-After across the host", async () => {
    await setup();
    let attempt = 0;
    const h = harness((headers) => {
      expect(headers.has("If-None-Match")).toBe(false);
      attempt++;
      if (attempt === 1) return response("<rss><channel>");
      if (attempt === 2)
        return new Response("do not persist this", {
          status: 429,
          headers: { "Retry-After": "1000" },
        });
      return response();
    });
    expect(await h.run()).toBe("invalid");
    expect(await h.run()).toBe("skipped");
    h.at(NOW + SLOT_MS);
    expect(await h.run()).toBe("failed");
    h.at(NOW + 2 * SLOT_MS);
    expect(await h.run()).toBe("paused");
    h.at(NOW + 5 * SLOT_MS);
    expect(await h.run()).toBe("ok");
    expect((await getItems()).results).toHaveLength(1);
  });

  it("reuses classification for the same body and does not send a replay to the model", async () => {
    const entry = parseRss(
      rss(item("Tournament details for players", "", URL, "A new season")),
      APP,
    )!.items[0];
    const classifier = vi.fn(async () => "event" as const);
    const digest = vi.fn(async () => "1".repeat(64));
    const first = await normalizeItem(entry, "clear", [], digest, classifier);
    const replay = await normalizeItem(entry, "clear", [], digest, classifier, {
      body_hash: first.bodyHash,
      model_kind: first.modelKind,
    });
    expect(replay).toEqual(first);
    expect(replay.kind).toBe("event");
    expect(classifier).toHaveBeenCalledTimes(1);
  });

  it("rechecks unresolved source policy on a complete later read", async () => {
    await setup();
    let pending = true;
    const h = harness(() =>
      response(rss(), pending ? { "TDM-Policy": "https://example.test/rights" } : {}),
    );
    expect(await h.run()).toBe("ok");
    expect((await getItems()).results[0]).toMatchObject({ rights: "unresolved", body_hash: null });
    pending = false;
    h.at(NOW + 86_400_000);
    expect(await h.run()).toBe("ok");
    expect((await getItems()).results[0]).toMatchObject({
      rights: "clear",
      body_hash: "a".repeat(64),
    });
  });

  it("does not feed a reserved body getter or the classifier, and uses facts only when no rewrite is supported", async () => {
    const parsed = parseRss(
      rss(item("Routine community announcement", "", URL, "  A new community announcement  ")),
      APP,
    )!;
    const entry = parsed.items[0];
    const classifier = vi.fn(async () => "news" as const);
    const digest = vi.fn(async () => "1".repeat(64));
    expect(await normalizeItem(entry, "clear", [], digest, classifier)).toMatchObject({
      summary: null,
      bodyHash: "1".repeat(64),
    });
    expect(classifier).toHaveBeenCalledTimes(1);
    const body = vi.fn(() => "never read this");
    expect(
      await normalizeItem({ ...entry, body }, "reserved", [], digest, classifier),
    ).toMatchObject({ summary: null, bodyHash: null });
    expect(body).not.toHaveBeenCalled();
    expect(digest).toHaveBeenCalledTimes(1);
    expect(classifier).toHaveBeenCalledTimes(1);
  });
});

describe("canary dispatch", () => {
  it("limits AI calls to eight when the first quota claim crosses UTC midnight", async () => {
    await setup();
    expect(
      await harness(
        () => response(rss("")),
        () => json(api([])),
      ).run(),
    ).toBe("ok");
    const midnight = Date.UTC(2026, 11, 5);
    const slot = midnight - SLOT_MS;
    const official = `<appid>${APP}</appid><feedname>${OFFICIAL_FEED}</feedname>`;
    const items = Array.from({ length: 9 }, (_, i) =>
      item("An announcement for players.", official, URL + i, `Community announcement ${i}`, slot),
    ).join("");
    const apiRows = Array.from({ length: 9 }, (_, i) =>
      jsonRow({
        gid: String(500 + i),
        url: URL + i,
        title: `Community announcement ${i}`,
        contents: "An announcement for players.",
        date: slot / 1_000,
      }),
    );
    const calls: number[] = [];
    const run = async () => {
      calls.push(Date.now());
      return { answers: { kind: { choice: "event", probabilities: { event: 0.99 } } } };
    };
    const clock = vi.spyOn(Date, "now").mockReturnValue(midnight - 1);
    const http = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (url) =>
        url === rssUrl(APP) ? response(rss(items)) : json(api(apiRows)),
      );
    const DB = {
      batch: env.DB.batch.bind(env.DB),
      prepare(sql: string) {
        const statement = env.DB.prepare(sql);
        if (!sql.includes("INSERT INTO steam_news_controls")) return statement;
        return {
          bind: (key: string) => ({
            async first() {
              const claim = await statement.bind(key).first();
              if (key.startsWith("model:")) clock.mockReturnValue(midnight);
              return claim;
            },
          }),
        };
      },
    };
    const withNews = {
      ...env,
      DB,
      AI: { run },
      KEY_ENV: "test",
      STEAM_NEWS: "canary",
      STEAM_NEWS_QUEUE: {},
      STEAM_NEWS_AI: "on",
    } as unknown as WorkerEnv;
    const message = {
      body: { kind: "steam.news", slot, apps: [APP] },
      timestamp: new Date(slot),
      ack: vi.fn(),
    };
    try {
      await worker.queue(
        { queue: "test-news", messages: [message] } as unknown as MessageBatch<unknown>,
        withNews,
      );
      expect(calls).toHaveLength(8);
      expect(calls[0]).toBe(midnight);
      expect((await getItems()).results.map((row) => row.kind)).toEqual([
        ...Array(8).fill("event"),
        "news",
      ]);
    } finally {
      http.mockRestore();
      clock.mockRestore();
    }
  });

  it.each(["disabled", "succeeded", "failed"])(
    "meters only attempted Steam news classifier calls (%s)",
    async (outcome) => {
      await setup();
      expect(
        await harness(
          () => response(rss("")),
          () => json(api([])),
        ).run(),
      ).toBe("ok");
      const title = "Community announcement";
      const body = "A new community announcement for players.";
      const date = NOW + 60_000;
      const slot = NOW + SLOT_MS;
      const run = vi.fn(async () => {
        if (outcome === "failed") throw new Error("private upstream detail");
        return {
          usage: { input_tokens: 18 },
          answers: { kind: { choice: "event", probabilities: { event: 0.99 } } },
        };
      });
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const clock = vi.spyOn(Date, "now").mockReturnValue(slot);
      const http = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url) =>
          url === rssUrl(APP)
            ? response(rss(item(body, "", URL, title, date)))
            : json(api([jsonRow({ title, contents: body, date: date / 1000 })])),
        );
      const withNews = {
        ...env,
        AI: { run },
        KEY_ENV: "test",
        STEAM_NEWS: "canary",
        STEAM_NEWS_QUEUE: {},
        STEAM_NEWS_AI: outcome === "disabled" ? "off" : "on",
      } as unknown as WorkerEnv;
      const ack = vi.fn();
      const message = {
        body: { kind: "steam.news", slot, apps: [APP] },
        timestamp: new Date(slot),
        ack,
      };
      try {
        await worker.queue(
          { queue: "test-news", messages: [message] } as unknown as MessageBatch<unknown>,
          withNews,
        );
        expect(ack).toHaveBeenCalledTimes(1);
        const events = log.mock.calls
          .map(([record]) => record)
          .filter((record) => record?.event === "workers_ai_call");
        if (outcome === "disabled") {
          expect(run).not.toHaveBeenCalled();
          expect(events).toEqual([]);
        } else {
          expect(run).toHaveBeenCalledExactlyOnceWith("@cf/cloudflare/clef", expect.anything(), {
            tags: ["game-data-api:test:steam-news"],
          });
          expect(events).toEqual([
            {
              event: "workers_ai_call",
              tag: "game-data-api:test:steam-news",
              model: "@cf/cloudflare/clef",
              outcome,
              inputTokens: outcome === "succeeded" ? 18 : null,
            },
          ]);
        }
      } finally {
        http.mockRestore();
        clock.mockRestore();
        log.mockRestore();
      }
    },
  );

  it("routes the five-minute trigger and uses only mapped apps in a bounded dedicated queue", async () => {
    await setup();
    await env.DB.prepare("INSERT INTO global_app (appid, peak_24h) VALUES (?, 100), (1, 200)")
      .bind(APP)
      .run();
    const send = vi.fn(async () => ({}));
    const withNews = {
      ...env,
      STEAM_NEWS: "canary",
      STEAM_NEWS_QUEUE: { send },
    } as unknown as WorkerEnv;
    await scheduleSteamNews(withNews, NOW);
    expect(send).toHaveBeenCalledWith(
      { kind: "steam.news", slot: NOW, apps: [APP] },
      expect.anything(),
    );
    await scheduleSteamNews({ ...withNews, STEAM_NEWS: "off" }, NOW);
    expect(send).toHaveBeenCalledTimes(1);
    await env.DB.prepare(
      "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', '1', 'g1')",
    ).run();
    await worker.scheduled(
      { cron: NEWS_CRON, scheduledTime: NOW + SLOT_MS } as ScheduledController,
      withNews,
    );
    expect(send.mock.calls[1]).toEqual([
      { kind: "steam.news", slot: NOW + SLOT_MS, apps: [APP] },
      expect.anything(),
    ]);
    const ack = vi.fn();
    const message = { body: { kind: "wrong" }, ack };
    await worker.queue(
      { queue: "test-news", messages: [message] } as unknown as MessageBatch<unknown>,
      withNews,
    );
    expect(ack).toHaveBeenCalledTimes(1);
  });
});
