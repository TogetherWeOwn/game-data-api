import type {
  ListingAdapter,
  ListingParse,
  Offer,
  OfferMeta,
  PlanEntry,
  Region,
} from "../../prices/types";
import { classifyHomePage, htmlAttribute, ldJson } from "../home-page";
import { selectByIdentity } from "../select";
import {
  decodeXmlText,
  editionFromTitle,
  groupedNumber,
  HOUR_MS,
  isRecord,
  pricedOffer,
} from "../shared";

const ORIGIN = "https://zapagames.com";
const US = { code: "us", currency: "USD" };
const PRODUCT_ID = /^[1-9][0-9]{0,9}$/;
const SLUG = /^[\p{L}\p{N}][\p{L}\p{N}\p{Pd}]{0,199}$/u;
const LISTS = ["steam", "on-sale", "new-releases", "bestsellers"] as const;
const PAGE_SIZE = 15;

const listEntry = (list: (typeof LISTS)[number]): PlanEntry => ({
  key: `zapagames:us:${list}`,
  url: `${ORIGIN}/games/${list}`,
});
const productUrl = (id: string, slug?: string | null) =>
  slug && SLUG.test(slug) && slug !== "index"
    ? `${ORIGIN}/${encodeURIComponent(slug)}`
    : `${ORIGIN}/index.php?route=product/product&product_id=${id}`;
const detailEntry = (id: string): PlanEntry => ({
  key: `zapagames:us:product:${id}`,
  url: productUrl(id),
});

function dollars(text: string | undefined): number | null {
  const match = /^\s*\$([0-9,]+\.[0-9]{2})\s*$/.exec(text ?? "");
  return match === null ? null : groupedNumber(match[1]);
}

function productSlug(url: string | undefined, id: string): string | undefined {
  if (url === undefined) return undefined;
  const href = decodeXmlText(url);
  if (!href.startsWith(`${ORIGIN}/`)) return undefined;
  const slug = href.slice(ORIGIN.length + 1);
  const idLink = /^index\.php\?route=product\/product&(?:path=[0-9_]+&)?product_id=([0-9]+)$/.exec(
    slug,
  );
  if (idLink?.[1] === id) return "index";
  return SLUG.test(slug) ? slug : undefined;
}

function metadata(title: string, slug: string): OfferMeta {
  const edition = editionFromTitle(title);
  const kind = /\b(?:DLC|soundtrack|season pass|expansion)\b/i.test(title)
    ? "dlc"
    : /\b(?:bundle|collection|pack)\b/i.test(title)
      ? "bundle"
      : edition
        ? "edition"
        : "game";
  return { title, slug, kind, edition };
}

function canonicalLink(html: string) {
  const links = Array.from(html.matchAll(/<link\b[^>]*>/gi), ([tag]) => tag);
  return selectByIdentity(links, "canonical", (tag) => htmlAttribute(tag, "rel"));
}

export function parseZapagamesListing(
  html: string,
  region: Region,
  entry: PlanEntry,
): ListingParse {
  const canon = canonicalLink(html);
  const cards = html.split(/<div class="product-thumb\b[^"]*">/i).slice(1);
  if (
    canon.kind !== "match" ||
    htmlAttribute(canon.value, "href") !== entry.url ||
    !html.includes(`"currency":"${region.currency}"`) ||
    cards.length === 0 ||
    cards.length > PAGE_SIZE
  ) {
    return { offers: [], rejected: [{ productId: "*", reason: "missing Zapagames USD listing" }] };
  }
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  const seen = new Set<string>();
  for (const card of cards) {
    const id = /wishlist\.add\(event,'([0-9]+)'\)/.exec(card)?.[1] ?? "";
    const link = /<h4>\s*(<a\b[^>]*>)([^<]+)<\/a>/i.exec(card);
    const slug = link === null ? undefined : productSlug(htmlAttribute(link[1], "href"), id);
    const title = link === null ? "" : decodeXmlText(link[2]).trim();
    if (!PRODUCT_ID.test(id) || slug === undefined || title === "" || seen.has(id)) {
      rejected.push({ productId: id || "*", reason: "unreadable or duplicate listing product" });
      continue;
    }
    seen.add(id);
    const prices = /<p class="price">([\s\S]*?)<\/p>/i.exec(card)?.[1] ?? "";
    const before = /<span class="price-old">([^<]+)<\/span>/i.exec(prices)?.[1];
    const currentText = /<span class="price">([^<]+)<\/span>/i.exec(prices)?.[1] ?? prices;
    const final = dollars(currentText);
    const initial = before === undefined ? final : dollars(before);
    const offer =
      initial === null || final === null
        ? "missing listing price"
        : pricedOffer(
            id,
            region.currency,
            initial,
            before === undefined ? null : { major: final },
            metadata(title, slug),
          );
    if (typeof offer === "string") rejected.push({ productId: id, reason: offer });
    else offers.push(offer);
  }
  return { offers, rejected };
}

