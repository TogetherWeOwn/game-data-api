import { currencyExponent, writtenFraction } from "../../prices/money";
import type {
  KnownProduct,
  ListingParse,
  Offer,
  OfferMeta,
  PlanEntry,
  PricedOffer,
  Region,
} from "../../prices/types";
import { isRecord, parseJson, pricedOffer } from "../shared";
import {
  FORTUNA_BATCH,
  FORTUNA_INDEX_PAGE,
  FORTUNA_PRODUCT_ID,
  fortunaIndexEntry,
  fortunaPriceEntry,
} from "./plan";

const KINDS: Readonly<Record<string, OfferMeta["kind"]>> = {
  base_game: "game",
  edition: "edition",
  dlc: "dlc",
};

/**
 * The amount the storefront shows: a sale price is stored unrounded (34.99 at 10% off is
 * 31.491), and the page formats it with Intl to the currency's decimals, rounding half away from
 * zero on the number's shortest decimal form (1.035 shows as 1.04), and floors zero-decimal
 * currencies first. Returned in minor units.
 */
export function fortunaShownMinor(amount: number, currency: string): number | null {
  const exponent = currencyExponent(currency);
  if (exponent === null || !Number.isFinite(amount) || amount < 0) return null;
  if (exponent === 0) {
    const minor = Math.floor(amount + 1e-6);
    return amount > 0 && minor === 0 ? null : minor;
  }
  const decimal = /^(\d+)(?:\.(\d+))?$/.exec(String(amount));
  if (decimal === null) return null;
  const fraction = (decimal[2] ?? "").padEnd(exponent + 1, "0");
  const minor = Number(decimal[1]) * 10 ** exponent + Number(fraction.slice(0, exponent));
  const rounded = Number(fraction[exponent]) >= 5 ? minor + 1 : minor;
  return amount > 0 && rounded === 0 ? null : rounded;
}

function shownMajor(amount: number, currency: string): number | null {
  const minor = fortunaShownMinor(amount, currency);
  const exponent = currencyExponent(currency);
  return minor === null || exponent === null ? null : minor / 10 ** exponent;
}

/**
 * Products out of stock are unavailable everywhere; the rest go to price batches, keyed by their
 * exact title (the batch matches it byte for byte: "Biped 2 " with its space). Two products sharing
 * a title cannot be told apart there, so neither is priced (none did on 2026-12-03).
 */
export function parseFortunaIndex(
  body: string,
  region: Region,
  entry: PlanEntry,
): ListingParse & { listed?: number } {
  const json = parseJson(body);
  if (!isRecord(json) || !Array.isArray(json.hits)) {
    return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable catalog index" }] };
  }
  const page = typeof json.page === "number" ? json.page : 0;
  // At the page size Algolia served, which an index setting can cap below the one asked for.
  const perPage =
    typeof json.hitsPerPage === "number" && json.hitsPerPage > 0
      ? json.hitsPerPage
      : FORTUNA_INDEX_PAGE;
  if (json.hits.length === 0 && typeof json.nbHits === "number" && json.nbHits > page * perPage) {
    return {
      offers: [],
      rejected: [{ productId: entry.key, reason: "empty index page of a listed catalog" }],
    };
  }
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  const byTitle = new Map<string, KnownProduct[]>();
  for (const hit of json.hits) {
    if (!isRecord(hit) || hit.is_active === false) continue;
    const slug = typeof hit.slug === "string" ? hit.slug : "";
    const title = typeof hit.title === "string" ? hit.title : "";
    if (!FORTUNA_PRODUCT_ID.test(slug) || title.trim() === "") continue;
    const product: KnownProduct = {
      id: slug,
      title: title.trim(),
      slug,
      kind: KINDS[String(hit.product_category)],
    };
    if (hit.in_stock !== true) {
      offers.push({ productId: slug, status: "unavailable", meta: meta(product) });
      continue;
    }
    byTitle.set(title, [...(byTitle.get(title) ?? []), product]);
  }
  const known: [string, KnownProduct][] = [];
  for (const [title, products] of byTitle)
    if (products.length === 1) known.push([title, products[0]]);
  const next: PlanEntry[] = [];
  if (typeof json.nbPages === "number" && page + 1 < json.nbPages)
    next.push(fortunaIndexEntry(region, page + 1));
  for (let start = 0; start < known.length; start += FORTUNA_BATCH) {
    next.push(
      fortunaPriceEntry(
        region,
        page,
        start / FORTUNA_BATCH,
        Object.fromEntries(known.slice(start, start + FORTUNA_BATCH)),
      ),
    );
  }
  return {
    offers,
    rejected,
    next,
    listed: typeof json.nbHits === "number" ? json.nbHits : undefined,
  };
}

