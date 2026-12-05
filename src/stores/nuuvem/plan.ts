import type { PlanEntry, Region } from "../../prices/types";

export const NUUVEM_REGIONS: readonly Region[] = [
  { code: "br", currency: "BRL" },
  { code: "us", currency: "USD" },
];

const ORIGIN = "https://www.nuuvem.com";
const LOCALES: Readonly<Record<string, string>> = { br: "br-en", us: "us-en" };
const MAX_CAMPAIGNS = 16;
const HTTP = { headers: { Accept: "text/html", "User-Agent": "GameDataAPI/0.1 (+https://game-data-api-production.5150.workers.dev/docs)" } };

export const NUUVEM_PRODUCT_ID = /^[0-9a-f]{24}$/;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,198}[a-z0-9])?$/;
export const isSlug = (value: string) => SLUG.test(value);

function storefront(region: string): string {
  const locale = LOCALES[region];
  if (locale === undefined) throw new Error(`not a nuuvem region: ${region}`);
  return `${ORIGIN}/${locale}`;
}

/** Bundles keep their own path (`bundle/<slug>` as the stored slug). */
export function nuuvemProductUrl(region: string, slug?: string | null): string {
  const base = storefront(region);
  if (!slug) return `${base}/catalog`;
  return slug.startsWith("bundle/") ? `${base}/${slug}` : `${base}/item/${slug}`;
}

export const homeEntry = (region: Region): PlanEntry => ({
  key: `nuuvem:${region.code}:home`,
  url: storefront(region.code),
  init: HTTP,
});

export const sellersEntry = (region: Region): PlanEntry => ({
  key: `nuuvem:${region.code}:best-sellers`,
  url: `${storefront(region.code)}/home/best-sellers`,
  init: HTTP,
});

/** Use only the product campaigns exposed by the current regional homepage. Keep the storefront's query. */
export function campaignEntries(body: string, region: Region): PlanEntry[] {
  const prefix = `${storefront(region.code)}/home/highlights/`;
  const entries = new Map<string, PlanEntry>();
  for (const [, id, url] of body.matchAll(/<div\s+id="campaign-([0-9a-f]{24})"[^>]{0,3000}\bdata-nuuvem-lazy-load-url="([^"]+)"/g)) {
    const path = `${prefix}${id}?`;
    if (!url.startsWith(path)) continue;
    const query = url.slice(path.length);
    if (!/^(?:exclude%5B%5D=[0-9a-f]{24}&amp;){0,24}valid_until=[0-9]{10}$/.test(query)) continue;
    entries.set(id, { key: `nuuvem:${region.code}:campaign:${id}`, url: url.replaceAll("&amp;", "&"), init: HTTP });
    if (entries.size === MAX_CAMPAIGNS) break;
  }
  return [...entries.values()];
}
