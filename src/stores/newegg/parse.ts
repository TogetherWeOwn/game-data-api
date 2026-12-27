import { FetchFailure } from "../../prices/types";
import type { ListingParse, Offer, OfferMeta, Region, ResponseClass } from "../../prices/types";
import type { PlanEntry } from "../../prices/types";
import { selectByIdentity } from "../select";
import { editionFromTitle, isRecord, parseJson, pricedOffer } from "../shared";
import {
  NEWEGG_DEPARTMENT_NVALUE,
  NEWEGG_MAX_PAGES,
  NEWEGG_PAGE_SIZE,
  NEWEGG_PARTITIONS,
  NEWEGG_PRODUCT_ID,
  NEWEGG_SOLD_BY_NEWEGG_NVALUE,
  neweggPageEntry,
  neweggPageOf,
} from "./plan";

/*
 * A search page embeds its results as `window.__initialState__ = { TotalItemCount, Products: [
 *   { ItemCell: { Item: "32-886-136", Description: { Title }, UnitCost, FinalPrice, Instock,
 *     Seller: { SellerId, SellerName } } } ], ToolBar: [{ NValue }], Breadcrumbs: [{ NValue }] }</script>`.
 * ToolBar lists the selected facets and Breadcrumbs the department; the page number is only in the
 * canonical link (`page=N`, absent on page 1), and a page past the end is served as the last page. `UnitCost` is the regular price and `FinalPrice` the
 * price now (UnitCost less any instant saving), in USD. Promo-code savings are not applied. No sale
 * end is published.
 */

export function neweggState(html: string): Record<string, unknown> | null {
  // The page also reads the state elsewhere (`var state=window.__initialState__;`): find the assignment.
  const assignment = /window\.__initialState__\s*=\s*\{/.exec(html);
  if (assignment === null) return null;
  const open = assignment.index + assignment[0].length - 1;
  const end = html.indexOf("</script>", open);
  if (end === -1) return null;
  const state = parseJson(html.slice(open, end).trim().replace(/;$/, ""));
  return isRecord(state) ? state : null;
}

export function neweggTitle(title: string): string {
  return title
    .replace(/\s*\[[^\]]*\]\s*$/, "")
    .replace(
      /\s+-\s+(?:PC|Windows(?: 10| 11)?|Mac|Xbox[^-]*|Steam|Epic)(?:\s*\/\s*[^-]+)?\s*$/i,
      "",
    )
    .trim();
}

function parseItem(
  cell: Record<string, unknown>,
  region: Region,
  kind: OfferMeta["kind"],
): Offer | { productId: string; reason: string } | null {
  if (
    isRecord(cell.Seller) &&
    [cell.Seller.SellerId, cell.Seller.SellerName].some(
      (value) => typeof value === "string" && value !== "",
    )
  )
    return null;
  const productId = typeof cell.Item === "string" ? cell.Item : "";
  if (!NEWEGG_PRODUCT_ID.test(productId))
    return { productId: productId || "(missing id)", reason: "bad_id" };
  const description = isRecord(cell.Description) ? cell.Description : {};
  if (typeof description.Title !== "string" || description.Title.trim() === "")
    return { productId, reason: "missing_title" };
  const title = neweggTitle(description.Title);
  const edition = kind === "game" ? editionFromTitle(title) : undefined;
  const meta: OfferMeta = {
    title,
    kind: edition === undefined ? kind : "edition",
    ...(edition && { edition }),
  };
  if (cell.Instock === false || cell.Active === "0")
    return { productId, status: "unavailable", meta };
  const { UnitCost: regular, FinalPrice: now } = cell;
  if (typeof regular !== "number" || typeof now !== "number" || !(regular > 0) || now < 0)
    return { productId, reason: "bad_price" };
  const offer = pricedOffer(
    productId,
    region.currency,
    regular,
    now === regular ? null : { major: now },
    meta,
  );
  return typeof offer === "string" ? { productId, reason: offer } : offer;
}

export interface NeweggExpectation {
  facets: readonly number[];
  page: number;
}

function nValues(list: unknown): number[] {
  return Array.isArray(list)
    ? list.flatMap((entry) =>
        isRecord(entry) && typeof entry.NValue === "number" ? [entry.NValue] : [],
      )
    : [];
}

function canonicalPage(html: string): number | null {
  const link = /<link rel="canonical" href="([^"]*)"/.exec(html);
  if (link === null) return null;
  const page = /[?&;]page=([0-9]+)/.exec(link[1]);
  return page === null ? 1 : Number(page[1]);
}

