import { listingSource, signupSource } from "../signup-source";
import { billingConfig, planAmounts } from "../billing";
import { checkoutAdvertised } from "../billing-proof";
import { billingManagementAvailable } from "../billing-portal";
import { cachedPriceHealth } from "../prices/overview";
import { newsPaidReadEnabled, newsWebhooksEnabled, statusEnabled } from "../env";
import { HttpError } from "../http";
import { openApiDocument } from "../openapi";
import { PUBLIC_API_ORIGIN, STAGING_API_ORIGIN } from "../public-api";
import type { BaseContext, Route } from "../routes";
import { signupDelivery } from "../signup";
import {
  assetResponse,
  FAVICON_ICO,
  FAVICON_ICO_PATH,
  FAVICON_SVG,
  FAVICON_SVG_PATH,
  IMAGE_CACHE_SECONDS,
  SHARE_IMAGE,
  SHARE_IMAGE_PATH,
  SITE_CSS,
} from "./assets";
import { coveragePage } from "./coverage";
import { isProductionSite, sitemapResponse } from "./discovery";
import { docsPage } from "./docs";
import { mcpDocsPage } from "./mcp";
import {
  aboutPage,
  contactPage,
  landingPage,
  pricingPage,
  privacyPage,
  termsPage,
  type PricingOptions,
} from "./pages";
import { postmanQuickstart, POSTMAN_QUICKSTART_PATH } from "./postman";
import { PRICE_ALERT_RECEIVER, PRICE_ALERT_RECEIVER_PATH } from "./price-alert-example";
import { PRICE_EXPORT_SAMPLE, PRICE_EXPORT_SAMPLE_PATH } from "./price-export-sample";
import { sdkDownload, sdkRelease } from "./sdk";
import { statusJson, statusPage, storeLaunchState } from "./status";
import { STEAM_WATCHLIST, STEAM_WATCHLIST_FILENAME, STEAM_WATCHLIST_PATH } from "./steam-watchlist";
import { WINTER_SALE_PATH, winterSalePage } from "./winter-sale";

async function pricing(c: BaseContext): Promise<PricingOptions> {
  const config = billingConfig(c.env);
  const checkout = await checkoutAdvertised(c.env, config);
  return {
    amounts: checkout ? await planAmounts(config) : {},
    selfServe: signupDelivery(c.env) !== null,
    checkout,
  };
}

const get = (
  pattern: string,
  handler: (c: BaseContext) => Response | Promise<Response>,
): Route => ({
  method: "GET",
  pattern,
  auth: "public",
  handler: async (c) => handler(c),
});

const statusRoute = (pattern: string, handler: (c: BaseContext) => Promise<Response>) =>
  get(pattern, (c) => {
    if (!statusEnabled(c.env)) throw new HttpError(404, "not_found", "Route not found");
    return handler(c);
  });

const siteOpenApi = (env: BaseContext["env"]) =>
  openApiDocument(statusEnabled(env), newsPaidReadEnabled(env), newsWebhooksEnabled(env));

export const siteRoutes: Route[] = [
  get("/", async (c) =>
    landingPage(c.url.origin, await pricing(c), listingSource(signupSource(c.url.searchParams))),
  ),
  get("/pricing", async (c) =>
    pricingPage(
      await pricing(c),
      billingManagementAvailable(c.env),
      c.url.searchParams.get("upgrade"),
    ),
  ),
  get("/docs", (c) =>
    docsPage(
      c.url.origin,
      siteOpenApi(c.env),
      sdkRelease(c.env.SDK_RELEASE),
      listingSource(signupSource(c.url.searchParams)),
    ),
  ),
  get(POSTMAN_QUICKSTART_PATH, (c) =>
    postmanQuickstart(
      c.env.KEY_ENV === "live" ? PUBLIC_API_ORIGIN : STAGING_API_ORIGIN,
      siteOpenApi(c.env),
    ),
  ),
  get("/sitemap.xml", (c) => {
    if (!isProductionSite(c.url, c.env.KEY_ENV))
      throw new HttpError(404, "not_found", "Route not found");
    return sitemapResponse(statusEnabled(c.env));
  }),
  get("/docs/coverage", async (c) => {
    const health = await cachedPriceHealth(c.env, Date.now()).catch(() => null);
    return coveragePage(c.url.origin, health && storeLaunchState(health), statusEnabled(c.env));
  }),
  get("/docs/mcp", (c) =>
    mcpDocsPage(c.url.origin, listingSource(signupSource(c.url.searchParams))),
  ),
  get(PRICE_ALERT_RECEIVER_PATH, () => {
    const response = assetResponse(PRICE_ALERT_RECEIVER, "text/plain; charset=utf-8");
    response.headers.set("Content-Disposition", 'attachment; filename="price-drop-receiver.mjs"');
    return response;
  }),
  get(PRICE_EXPORT_SAMPLE_PATH, () => {
    const response = assetResponse(PRICE_EXPORT_SAMPLE, "text/plain; charset=utf-8");
    response.headers.set("Content-Disposition", 'attachment; filename="price-export.mjs"');
    return response;
  }),
  get(STEAM_WATCHLIST_PATH, () => {
    const response = assetResponse(STEAM_WATCHLIST, "text/plain; charset=utf-8");
    response.headers.set(
      "Content-Disposition",
      `attachment; filename="${STEAM_WATCHLIST_FILENAME}"`,
    );
    return response;
  }),
  get(WINTER_SALE_PATH, async (c) => {
    const config = billingConfig(c.env);
    return winterSalePage(c.url.origin, {
      selfServe: signupDelivery(c.env) !== null,
      checkout: Boolean(config.prices.starter) && (await checkoutAdvertised(c.env, config)),
      live: c.env.KEY_ENV === "live",
    });
  }),
  get("/sdk/:revision/:file", sdkDownload),
  statusRoute("/status", statusPage),
  statusRoute("/v1/status", statusJson),
  get("/about", () => aboutPage()),
  get("/contact", () => contactPage()),
  get("/terms", () => termsPage()),
  get("/privacy", () => privacyPage()),
  get("/assets/site.css", () => assetResponse(SITE_CSS, "text/css; charset=utf-8")),
  get(SHARE_IMAGE_PATH, () => assetResponse(SHARE_IMAGE, "image/png", IMAGE_CACHE_SECONDS)),
  get(FAVICON_SVG_PATH, () => assetResponse(FAVICON_SVG, "image/svg+xml", IMAGE_CACHE_SECONDS)),
  get(FAVICON_ICO_PATH, () => assetResponse(FAVICON_ICO, "image/x-icon", IMAGE_CACHE_SECONDS)),
];
