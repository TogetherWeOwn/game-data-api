import { isResellerLinkedProvider } from "../catalog/model";
import { linkResellerProducts } from "../catalog/resellerlinks";
import type { WorkerEnv } from "../env";
import { forgetSlug, slugUpsert } from "./slugstore";
import type { CatalogHint, Offer, OfferMeta, PriceSlugsMessage, StoreAdapter } from "./types";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** Slug redirects one listing page may ask for per sweep (the rest wait for later sweeps). */
export const SLUG_READS_PER_PAGE = 40;
/**
 * How long a read product waits for its next read: a week without a slug, a month with one (the
 * redirect is read again so a renamed or re-pointed product relinks).
 */
const READ_AGAIN_MS = 7 * DAY_MS;
const REVALIDATE_MS = 30 * DAY_MS;
/** A queued ask holds its products this long, so the regions of one sweep ask for each once. */
const ASK_HOLD_MS = 60 * MINUTE_MS;
/** After a refusal, no slug message of the store reads anything for this long. */
const COOLDOWN_MS = 60 * MINUTE_MS;
/**
 * Wall clock one message may spend reading: a consumer batch of 10 messages stays far inside the
 * queue's 15 minutes. What is left goes back on the queue as a new message.
 */
export const SLUG_READ_BUDGET_MS = 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const USER_AGENT = "Mozilla/5.0 (compatible; GameDataAPI/0.1; catalog link)";

/** Held from a read until the product is due again; written with the read's result. */
const readLease = (store: string, productId: string) => `slug-read:${store}:${productId}`;
/** Held from the ask until the read message runs. */
const askLease = (store: string, productId: string) => `slug-ask:${store}:${productId}`;
const cooldownLease = (store: string) => `slug-cooldown:${store}`;

interface StoredSlug {
  slug: string;
  /** When this slug was first seen: the time of the evidence it gives. */
  observedAt: number;
}

async function storedSlugs(db: D1Database, store: string, productIds: readonly string[]): Promise<Map<string, StoredSlug>> {
  if (productIds.length === 0) return new Map();
  const rows = await db
    .prepare("SELECT product_id, slug, observed_at FROM store_product_slug WHERE store = ?1 AND product_id IN (SELECT value FROM json_each(?2))")
    .bind(store, JSON.stringify(productIds))
    .all<{ product_id: string; slug: string; observed_at: number }>();
  return new Map(rows.results.map((row) => [row.product_id, { slug: row.slug, observedAt: row.observed_at }]));
}

async function activeLeases(db: D1Database, names: readonly string[], now: number): Promise<Set<string>> {
  if (names.length === 0) return new Set();
  const rows = await db
    .prepare("SELECT name FROM job_lease WHERE name IN (SELECT value FROM json_each(?1)) AND leased_until > ?2")
    .bind(JSON.stringify(names), now)
    .all<{ name: string }>();
  return new Set(rows.results.map((row) => row.name));
}

function hintsFor(adapter: StoreAdapter, products: readonly { productId: string; meta?: OfferMeta }[], slugs: Map<string, StoredSlug>): CatalogHint[] {
  const hint = adapter.catalogHint;
  if (hint === undefined) return [];
  return products.flatMap((product) => hint.call(adapter, product.productId, product.meta, slugs.get(product.productId)?.slug ?? null) ?? []);
}

/** A hint from a stored slug is as old as the slug; any other is as old as the read. */
const evidenceTime = (slugs: Map<string, StoredSlug>, at: number) => (productId: string) => slugs.get(productId)?.observedAt ?? at;

/**
 * Catalog links from a store page read at `at`: links every product the page gives hints for,
 * and, for a store whose listing has
 * no slugs, queues the slug redirects of products that are due (no slug first, then slugs not read
 * this month), at most SLUG_READS_PER_PAGE. Each ask claims its products for an hour, so the
 * regions of one sweep do not ask for the same product twice.
 */
export async function linkResellerPage(env: WorkerEnv, adapter: StoreAdapter, offers: readonly Offer[], at: number): Promise<void> {
  if (!isResellerLinkedProvider(adapter.store) || adapter.catalogHint === undefined || offers.length === 0) return;
  const store = adapter.store;
  const ids = [...new Set(offers.map((offer) => offer.productId))];
  const slugs = adapter.slugRedirect === undefined ? new Map<string, StoredSlug>() : await storedSlugs(env.DB, store, ids);
  await linkResellerProducts(env.DB, store, hintsFor(adapter, offers, slugs), evidenceTime(slugs, at));
  if (adapter.slugRedirect === undefined || adapter.fetchStep !== "direct") return;
  const busy = await activeLeases(env.DB, [cooldownLease(store), ...ids.flatMap((id) => [readLease(store, id), askLease(store, id)])], at);
  if (busy.has(cooldownLease(store))) return;
  const due = ids.filter((id) => !busy.has(readLease(store, id)) && !busy.has(askLease(store, id)));
  const wanted = [...due.filter((id) => !slugs.has(id)), ...due.filter((id) => slugs.has(id))].slice(0, SLUG_READS_PER_PAGE);
  if (wanted.length === 0) return;
  // Claim set-based: a concurrent page of another region keeps whatever it claimed first.
  const claimed = await env.DB
    .prepare(
      `INSERT INTO job_lease (name, leased_until) SELECT value, ?2 FROM json_each(?1) WHERE true
       ON CONFLICT (name) DO UPDATE SET leased_until = excluded.leased_until WHERE job_lease.leased_until <= ?3
       RETURNING name`,
    )
    .bind(JSON.stringify(wanted.map((id) => askLease(store, id))), at + ASK_HOLD_MS, at)
    .all<{ name: string }>();
  const mine = new Set(claimed.results.map((row) => row.name));
  const productIds = wanted.filter((id) => mine.has(askLease(store, id)));
  if (productIds.length === 0) return;
  const message: PriceSlugsMessage = { kind: "price.slugs", store, productIds };
  await env.REFRESH_QUEUE.send(message, { contentType: "json" });
}

