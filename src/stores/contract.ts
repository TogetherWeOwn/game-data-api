import type { BatchAdapter, ListingAdapter, ParseResult, PlanEntry, Region } from "../prices/types";

/**
 * What the shared listing runner (src/prices/listing.ts, PRICE-GOG #9) needs from a listing store
 * on top of core's ListingAdapter. Kept here until that runner lands on main; then these adapters
 * satisfy core's ListingAdapter directly and this file goes away.
 */
export interface CanaryResult {
  /** Empty when the canary passed. */
  failures: string[];
  storeCalls: number;
  productsChecked: number;
}

/** The live canary (pipeline §3a): read through `read` and report every disagreement. */
export interface StoreCanary {
  canary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult>;
}

/**
 * A batch store whose sales and subscriptions also come from a listing, read on the HOT cadence
 * by the listing runner (sale end dates and subscriptions the batch source lacks).
 */
export interface BatchStoreAdapter extends BatchAdapter, StoreCanary {
  hotListingPlan(region: Region): PlanEntry[];
  hotSweepEveryMs: number;
  parseHotListing(body: string, region: Region, entry: PlanEntry): ParseResult & { total?: number; next?: PlanEntry[] };
}

export interface ListingStoreAdapter extends ListingAdapter {
  /** How often a full sweep of every region starts. */
  sweepEveryMs: number;
  /** A cheaper sweep of the HOT part of the store (running sales), run more often. */
  hotListingPlan?(region: Region): PlanEntry[];
  hotSweepEveryMs?: number;
  /** The live canary (pipeline §3a): read through `read` and report every disagreement. */
  canary(read: (entry: PlanEntry) => Promise<string>, now: number): Promise<CanaryResult>;
}

/** Below this share of parseable entries a page counts as broken (pipeline §4). */
export const MIN_PARSE_RATE = 0.8;

export const HOUR_MS = 3_600_000;
