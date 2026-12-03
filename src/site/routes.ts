import { billingConfig, checkoutEnabled, planAmounts } from "../billing";
import type { BaseContext, Route } from "../routes";
import { signupDelivery } from "../signup";
import { assetResponse, SITE_CSS } from "./assets";
import { docsPage } from "./docs";
import { aboutPage, contactPage, landingPage, pricingPage, privacyPage, termsPage, type PricingOptions } from "./pages";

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

/** Public marketing, pricing, docs and legal pages. No API key, no quota. */
export const siteRoutes: Route[] = [
  get("/", async (c) => landingPage(c.url.origin, await pricing(c))),
  get("/pricing", async (c) => pricingPage(await pricing(c))),
  get("/docs", (c) => docsPage(c.url.origin)),
  get("/about", () => aboutPage()),
  get("/contact", () => contactPage()),
  get("/terms", () => termsPage()),
  get("/privacy", () => privacyPage()),
  get("/assets/site.css", () => assetResponse(SITE_CSS, "text/css; charset=utf-8")),
];
