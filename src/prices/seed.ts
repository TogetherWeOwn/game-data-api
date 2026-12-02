import type { WorkerEnv } from "../env";
import { HOUR_MS, manifestKey, TRACKED_PRODUCTS, utcDay, type ProductManifest } from "./engine";
import { getStoreHealth, isBackingOff, recordBlock } from "./health";
import { addRefreshDay, fetchStoreBody, type Fetcher } from "./refresh";
import { parseSteamSearchPage, STEAM_APPID, steamSearchUrl } from "./steam";
import { FetchFailure, type PriceSeedMessage } from "./types";

/** A seed that finds fewer products than this keeps the previous list. */
const MIN_SEED_PRODUCTS = 1_000;
const PAGE_SIZE = 100;
const MAX_PAGES_PER_LISTING = 120;
/**
 * Pages per queue invocation. At the 20 s fetch timeout plus pauses a step stays under 8 minutes,
 * inside the 15-minute queue wall-time limit; the next step is a new message.
 */
export const SEED_PAGES_PER_STEP = 20;
/**
 * Pause between search pages: Steam's search answered 2 of 110 pages with HTTP 429 at a 2.5 s
 * pace from one address (measured 2026-12-02).
 */
export const SEED_PAGE_PAUSE_MS = 3_000;
/** A run with no progress for this long is resumed by the scheduler (a lost continuation). */
export const SEED_STALL_MS = HOUR_MS / 2;

const LISTINGS = ["topsellers", "reviews"] as const;
type Listing = (typeof LISTINGS)[number];
type Cursor = { listing: Listing; start: number };

interface SeedProgress {
  run: number;
  productIds: string[];
  sources: ProductManifest["sources"];
}

export interface SeedState {
  store: string;
  run: number;
  listing: Listing;
  start: number;
  version: number;
  done: number;
  updated_at: number;
}

/** Progress is stored per step input and never overwritten: a step reads only its own file. */
const progressKey = (store: string, run: number, cursor: Cursor) =>
  `manifests/${store}/seed-progress/${run}/${cursor.listing}-${cursor.start}.json`;

function counters(storeCalls: number, failures: number) {
  return {
    storeCalls,
    productsChecked: 0,
    unchangedBodies: 0,
    changes: 0,
    rejected: 0,
    failures,
    priceRowsWritten: 0,
    checkRowsWritten: 0,
    bookkeepingBatches: 1,
  };
}

function isCursor(value: unknown): value is Cursor {
  const cursor = value as Cursor;
  return (
    typeof value === "object" &&
    value !== null &&
    LISTINGS.includes(cursor.listing) &&
    Number.isSafeInteger(cursor.start) &&
    cursor.start >= 0 &&
    cursor.start % PAGE_SIZE === 0 &&
    cursor.start < MAX_PAGES_PER_LISTING * PAGE_SIZE
  );
}

/** Validates a stored progress object; anything unexpected is treated as missing. */
function readProgress(value: unknown, run: number): SeedProgress | null {
  const progress = value as SeedProgress;
  if (
    typeof value !== "object" ||
    value === null ||
    progress.run !== run ||
    !Array.isArray(progress.productIds) ||
    progress.productIds.length > TRACKED_PRODUCTS ||
    !progress.productIds.every((id) => typeof id === "string" && STEAM_APPID.test(id)) ||
    new Set(progress.productIds).size !== progress.productIds.length ||
    !Array.isArray(progress.sources) ||
    progress.sources.length > LISTINGS.length ||
    new Set(progress.sources.map((source) => (source as { listing?: unknown } | null)?.listing)).size !==
      progress.sources.length ||
    !progress.sources.every(
      (source) =>
        typeof source === "object" &&
        source !== null &&
        LISTINGS.includes(source.listing as Listing) &&
        Number.isSafeInteger(source.pages) &&
        source.pages >= 0 &&
        source.pages <= MAX_PAGES_PER_LISTING &&
        Number.isSafeInteger(source.added) &&
        source.added >= 0 &&
        source.added <= TRACKED_PRODUCTS,
    )
  ) {
    return null;
  }
  return progress;
}

export type SeedOutcome =
  | { result: "continued"; found: number; next: Cursor }
  | { result: "done"; products: number }
  | { result: "skipped"; reason: string }
  | { result: "failed"; signal: string };

/**
 * Builds the ranked list of tracked Steam apps from Steam's own store search JSON: top sellers
 * first (about 9,000 apps), then games by review score until TRACKED_PRODUCTS is reached.
 *
 * Runs in steps of SEED_PAGES_PER_STEP pages. `seed_state` in D1 holds the one active run and its
 * cursor; each step claims it by version, so a step runs once even if delivered twice, and a
 * replayed or superseded message does nothing. Progress for each step input is its own R2
 * object. If a continuation message is lost, the scheduler resumes the stalled run.
 */
