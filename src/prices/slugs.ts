import { catalogLinkStatements } from "../catalog/listing-links";
import { isResellerLinkedProvider } from "../catalog/model";
import { linkResellerProducts } from "../catalog/resellerlinks";
import type { WorkerEnv } from "../env";
import { forgetSlug, slugUpsert } from "./slugstore";
import type {
  CatalogHint,
  Offer,
  OfferMeta,
  OfferStatus,
  PriceSlugsMessage,
  StoreAdapter,
} from "./types";

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
export const SLUG_READS_PER_PAGE = 40;
const READ_AGAIN_MS = 7 * DAY_MS;
const REVALIDATE_MS = 30 * DAY_MS;
const ASK_HOLD_MS = 60 * MINUTE_MS;
const COOLDOWN_MS = 60 * MINUTE_MS;
export const SLUG_READ_BUDGET_MS = 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const USER_AGENT = "Mozilla/5.0 (compatible; GameDataAPI/0.1; catalog link)";

// The time of the read that set a lease. An overlapping read is minutes away, so only one of the two
// lengths can fit.
const heldReadAt = `(held.leased_until - CASE
  WHEN held.leased_until > read.at + ${READ_AGAIN_MS + DAY_MS} THEN ${REVALIDATE_MS} ELSE ${READ_AGAIN_MS} END)`;

const readLease = (store: string, productId: string) => `slug-read:${store}:${productId}`;
const askLease = (store: string, productId: string) => `slug-ask:${store}:${productId}`;
const cooldownLease = (store: string) => `slug-cooldown:${store}`;

interface StoredSlug {
  slug: string;
  observedAt: number;
}

async function storedSlugs(
  db: D1Database,
  store: string,
  productIds: readonly string[],
): Promise<Map<string, StoredSlug>> {
  if (productIds.length === 0) return new Map();
  const rows = await db
    .prepare(
      "SELECT product_id, slug, observed_at FROM store_product_slug WHERE store = ?1 AND product_id IN (SELECT value FROM json_each(?2))",
    )
    .bind(store, JSON.stringify(productIds))
    .all<{ product_id: string; slug: string; observed_at: number }>();
  return new Map(
    rows.results.map((row) => [row.product_id, { slug: row.slug, observedAt: row.observed_at }]),
  );
}

async function activeLeases(
  db: D1Database,
  names: readonly string[],
  now: number,
): Promise<Set<string>> {
  if (names.length === 0) return new Set();
  const rows = await db
    .prepare(
      "SELECT name FROM job_lease WHERE name IN (SELECT value FROM json_each(?1)) AND leased_until > ?2",
    )
    .bind(JSON.stringify(names), now)
    .all<{ name: string }>();
  return new Set(rows.results.map((row) => row.name));
}

function hintsFor(
  adapter: StoreAdapter,
  products: readonly { productId: string; meta?: OfferMeta; status?: OfferStatus }[],
  slugs: Map<string, StoredSlug>,
): CatalogHint[] {
  const hint = adapter.catalogHint;
  if (hint === undefined) return [];
  return products.flatMap(
    (product) =>
      hint.call(
        adapter,
        product.productId,
        product.meta,
        slugs.get(product.productId)?.slug ?? null,
        product.status,
      ) ?? [],
  );
}

const evidenceTime = (slugs: Map<string, StoredSlug>, at: number) => (productId: string) =>
  slugs.get(productId)?.observedAt ?? at;

