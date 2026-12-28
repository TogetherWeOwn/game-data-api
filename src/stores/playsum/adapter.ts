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
  HOUR_MS,
  isRecord,
  parseJson,
  pricedOffer,
} from "../shared";

const ORIGIN = "https://store.playsum.live";
const US = { code: "us", currency: "USD" };
const PRODUCT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PRODUCT_PATH = /^\/product\/([a-f0-9-]+)\/([a-z0-9][a-z0-9-]{0,199})$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,199}$/;
const PAGE_SIZE = 24;
const MAX_OFFSET = 24 * 199;

const pageEntry = (offset = 0): PlanEntry => ({
  key: `playsum:us:offset:${offset}`,
  url: `${ORIGIN}/search${offset === 0 ? "" : `?offset=${offset}`}`,
});

function productUrl(id: string, slug?: string | null): string {
  return `${ORIGIN}/product/${id}${slug && SLUG.test(slug) ? `/${slug}` : ""}`;
}

function productPath(url: unknown): RegExpExecArray | null {
  return typeof url === "string" && url.startsWith(`${ORIGIN}/`)
    ? PRODUCT_PATH.exec(url.slice(ORIGIN.length))
    : null;
}

/** Astro's tag 0 wraps primitive values and plain objects. Other tags aren't price fields. */
function scalar(value: unknown): unknown {
  return Array.isArray(value) && value.length === 2 && value[0] === 0 ? value[1] : undefined;
}

function readModels(
  html: string,
  component: "ProductCard" | "ProductMediaGallery",
): Record<string, unknown>[] {
  const models: Record<string, unknown>[] = [];
  for (const [tag] of html.matchAll(/<astro-island\b[^>]*>/gi)) {
    if (!htmlAttribute(tag, "component-url")?.startsWith(`/_astro/${component}.`)) continue;
    const props = parseJson(decodeXmlText(htmlAttribute(tag, "props") ?? ""));
    const data = isRecord(props) ? scalar(props.product) : undefined;
    models.push(isRecord(data) ? data : {});
  }
  return models;
}

function parseOffer(
  model: Record<string, unknown>,
  id: string,
  slug: string,
  region: Region,
  publicPrice: unknown,
  fetchedAt?: number,
): Offer | string {
  const title = scalar(model.name);
  if (typeof title !== "string" || title.trim() === "") return "missing title";
  if (scalar(model.currency) !== region.currency) return "unexpected currency";
  const edition = editionFromTitle(title);
  const kind = scalar(model.isDlc) === true ? "dlc" : edition === undefined ? "game" : "edition";
  const meta: OfferMeta = { slug, title, kind, edition };
  const stock = scalar(model.stockStatus);
  const disabled = scalar(model.ordersDisabled);
  if (typeof disabled !== "boolean") return "missing order status";
  if (stock === "OUT_OF_STOCK" || disabled) return { productId: id, status: "unavailable", meta };
  if (scalar(model.upcoming) === true && scalar(model.preOrder) !== true)
    return { productId: id, status: "no_price", meta };
  if (stock !== "IN_STOCK") return "unrecognized stock status";
  const regular = scalar(model.price);
  const sale = scalar(model.discountPrice);
  if (typeof regular !== "number" || (sale !== null && typeof sale !== "number"))
    return "invalid amounts";
  if (sale === null || sale === regular)
    return pricedOffer(id, region.currency, regular, null, meta);
  const rawEnd = scalar(model.discountEndDate);
  const rawStart = scalar(model.discountStartDate);
  const end = typeof rawEnd === "string" ? Date.parse(rawEnd) : NaN;
  const start = typeof rawStart === "string" ? Date.parse(rawStart) : NaN;
  if (!Number.isFinite(end) || !Number.isFinite(start) || end <= start) return "invalid sale dates";
  if (fetchedAt !== undefined && (start > fetchedAt || end <= fetchedAt)) {
    return publicPrice === regular
      ? pricedOffer(id, region.currency, regular, null, meta)
      : "sale outside its published window";
  }
  return pricedOffer(id, region.currency, regular, { major: sale, endsAt: end }, meta);
}