export async function seedSteamTopList(
  env: WorkerEnv,
  message: PriceSeedMessage,
  fetcher: Fetcher,
  now: () => number,
  pauseMs = SEED_PAGE_PAUSE_MS,
): Promise<SeedOutcome> {
  const db = env.DB;
  let run: number;
  let cursor: Cursor;
  let version: number;
  if (message.step === undefined) {
    if (!Number.isSafeInteger(message.scheduledAt)) {
      return { result: "skipped", reason: "invalid_message" };
    }
    run = message.scheduledAt;
    cursor = { listing: "topsellers", start: 0 };
    version = 0;
    // A new run starts only when no run is unfinished: an unfinished run is resumed, never replaced.
    const started = await db
      .prepare(
        `INSERT INTO seed_state (store, run, listing, start, version, done, updated_at)
         VALUES ('steam', ?1, 'topsellers', 0, 0, 0, ?2)
         ON CONFLICT (store) DO UPDATE SET run = ?1, listing = 'topsellers', start = 0, version = 0, done = 0,
           updated_at = ?2
         WHERE seed_state.run < ?1 AND seed_state.done = 1`,
      )
      .bind(run, now())
      .run();
    if (started.meta.changes === 0) {
      return { result: "skipped", reason: "run_active_or_replayed" };
    }
  } else {
    const { step } = message;
    if (
      typeof step !== "object" ||
      step === null ||
      !Number.isSafeInteger(step.run) ||
      !isCursor(step) ||
      !Number.isSafeInteger(step.version) ||
      step.version < 0
    ) {
      return { result: "skipped", reason: "invalid_message" };
    }
    run = step.run;
    cursor = { listing: step.listing, start: step.start };
    version = step.version;
  }

  if (isBackingOff(await getStoreHealth(db, "steam"), now())) {
    // The run stays where it is; the scheduler resumes it once it stalls and the store is back.
    return { result: "skipped", reason: "store_backing_off" };
  }
  const claim = await db
    .prepare(
      `UPDATE seed_state SET version = version + 1, updated_at = ?5
       WHERE store = 'steam' AND run = ?1 AND listing = ?2 AND start = ?3 AND version = ?4 AND done = 0`,
    )
    .bind(run, cursor.listing, cursor.start, version, now())
    .run();
  if (claim.meta.changes === 0) {
    return { result: "skipped", reason: "stale_step" };
  }
  const claimed = version + 1;

  let progress: SeedProgress;
  if (cursor.listing === LISTINGS[0] && cursor.start === 0) {
    progress = { run, productIds: [], sources: [] };
  } else {
    const stored = await env.DATA.get(progressKey("steam", run, cursor));
    let loaded: SeedProgress | null = null;
    if (stored !== null) {
      try {
        loaded = readProgress(JSON.parse(await stored.text()), run);
      } catch {
        loaded = null;
      }
    }
    if (loaded === null) {
      // Unreadable progress ends this run; the next daily lease starts a fresh one.
      await db.prepare("UPDATE seed_state SET done = 1 WHERE store = 'steam' AND run = ?1 AND version = ?2").bind(run, claimed).run();
      console.error({ event: "price_seed_progress_invalid", store: "steam", run, cursor });
      return { result: "failed", signal: "progress_invalid" };
    }
    progress = loaded;
  }

  const seen = new Set(progress.productIds);
  let storeCalls = 0;
  let finished = false;
  let next = cursor;
  try {
    while (storeCalls < SEED_PAGES_PER_STEP) {
      if (storeCalls > 0 && pauseMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }
      const { listing, start } = next;
      let source = progress.sources.find((entry) => entry.listing === listing);
      if (source === undefined) {
        source = { listing, pages: 0, added: 0 };
        progress.sources.push(source);
      }
      storeCalls += 1;
      source.pages += 1;
      const page = parseSteamSearchPage(await fetchStoreBody(fetcher, steamSearchUrl(listing, start)));
      for (const appid of page.appids) {
        if (!seen.has(appid) && progress.productIds.length < TRACKED_PRODUCTS) {
          seen.add(appid);
          progress.productIds.push(appid);
          source.added += 1;
        }
      }
      const listingDone =
        page.appids.length === 0 || start + PAGE_SIZE >= page.totalCount || source.pages >= MAX_PAGES_PER_LISTING;
      if (progress.productIds.length >= TRACKED_PRODUCTS || (listingDone && listing === LISTINGS[LISTINGS.length - 1])) {
        finished = true;
        break;
      }
      next = listingDone ? { listing: LISTINGS[LISTINGS.indexOf(listing) + 1], start: 0 } : { listing, start: start + PAGE_SIZE };
    }
  } catch (error) {
    const signal = error instanceof FetchFailure ? error.signal : "seed_parse_error";
    await addRefreshDay(db, utcDay(now()), "steam", "seed", counters(storeCalls, 1));
    if (error instanceof FetchFailure && error.blocked) {
      await recordBlock(db, "steam", `seed_${signal}`, now());
    }
    // The cursor stays at this step with the claimed version; the scheduler resumes it.
    console.warn({ event: "price_seed_failed", store: "steam", signal, storeCalls, found: progress.productIds.length });
    return { result: "failed", signal };
  }
  await addRefreshDay(db, utcDay(now()), "steam", "seed", counters(storeCalls, 0));

  if (!finished) {
    // Progress first, then the cursor (only while this step still holds the claim), then the message.
    await env.DATA.put(progressKey("steam", run, next), JSON.stringify(progress), {
      httpMetadata: { contentType: "application/json" },
    });
    const advanced = await db
      .prepare(
        `UPDATE seed_state SET listing = ?3, start = ?4, updated_at = ?5
         WHERE store = 'steam' AND run = ?1 AND version = ?2 AND done = 0`,
      )
      .bind(run, claimed, next.listing, next.start, now())
      .run();
    if (advanced.meta.changes === 0) {
      return { result: "skipped", reason: "superseded" };
    }
    await env.REFRESH_QUEUE.send(
      { kind: "price.seed", store: "steam", scheduledAt: message.scheduledAt, step: { run, ...next, version: claimed } },
      { contentType: "json" },
    );
    return { result: "continued", found: progress.productIds.length, next };
  }

  const markDone = () =>
    db
      .prepare("UPDATE seed_state SET done = 1, updated_at = ?3 WHERE store = 'steam' AND run = ?1 AND version = ?2 AND done = 0")
      .bind(run, claimed, now())
      .run();
  if (progress.productIds.length < MIN_SEED_PRODUCTS) {
    await markDone();
    console.warn({ event: "price_seed_too_small", store: "steam", found: progress.productIds.length });
    return { result: "failed", signal: "too_small" };
  }
  // Publish only while this step still holds the run; mark it done only after both writes
  // succeed, so a failed write leaves the run unfinished and the scheduler resumes this step.
  const holder = await db
    .prepare("SELECT 1 AS held FROM seed_state WHERE store = 'steam' AND run = ?1 AND version = ?2 AND done = 0")
    .bind(run, claimed)
    .first<number>("held");
  if (holder === null) {
    return { result: "skipped", reason: "superseded" };
  }
  const generatedAt = now();
  const previous = await env.DATA.get(manifestKey("steam"));
  const previousManifest = previous === null ? null : await previous.json<Partial<ProductManifest>>();
  const manifest: ProductManifest = {
    store: "steam",
    generatedAt,
    firstGeneratedAt:
      typeof previousManifest?.firstGeneratedAt === "number" ? previousManifest.firstGeneratedAt : generatedAt,
    productIds: progress.productIds,
    sources: progress.sources,
  };
  const body = JSON.stringify(manifest);
  await env.DATA.put(`manifests/steam/${utcDay(generatedAt)}.json`, body, {
    httpMetadata: { contentType: "application/json" },
  });
  await env.DATA.put(manifestKey("steam"), body, { httpMetadata: { contentType: "application/json" } });
  await markDone();
  console.log({ event: "price_seed_done", store: "steam", products: manifest.productIds.length, sources: manifest.sources });
  return { result: "done", products: manifest.productIds.length };
}

/** Scheduler hook: a run with no progress for SEED_STALL_MS gets its current step re-sent. */
export async function resumeStalledSeed(env: WorkerEnv, now: number): Promise<boolean> {
  const state = await env.DB
    .prepare("SELECT * FROM seed_state WHERE store = 'steam' AND done = 0 AND updated_at < ?1")
    .bind(now - SEED_STALL_MS)
    .first<SeedState>();
  if (state === null) {
    return false;
  }
  await env.REFRESH_QUEUE.send(
    {
      kind: "price.seed",
      store: "steam",
      scheduledAt: state.run,
      step: { run: state.run, listing: state.listing, start: state.start, version: state.version },
    },
    { contentType: "json" },
  );
  console.warn({ event: "price_seed_resumed", store: "steam", run: state.run, listing: state.listing, start: state.start });
  return true;
}
