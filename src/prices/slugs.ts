import { isResellerLinkedProvider } from "../catalog/model";
import { linkResellerProducts } from "../catalog/resellerlinks";
import type { WorkerEnv } from "../env";
import { DAY_MS } from "./engine";
import { acquireLease } from "./lease";
import { recordSlugs } from "./listing";
import type { CatalogHint, Offer, OfferMeta, PriceSlugsMessage, StoreAdapter } from "./types";

/** Slug redirects one listing page may ask for per sweep (the rest wait for later sweeps). */
export const SLUG_READS_PER_PAGE = 40;
/** A product's slug redirect is read at most once in this long, whatever the answer. */
const SLUG_READ_EVERY_MS = 7 * DAY_MS;
const FETCH_TIMEOUT_MS = 20_000;
const USER_AGENT = "Mozilla/5.0 (compatible; GameDataAPI/0.1; catalog link)";

const leaseName = (store: string, productId: string) => `slug-read:${store}:${productId}`;

async function storedSlugs(db: D1Database, store: string, productIds: readonly string[]): Promise<Map<string, string>> {
  if (productIds.length === 0) return new Map();
  const rows = await db
    .prepare("SELECT product_id, slug FROM store_product_slug WHERE store = ?1 AND product_id IN (SELECT value FROM json_each(?2))")
    .bind(store, JSON.stringify(productIds))
    .all<{ product_id: string; slug: string }>();
  return new Map(rows.results.map((row) => [row.product_id, row.slug]));
}

function hintsFor(adapter: StoreAdapter, products: readonly { productId: string; meta?: OfferMeta }[], slugs: Map<string, string>): CatalogHint[] {
  const hint = adapter.catalogHint;
  if (hint === undefined) return [];
  return products.flatMap((product) => hint.call(adapter, product.productId, product.meta, slugs.get(product.productId) ?? null) ?? []);
}

/**
 * Catalog links from one full-sweep listing page of a reseller (GMG, 2Game): links every product
 * the page gives hints for, and, for a store whose listing has no slugs, queues the slug redirects
 * of products without one (at most SLUG_READS_PER_PAGE, none read in the last week).
 */
export async function linkResellerPage(env: WorkerEnv, adapter: StoreAdapter, offers: readonly Offer[], now: number): Promise<void> {
  if (!isResellerLinkedProvider(adapter.store) || adapter.catalogHint === undefined || offers.length === 0) return;
  const ids = offers.map((offer) => offer.productId);
  const slugs = adapter.slugRedirect === undefined ? new Map<string, string>() : await storedSlugs(env.DB, adapter.store, ids);
  await linkResellerProducts(env.DB, adapter.store, hintsFor(adapter, offers, slugs));
  if (adapter.slugRedirect === undefined || adapter.fetchStep !== "direct") return;
  const missing = ids.filter((id) => !slugs.has(id));
  if (missing.length === 0) return;
  const leased = await env.DB
    .prepare("SELECT name FROM job_lease WHERE name IN (SELECT value FROM json_each(?1)) AND leased_until > ?2")
    .bind(JSON.stringify(missing.map((id) => leaseName(adapter.store, id))), now)
    .all<{ name: string }>();
  const busy = new Set(leased.results.map((row) => row.name));
  const productIds = missing.filter((id) => !busy.has(leaseName(adapter.store, id))).slice(0, SLUG_READS_PER_PAGE);
  if (productIds.length === 0) return;
  const message: PriceSlugsMessage = { kind: "price.slugs", store: adapter.store, productIds };
  await env.REFRESH_QUEUE.send(message, { contentType: "json" });
}

export type SlugFetcher = (url: string) => Promise<Response>;

export const defaultSlugFetcher: SlugFetcher = (url) =>
  fetch(url, { method: "GET", headers: { "User-Agent": USER_AGENT }, redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

export interface SlugReadOutcome {
  read: number;
  slugs: number;
  stopped: string | null;
}

/**
 * Reads slug redirects (one plain GET each, never followed), keeps the slugs found and links the
 * products they name. Each product is read at most once a week (job_lease), so a redelivery or a
 * product without a slug page costs nothing more. A refusal (403, 429, 5xx) stops the batch and
 * frees that product for a later sweep.
 */
export async function readSlugRedirects(env: WorkerEnv, adapter: StoreAdapter, message: PriceSlugsMessage, fetchSlug: SlugFetcher, now: () => number): Promise<SlugReadOutcome> {
  const redirect = adapter.slugRedirect;
  if (redirect === undefined) throw new Error(`${adapter.store} has no slug redirects`);
  const outcome: SlugReadOutcome = { read: 0, slugs: 0, stopped: null };
  const found: Offer[] = [];
  for (const productId of message.productIds.slice(0, SLUG_READS_PER_PAGE)) {
    if (!adapter.productIdPattern.test(productId)) continue;
    const lease = leaseName(adapter.store, productId);
    if (!(await acquireLease(env.DB, lease, now(), SLUG_READ_EVERY_MS))) continue;
    let response: Response;
    try {
      response = await fetchSlug(redirect.url(productId));
    } catch {
      outcome.stopped = "network";
    }
    if (outcome.stopped === null) {
      outcome.read += 1;
      await response!.body?.cancel();
      const status = response!.status;
      if (status === 403 || status === 429 || status >= 500) outcome.stopped = `http_${status}`;
      else {
        const slug = status >= 300 && status < 400 ? redirect.slugOf(response!.headers.get("Location")) : null;
        if (slug !== null) found.push({ productId, status: "unavailable", meta: { slug } });
      }
    }
    if (outcome.stopped !== null) {
      await env.DB.prepare("DELETE FROM job_lease WHERE name = ?1").bind(lease).run();
      break;
    }
  }
  if (found.length > 0) {
    // recordSlugs reads only `productId` and `meta.slug`.
    await recordSlugs(env.DB, adapter.store, found, now());
    outcome.slugs = found.length;
    if (isResellerLinkedProvider(adapter.store)) {
      const slugs = new Map(found.map((offer) => [offer.productId, offer.meta!.slug!]));
      await linkResellerProducts(env.DB, adapter.store, hintsFor(adapter, found.map(({ productId }) => ({ productId })), slugs));
    }
  }
  if (outcome.stopped !== null) console.warn({ event: "slug_reads_stopped", store: adapter.store, signal: outcome.stopped });
  return outcome;
}
