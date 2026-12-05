import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import worker from "../src/index";
import { projectSteamNews } from "../src/news/projection";
import { PUBLISHER_SOURCES } from "../src/news/publisher-sources";
import { pollPublisherNews } from "../src/news/publisher-store";
import type { PlanId } from "../src/plans";
import { admin, BASE, createAccount, migrate, type CreatedAccount } from "./helpers";
import seedNews from "./fixtures/news-paid-read.sql?raw";

const game = (suffix: number) => `e6761b29-0000-4000-8000-00000000000${suffix}`;
const route = (suffix = 1) => `/v1/games/${game(suffix)}/news`;
const source = (app: number, event: number) => `https://store.steampowered.com/news/app/${app}/view/${event}`;
const plans = new Map<PlanId, CreatedAccount>();
const newsPath = "/v1/games/:id/news";
const at = 1700000000000;

const clear = {
  source: "Steam", source_url: source(90101, 808), title: "  Patch 1.4 — damage  ", published_at: at,
  kind: "patch", version: "1.4", build: "112", summary: "Update 1.4 reduces the damage value from 30 to 27.",
  changed_value: { metric: "damage", before: "30", after: "27" },
};
const reserved = {
  source: "Steam", source_url: source(90102, 807), title: "Reserved hotfix", published_at: at,
  kind: "hotfix", version: "1.4.1", build: null,
};
const unresolved = {
  source: "Steam", source_url: source(90101, 805), title: "Event with pending rights", published_at: at - 1000,
  kind: "event", version: null, build: null,
};

type NewsPage = {
  game_id: string;
  coverage: { status: string; last_success_at: number | null };
  data: { source_url: string }[];
  next: string | null;
};

function key(plan: PlanId = "starter"): string {
  return plans.get(plan)!.key;
}

function client(enabled?: "on" | "off") {
  const events: AnalyticsEngineDataPoint[] = [];
  const bindings = {
    ...env, NEWS_PAID_READ: enabled,
    METERING: { writeDataPoint: (event: AnalyticsEngineDataPoint) => events.push(event) } as AnalyticsEngineDataset,
  };
  return {
    events,
    fetch(path: string, token?: string) {
      const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
      return worker.fetch(new Request(BASE + path, { headers }), bindings, createExecutionContext());
    },
    async page(path: string) {
      const response = await this.fetch(path, key());
      expect(response.status, path).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      return response.json<NewsPage>();
    },
  };
}

beforeAll(async () => {
  await migrate();
  await env.DB.batch(seedNews.split(";").map((sql) => sql.trim()).filter(Boolean).map((sql) => env.DB.prepare(sql)));
  for (const plan of ["free", "starter", "pro", "business"] as const) {
    plans.set(plan, await createAccount({ plan, name: `News ${plan}` }));
  }
});

it("keeps the route and OpenAPI dormant behind the explicit switch", async () => {
  for (const http of [client(), client("off")]) {
    expect((await http.fetch(route(), key())).status).toBe(404);
    expect(await (await http.fetch("/v1/openapi.json")).json()).not.toHaveProperty(["paths", "/v1/games/{id}/news"]);
    expect(await (await http.fetch("/docs")).text()).not.toContain('id="get-v1-games-id-news"');
    expect(await (await http.fetch("/v1/status")).json<{ endpoints: { path: string }[] }>()).not.toHaveProperty(
      "endpoints", expect.arrayContaining([expect.objectContaining({ path: "/v1/games/{id}/news" })]),
    );
    expect(http.events).toEqual([]);
  }
  const http = client("on");
  const doc = await (await http.fetch("/v1/openapi.json")).json();
  expect(doc).toHaveProperty(["paths", "/v1/games/{id}/news", "get", "security"], [{ apiKey: [] }]);
  expect(doc).toHaveProperty(["paths", "/v1/games/{id}/news", "get", "operationId"], "getGameNews");
  expect(await (await http.fetch("/docs")).text()).toContain('id="get-v1-games-id-news"');
  expect(await (await http.fetch("/v1/status")).json()).toHaveProperty(
    "endpoints", expect.arrayContaining([expect.objectContaining({ path: "/v1/games/{id}/news" })]),
  );
});

it("denies Free without spending quota and meters each admitted paid request once", async () => {
  const http = client("on");
  expect((await http.fetch(route())).status).toBe(401);
  for (const plan of ["free", "starter", "pro", "business"] as const) {
    const token = key(plan);
    const usage = async () => (await (await http.fetch("/v1/usage", token)).json<{ quota: { used: number; reserved: number } }>()).quota;
    const counted = async () => { const { used, reserved } = await usage(); return used + reserved; };
    const before = await counted();
    const response = await http.fetch(route(), token);
    const paid = plan !== "free";
    expect(response.status).toBe(paid ? 200 : 403);
    if (paid) expect(response.headers.get("X-Quota-Remaining")).toMatch(/^\d+$/);
    else expect(await response.json()).toHaveProperty("error.code", "entitlement_required");
    expect(await counted()).toBe(before + Number(paid));
    const event = http.events.filter((point) => point.indexes?.[0] === plans.get(plan)!.accountId && point.blobs?.[2] === newsPath);
    expect(event).toHaveLength(1);
    expect(event[0].blobs?.slice(0, 5)).toEqual([
      plans.get(plan)!.keyId, "GET", newsPath, paid ? "ok" : "forbidden", response.headers.get("X-Request-Id"),
    ]);
    expect(event[0].doubles?.[1]).toBe(response.status);
    expect(event[0].doubles?.[3]).toBe(Number(paid));
  }
});