export type SlugFetcher = (url: string) => Promise<Response>;

export const defaultSlugFetcher: SlugFetcher = (url) =>
  fetch(url, { method: "GET", headers: { "User-Agent": USER_AGENT }, redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

export interface SlugReadOutcome {
  read: number;
  slugs: number;
  /** Why reading stopped early: a refusal (`http_429`, `network`), `cooldown`, or `budget` (the rest re-queued). */
  stopped: string | null;
}

/**
 * Reads slug redirects (one plain GET each, never followed), keeps the slugs found and links the
 * message's products by their stored slugs. The message commits its slug changes and read
 * leases together. A redelivery can repeat reads if that batch did not commit. A gone page
 * (404/410) drops the product's slug and link. A refusal (403, 429, 5xx, network) stops this
 * message and cools the store down for an hour. A later sweep retries the remaining products.
 * A message that runs out of its time budget queues the rest.
 */
export async function readSlugRedirects(env: WorkerEnv, adapter: StoreAdapter, message: PriceSlugsMessage, fetchSlug: SlugFetcher, now: () => number): Promise<SlugReadOutcome> {
  const redirect = adapter.slugRedirect;
  if (redirect === undefined) throw new Error(`${adapter.store} has no slug redirects`);
  const store = adapter.store;
  const db = env.DB;
  const outcome: SlugReadOutcome = { read: 0, slugs: 0, stopped: null };
  const started = now();
  const ids = [...new Set(message.productIds)].filter((id) => adapter.productIdPattern.test(id)).slice(0, SLUG_READS_PER_PAGE);
  const busy = await activeLeases(db, [cooldownLease(store), ...ids.map((id) => readLease(store, id))], started);
  if (busy.has(cooldownLease(store))) outcome.stopped = "cooldown";
  const toRead = outcome.stopped === null ? ids.filter((id) => !busy.has(readLease(store, id))) : [];
  const mutations: D1PreparedStatement[] = [];
  const completed: [name: string, leasedUntil: number][] = [];
  let rest: string[] = [];
  for (const [index, productId] of toRead.entries()) {
    if (now() - started >= SLUG_READ_BUDGET_MS) {
      rest = toRead.slice(index);
      outcome.stopped = "budget";
      break;
    }
    // Another consumer's refusal stops this one too, before its next request.
    if (index > 0 && (await activeLeases(db, [cooldownLease(store)], now())).size > 0) {
      outcome.stopped = "cooldown";
      break;
    }
    let response: Response;
    try {
      response = await fetchSlug(redirect.url(productId));
    } catch {
      outcome.stopped = "network";
      break;
    }
    await response.body?.cancel();
    const status = response.status;
    if (status === 403 || status === 429 || status >= 500) {
      outcome.stopped = `http_${status}`;
      break;
    }
    outcome.read += 1;
    const slug = status >= 300 && status < 400 ? redirect.slugOf(response.headers.get("Location")) : null;
    const at = now();
    if (slug !== null) {
      mutations.push(slugUpsert(db, store, productId, slug, at));
      outcome.slugs += 1;
    } else if (status === 404 || status === 410) {
      // The product page is gone: its slug no longer names anything, and neither does its link.
      // Judge the unlink at the time of this read to preserve any newer link. If it fails,
      // the message retries all reads whose changes are still buffered.
      if (isResellerLinkedProvider(store)) await linkResellerProducts(db, store, [{ productId }], at);
      mutations.push(...forgetSlug(db, store, productId, at));
    }
    completed.push([readLease(store, productId), at + (slug === null ? READ_AGAIN_MS : REVALIDATE_MS)]);
  }
  if (outcome.stopped !== null && outcome.stopped !== "budget" && outcome.stopped !== "cooldown") {
    const at = now();
    await db
      .prepare("INSERT INTO job_lease (name, leased_until) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET leased_until = excluded.leased_until")
      .bind(cooldownLease(store), at + COOLDOWN_MS)
      .run();
    console.warn({ event: "slug_reads_stopped", store, signal: outcome.stopped });
  }
  if (completed.length > 0) {
    await db.batch([...mutations, db.prepare(`
      INSERT INTO job_lease (name, leased_until)
      SELECT value->>0, value->>1 FROM json_each(?) WHERE true
      ON CONFLICT (name) DO UPDATE SET leased_until = excluded.leased_until
      WHERE excluded.leased_until IS NOT job_lease.leased_until
    `).bind(JSON.stringify(completed))]);
  }
  if (rest.length > 0) {
    const next: PriceSlugsMessage = { kind: "price.slugs", store, productIds: rest };
    await env.REFRESH_QUEUE.send(next, { contentType: "json" });
  }
  // Link every product of the message by its stored slug, also those a failed delivery already
  // read, each judged as of when its slug was seen.
  if (isResellerLinkedProvider(store)) {
    const slugs = await storedSlugs(db, store, ids);
    const hints = hintsFor(adapter, [...slugs.keys()].map((productId) => ({ productId })), slugs);
    if (hints.length > 0) await linkResellerProducts(db, store, hints, (productId) => slugs.get(productId)!.observedAt);
  }
  return outcome;
}