export function parseZapagamesProduct(
  html: string,
  region: Region,
  entry: PlanEntry,
): ListingParse {
  const id = entry.key.split(":").at(-1) ?? "";
  const fail = (reason: string): ListingParse => ({
    offers: [],
    rejected: [{ productId: id, reason }],
  });
  const input = /<input\b[^>]*\bname="product_id"[^>]*>/i.exec(html)?.[0] ?? "";
  if (!PRODUCT_ID.test(id) || htmlAttribute(input, "value") !== id) return fail("wrong product");
  const canon = canonicalLink(html);
  if (canon.kind === "ambiguous") return fail("ambiguous canonical link");
  const canonical = canon.kind === "match" ? htmlAttribute(canon.value, "href") : undefined;
  const models = ldJson(html, "Product");
  const selected = selectByIdentity(models, id, (model) => {
    const key = model.productID;
    if (typeof key === "string" || typeof key === "number") return String(key);
    if (key !== undefined) return undefined;
    if (canonical !== undefined) return model.url === canonical ? id : undefined;
    // Some pages identify their sole model only by the hidden product_id.
    return models.length === 1 || model.url === entry.url ? id : undefined;
  });
  if (selected.kind !== "match") return fail("missing or ambiguous product model");
  const schema = selected.value;
  const slug = productSlug(typeof schema.url === "string" ? schema.url : undefined, id);
  const title = typeof schema.name === "string" ? decodeXmlText(schema.name).trim() : "";
  if (
    slug === undefined ||
    title === "" ||
    !isRecord(schema.offers) ||
    schema.offers.priceCurrency !== region.currency
  ) {
    return fail("missing USD product model");
  }
  const meta = metadata(title, slug);
  const activation =
    /This version of the product (can(?:not|(?:'|&#39;|&#x27;|&apos;)t)? be activated) in\s*<strong>\s*United States\s*<\/strong>/i.exec(
      html,
    );
  if (activation === null) return fail("missing United States activation");
  const stock = /<div class="product__stock\b[^"]*">\s*([^<]+)/i.exec(html)?.[1].trim();
  if (activation[1].toLowerCase() !== "can be activated" || stock === "Out of Stock") {
    return { offers: [{ productId: id, status: "unavailable", meta }], rejected: [] };
  }
  if (stock !== "In Stock" && stock !== "Pre-Order") return fail("unknown availability");
  // The storefront's JSON-LD price can include a different amount.
  const bar = /<div class="product-price">([\s\S]*?)<\/div>/i.exec(html)?.[1] ?? "";
  const final = dollars(/<span class="price-new">([^<]+)<\/span>/i.exec(bar)?.[1] ?? bar);
  const before = /<span class="price-old">([^<]+)<\/span>/i.exec(bar)?.[1];
  const initial = before === undefined ? final : dollars(before);
  if (initial === null || final === null || (before === undefined && bar.includes("price-percent")))
    return fail("invalid product price bar");
  const offer = pricedOffer(
    id,
    region.currency,
    initial,
    before === undefined ? null : { major: final },
    meta,
  );
  return typeof offer === "string" ? fail(offer) : { offers: [offer], rejected: [] };
}

/** The site redirects its page=2 links to page 1. */
export const zapagamesAdapter: ListingAdapter = {
  store: "zapagames",
  mode: "listing",
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: [US],
  productIdPattern: PRODUCT_ID,
  productUrl: (id, _region, slug) => productUrl(id, slug),
  classify: classifyHomePage,
  listingPlan: () => LISTS.map(listEntry),
  parseListing: parseZapagamesListing,
  detailRequest: detailEntry,
  parseDetail: parseZapagamesProduct,
  listingIsSignalOnly: true,
  detailsPerPage: 5,
  signalRevalidateAfterMs: 48 * HOUR_MS,
  sweepEveryMs: 12 * HOUR_MS,
  async canary(read) {
    const failures: string[] = [];
    let productsChecked = 0;
    let storeCalls = 0;
    let saleOffers: ListingParse["offers"] = [];
    for (const list of LISTS) {
      const entry = listEntry(list);
      const listing = parseZapagamesListing(await read(entry), US, entry);
      storeCalls += 1;
      productsChecked += listing.offers.length + listing.rejected.length;
      failures.push(
        ...listing.rejected.map(({ productId, reason }) => `${list} ${productId}: ${reason}`),
      );
      if (listing.offers.length < 10) failures.push(`too few Zapagames products in ${list}`);
      if (list === "on-sale") saleOffers = listing.offers;
    }
    const priced = saleOffers.filter((offer) => offer.status === "priced");
    let agreed = false;
    for (const sample of priced.filter((offer) => offer.discountPercent > 0).slice(0, 3)) {
      const probe = detailEntry(sample.productId);
      const detail = parseZapagamesProduct(await read(probe), US, probe);
      storeCalls += 1;
      productsChecked += 1;
      const selected = selectByIdentity(
        detail.offers,
        sample.productId,
        (offer) => offer.productId,
      );
      const own = selected.kind === "match" ? selected.value : undefined;
      if (own?.status === "unavailable") continue;
      if (
        own?.status !== "priced" ||
        own.finalMinor !== sample.finalMinor ||
        own.initialMinor !== sample.initialMinor
      ) {
        failures.push(`${sample.productId}: Zapagames listing and product prices disagree`);
      } else {
        agreed = true;
      }
      break;
    }
    if (!agreed) failures.push("no US-eligible discounted product validated");
    return { failures, storeCalls, productsChecked };
  },
  catalogHint(productId, meta) {
    if (meta?.title === undefined || (meta.kind !== "game" && meta.kind !== "edition")) return null;
    return { productId, title: meta.title, edition: meta.edition, exactTitle: true };
  },
};