it("resolves merged IDs, follows tied event IDs across apps and scopes cursors to their filter", async () => {
  const http = client("on");
  const first = await http.page(`${route(3)}?kind=patch&limit=1`);
  expect(first).toMatchObject({ game_id: game(1), data: [{ source_url: source(90102, 808) }], next: expect.any(String) });
  const second = await http.page(`${route(3)}?kind=patch&limit=1&cursor=${first.next}`);
  expect(second.data).toEqual([clear]);
  expect(second.next).toEqual(expect.any(String));
  const last = await http.page(`${route(3)}?kind=patch&limit=1&cursor=${second.next}`);
  expect(last).toMatchObject({ game_id: game(1), data: [{ source_url: source(90102, 806) }], next: null });
  const canonical = await http.page(`${route()}?kind=patch`);
  expect(canonical.data.map((item) => item.source_url)).toEqual([source(90102, 808), source(90101, 808), source(90102, 806)]);
  expect((await http.fetch(`${route()}?kind=patch&cursor=${first.next}`, key())).status).toBe(400);
  expect((await http.fetch(`${route(3)}?kind=event&cursor=${first.next}`, key())).status).toBe(400);
});

it("keeps existing history with a Steam app when its catalog mapping changes", async () => {
  const http = client("on");
  const reassign = (id: string) => env.DB.prepare(`UPDATE game_external_ids SET game_id = ?
    WHERE provider = 'steam' AND external_id = '90102'`).bind(id).run();
  await reassign(game(4));
  try {
    const newGame = await http.page(`${route(4)}?kind=patch`);
    expect(newGame.coverage.status).toBe("fresh");
    expect(newGame.data.map((item) => item.source_url)).toEqual([source(90102, 808), source(90102, 806)]);
    expect((await http.page(`${route()}?kind=patch`)).data).toEqual([clear]);
  } finally {
    await reassign(game(3));
  }
});

it("uses the independently established kind for reserved posts and kind filtering", async () => {
  const http = client("on");
  const setDerivedKind = (kind: string) => env.DB.prepare(`UPDATE steam_news_items SET kind = ?
    WHERE appid = 90102 AND event_id = '807'`).bind(kind).run();
  await setDerivedKind("news");
  try {
    expect((await http.page(`${route()}?kind=hotfix`)).data).toEqual([reserved]);
    expect((await http.page(`${route()}?kind=news`)).data.map((item) => item.source_url)).not.toContain(reserved.source_url);
  } finally {
    await setDerivedKind("hotfix");
  }
});

it("reports untracked, pending, verified empty and stale coverage independently of the filter", async () => {
  const http = client("on");
  for (const [suffix, status] of [[4, "untracked"], [5, "fresh"], [6, "stale"], [7, "pending"]] as const) {
    const result = await http.page(`${route(suffix)}?kind=patch`);
    expect(result).toEqual({ game_id: game(suffix), data: [], next: null, coverage: {
      status, last_success_at: suffix === 5 || suffix === 6 ? expect.any(Number) : null,
    } });
  }
  const a = await http.page(route());
  const b = await http.page(`${route()}?kind=hotfix`);
  expect(a.coverage).toEqual(b.coverage);
  expect(b.data).toEqual([reserved]);
});

it("serves the allowlist and reflects a completed takedown on the very next read", async () => {
  const http = client("on");
  const before = await http.page(route());
  expect(before.data).toContainEqual(clear);
  expect(before.data).toContainEqual(reserved);
  expect(before.data).toContainEqual(unresolved);
  expect(before.data).toContainEqual(expect.objectContaining({ title: "This title will be removed" }));
  expect(before.data).toHaveLength(6);

  const request = "/v1/admin/news/takedowns";
  const removed = source(90101, 804);
  const intake = await admin(request, "POST", {
    id: "fixture-paid-news", source_url: removed, appid: 90101, assigned_to: "fixture-operator", received_at: Date.now() - 1_000,
  });
  expect(intake.status).toBe(201);
  const completion = await admin(`${request}/fixture-paid-news/complete`, "POST", {
    completed_by: "fixture-operator", verification_ref: "fixture-reference",
  });
  expect(completion.status).toBe(200);
  const after = await http.page(route());
  expect(after.data.at(-1)).toEqual({ source_url: removed });
  expect(after.data).toHaveLength(6);
  expect(await http.page(`${route()}?kind=news`)).toMatchObject({ data: [], next: null });
  const dated = await http.page(`${route()}?limit=5`);
  expect(dated.next).toEqual(expect.any(String));
  expect(await http.page(`${route()}?limit=5&cursor=${dated.next}`)).toMatchObject({ data: [{ source_url: removed }], next: null });
  expect(JSON.stringify(after)).not.toMatch(/igdb|body_hash|embed|media|excerpt|press|first_paragraph|This title will be removed|This summary will be removed/i);
});