export function parseNeweggPage(
  html: string,
  region: Region,
  kind: OfferMeta["kind"],
  expected: NeweggExpectation,
): ListingParse & { total: number } {
  const state = neweggState(html);
  if (
    state === null ||
    !Array.isArray(state.Products) ||
    typeof state.TotalItemCount !== "number"
  ) {
    throw new FetchFailure("broken_newegg_no_search_state", false);
  }
  const want = [NEWEGG_SOLD_BY_NEWEGG_NVALUE, ...expected.facets].sort((a, b) => a - b).join(",");
  const got = nValues(state.ToolBar)
    .sort((a, b) => a - b)
    .join(",");
  if (got !== want) throw new FetchFailure(`broken_newegg_facets_${got}_expected_${want}`, false);
  if (nValues(state.Breadcrumbs).at(-1) !== NEWEGG_DEPARTMENT_NVALUE)
    throw new FetchFailure("broken_newegg_department", false);
  const total = state.TotalItemCount;
  const pastEnd = total <= (expected.page - 1) * NEWEGG_PAGE_SIZE;
  const page = canonicalPage(html);
  if (page !== expected.page) {
    if (page !== null && page < expected.page && pastEnd)
      return { offers: [], rejected: [], total };
    throw new FetchFailure(
      `broken_newegg_page_${page ?? "unknown"}_expected_${expected.page}`,
      false,
    );
  }
  if (state.Products.length === 0 && !pastEnd)
    throw new FetchFailure(`broken_newegg_empty_page_of_${total}`, false);
  const offers: Offer[] = [];
  const rejected: { productId: string; reason: string }[] = [];
  const candidates: Offer[] = [];
  for (const product of state.Products) {
    // Newegg's own combos (several items sold together) carry a ComboCell and no item price.
    if (
      isRecord(product) &&
      product.ItemCell == null &&
      (product.IsCombo === true || isRecord(product.ComboCell))
    )
      continue;
    const cell = isRecord(product) && isRecord(product.ItemCell) ? product.ItemCell : null;
    const parsed =
      cell === null
        ? { productId: "(no item cell)", reason: "bad_entry" }
        : parseItem(cell, region, kind);
    if (parsed === null) continue;
    if ("reason" in parsed) rejected.push(parsed);
    else candidates.push(parsed);
  }
  for (const [productId, rows] of Map.groupBy(candidates, (row) => row.productId)) {
    const price = selectByIdentity(
      rows,
      productId,
      (row) => row.productId,
      (a, b) =>
        a.status === b.status &&
        (a.status !== "priced" ||
          (b.status === "priced" &&
            a.initialMinor === b.initialMinor &&
            a.finalMinor === b.finalMinor)),
    );
    if (price.kind !== "match") {
      rejected.push({ productId, reason: "conflicting_prices" });
      continue;
    }
    const titles = new Set(rows.flatMap(({ meta }) => (meta?.title ? [meta.title] : [])));
    if (titles.size > 1) {
      const catalogTitles = [...titles]
        .sort()
        .map((title) => ({ title, edition: editionFromTitle(title) }));
      offers.push({ ...price.value, meta: { kind, catalogTitles } });
    } else offers.push(price.value);
  }
  return { offers, rejected, total };
}

export function parseNeweggListing(html: string, region: Region, entry: PlanEntry): ListingParse {
  const at = neweggPageOf(entry.key);
  if (at === null) throw new Error(`not a newegg listing key: ${entry.key}`);
  const partition = NEWEGG_PARTITIONS[at.partition];
  const { offers, rejected, total } = parseNeweggPage(html, region, partition.kind, {
    facets: [Number(partition.facet)],
    page: at.page,
  });
  const parsed: ListingParse = { offers, rejected };
  if (offers.length === 0 && rejected.length === 0) parsed.confirmedEmpty = true;
  if (at.page !== 1) return parsed;
  const pages = Math.min(NEWEGG_MAX_PAGES, Math.ceil(total / NEWEGG_PAGE_SIZE));
  const next = Array.from({ length: Math.max(0, pages - 1) }, (_, index) =>
    neweggPageEntry(region, at.partition, index + 2),
  );
  return { ...parsed, ...(next.length > 0 && { next }) };
}

export function classifyNewegg(response: {
  status: number;
  location: string | null;
  body: string;
}): ResponseClass {
  if (
    [403, 429, 503].includes(response.status) ||
    (response.status >= 300 && response.status < 400)
  )
    return "blocked";
  if (
    /<title>\s*(?:Are you a human|Just a moment|Access Denied)/i.test(response.body) ||
    /\bcf-chl-|captcha/i.test(response.body.slice(0, 20_000))
  )
    return "blocked";
  if (response.status !== 200) return "broken";
  return /window\.__initialState__\s*=\s*\{/.test(response.body) ? "ok" : "broken";
}
