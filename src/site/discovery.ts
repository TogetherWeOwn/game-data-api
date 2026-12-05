import { WINTER_SALE_PATH } from "./winter-sale";

export const PRODUCTION_SITE_ORIGIN = "https://game-data-api-production.5150.workers.dev";

const ACQUISITION_PATHS = ["/", "/docs", "/pricing"];
const SITEMAP_PATHS = [...ACQUISITION_PATHS, "/docs/coverage", "/docs/mcp", WINTER_SALE_PATH];

export function isProductionSite(url: URL, keyEnv: "live" | "test"): boolean {
  return keyEnv === "live" && url.origin === PRODUCTION_SITE_ORIGIN;
}

export function acquisitionCanonical(path: string): string | undefined {
  if (ACQUISITION_PATHS.includes(path)) return PRODUCTION_SITE_ORIGIN + path;
}

const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${SITEMAP_PATHS.map((path) => `  <url><loc>${PRODUCTION_SITE_ORIGIN}${path}</loc></url>`).join("\n")}
</urlset>
`;

export function sitemapResponse(): Response {
  return new Response(sitemap, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
