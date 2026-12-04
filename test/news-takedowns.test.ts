import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pollSteam } from "../src/news/ingest";
import { readSteamNewsDelivery, readSteamNewsItem } from "../src/news/projection";
import { OFFICIAL_FEED, rssUrl, type Fetch } from "../src/news/steam";
import { DAY_MS, SLOT_MS } from "../src/news/storage";
import { escalateTakedowns } from "../src/news/takedowns";
import { admin, call, migrate } from "./helpers";

const FRIDAY = Date.UTC(2026, 11, 4, 18);
const MONDAY = FRIDAY + 3 * DAY_MS;
const TUESDAY = FRIDAY + 4 * DAY_MS;
const EVENT = "7069446890801021";
const GID = "61949840549018";
const NEW_GID = "61949840549019";
const TITLE = "Patch 4.12 build 1234";
const BODY = "Damage: 30 to 27. Synthetic official notice.";
const posted = FRIDAY - SLOT_MS;
const path = "/v1/admin/news/takedowns";
const eventUrl = (appid: number, event = EVENT) => `https://store.steampowered.com/news/app/${appid}/view/${event}`;
const aliasUrl = (gid = GID) => `https://steamstore-a.akamaihd.net/news/externalpost/${OFFICIAL_FEED}/${gid}`;

function feed(appid: number, options: { gids?: string[]; title?: string; apiLink?: string; rss?: boolean } = {}): Fetch {
  const title = options.title ?? TITLE;
  return async url => url === rssUrl(appid) ? new Response(
    `<rss version="2.0"><channel><link>https://store.steampowered.com/news/app/${appid}/</link><language>en-us</language><generator>Steam News RSS</generator>
      ${options.rss === false ? "" : `<item><title>${title}</title><link>${eventUrl(appid)}</link><pubDate>${new Date(posted).toUTCString()}</pubDate><description>${BODY}</description></item>`}
    </channel></rss>`, { headers: { "content-type": "text/xml", ETag: '"news-fixture"' } },
  ) : Response.json({ appnews: { appid, newsitems: (options.gids ?? [GID]).map(gid => ({
    appid, gid, feedname: OFFICIAL_FEED, date: posted / 1_000,
    title, url: options.apiLink ?? aliasUrl(gid), contents: BODY,
  })) } });
}