export async function linkResellerPage(
  env: WorkerEnv,
  adapter: StoreAdapter,
  offers: readonly Offer[],
  at: number,
): Promise<void> {
  if (
    !isResellerLinkedProvider(adapter.store) ||
    adapter.catalogHint === undefined ||
    offers.length === 0
  )
    return;
  const store = adapter.store;
  const ids = [...new Set(offers.map((offer) => offer.productId))];
  const slugs =
    adapter.slugRedirect === undefined
      ? new Map<string, StoredSlug>()
      : await storedSlugs(env.DB, store, ids);
  await linkResellerProducts(
    env.DB,
    store,
    hintsFor(adapter, offers, slugs),
    evidenceTime(slugs, at),
    adapter.slugRedirect === undefined ? "page" : "slug",
  );
  if (adapter.slugRedirect === undefined || adapter.fetchStep !== "direct") return;
  const busy = await activeLeases(
    env.DB,
    [cooldownLease(store), ...ids.flatMap((id) => [readLease(store, id), askLease(store, id)])],
    at,
  );
  if (busy.has(cooldownLease(store))) return;
  const due = ids.filter((id) => !busy.has(readLease(store, id)) && !busy.has(askLease(store, id)));
  const wanted = [
    ...due.filter((id) => !slugs.has(id)),
    ...due.filter((id) => slugs.has(id)),
  ].slice(0, SLUG_READS_PER_PAGE);
  if (wanted.length === 0) return;
  const claimed = await env.DB.prepare(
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
  fetch(url, {
    method: "GET",
    headers: { "User-Agent": USER_AGENT },
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

export interface SlugReadOutcome {
  read: number;
  slugs: number;
  stopped: string | null;
}

export async function readSlugRedirects(
  env: WorkerEnv,
  adapter: StoreAdapter,
  message: PriceSlugsMessage,
  fetchSlug: SlugFetcher,
  now: () => number,
): Promise<SlugReadOutcome> {
  const redirect = adapter.slugRedirect;
  if (redirect === undefined) throw new Error(`${adapter.store} has no slug redirects`);
  const store = adapter.store;
  const db = env.DB;
  const outcome: SlugReadOutcome = { read: 0, slugs: 0, stopped: null };
  const started = now();
  const ids = [...new Set(message.productIds)]
    .filter((id) => adapter.productIdPattern.test(id))
    .slice(0, SLUG_READS_PER_PAGE);
  const busy = await activeLeases(
    db,
    [cooldownLease(store), ...ids.map((id) => readLease(store, id))],
    started,
  );
  if (busy.has(cooldownLease(store))) outcome.stopped = "cooldown";
  const toRead =
    outcome.stopped === null ? ids.filter((id) => !busy.has(readLease(store, id))) : [];
  const mutations: D1PreparedStatement[] = [];
  const gone = new Map<string, number>();
  const completed: [name: string, at: number, leasedFor: number][] = [];
  let rest: string[] = [];
  for (const [index, productId] of toRead.entries()) {
    if (now() - started >= SLUG_READ_BUDGET_MS) {
      rest = toRead.slice(index);
      outcome.stopped = "budget";
      break;
    }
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
    await response.body?.cancel().catch(() => undefined);
    const status = response.status;
    if (status === 403 || status === 429 || status >= 500) {
      outcome.stopped = `http_${status}`;
      break;
    }
    outcome.read += 1;
    const slug =
      status >= 300 && status < 400 ? redirect.slugOf(response.headers.get("Location")) : null;
    const at = now();
    if (slug !== null) {
      mutations.push(slugUpsert(db, store, productId, slug, at, true));
      outcome.slugs += 1;
    } else if (status === 404 || status === 410) {
      gone.set(productId, at);
      mutations.push(...forgetSlug(db, store, productId, at));
    }
    completed.push([
      readLease(store, productId),
      at,
      slug === null ? READ_AGAIN_MS : REVALIDATE_MS,
    ]);
  }
  if (outcome.stopped !== null && outcome.stopped !== "budget" && outcome.stopped !== "cooldown") {
    const at = now();
    await db
      .prepare(
        `INSERT INTO job_lease (name, leased_until) VALUES (?1, ?2)
         ON CONFLICT (name) DO UPDATE SET leased_until = excluded.leased_until
         WHERE excluded.leased_until IS NOT job_lease.leased_until`,
      )
      .bind(cooldownLease(store), at + COOLDOWN_MS)
      .run();
    console.warn({ event: "slug_reads_stopped", store, signal: outcome.stopped });
  }
  if (gone.size > 0 && isResellerLinkedProvider(store)) {
    const nothing = { mapped: new Map(), ambiguous: new Map() };
    mutations.push(
      ...catalogLinkStatements(db, store, [...gone.keys()], nothing, (id) => gone.get(id)!, "gone"),
    );
  }
  if (completed.length > 0) {
    await db.batch([
      ...mutations,
      db
        .prepare(`
      WITH read AS (
        SELECT value->>0 AS name, value->>1 AS at, value->>2 AS leased_for FROM json_each(?1)
      )
      INSERT INTO job_lease (name, leased_until)
      SELECT read.name, read.at + read.leased_for
      FROM read LEFT JOIN job_lease AS held ON held.name = read.name
      WHERE held.name IS NULL OR ${heldReadAt} < read.at
        OR (${heldReadAt} = read.at AND read.at + read.leased_for < held.leased_until)
      ON CONFLICT (name) DO UPDATE SET leased_until = excluded.leased_until
      WHERE excluded.leased_until IS NOT job_lease.leased_until
    `)
        .bind(JSON.stringify(completed)),
    ]);
  }
  if (rest.length > 0) {
    const next: PriceSlugsMessage = { kind: "price.slugs", store, productIds: rest };
    await env.REFRESH_QUEUE.send(next, { contentType: "json" });
  }
  if (isResellerLinkedProvider(store)) {
    const slugs = await storedSlugs(db, store, ids);
    const hints = hintsFor(
      adapter,
      [...slugs.keys()].map((productId) => ({ productId })),
      slugs,
    );
    if (hints.length > 0)
      await linkResellerProducts(
        db,
        store,
        hints,
        (productId) => slugs.get(productId)!.observedAt,
        "slug",
      );
  }
  return outcome;
}