it("omits a rewrite above the 300-character cap and validates the official URL", () => {
  const row = { ...clear, kind: "patch" as const, rights: "clear" as const, changed_value: null };
  const capped = "🕹".repeat(300);
  expect(projectSteamNews(90101, "808", { ...row, summary: capped })).toHaveProperty("summary", capped);
  expect(projectSteamNews(90101, "808", { ...row, summary: capped + "x" })).not.toHaveProperty("summary");
  expect(projectSteamNews(90101, "808", { ...row, source_url: source(90101, 809) })).toBeNull();
});

it("validates malformed inputs and distinguishes unknown catalog IDs", async () => {
  const http = client("on");
  for (const query of ["kind=PATCH", "kind=", "limit=0", "limit=101", "limit=1.5", "limit=01",
    "cursor=", "cursor=malformed", "cursor=e30", "cursor=%2B", `cursor=${"c".repeat(161)}`]) {
    expect((await http.fetch(`${route()}?${query}`, key())).status, query).toBe(400);
  }
  expect((await http.fetch("/v1/games/not-a-game/news", key())).status).toBe(400);
  expect((await http.fetch(route(8), key())).status).toBe(404);
});

it("merges publisher and Steam history on the paid endpoint and pages publisher tombstones", async () => {
  const id = game(8);
  const path = route(8);
  const published = at + 1_000;
  const firstUrl = "https://blog.playstation.com/2026/12/04/marvels-wolverine-patch-2/";
  const secondUrl = "https://blog.playstation.com/2026/12/04/marvels-wolverine-patch-1/";
  const pin = PUBLISHER_SOURCES["playstation-blog"];
  const title = "Marvel’s Wolverine patch";
  await env.DB.batch([
    env.DB.prepare("INSERT INTO games (id,slug,display_name,search_name,display_source) VALUES (?, 'paid-publisher','Wolverine','wolverine','steam')").bind(id),
    env.DB.prepare("INSERT INTO game_external_ids (provider,external_id,game_id) VALUES ('psn','UP9000-PPSA03671_00-MARVELSWOLVERINE',?), ('steam','90108',?)").bind(id, id),
    env.DB.prepare(`INSERT INTO steam_news_items (appid,event_id,game_id,published_at,first_seen_at,natural,title,title_key,
      source_url,kind,facts_kind,api_patch,rights) VALUES (90108,'123',?,?,?,0,'Steam fixture','steam fixture',?,'patch','patch',0,'clear')`)
      .bind(id, published, published, source(90108, 123)),
  ]);
  const rss = `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">
    <channel><link>${pin.channel}</link><language>${pin.locale}</language><atom:link rel="self" href="${pin.feed}"/>
    ${[firstUrl, secondUrl].map((url, i) => `<item><title>${title} ${i}</title><link>${url}</link>
      <pubDate>${new Date(published).toUTCString()}</pubDate><dc:creator>Aaron Jason Espinoza</dc:creator>
      <category>${pin.game.title}</category><category>${pin.publisher}</category></item>`).join("")}</channel></rss>`;
  expect(await pollPublisherNews(env.DB, "playstation-blog", {
    now: Date.now,
    fetch: async (url, init) => {
      expect(url).toBe(pin.feed);
      expect(init.redirect).toBe("manual");
      return new Response(rss, { headers: { "content-type": "application/rss+xml" } });
    },
  })).toBe("ok");
  const http = client("on");
  const page = await http.page(`${path}?limit=1&kind=patch`);
  expect(page.coverage.status).toBe("fresh");
  expect(page.data).toEqual([{ source: "PlayStation Blog", source_url: firstUrl, title: `${title} 0`,
    published_at: published, kind: "patch", version: null, build: null }]);
  const rest = await http.page(`${path}?limit=2&kind=patch&cursor=${page.next}`);
  expect(rest.data.map(item => item.source_url)).toEqual([secondUrl, source(90108, 123)]);
  expect(rest.next).toBeNull();
  const unseen = "https://blog.playstation.com/2026/12/04/marvels-wolverine-unseen/";
  for (const [i, url] of [firstUrl, unseen].entries()) {
    const path = "/v1/admin/news/publisher-takedowns";
    const id = `publisher-paid-fixture-${i}`;
    expect((await admin(path, "POST", { id, assigned_to: "support", received_at: published, source_url: url })).status).toBe(201);
    expect((await admin(`${path}/${id}/complete`, "POST", { completed_by: "support", verification_ref: "fixture-proof" })).status).toBe(200);
  }
  const after = await http.page(path);
  expect(after.data.map(item => item.source_url)).toEqual([secondUrl, source(90108, 123), firstUrl]);
  expect(after.data.at(-1)).toEqual({ source_url: firstUrl });
  expect((await http.page(`${path}?kind=patch`)).data.map(item => item.source_url)).toEqual([secondUrl, source(90108, 123)]);
});