async function fixture(appid: number) {
  await migrate();
  const game = `takedown-fixture-${appid}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES (?1, ?1, 'Fixture', 'fixture', 'steam')").bind(game),
    env.DB.prepare("INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, ?)").bind(String(appid), game),
    env.DB.prepare("INSERT INTO steam_news_sources (appid, first_success) VALUES (?, ?)").bind(appid, FRIDAY - 2 * SLOT_MS),
  ]);
  return { appid, game };
}

const poll = (appid: number, now: number, fetch: Fetch = feed(appid), digest = vi.fn(async () => "a".repeat(64))) =>
  pollSteam(env, appid, now, { fetch, digest, now: () => now, jitter: () => 0 });

const intake = (id: string, appid: number, source_url = aliasUrl(), received_at = FRIDAY) =>
  admin(path, "POST", { id, source_url, appid, received_at, assigned_to: "support-primary" });
const complete = (id: string, verification_ref = "support-evidence-1", verified_source_url?: string) =>
  admin(`${path}/${id}/complete`, "POST", { completed_by: "support-duty", verification_ref, verified_source_url });

async function data<T = Record<string, unknown>>(response: Response): Promise<T> {
  const body = await response.json() as { data: T };
  return body.data;
}

afterEach(() => vi.useRealTimers());

describe("publisher takedown", () => {
  it("uses the support receipt across a weekend, escalates once, and audits completion", async () => {
    const { appid, game } = await fixture(971001);
    await poll(appid, FRIDAY);
    const cachedBefore = await readSteamNewsItem(env.DB, appid, EVENT);
    expect(cachedBefore).toMatchObject({ title: TITLE, summary: expect.any(String) });
    expect(await readSteamNewsDelivery(env.DB, appid, EVENT)).toEqual(cachedBefore);

    vi.setSystemTime(FRIDAY + 60_000);
    const contact = await call("/contact");
    expect(await contact.text()).toContain("Publisher takedown");
    const denied = await call(path, { method: "POST", body: "{}" });
    expect(denied.status).toBe(401);
    const opened = await intake("weekend-1", appid);
    expect(opened.status).toBe(201);
    expect(opened.headers.get("Cache-Control")).toBe("no-store");
    expect(await data(opened)).toMatchObject({
      received_at: FRIDAY, recorded_at: FRIDAY + 60_000, deadline_at: TUESDAY, escalate_at: MONDAY,
      assigned_to: "support-primary", aliases: [GID], escalated_at: null, completed_at: null,
    });
    expect((await intake("weekend-1", appid)).status).toBe(200);
    expect((await intake("weekend-1", appid, eventUrl(appid))).status).toBe(409);
    expect(await readSteamNewsItem(env.DB, appid, EVENT)).toEqual(cachedBefore);

    await escalateTakedowns(env.DB, MONDAY - 1);
    expect((await data<Record<string, unknown>[]>(await admin(path)))[0]).toMatchObject({ id: "weekend-1", escalated_at: null });
    await escalateTakedowns(env.DB, MONDAY);
    await escalateTakedowns(env.DB, MONDAY + 60_000);
    expect((await data<Record<string, unknown>[]>(await admin(path)))[0]).toMatchObject({ id: "weekend-1", escalated_at: MONDAY });

    vi.setSystemTime(MONDAY + 60_000);
    const completed = await complete("weekend-1");
    expect(completed.status).toBe(200);
    expect(await data(completed)).toMatchObject({
      appid, event_id: EVENT, aliases: [GID], completed_on_time: true, completed_at: MONDAY + 60_000,
      completed_by: "support-duty", verification_ref: "support-evidence-1", removal: { source_url: eventUrl(appid) },
    });
    expect((await data(await complete("weekend-1", "later-reference"))).verification_ref).toBe("support-evidence-1");
    expect(await data(await admin(path))).toEqual([]);

    const replayDigest = vi.fn(async () => "b".repeat(64));
    await poll(appid, MONDAY, feed(appid, { title: "Edited patch 4.13", gids: [NEW_GID] }), replayDigest);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM game_external_ids WHERE game_id = ?").bind(game),
      env.DB.prepare("DELETE FROM games WHERE id = ?").bind(game),
      env.DB.prepare("INSERT INTO games (id, slug, display_name, search_name, display_source) VALUES ('fixture-merged', 'fixture-merged', 'Fixture', 'fixture', 'steam')"),
      env.DB.prepare("INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?, 'fixture-merged')").bind(String(appid)),
    ]);
    await poll(appid, TUESDAY, feed(appid, { apiLink: eventUrl(appid, "9929"), rss: false }), replayDigest);
    await poll(appid, TUESDAY + DAY_MS, feed(appid, {
      apiLink: eventUrl(appid), gids: ["61949840549020", "61949840549021"], rss: false,
    }), replayDigest);
    expect(replayDigest).not.toHaveBeenCalled();
    expect((await data(await admin(`${path}/weekend-1`))).aliases)
      .toEqual([GID, NEW_GID, "61949840549020", "61949840549021"]);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM steam_news_items WHERE appid = ?").bind(appid).first("n")).toBe(0);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM steam_news_publications WHERE appid = ?").bind(appid).first("n")).toBe(0);
    expect(await readSteamNewsItem(env.DB, appid, EVENT)).toEqual({ source_url: eventUrl(appid) });
    expect(await readSteamNewsDelivery(env.DB, appid, EVENT)).toBeNull();
  });

  it("records a late alias intake and fences a poll that started before the verified removal", async () => {
    const { appid } = await fixture(971002);
    vi.setSystemTime(TUESDAY + 60_000);
    const opened = await intake("late-2", appid);
    expect(await data(opened)).toMatchObject({ deadline_at: TUESDAY, escalated_at: TUESDAY + 60_000 });
    expect((await complete("late-2")).status).toBe(409);
    expect((await complete("late-2", "wrong-app", eventUrl(appid + 1))).status).toBe(400);

    const change = vi.fn(async () => {
      const completed = await complete("late-2", "verified-direct-url", eventUrl(appid));
      expect(await data(completed)).toMatchObject({ completed_on_time: false, aliases: [GID], event_id: EVENT });
      return "a".repeat(64);
    });
    await poll(appid, TUESDAY, feed(appid), change);
    expect(change).toHaveBeenCalledOnce();
    expect(await env.DB.prepare("SELECT count(*) AS n FROM steam_news_items WHERE appid = ?").bind(appid).first("n")).toBe(0);
    expect(await readSteamNewsItem(env.DB, appid, EVENT)).toEqual({ source_url: eventUrl(appid) });
    expect(await readSteamNewsDelivery(env.DB, appid, EVENT)).toBeNull();
  });

  it("avoids escalating a completed case when completion beats the next sweep", async () => {
    const appid = 971004;
    await migrate();
    vi.setSystemTime(FRIDAY + 60_000);
    expect((await intake("closed-before-sweep", appid, eventUrl(appid))).status).toBe(201);
    vi.setSystemTime(MONDAY + 60_000);
    expect(await data(await complete("closed-before-sweep"))).toMatchObject({
      escalated_at: null, completed_on_time: true, completed_at: MONDAY + 60_000,
    });
    await escalateTakedowns(env.DB, MONDAY + SLOT_MS);
    expect(await data(await admin(`${path}/closed-before-sweep`))).toMatchObject({ escalated_at: null });
  });

  it("reprojects a pending or retried delivery when a revalidation adds a TDM reservation", async () => {
    const { appid } = await fixture(971003);
    await poll(appid, FRIDAY);
    const before = await readSteamNewsDelivery(env.DB, appid, EVENT);
    expect(before).toMatchObject({ title: TITLE, summary: expect.any(String) });
    const skipHash = vi.fn(async () => "b".repeat(64));
    const verifyReservation: Fetch = async (url, init) => {
      expect(url).toBe(rssUrl(appid));
      expect(new Headers(init.headers).get("If-None-Match")).toBe('"news-fixture"');
      return new Response(null, { status: 304, headers: { "TDM-Reservation": "1" } });
    };
    await poll(appid, FRIDAY + SLOT_MS, verifyReservation, skipHash);
    expect(skipHash).not.toHaveBeenCalled();
    const after = {
      source: "Steam", source_url: eventUrl(appid), title: TITLE,
      published_at: posted, kind: "patch", version: "4.12", build: "1234",
    };
    expect(await readSteamNewsItem(env.DB, appid, EVENT)).toEqual(after);
    expect(await readSteamNewsDelivery(env.DB, appid, EVENT)).toEqual(after);
    expect(await env.DB.prepare("SELECT rights, summary, body_hash, changed_value, model_kind FROM steam_news_items WHERE appid = ?")
      .bind(appid).first()).toEqual({ rights: "reserved", summary: null, body_hash: null, changed_value: null, model_kind: null });
  });
});
