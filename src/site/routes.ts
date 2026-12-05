import { billingConfig, checkoutEnabled, planAmounts } from "../billing";
import { billingManagementAvailable } from "../billing-portal";
import { statusEnabled } from "../env";
import { HttpError } from "../http";
import { openApiDocument } from "../openapi";
import type { BaseContext, Route } from "../routes";
import { signupDelivery } from "../signup";
import { assetResponse, SITE_CSS } from "./assets";
import { coveragePage } from "./coverage";
import { docsPage } from "./docs";
import { mcpDocsPage } from "./mcp";
import { aboutPage, contactPage, landingPage, pricingPage, privacyPage, termsPage, type PricingOptions } from "./pages";
import { PRICE_ALERT_RECEIVER, PRICE_ALERT_RECEIVER_PATH } from "./price-alert-example";
import { sdkDownload, sdkRelease } from "./sdk";
import { statusJson, statusPage } from "./status";
import { WINTER_SALE_PATH, winterSalePage } from "./winter-sale";

const productionOrigin = "https://game-data-api-production.5150.workers.dev";
const sitemapPaths = ["/", "/pricing", "/docs", "/docs/coverage", "/docs/mcp", WINTER_SALE_PATH] as const;
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemapPaths.map((path) => `  <url><loc>${productionOrigin}${path}</loc></url>`).join("\n")}
</urlset>`;

/** Signup and Checkout availability, and display prices read from Stripe (cached). */
async function pricing(c: BaseContext): Promise<PricingOptions> {
  const config = billingConfig(c.env);
  const checkout = checkoutEnabled(config);
  return { amounts: checkout ? await planAmounts(config) : {}, selfServe: signupDelivery(c.env) !== null, checkout };
}

const get = (pattern: string, handler: (c: BaseContext) => Response | Promise<Response>): Route => ({
  method: "GET",
  pattern,
  auth: "public",
  handler: async (c) => handler(c),
});

const statusRoute = (pattern: string, handler: (c: BaseContext) => Promise<Response>) => get(pattern, (c) => {
  if (!statusEnabled(c.env)) throw new HttpError(404, "not_found", "Route not found");
  return handler(c);
});

/** Public marketing, pricing, docs and legal pages. No API key, no quota. */
export const siteRoutes: Route[] = [
  get("/", async (c) => landingPage(c.url.origin, await pricing(c))),
  get("/pricing", async (c) => pricingPage(await pricing(c), billingManagementAvailable(c.env))),
  get("/docs", (c) => docsPage(c.url.origin, openApiDocument(statusEnabled(c.env)), sdkRelease(c.env.SDK_RELEASE))),
  get("/docs/coverage", (c) => coveragePage(c.url.origin)),
  get("/docs/mcp", (c) => mcpDocsPage(c.url.origin)),
  get(PRICE_ALERT_RECEIVER_PATH, () => {
    const response = assetResponse(PRICE_ALERT_RECEIVER, "text/plain; charset=utf-8");
    response.headers.set("Content-Disposition", 'attachment; filename="price-drop-receiver.mjs"');
    return response;
  }),
  get(WINTER_SALE_PATH, (c) => winterSalePage(c.url.origin, signupDelivery(c.env) !== null, c.env.KEY_ENV === "live")),
  get("/sitemap.xml", (c) => {
    if (c.env.KEY_ENV !== "live") throw new HttpError(404, "not_found", "Route not found");
    return assetResponse(sitemap, "application/xml; charset=utf-8");
  }),
  get("/sdk/:revision/:file", sdkDownload),
  statusRoute("/status", statusPage),
  statusRoute("/v1/status", statusJson),
  get("/about", () => aboutPage()),
  get("/contact", () => contactPage()),
  get("/terms", () => termsPage()),
  get("/privacy", () => privacyPage()),
  get("/assets/site.css", () => assetResponse(SITE_CSS, "text/css; charset=utf-8")),
];
