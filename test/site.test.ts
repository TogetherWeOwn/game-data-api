import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { load } from "cheerio/slim";
import { decodeHTML } from "entities";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { version as clientVersion } from "../packages/client/package.json";
import { billingConfig, stripeHttp, webhookProofId } from "../src/billing";
import { routes } from "../src/api";
import worker from "../src/index";
import { migrate } from "./helpers";
import {
  checkedAtRule,
  FRESHNESS_ANCHOR,
  freshnessFacts,
  freshnessLine,
  freshnessSection,
} from "../src/site/freshness";
import { customerOperations, docsPage, INTERNAL_OPERATIONS } from "../src/site/docs";
import { decoratePage, escapeHtml, html, igdbGameLink, raw } from "../src/site/html";
import {
  landingPage,
  pricingPage,
  PRIVACY_EFFECTIVE,
  publicPlans,
  TERMS_EFFECTIVE,
} from "../src/site/pages";
import { PRICE_ALERT_RECEIVER, PRICE_ALERT_RECEIVER_PATH } from "../src/site/price-alert-example";

const origin = "https://game-data-api.test";
const realFetch = stripeHttp.fetch;
beforeAll(() => {
  stripeHttp.fetch = async () => Response.json({ error: {} }, { status: 404 });
});
afterAll(() => {
  stripeHttp.fetch = realFetch;
});

const get = (path: string) => exports.default.fetch(`${origin}${path}`);

async function runSaleRecipe(
  fetcher: (input: string, init: RequestInit) => Promise<Response>,
  now = Date.now(),
) {
  const guide = await (await get("/docs/coverage")).text();
  const source = guide.match(
    /aria-labelledby="sale-lows-script"[^>]*><code>([\s\S]*?)<\/code>/,
  )?.[1];
  expect(source).toBeDefined();
  const run = new Function(
    "process",
    "fetch",
    "console",
    "Date",
    `return (async () => {\n${decodeHTML(source!)}\n})();`,
  );
  const FixedDate = class extends Date {
    static now() {
      return now;
    }
  };
  const output: string[] = [];
  const process = {
    env: { GDA_KEY: "fixture-key" },
    argv: ["node", "sale-lows.mjs", "1245620", "steam-winter-2026"],
  };
  await run(process, fetcher, { log: (line: string) => output.push(line) }, FixedDate);
  return JSON.parse(output[0]);
}

describe("search discovery", () => {
  const production = "https://game-data-api-production.5150.workers.dev";
  const acquisition = [
    "/",
    "/docs",
    "/pricing",
    "/docs/coverage",
    "/docs/mcp",
    "/steam-winter-sale",
    "/status",
    "/about",
    "/terms",
  ];
  beforeAll(migrate);
  const fetchSite = (
    url: string,
    keyEnv: "live" | "test",
    extra: Partial<typeof env> = { PUBLIC_STATUS: "on" },
  ) =>
    worker.fetch(
      new Request(url),
      { ...env, KEY_ENV: keyEnv, CF_WEB_ANALYTICS_TOKEN: undefined, ...extra },
      createExecutionContext(),
    );

  it("serves a production sitemap with exactly the public acquisition canonicals", async () => {
    const sitemap = await fetchSite(`${production}/sitemap.xml`, "live");
    expect(sitemap.status).toBe(200);
    expect(sitemap.headers.get("Content-Type")).toBe("application/xml; charset=utf-8");
    expect(sitemap.headers.has("X-Robots-Tag")).toBe(false);
    const xml = await sitemap.text();
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    const urls = Array.from(xml.matchAll(/<loc>(.*?)<\/loc>/g), (match) => match[1]);
    expect(urls).toEqual(acquisition.map((path) => production + path));

    for (const url of urls) {
      const page = await fetchSite(`${url}?utm_source=test`, "live");
      expect(page.status).toBe(200);
      expect(page.headers.has("X-Robots-Tag")).toBe(false);
      const head = (await page.text()).split("</head>")[0];
      expect(head.match(/<link rel="canonical"[^>]+>/g)).toEqual([
        `<link rel="canonical" href="${url}">`,
      ]);
    }

    for (const path of ["/signup", "/signup/verify", "/dashboard", "/contact", "/privacy"]) {
      const page = await fetchSite(production + path, "live");
      const body = await page.text();
      expect(body).not.toContain('rel="canonical"');
      expect(body).not.toContain('property="og:');
    }
  });

  it("leaves /status out of the production sitemap while the status page is closed", async () => {
    const closed = { PUBLIC_STATUS: "off" } as const;
    const xml = await (await fetchSite(`${production}/sitemap.xml`, "live", closed)).text();
    const urls = Array.from(xml.matchAll(/<loc>(.*?)<\/loc>/g), (match) => match[1]);
    expect(urls).toEqual(
      acquisition.filter((path) => path !== "/status").map((path) => production + path),
    );
    expect((await fetchSite(`${production}/status`, "live", closed)).status).toBe(404);
  });

  it("preserves the production request reference on an unknown route", async () => {
    const response = await fetchSite(`${production}/docs/unknown`, "live");
    expect(response.status).toBe(404);
    expect(response.headers.has("X-Robots-Tag")).toBe(false);
    const requestId = response.headers.get("X-Request-Id");
    expect(requestId).toBeTruthy();
    expect(await response.json()).toMatchObject({
      error: { code: "not_found", referenceId: requestId },
    });
  });

  it.each([
    ["https://game-data-api-staging.5150.workers.dev", "test"],
    ["https://ts-game-data-api-search.5150.workers.dev", "test"],
    ["https://alternate.example", "live"],
    [production, "test"],
  ] as const)("keeps %s in %s mode out of indexing", async (host, keyEnv) => {
    for (const path of acquisition) {
      const page = await fetchSite(host + path, keyEnv);
      expect(page.status).toBe(200);
      expect(page.headers.get("X-Robots-Tag")).toBe("noindex");
      const body = await page.text();
      expect(body).not.toContain('rel="canonical"');
      const card = load(body);
      expect(card('meta[property="og:url"]').attr("content")).toBe(host + path);
      expect(card('meta[property="og:image"]').attr("content")).toBe(`${host}/assets/share.png`);
      expect(card('meta[name="twitter:image"]').attr("content")).toBe(`${host}/assets/share.png`);
      if (host !== production)
        expect(body.split("</head>")[0]).not.toContain("game-data-api-production");
    }
    const sitemap = await fetchSite(`${host}/sitemap.xml`, keyEnv);
    expect(sitemap.status).toBe(404);
    expect(sitemap.headers.get("X-Robots-Tag")).toBe("noindex");
  });
});

