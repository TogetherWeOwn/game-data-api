import type { BaseContext, Route } from "../routes";
import { assetResponse, SITE_CSS } from "./assets";
import { docsPage } from "./docs";
import { aboutPage, contactPage, landingPage, pricingPage, privacyPage, termsPage, type PricingOptions } from "./pages";

/** Self-serve signup and Stripe prices are not wired on this deployment yet. */
const PRICING: PricingOptions = { amounts: {}, selfServe: false };

const get = (pattern: string, handler: (c: BaseContext) => Response | Promise<Response>): Route => ({
  method: "GET",
  pattern,
  auth: "public",
  handler: async (c) => handler(c),
});

/** Public marketing, pricing, docs and legal pages. No API key, no quota. */
export const siteRoutes: Route[] = [
  get("/", (c) => landingPage(c.url.origin, PRICING)),
  get("/pricing", () => pricingPage(PRICING)),
  get("/docs", (c) => docsPage(c.url.origin)),
  get("/about", () => aboutPage()),
  get("/contact", () => contactPage()),
  get("/terms", () => termsPage()),
  get("/privacy", () => privacyPage()),
  get("/assets/site.css", () => assetResponse(SITE_CSS, "text/css; charset=utf-8")),
];
