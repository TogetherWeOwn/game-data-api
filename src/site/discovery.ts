import { WINTER_SALE_PATH } from "./winter-sale";

export const PRODUCTION_SITE_ORIGIN = "https://game-data-api-production.5150.workers.dev";

/** Pages a visitor can land on from a listing or a link: each has a canonical URL, a link preview and a sitemap entry. */
const ACQUISITION_PATHS = ["/", "/docs", "/pricing", "/docs/coverage", "/docs/mcp", WINTER_SALE_PATH, "/status", "/about", "/terms"];

export function isProductionSite(url: URL, keyEnv: "live" | "test"): boolean {
  return keyEnv === "live" && url.origin === PRODUCTION_SITE_ORIGIN;
}

export function isAcquisitionPath(path: string): boolean {
  return ACQUISITION_PATHS.includes(path);
}

/** `/status` is a 404 while the deploy keeps it closed, so the sitemap lists it only when it answers. */
export function sitemapResponse(statusOpen: boolean): Response {
  const paths = ACQUISITION_PATHS.filter((path) => path !== "/status" || statusOpen);
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${paths.map((path) => `  <url><loc>${PRODUCTION_SITE_ORIGIN}${path}</loc></url>`).join("\n")}
</urlset>
`;
  return new Response(sitemap, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