describe("link previews and icons", () => {
  const production = "https://game-data-api-production.5150.workers.dev";
  beforeAll(migrate);
  const previewed = [
    "/",
    "/pricing",
    "/docs",
    "/steam-winter-sale",
    "/docs/coverage",
    "/docs/mcp",
    "/status",
    "/about",
    "/terms",
  ];
  const fetchProduction = (path: string) =>
    worker.fetch(
      new Request(production + path),
      { ...env, KEY_ENV: "live", PUBLIC_STATUS: "on", CF_WEB_ANALYTICS_TOKEN: undefined },
      createExecutionContext(),
    );

  it.each(previewed)(
    "gives %s a titled card with an image, its canonical URL and icons",
    async (path) => {
      const response = await fetchProduction(`${path}?utm_source=card`);
      expect(response.status).toBe(200);
      const page = load(await response.text());
      const meta = (selector: string) =>
        page(selector)
          .map((_, tag) => page(tag).attr("content"))
          .get();
      const title = page("title").text();
      const description = page('meta[name="description"]').attr("content");
      expect(title).toMatch(/Game Data API/);
      expect(description).toBeTruthy();
      expect(meta('meta[property="og:title"]')).toEqual([title]);
      expect(meta('meta[name="twitter:title"]')).toEqual([title]);
      expect(meta('meta[property="og:description"]')).toEqual([description]);
      expect(meta('meta[name="twitter:description"]')).toEqual([description]);
      expect(meta('meta[property="og:url"]')).toEqual([production + path]);
      expect(page('link[rel="canonical"]').attr("href")).toBe(production + path);
      expect(meta('meta[property="og:image"]')).toEqual([`${production}/assets/share.png`]);
      expect(meta('meta[name="twitter:image"]')).toEqual([`${production}/assets/share.png`]);
      expect(meta('meta[property="og:type"]')).toEqual(["website"]);
      expect(meta('meta[property="og:site_name"]')).toEqual(["Game Data API"]);
      expect(meta('meta[name="twitter:card"]')).toEqual(["summary_large_image"]);
      expect(meta('meta[property="og:image:width"]')).toEqual(["1200"]);
      expect(meta('meta[property="og:image:height"]')).toEqual(["630"]);
      expect(meta('meta[property="og:image:alt"]')).toHaveLength(1);
      expect(
        page('link[rel="icon"]')
          .map((_, tag) => page(tag).attr("href"))
          .get(),
      ).toEqual(["/favicon.svg", "/favicon.ico"]);
      expect(page('head meta[property^="og:"]').length).toBe(page('meta[property^="og:"]').length);
    },
  );

  it("keeps the CSP and cache headers of the pages unchanged", async () => {
    const csp =
      "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
    for (const path of previewed) {
      const response = await fetchProduction(path);
      expect(response.headers.get("Content-Security-Policy")).toBe(csp);
      expect(response.headers.get("Cache-Control")).toBe(
        path === "/status" ? "no-store" : "public, max-age=300",
      );
      expect(response.headers.has("X-Robots-Tag")).toBe(false);
    }
  });

  it("serves the favicon from the Worker", async () => {
    const svg = await fetchProduction("/favicon.svg");
    expect(svg.status).toBe(200);
    expect(svg.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(svg.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(svg.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await svg.text()).toMatch(
      /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 32 32">/,
    );

    const ico = await fetchProduction("/favicon.ico");
    expect(ico.status).toBe(200);
    expect(ico.headers.get("Content-Type")).toBe("image/x-icon");
    expect(ico.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(ico.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const bytes = new DataView(await ico.arrayBuffer());
    expect([bytes.getUint16(0, true), bytes.getUint16(2, true), bytes.getUint16(4, true)]).toEqual([
      0, 1, 3,
    ]);
  });

  it("serves one static share image at the size the cards declare", async () => {
    const response = await fetchProduction("/assets/share.png");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const bytes = new DataView(await response.arrayBuffer());
    expect(bytes.getUint32(0)).toBe(0x89504e47);
    expect([bytes.getUint32(16), bytes.getUint32(20)]).toEqual([1200, 630]);
    expect(bytes.byteLength).toBeLessThan(100_000);
  });

  it("keeps icons and the share image out of indexing on a test site", async () => {
    for (const path of ["/favicon.svg", "/favicon.ico", "/assets/share.png"]) {
      const response = await worker.fetch(
        new Request(`https://game-data-api-staging.5150.workers.dev${path}`),
        { ...env, KEY_ENV: "test" },
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
    }
  });

  it("copies the page's title and description once, without double escaping", async () => {
    const source = new Response(
      '<!doctype html><html><head><title>Tom &amp; Jerry · &lt;Game&gt;</title><meta name="description" content="Say &quot;hi&quot; &amp; it&#39;s fine"></head><body></body></html>',
      {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      },
    );
    const decorated = decoratePage(source, "request", undefined, false, undefined, {
      url: "https://example.test/a",
      image: "https://example.test/share.png",
    });
    const page = load(await decorated.text());
    expect(page('meta[property="og:title"]').attr("content")).toBe("Tom & Jerry · <Game>");
    expect(page('meta[property="og:description"]').attr("content")).toBe('Say "hi" & it\'s fine');
    expect(page('link[rel="canonical"]')).toHaveLength(0);
  });

  it("falls back to the site description for a page without one", async () => {
    const source = new Response(
      "<!doctype html><html><head><title>Plain</title></head><body></body></html>",
      { headers: { "Content-Type": "text/html" } },
    );
    const page = load(
      await decoratePage(source, "request", undefined, false, undefined, {
        url: "https://example.test/",
        image: "https://example.test/share.png",
      }).text(),
    );
    expect(page('meta[property="og:description"]').attr("content")).toMatch(
      /^Official-store game prices/,
    );
  });
});

describe("public site pages", () => {
  it.each([
    "/",
    "/pricing",
    "/docs",
    "/about",
    "/contact",
    "/terms",
    "/privacy",
    "/signup",
    "/signup/verify",
    "/dashboard",
    "/steam-winter-sale",
  ])("loads one Web Analytics beacon with a matching CSP on %s", async (path) => {
    const token = "ab".repeat(16);
    const response = await worker.fetch(
      new Request(`${origin}${path}`),
      { ...env, CF_WEB_ANALYTICS_TOKEN: token },
      createExecutionContext(),
    );
    const csp = response.headers.get("Content-Security-Policy");
    expect(csp).toContain("script-src 'self' https://static.cloudflareinsights.com/beacon.min.js;");
    expect(csp).toContain("connect-src 'self' https://cloudflareinsights.com;");
    expect(csp).toContain("frame-ancestors 'none'");
    const body = await response.text();
    expect(body.match(/data-cf-beacon=/g)).toHaveLength(1);
    expect(body).toContain(
      `<script type="module" fetchpriority="low" src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon="{&quot;token&quot;:&quot;${token}&quot;}"></script>`,
    );
    expect(body).not.toContain("Request ID <code>");
  });

  it.each([
    "/",
    "/pricing",
    "/docs",
    "/docs/coverage",
    "/about",
    "/contact",
    "/terms",
    "/privacy",
    "/steam-winter-sale",
  ])("serves %s as locked-down HTML", async (path) => {
    const response = await get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    const csp = response.headers.get("Content-Security-Policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(response.headers.get("X-Frame-Options")).toBe("DENY");
    const body = await response.text();
    expect(body).toContain('Game IDs: <a href="https://www.igdb.com">IGDB.com</a>');
    if (path === "/contact" || path === "/about") {
      expect(body.split("</main>")[0]).toContain('<a href="https://www.igdb.com">IGDB.com</a>');
    }
    for (const link of ["/about", "/contact", "/terms", "/privacy"])
      expect(body).toContain(`href="${link}"`);
    expect(body).toContain("TWO Gaming LLC");
    const inlineElements: string[] = [];
    await new HTMLRewriter()
      .on("script:not([src]), style, [style]", {
        element(element) {
          inlineElements.push(element.tagName);
        },
      })
      .transform(new Response(body))
      .text();
    expect(inlineElements).toEqual([]);
  });

  it("links the Winter Sale guide, its sample and the Starter entry points", async () => {
    const path = "/steam-winter-sale";
    const DEPLOY_ID = "winter-sale-guide";
    const bindings = { ...env, DEPLOY_ID };
    await env.DB.prepare(
      "INSERT INTO billing_events (id, type, received_at) VALUES (?, 'webhook_proof', ?)",
    )
      .bind(await webhookProofId(billingConfig(bindings), DEPLOY_ID), new Date().toISOString())
      .run();
    const ctx = createExecutionContext();
    const response = await worker.fetch(new Request(origin + path), bindings, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.headers.get("X-Robots-Tag")).toBe("noindex");
    const body = await response.text();
    expect(body).toContain('href="/signup?source=steam-winter-sale-2026">Get a free API key');
    expect(body).toContain(
      'href="/signup?plan=starter&source=steam-winter-sale-2026">Choose Starter',
    );
    expect(body).toContain('datetime="2026-12-17T18:00:00Z"');
    expect(body).toContain('datetime="2027-01-04T18:00:00Z"');
    expect(body).toContain(
      'href="https://partner.steamgames.com/doc/marketing/upcoming_events/2026_winter_sale"',
    );
    expect(body).toContain('href="https://store.steampowered.com/app/1245620/"');
    expect(body).toContain(`${origin}/v1/prices/steam/1245620?region=us`);
    expect(body).toContain('href="/docs#get-v1-prices-store-productid-lows"');
    expect(body).toContain(
      'href="/docs/coverage#sale-lows">Compare Steam lows in the US and Great Britain',
    );
    expect(body).toContain('href="/pricing#upgrade-from-free"');

    expect(await (await get("/")).text()).toContain(`href="${path}"`);
    const docs = await (await get("/docs")).text();
    expect(docs).toContain(`href="${path}"`);
    expect(docs).toContain('id="get-v1-prices-store-productid"');
    expect(docs).toContain('id="get-v1-prices-store-productid-lows"');
    expect(await (await get("/pricing")).text()).toContain('id="upgrade-from-free"');
  });

  it.each([{ BILLING: "off" as const }, { STRIPE_PRICE_STARTER: undefined }])(
    "keeps Free Winter Sale signup available when Starter Checkout is unavailable (%j)",
    async (overrides) => {
      const response = await worker.fetch(
        new Request(`${origin}/steam-winter-sale`),
        { ...env, ...overrides },
        createExecutionContext(),
      );
      const body = await response.text();
      expect(body).toContain('href="/signup?source=steam-winter-sale-2026">Get a free API key');
      expect(body).not.toContain("Choose Starter");
    },
  );

  it("sends Winter Sale evaluators to contact when signup is closed and lists the campaign only in the live sitemap", async () => {
    const production = "https://game-data-api-production.5150.workers.dev";
    const liveEnv = { ...env, KEY_ENV: "live" as const, SIGNUP_DELIVERY: "response" as const };
    const closed = await worker.fetch(
      new Request(`${production}/steam-winter-sale`),
      liveEnv,
      createExecutionContext(),
    );
    expect(closed.headers.get("X-Robots-Tag")).toBeNull();
    const body = await closed.text();
    expect(body).toContain('href="/contact">Request access');
    expect(body).not.toMatch(/href="\/signup[?"]/);
    expect(await (await get("/contact")).text()).toContain('href="mailto:api@togetherweown.com"');

    expect((await get("/sitemap.xml")).status).toBe(404);
    const response = await worker.fetch(
      new Request(`${production}/sitemap.xml`),
      liveEnv,
      createExecutionContext(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/xml; charset=utf-8");
    const sitemap = await response.text();
    expect(sitemap).toContain(
      "<loc>https://game-data-api-production.5150.workers.dev/steam-winter-sale</loc>",
    );
    expect(sitemap).not.toMatch(/\.test|\/signup|\/dashboard/);
  });

  it("serves the stylesheet with a CSS type", async () => {
    const response = await get("/assets/site.css");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/css; charset=utf-8");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await response.text()).toContain("color-scheme: light dark");
  });

  it("links only the configured SDK release and serves its three public files", async () => {
    const revision = "ab".repeat(32);
    const filename = `togetherweown-game-data-client-${clientVersion}.tgz`;
    const path = `/sdk/${revision}`;
    const docs = await worker.fetch(
      new Request(`${origin}/docs`),
      { ...env, SDK_RELEASE: revision },
      createExecutionContext(),
    );
    const body = await docs.text();
    const noSdk = await (await get("/docs")).text();
    expect(noSdk).not.toContain('id="typescript-client"');
    expect(noSdk).not.toContain('href="#typescript-deals"');
    expect(body).toContain(`npm install ${origin}${path}/${filename}`);
    expect(body).toContain("getGameByExternalId");
    expect(body).toContain('id="typescript-deals"');
    expect(body).toContain(
      "cp node_modules/@togetherweown/game-data-client/examples/deals.mts ./deals.mts\nnode deals.mts",
    );
    expect(
      body.match(/<section class="endpoint" id="get-v1-deals">[\s\S]*?<\/section>/)?.[0],
    ).toContain('href="#typescript-deals"');

    for (const [file, type] of [
      [filename, "application/gzip"],
      ["openapi.json", "application/json"],
      ["SHA256SUMS", "text/plain; charset=utf-8"],
    ]) {
      expect(body).toContain(`href="${path}/${file}"`);
      await env.DATA.put(`sdk/${revision}/${file}`, "fixture");
      const response = await get(`${path}/${file}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe(type);
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("Cache-Control")).toContain("immutable");
      if (file === filename)
        expect(response.headers.get("Content-Disposition")).toBe(
          `attachment; filename="${filename}"`,
        );
      expect(new TextDecoder().decode(await response.arrayBuffer())).toBe("fixture");
    }

    await env.DATA.put(`sdk/${revision}/private.json`, "private fixture");
    for (const path of [
      "/sdk/latest/SHA256SUMS",
      `/sdk/${"cd".repeat(32)}/${filename}`,
      `/sdk/${revision}/private.json`,
      `/sdk/${revision}/..%2fprivate.json`,
    ]) {
      const response = await get(path);
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).not.toContain("immutable");
    }
  });

  it("reuses warm SDK files byte for byte and keeps revisions and filenames separate", async () => {
    const revision = "01".repeat(32);
    const next = "02".repeat(32);
    const filename = `togetherweown-game-data-client-${clientVersion}.tgz`;
    const fixtures = new Map([
      [`/sdk/${revision}/${filename}`, Uint8Array.of(0x1f, 0x8b, 0x00, 0xff)],
      [`/sdk/${revision}/openapi.json`, new TextEncoder().encode('{"openapi":"3.1.0"}')],
      [`/sdk/${revision}/SHA256SUMS`, new TextEncoder().encode("first checksums\n")],
      [`/sdk/${next}/${filename}`, Uint8Array.of(0x1f, 0x8b, 0x00, 0xfe)],
    ]);
    for (const [path, bytes] of fixtures) await env.DATA.put(path.slice(1), bytes);

    const gets: string[] = [];
    const data = {
      get(key: string) {
        gets.push(key);
        return env.DATA.get(key);
      },
    } as R2Bucket;
    const download = async (path: string, headers?: HeadersInit) => {
      const ctx = createExecutionContext();
      const response = await worker.fetch(
        new Request(`${origin}${path}`, { headers }),
        { ...env, DATA: data },
        ctx,
      );
      const bytes = new Uint8Array(await response.arrayBuffer());
      await waitOnExecutionContext(ctx);
      return { bytes, response };
    };

    for (const [path, bytes] of fixtures) {
      const cold = await download(path);
      const warm = await download(`${path}?source=test`, {
        Range: "bytes=0-0",
        "If-None-Match": "*",
        Authorization: "Bearer ignored",
      });
      expect(cold.response.status).toBe(200);
      expect(warm.response.status).toBe(200);
      expect(cold.bytes).toEqual(bytes);
      expect(warm.bytes).toEqual(bytes);
      expect(warm.response.headers.get("X-Request-Id")).not.toBe(
        cold.response.headers.get("X-Request-Id"),
      );
      const artifactHeaders = (response: Response) =>
        [...response.headers].filter(([name]) => name !== "x-request-id");
      expect(artifactHeaders(warm.response)).toEqual(artifactHeaders(cold.response));
    }
    expect(gets).toEqual([...fixtures.keys()].map((path) => path.slice(1)));

    const publishedLater = `/sdk/${next}/SHA256SUMS`;
    const missing = await download(publishedLater);
    expect(missing.response.status).toBe(404);
    expect(missing.response.headers.get("Cache-Control")).not.toContain("immutable");
    await env.DATA.put(publishedLater.slice(1), "next checksums\n");
    const published = await download(publishedLater);
    expect(published.response.status).toBe(200);
    expect(new TextDecoder().decode(published.bytes)).toBe("next checksums\n");
    expect(gets.slice(-2)).toEqual([publishedLater.slice(1), publishedLater.slice(1)]);
  });

  it("links the example game to IGDB and sells only our own data", async () => {
    const body = await (await get("/")).text();
    expect(body).toContain(
      '<a class="igdb-link" href="https://www.igdb.com/games/elden-ring">View on IGDB.com</a>',
    );
    expect(body).toContain(`${origin}/v1/games/external/steam/1245620`);
    expect(body.split("</head>")[1]).not.toMatch(/summary|genres|cover_url/);
  });

  it("prices every public plan from the plan catalog and hides the internal plan", async () => {
    const body = await (await get("/pricing")).text();
    expect(publicPlans().map((plan) => plan.id)).toEqual(["free", "starter", "pro", "business"]);
    expect(body).toContain(
      '<th scope="col">Free</th><th scope="col">Starter</th><th scope="col">Pro</th><th scope="col">Business</th>',
    );
    expect(body).not.toContain("Internal");
    expect(body).toContain(
      "Requests per account per month</th><td>10,000</td><td>250,000</td><td>2,000,000</td><td>10,000,000</td>",
    );
    expect(body).toContain(
      "Requests per key per minute</th><td>60</td><td>300</td><td>1,200</td><td>3,000</td>",
    );
    expect(body).toContain(
      "Price history</a></th><td>7 days</td><td>90 days</td><td>365 days</td><td>All recorded history</td>",
    );
    expect(body).toContain("$0 / month");
    expect(body).toContain("Contact us for pricing");
    expect(body).toContain('href="/signup">Get a free key');
    expect(body).toContain(
      "Try prices, price history, ranks and store ID lookups with 10,000 requests a month",
    );
    expect(body).toContain(
      "Account, usage, key management and checkout calls are free and share a separate limit of 120 requests per minute per account.",
    );
    expect(body).toContain("Pro and Business include bulk exports.");
    expect(body).toContain('<a href="/docs/mcp">MCP access for AI agents</a>');
    expect(body).toContain(
      "Price-drop webhooks</a></th><td>—</td><td>5 rules per key and 100 events per key per day",
    );
    expect(body).toContain("over the monthly quota it is <code>quota_exceeded</code>");
    expect(body).toContain("How do I upgrade from Free?");
  });

  it("finds the lowest plan that fits both polling volume and peak minute", async () => {
    const body = await (await get("/pricing")).text();
    const watchlist = body.match(/<h3>Hourly price watchlist<\/h3>[\s\S]*?<\/section>/)?.[0];
    expect(watchlist).toContain("2 batches per region × 2 regions = 4 requests per poll");
    expect(watchlist).toContain(
      "4 requests × 24 polls per day × 31 days = <strong>2,976 requests per month</strong>",
    );
    expect(watchlist).toContain("<strong>4 requests in the peak minute</strong>");
    expect(watchlist).toContain("Lowest eligible plan: <strong>Free</strong>");
    const sync = body.match(/<h3>Two-hour storefront sync<\/h3>[\s\S]*?<\/section>/)?.[0];
    expect(sync).toContain("80 batches per region × 4 regions = 320 requests per poll");
    expect(sync).toContain(
      "320 requests × 12 polls per day × 31 days = <strong>119,040 requests per month</strong>",
    );
    expect(sync).toContain("<strong>320 requests in the peak minute</strong>");
    expect(sync).toContain("Lowest eligible plan: <strong>Pro</strong>");
  });

  it("sends upgrades to contact while Checkout is closed", async () => {
    const pricing = await pricingPage({ amounts: {}, selfServe: true, checkout: false }).text();
    expect(pricing).toContain('href="/signup">Get a free key');
    expect(
      pricing.match(/<td><a class="button secondary" href="\/contact">Contact us<\/a><\/td>/g),
    ).toHaveLength(3);
    expect(pricing).not.toContain("/signup?plan=");
    expect(pricing).toContain("<td>Contact us for pricing</td>".repeat(3));
    expect(pricing).toContain(
      '<a href="/contact">Contact us</a>; self-serve checkout is not open yet.',
    );
    expect(pricing).toContain("links to pricing for the next plan");
  });

  it.each([
    { checkout: false, upgradeHref: "/contact" },
    { checkout: true, upgradeHref: "/dashboard" },
  ])(
    "discloses that Checkout collects no sales tax or VAT when checkout=$checkout",
    async ({ checkout, upgradeHref }) => {
      const response = pricingPage({
        amounts: { starter: "$49 / month" },
        selfServe: true,
        checkout,
      });
      const pricing = load(await response.text());
      expect(pricing("#upgrade-from-free a").attr("href")).toBe(upgradeHref);
      const disclosure = pricing('p:has(a[href="/terms"])');
      expect(disclosure).toHaveLength(1);
      expect(disclosure.text().replace(/\s+/g, " ").trim()).toBe(
        "Prices are in US dollars and exclude any sales tax, VAT or similar tax you may owe. " +
          "We do not collect sales tax or VAT at Checkout. See the Terms.",
      );
    },
  );

  it("offers signup and shows Stripe amounts when self-serve is on", async () => {
    const options = { amounts: { starter: "$49 / month" }, selfServe: true, checkout: true };
    const pricing = await pricingPage(options).text();
    expect(pricing).toContain(
      "Monthly price</th><td>$0 / month</td><td>$49 / month</td>" +
        "<td>Monthly price shown at checkout</td>".repeat(2),
    );
    expect(pricing).toContain('href="/signup">Get a free key');
    expect(pricing).toContain('href="/signup?plan=pro">Choose Pro');
    expect(await landingPage(origin, options).text()).toContain(
      'href="/signup">Get a free API key',
    );
  });

  it("publishes final terms and privacy pages with an effective date, naming TWO Gaming LLC in Texas", async () => {
    for (const [path, effective] of [
      ["/terms", TERMS_EFFECTIVE],
      ["/privacy", PRIVACY_EFFECTIVE],
    ]) {
      const body = await (await get(path)).text();
      expect(body).not.toMatch(/draft/i);
      expect(body).toContain(`Effective ${effective}.`);
      if (path === "/terms") expect(effective).toBe("2026-12-06");
      expect(body).toMatch(/TWO Gaming LLC/);
      expect(body).toMatch(/Texas/);
    }
    const terms = await (await get("/terms")).text();
    expect(terms).toContain("IDs: IGDB.com");
    expect(terms).toContain("Bell County, Texas");
    expect(terms).toContain("OUR TOTAL LIABILITY IS LIMITED");
    const taxSentence =
      "Prices are in US dollars and exclude any sales tax, VAT or similar tax you may owe on your purchase. We do not collect sales tax or VAT at Checkout";
    expect(terms).toContain(taxSentence);
    expect(terms).not.toMatch(/we add|(add|include)s? (any )?tax|tax(es)? (is|are) added/i);
    const pricingBody = await (await get("/pricing")).text();
    expect(pricingBody).toContain(
      "Prices are in US dollars and exclude any sales tax, VAT or similar tax you may owe. We do not collect sales tax or VAT at Checkout.",
    );
    expect(pricingBody).not.toMatch(/we add|(add|include)s? (any )?tax|tax(es)? (is|are) added/i);
    const privacy = await (await get("/privacy")).text();
    expect(privacy).toMatch(/TWO Gaming LLC · <a href="mailto:/);
    expect(privacy).toContain("Kept up to 3 months.");
    expect(privacy).toContain("we send Stripe your email address and account ID");
    expect(privacy).toContain("Usage counters");
    expect(privacy).toContain(
      "the developer listing channel you signed up from (only when you came through a tagged link)",
    );
    expect(privacy).toContain(
      "anonymous daily counts of signup attempts, in total and for each listing channel",
    );
    expect(privacy).toContain(
      "the link record also holds that channel and is deleted with it at the same cleanup",
    );
  });
});

describe("price freshness contract", () => {
  it("pins the public numbers: changing a scheduler constant needs a reviewed wording change", () => {
    expect({ ...freshnessFacts }).toEqual({
      hotHours: 4,
      hotProducts: 500,
      warmHours: 12,
      warmProducts: 5_000,
      dailyHours: 24,
      staleHours: 72,
      saleLookaheadHours: 48,
      watchedPerHour: 400,
      trackedProducts: 10_000,
      openingWarmWithinHours: 6,
      openingWindowHours: 12,
    });
  });

  it("serves the freshness section, the checkedAt rule and the sale guide line with fixed wording", async () => {
    const docs = await (await get("/docs")).text();
    const status =
      "/v1/status" in ((await (await get("/v1/openapi.json")).json()) as { paths: object }).paths;
    const section = freshnessSection(status).toString();
    expect(docs).toContain(section);
    expect(docs).toContain(`id="${FRESHNESS_ANCHOR}">How fresh are prices</h2>`);
    for (const text of [
      "every 4 hours:</strong> the top 500 tracked Steam apps by popularity, and any tracked app whose latest stored price in any region shows a discount or whose sale ends within 48 hours",
      "every 12 hours:</strong> the top 5,000 tracked Steam apps by popularity",
      "All other tracked Steam apps, every 24 hours.</strong> We track up to 10,000 Steam apps",
      "single-game price-alert rule for Steam or any store, on an active key whose plan has webhook deliveries, is read on the HOT cadence in that rule's region, for up to 400 apps an hour per region",
      "Stale after 72 hours:</strong> a price not confirmed for 72 hours is returned as <code>stale</code>",
      "Targets, not guarantees: we start from the Steamworks start time once we confirm it. The top 500 tracked apps are read in the first hourly slot, the next 4,500 within 6 hours, and reads still missing are queued again until 12 hours after the start. The cadence above keeps running throughout; after 12 hours it is the only schedule.",
      "These are targets, not guarantees.",
      "Other stores refresh on their own schedules",
    ])
      expect(section).toContain(text);
    expect(checkedAtRule().toString()).toContain(
      "is the UTC time of our latest successful read of that store for that product and region",
    );
    expect(section).toContain(checkedAtRule().toString());
    expect(freshnessSection(false).toString()).not.toContain("/status");

    const guide = await (await get("/steam-winter-sale")).text();
    expect(guide).toContain(freshnessLine().toString());
    expect(guide).toContain(
      "the top 500 tracked apps in the first hour, the top 5,000 within 6 hours, then every 4, 12 or 24 hours for the up to 10,000 Steam apps we track",
    );
    expect(guide).toContain(`href="/docs#${FRESHNESS_ANCHOR}"`);
  });
});

describe("docs page", () => {
  it("links the price-drop receiver quickstart and serves its runnable source without a key", async () => {
    const docs = await (await get("/docs")).text();
    expect(docs).toContain('href="#price-alert-receiver"');
    expect(docs).toContain(`href="${PRICE_ALERT_RECEIVER_PATH}"`);
    const download = await get(PRICE_ALERT_RECEIVER_PATH);
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(download.headers.get("Content-Disposition")).toBe(
      'attachment; filename="price-drop-receiver.mjs"',
    );
    expect(download.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await download.text()).toBe(PRICE_ALERT_RECEIVER);
  });

  it("links the coverage and paid sale recipes from the quick start and back to the live reference", async () => {
    const docs = await (await get("/docs")).text();
    const quickStart = docs.slice(docs.indexOf('id="quick-start"'), docs.indexOf('id="reference"'));
    expect(quickStart).toContain('href="/docs/coverage"');
    expect(quickStart).toContain('href="/docs/coverage#sale-lows"');

    const guide = await (await get("/docs/coverage")).text();
    expect(guide).toContain(`const origin = &quot;${origin}&quot;`);
    expect(guide).toContain('id="sale-lows"');
    expect(guide).toContain('href="/dashboard?plan=starter">Starter upgrade in the dashboard');
    expect(guide).toContain('href="/docs#historical-lows-upgrade"');
    expect(guide).toContain('href="/steam-winter-sale">Steam Winter Sale developer guide');
    expect(guide).toContain("<code>node sale-lows.mjs 1245620</code>");
    expect(guide).toContain("<code>node sale-lows.mjs 1245620 steam-winter-2026</code>");
    for (const id of [
      "get-v1-games-external-provider-externalid",
      "get-v1-prices-store",
      "get-v1-prices-store-productid-lows",
      "get-v1-prices-store-productid-history",
    ]) {
      expect(guide).toContain(`href="/docs#${id}"`);
      expect(docs).toContain(`id="${id}"`);
    }
    expect(guide).toContain('href="/pricing"');
  });

  it.each([
    [
      403,
      "entitlement_required",
      `Upgrade to Starter and rerun this command with the same GDA_KEY: ${origin}/docs#historical-lows-upgrade`,
      "2026-12-17T17:59:59Z",
    ],
    [
      404,
      "sale_event_not_found",
      "The Steam Winter Sale opens at 2026-12-17T18:00:00.000Z.",
      "2026-12-17T17:59:59Z",
    ],
    [
      404,
      "sale_event_not_found",
      "The Steam Winter Sale opened at 2026-12-17T18:00:00.000Z and is not available yet.",
      "2026-12-17T18:00:00Z",
    ],
    [429, "rate_limited", null, "2026-12-17T17:59:59Z"],
  ] as const)(
    "reports sale lows failures for HTTP %s %s and stops before the next market (%#)",
    async (status, code, advice, at) => {
      const calls: string[] = [];
      const run = runSaleRecipe(async (url) => {
        calls.push(url);
        return Response.json(
          { error: { code, message: "Details" } },
          {
            status,
            headers: {
              "X-Request-Id": "ref-us",
              ...(status === 429 ? { "Retry-After": "12" } : {}),
            },
          },
        );
      }, Date.parse(at));
      await expect(run).rejects.toThrow(
        `US HTTP ${status} ${code}: Details (X-Request-Id=ref-us${status === 429 ? ", Retry-After=12" : ""})`,
      );
      if (advice) await expect(run).rejects.toThrow(advice);
      else await expect(run).rejects.not.toThrow("Upgrade to Starter");
      if (code !== "sale_event_not_found")
        await expect(run).rejects.not.toThrow("Steam Winter Sale");
      expect(calls).toEqual([
        `${origin}/v1/prices/steam/1245620/lows?region=us&event=steam-winter-2026`,
      ]);
    },
  );

  it("keeps untracked markets distinct from a sale without a qualifying low", async () => {
    const calls: string[] = [];
    const report = await runSaleRecipe(async (url, init) => {
      const region = new URL(url).searchParams.get("region")!;
      calls.push(region);
      expect(init.headers).toEqual({ Authorization: "Bearer fixture-key" });
      if (region === "us")
        return Response.json(
          { error: { code: "not_tracked" } },
          {
            status: 404,
            headers: { "X-Request-Id": "ref-us" },
          },
        );
      return Response.json({
        currencies: [
          {
            currency: "GBP",
            exponent: 2,
            allTime: { finalMinor: 1499 },
            days90: null,
            saleEvent: { id: "steam-winter-2026", low: null },
          },
        ],
      });
    });
    expect(calls).toEqual(["us", "gb"]);
    expect(report.markets).toMatchObject([
      { region: "us", status: "not_tracked", requestId: "ref-us" },
      {
        region: "gb",
        currencies: [
          {
            currency: "GBP",
            saleEvent: { low: null },
            saleMinusAllTimeMinor: null,
            saleMinusDays90Minor: null,
          },
        ],
      },
    ]);
  });

  it("renders curl, TypeScript and both Python quickstarts for every customer OpenAPI operation", async () => {
    const response = await get("/docs");
    const body = await response.text();
    expect(body).toContain('<h2 id="quick-start">Quick start</h2>');
    const document = await (await get("/v1/openapi.json")).json();
    const operations = customerOperations(document as never);
    expect(new Set(operations.map((op) => op.operation.operationId)).size).toBe(operations.length);
    const sections = body.split('<section class="endpoint"').slice(1);
    expect(sections).toHaveLength(operations.length);
    for (const section of sections) {
      expect(section).toContain("curl --fail-with-body");
      expect(section).toContain("await fetch(");
      expect(section).toContain("response = requests.");
      expect(section).toContain("urlopen(request, timeout=");
      expect(section).toContain("&quot;User-Agent&quot;: &quot;my-game-app/1.0&quot;");
      if (section.startsWith(' id="get-v1-charts-chart">')) {
        expect(section).toContain("<code>410</code>");
        expect(section).toContain("Use GET /v1/games/{id}/rank and read data.charts");
      } else {
        expect(section).toContain("response example");
      }
      if (section.includes("&quot;igdb_url&quot;")) {
        expect(section).toContain(
          '<a class="igdb-link" href="https://www.igdb.com/games/elden-ring">View on IGDB.com</a>',
        );
      }
    }
    expect(body).toContain(`${origin}/v1/prices/steam/1245620?region=us`);
    expect(body).toContain("/v1/games/${GDA_GAME_ID}/prices?region=us");
    expect(body).toContain("process.env.GDA_GAME_ID!");
    expect(body).toContain("GDA_TARGET_KEY_ID");
    expect(body).toContain("GDA_EXPORT_URL");
    expect(body).toContain('id="bulk-exports"');
    expect(body).toContain(
      '<a class="igdb-link" href="https://www.igdb.com/games/elden-ring">View on IGDB.com</a>',
    );
    expect(body).toContain('<a class="skip-link" href="#main">');
    expect(body).toContain('<h3 id="authentication">Authentication</h3>');
    expect(body).toContain('id="error-quota_exceeded"');
    expect(body).toContain('id="error-chart_list_retired"');
    expect(body).toContain('<h3 id="troubleshooting-1010">');
    expect(body).toContain('href="#troubleshooting-1010"');
    expect(body).not.toContain('<span class="method">GET</span> /v1/games</h3>');
    expect(body).toContain(
      '<span class="method">GET</span> /v1/prices/{store}/{productId}/history',
    );
    expect(body).toContain('<span class="method">POST</span> /v1/keys/{keyId}/rotate');
    expect(body).toContain("<code>region</code>");
    expect(body).not.toContain("/v1/admin");
    expect(body).not.toContain("/v1/ingest");
    expect(body).not.toContain("/v1/billing/webhook");
    expect(body).not.toContain("/v1/ranks/status");
  });

  it("leaves out every route that needs the internal display entitlement", () => {
    const documented = new Set(customerOperations().map((op) => `${op.method} ${op.path}`));
    const internal = routes
      .filter((route) => route.auth === "key" && route.entitlement === "display")
      .map((route) => `${route.method} ${route.pattern.replace(/:(\w+)/g, "{$1}")}`);
    expect(internal.length).toBeGreaterThan(0);
    expect(internal.sort()).toEqual([...INTERNAL_OPERATIONS].sort());
    for (const op of internal) expect(documented.has(op)).toBe(false);
  });

  it("keeps only API-key operations and the documented public ones", () => {
    const ops = customerOperations();
    expect(ops.find((op) => op.path === "/v1/plans")?.auth).toBe("none");
    expect(ops.find((op) => op.path === "/v1/usage")?.auth).toBe("key");
    expect(ops.some((op) => op.path === "/v1/img/{size}/{image_id}")).toBe(false);
    expect(ops.some((op) => op.path === "/docs")).toBe(false);
    const routeId = (method: string, path: string) => `${method} ${path}`;
    const defaultEnv = { ...env, NEWS_PAID_READ: undefined };
    const customerRoutes = routes.filter(
      (route) =>
        route.pattern.startsWith("/v1/") &&
        route.auth === "key" &&
        route.entitlement !== "display" &&
        (route.enabled?.(defaultEnv) ?? true),
    );
    const documentedKeyRoutes = ops
      .filter((op) => op.auth === "key")
      .map((op) => routeId(op.method, op.path));
    expect(documentedKeyRoutes.sort()).toEqual(
      customerRoutes
        .map((route) => routeId(route.method, route.pattern.replace(/:(\w+)/g, "{$1}")))
        .sort(),
    );
  });

  it("documents enum, range and pattern parameters", async () => {
    const document = {
      info: { version: "1" },
      paths: {
        "/v1/x": {
          get: {
            summary: "Uses `code`",
            security: [{ apiKey: [] }],
            parameters: [
              { name: "a", in: "query", schema: { type: "integer", minimum: 1, maximum: 5 } },
              {
                name: "b",
                in: "path",
                required: true,
                schema: { type: "string", pattern: "^[a-z]$" },
              },
              { name: "c", in: "query" },
            ],
          },
        },
      },
    };
    expect(customerOperations(document as never)).toHaveLength(1);
    const body = await docsPage(origin, document as never).text();
    expect(body).toContain("Uses <code>code</code>");
    expect(body).toContain("<td>integer 1–5</td>");
    expect(body).toContain("<code>b</code> (required)");
    expect(body).toContain("string matching ^[a-z]$");
  });
});

describe("html escaping", () => {
  it("escapes interpolated values but not SafeHtml", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;",
    );
    expect(
      html`<p>${"<b>"}${raw("<i>")}${null}${false}${undefined}${[1, "<"]}</p>`.toString(),
    ).toBe("<p>&lt;b&gt;<i>1&lt;</p>");
  });

  it("links only well-formed IGDB game pages", () => {
    expect(igdbGameLink("https://www.igdb.com/games/portal-2").toString()).toContain(
      "View on IGDB.com",
    );
    expect(igdbGameLink("https://evil.example/games/x").toString()).toBe("");
    expect(igdbGameLink(42).toString()).toBe("");
  });
});