export function parsePlaysumPage(
  html: string,
  region: Region,
  entry: PlanEntry,
  fetchedAt?: number,
): ListingParse {
  const offset = Number(entry.key.split(":").at(-1));
  const results = ldJson(html, "SearchResultsPage")
    .map((page) => page.mainEntity)
    .filter(isRecord);
  const list = selectByIdentity(results, "ItemList", (data) =>
    typeof data["@type"] === "string" ? data["@type"] : undefined,
  );
  const links = list.kind === "match" ? list.value.itemListElement : undefined;
  const models = readModels(html, "ProductCard");
  const fail = (reason: string): ListingParse => ({
    offers: [],
    rejected: [{ productId: "*", reason }],
  });
  if (
    !Array.isArray(links) ||
    links.length !== models.length ||
    models.length === 0 ||
    models.length > PAGE_SIZE
  ) {
    return fail("listing model and visible product count disagree");
  }
  const products = new Map<string, { slug: string; publicPrice: unknown }>();
  for (const link of links) {
    const item = isRecord(link) ? link.item : undefined;
    const offer = isRecord(item) && isRecord(item.offers) ? item.offers : undefined;
    const path = productPath(offer?.url);
    if (path === null || !PRODUCT_ID.test(path[1]) || products.has(path[1]))
      return fail("invalid or duplicate canonical product link");
    products.set(path[1], {
      slug: path[2],
      publicPrice: offer?.priceCurrency === region.currency ? offer.price : undefined,
    });
  }
  const offers: Offer[] = [];
  const rejected: ListingParse["rejected"] = [];
  for (const model of models) {
    const id = scalar(model.productId);
    const product = typeof id === "string" ? products.get(id) : undefined;
    if (typeof id !== "string" || product === undefined)
      return fail("model has no canonical product link");
    products.delete(id);
    const offer = parseOffer(model, id, product.slug, region, product.publicPrice, fetchedAt);
    if (typeof offer === "string") rejected.push({ productId: id, reason: offer });
    else offers.push(offer);
  }

  const nextLinks = [...html.matchAll(/<a\b[^>]*\bhref="\/search\?offset=(\d+)"[^>]*>/gi)];
  const nextOffset = nextLinks.length === 0 ? null : Number(nextLinks[0][1]);
  if (
    nextOffset !== null &&
    (nextLinks.length !== 1 || nextOffset !== offset + PAGE_SIZE || nextOffset > MAX_OFFSET)
  ) {
    return fail("invalid next offset");
  }
  return { offers, rejected, next: nextOffset === null ? [] : [pageEntry(nextOffset)] };
}

export const playsumAdapter: ListingAdapter = {
  store: "playsum",
  mode: "listing",
  route: "scrape",
  fetchStep: "home_proxy",
  apiSellable: true,
  regions: [US],
  productIdPattern: PRODUCT_ID,
  productUrl: (id, _region, slug) => productUrl(id, slug),
  classify: classifyHomePage,
  listingPlan: () => [pageEntry()],
  parseListing: parsePlaysumPage,
  sweepEveryMs: 24 * HOUR_MS,
  saleEndsAreFirm: true,
  async canary(read, now) {
    const entry = pageEntry();
    const listing = parsePlaysumPage(await read(entry), US, entry, now);
    const priced = listing.offers.filter((offer) => offer.status === "priced");
    const failures = listing.rejected.map(({ productId, reason }) => `${productId}: ${reason}`);
    if (priced.length < 10 || listing.next?.length !== 1) failures.push("too few Playsum listings");
    const sample = priced.find((offer) => offer.discountPercent > 0) ?? priced.at(0);
    if (sample === undefined)
      return { failures, storeCalls: 1, productsChecked: listing.offers.length };
    const url = productUrl(sample.productId, sample.meta?.slug);
    const body = await read({ key: `playsum:us:product:${sample.productId}`, url });
    const offers = ldJson(body, "Product")
      .map((product) => product.offers)
      .filter(isRecord);
    const product = selectByIdentity(offers, url, (offer) =>
      typeof offer.url === "string" ? offer.url : undefined,
    );
    const details = product.kind === "match" ? product.value : undefined;
    const gallery = selectByIdentity(
      readModels(body, "ProductMediaGallery"),
      sample.productId,
      (model) => {
        const id = scalar(model.productId);
        return typeof id === "string" ? id : undefined;
      },
    );
    const own =
      gallery.kind === "match" && sample.meta?.slug
        ? parseOffer(gallery.value, sample.productId, sample.meta.slug, US, details?.price, now)
        : null;
    if (
      details === undefined ||
      details.priceCurrency !== US.currency ||
      details.price !== sample.finalMinor / 100 ||
      own === null ||
      typeof own === "string" ||
      own.status !== "priced" ||
      own.initialMinor !== sample.initialMinor ||
      own.finalMinor !== sample.finalMinor
    ) {
      failures.push(`${sample.productId}: Playsum listing and product prices disagree`);
    }
    return { failures, storeCalls: 2, productsChecked: listing.offers.length + 1 };
  },
  catalogHint(productId, meta) {
    if (
      meta?.title === undefined ||
      meta.kind === "dlc" ||
      /\b(?:soundtrack|bundle|pack)\b/i.test(meta.title)
    )
      return null;
    return { productId, title: meta.title, edition: meta.edition, exactTitle: true };
  },
};
