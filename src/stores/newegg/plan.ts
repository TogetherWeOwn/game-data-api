import type { OfferMeta, PlanEntry, Region } from "../../prices/types";

export const NEWEGG_ORIGIN = "https://www.newegg.com";

/** www.newegg.com sells to the US in USD (newegg.ca is a separate store). */
export const NEWEGG_REGIONS: readonly Region[] = [{ code: "us", currency: "USD" }];

/** Newegg's own item numbers for digital games ("32-886-136"); marketplace items differ. */
export const NEWEGG_PRODUCT_ID = /^\d{2}-\d{3}-\d{3}$/;

export const NEWEGG_DEPARTMENT_NVALUE = 100161678;
export const NEWEGG_SOLD_BY_NEWEGG_NVALUE = 8000;
/** "Downloadable Games" department, "Sold by Newegg" (no marketplace sellers). */
const DEPARTMENT = `${NEWEGG_DEPARTMENT_NVALUE} ${NEWEGG_SOLD_BY_NEWEGG_NVALUE}`;

/**
 * The department's Type facet. Points/credits and subscriptions are left out; ~1,800 listings
 * with no Type (of 6,837 on 2026-12-03) are not reachable by type and are skipped.
 */
export const NEWEGG_PARTITIONS = {
  game: { facet: "600555229", kind: "game" },
  dlc: { facet: "600555228", kind: "dlc" },
  mdlc: { facet: "600555231", kind: "dlc" },
  bundle: { facet: "600555230", kind: "bundle" },
} as const satisfies Record<string, { facet: string; kind: OfferMeta["kind"] }>;
export type NeweggPartition = keyof typeof NEWEGG_PARTITIONS;

export const NEWEGG_PAGE_SIZE = 96;
/** Newegg's search stops serving pages past 100. */
export const NEWEGG_MAX_PAGES = 100;

function searchUrl(facets: string, page: number): string {
  return `${NEWEGG_ORIGIN}/p/pl?N=${encodeURIComponent(facets)}&PageSize=${NEWEGG_PAGE_SIZE}&page=${page}`;
}

export function neweggPageEntry(region: Region, partition: NeweggPartition, page: number): PlanEntry {
  return { key: `newegg:${region.code}:${partition}:${page}`, url: searchUrl(`${DEPARTMENT} ${NEWEGG_PARTITIONS[partition].facet}`, page) };
}

/** The whole department, featured order: the canary's second view of the same prices. */
export function neweggDepartmentEntry(): PlanEntry {
  return { key: "newegg:canary:department", url: searchUrl(DEPARTMENT, 1) };
}

/** `newegg:<region>:<partition>:<page>` → partition and page, or null. */
export function neweggPageOf(key: string): { partition: NeweggPartition; page: number } | null {
  const match = /^newegg:[a-z]{2}:([a-z]+):([1-9][0-9]{0,2})$/.exec(key);
  if (match === null || !Object.hasOwn(NEWEGG_PARTITIONS, match[1])) return null;
  return { partition: match[1] as NeweggPartition, page: Number(match[2]) };
}

export function neweggListingPlan(region: Region): PlanEntry[] {
  return (Object.keys(NEWEGG_PARTITIONS) as NeweggPartition[]).map((partition) => neweggPageEntry(region, partition, 1));
}

/** Newegg-sold items live at /p/N82E168<item digits>; the store redirects to the slugged page. */
export function neweggProductUrl(productId: string): string {
  return NEWEGG_PRODUCT_ID.test(productId) ? `${NEWEGG_ORIGIN}/p/N82E168${productId.replace(/-/g, "")}` : `${NEWEGG_ORIGIN}/`;
}