function meta(product: KnownProduct): OfferMeta {
  return {
    title: product.title,
    slug: product.slug,
    ...(product.kind ? { kind: product.kind } : {}),
  };
}

export function fortunaOffer(
  record: Record<string, unknown>,
  product: KnownProduct,
  region: Region,
): PricedOffer | string {
  if (record.currency_code !== region.currency)
    return `currency ${String(record.currency_code)} for ${region.currency}`;
  const base =
    typeof record.base_srp === "number" ? shownMajor(record.base_srp, region.currency) : null;
  if (base === null || base <= 0) return "missing base price";
  const rate = record.discount_rate ?? 0;
  if (typeof rate !== "number" || !(rate >= 0 && rate <= 100)) return "unreadable discount rate";
  const discounted = record.discounted_srp ?? null;
  const sale = typeof discounted === "number" ? shownMajor(discounted, region.currency) : null;
  if (rate > 0 ? sale === null : discounted !== null && sale !== base)
    return "unreadable sale price";
  // The batch names no sale end; the engine keeps one another read recorded.
  const offer = pricedOffer(
    product.id,
    region.currency,
    base,
    rate > 0 && sale !== null ? { major: sale } : null,
    meta(product),
    { allowFree: rate === 100 },
  );
  if (typeof offer === "string") return offer;
  // The store works the sale price out from the rate, so they agree to a point or a rounded cent.
  // Either limit can fall on any fraction, so this compares whole numbers and never a rounded one.
  const { initialMinor, finalMinor } = offer;
  const [top, bottom] = writtenFraction(record, "discount_rate", rate);
  const gap = BigInt(100 * (finalMinor - initialMinor)) * bottom + BigInt(initialMinor) * top;
  const limit = BigInt(Math.max(100, initialMinor)) * bottom;
  return gap > limit || gap < -limit ? "discount_mismatch" : offer;
}

/**
 * Titles asked for but not answered are not sold in this country. The store answers each title with
 * its own spelling, so an answer for a title not asked is ignored.
 */
export function parseFortunaPrices(body: string, region: Region, entry: PlanEntry): ListingParse {
  const json = parseJson(body);
  const known = entry.known ?? {};
  if (!Array.isArray(json))
    return { offers: [], rejected: [{ productId: entry.key, reason: "unreadable price batch" }] };
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  const answered = new Set<string>();
  for (const record of json) {
    if (!isRecord(record) || typeof record.product_title !== "string") continue;
    const product = Object.hasOwn(known, record.product_title)
      ? known[record.product_title]
      : undefined;
    if (product === undefined || answered.has(record.product_title)) continue;
    answered.add(record.product_title);
    const offer = fortunaOffer(record, product, region);
    if (typeof offer === "string") rejected.push({ productId: product.id, reason: offer });
    else offers.push(offer);
  }
  const empty = answered.size === 0 && Object.keys(known).length > 0;
  for (const [title, product] of Object.entries(known)) {
    if (answered.has(title)) continue;
    if (empty) rejected.push({ productId: product.id, reason: "batch answered empty" });
    else offers.push({ productId: product.id, status: "unavailable", meta: meta(product) });
  }
  return { offers, rejected };
}
