import { HOUR_MS, STALE_AFTER_MS } from "../prices/engine";
import {
  HOT_HOURS,
  HOT_PRODUCTS,
  OPENING_WARM_FIRST_SLOT,
  OPENING_WARM_SLOTS,
  SALE_LOOKAHEAD_MS,
  STEAM_DAILY_HOURS,
  WARM_HOURS,
  WARM_PRODUCTS,
  WATCHED_PER_HOUR,
} from "../prices/heat";
import { OPENING_WINDOW_MS } from "../prices/opening";
import { html, type SafeHtml } from "./html";

/**
 * Public price-freshness contract. Every number below is read from the constants the refresh
 * scheduler uses, so the page cannot drift from the code without a test failing.
 */
export const FRESHNESS_ANCHOR = "how-fresh-are-prices";

const number = (value: number) => value.toLocaleString("en-US");

export const freshnessFacts = {
  hotHours: HOT_HOURS,
  hotProducts: HOT_PRODUCTS,
  warmHours: WARM_HOURS,
  warmProducts: WARM_PRODUCTS,
  dailyHours: STEAM_DAILY_HOURS,
  staleHours: STALE_AFTER_MS / HOUR_MS,
  saleLookaheadHours: SALE_LOOKAHEAD_MS / HOUR_MS,
  watchedPerHour: WATCHED_PER_HOUR,
  // The last warm opening slot starts at hour FIRST + SLOTS - 1 and ends one hour later.
  openingWarmWithinHours: OPENING_WARM_FIRST_SLOT + OPENING_WARM_SLOTS,
  openingWindowHours: OPENING_WINDOW_MS / HOUR_MS,
} as const;

/** One sentence: how to read `checkedAt`. */
export function checkedAtRule(): SafeHtml {
  const f = freshnessFacts;
  return html`<code>checkedAt</code> is the UTC time of our latest successful read of that store for that product and region, so it moves only when a read succeeds, even when the price has not changed; compare it with the cadence below and treat a price whose <code>checkedAt</code> is more than ${f.staleHours} hours old as <code>stale</code>.`;
}

/** `statusPage` is false while the public status page is dormant, so the section never links a 404. */
export function freshnessSection(statusPage: boolean): SafeHtml {
  const f = freshnessFacts;
  return html`<h2 id="${FRESHNESS_ANCHOR}">How fresh are prices</h2>
  <p>${checkedAtRule()}</p>
  <h3 id="steam-refresh-cadence">Steam refresh cadence</h3>
  <p>These are targets, not guarantees. A read can be delayed, blocked or fail, and then <code>checkedAt</code> does not move. An old <code>checkedAt</code> on a less popular app is expected, not a defect.</p>
  <ul>
    <li><strong>HOT, every ${f.hotHours} hours:</strong> the top ${number(f.hotProducts)} Steam apps by popularity, and any app on sale or with a sale ending within ${f.saleLookaheadHours} hours.</li>
    <li><strong>WARM, every ${f.warmHours} hours:</strong> the top ${number(f.warmProducts)} Steam apps by popularity.</li>
    <li><strong>All other Steam apps, every ${f.dailyHours} hours.</strong></li>
    <li><strong>Price-alert rules, every ${f.hotHours} hours:</strong> an app with a verified price-alert rule is read on the HOT cadence, for up to ${number(f.watchedPerHour)} apps an hour in each region, newest rules first. The rest keep their normal cadence.</li>
    <li><strong>Stale after ${f.staleHours} hours:</strong> a price not confirmed for ${f.staleHours} hours is returned as <code>stale</code> with <code>price: null</code>.</li>
  </ul>
  <h3 id="steam-sale-opening">When a store-wide Steam sale opens</h3>
  <p>Targets, not guarantees: we start from the Steamworks start time once we confirm it. The top ${number(f.hotProducts)} apps are read in the first hourly slot, the next ${number(f.warmProducts - f.hotProducts)} within ${f.openingWarmWithinHours} hours, and any read that failed is retried for up to ${f.openingWindowHours} hours. After that the cadence above applies. Read <code>checkedAt</code> to see whether a given price has been confirmed since the start.</p>
  <h3 id="other-store-refresh">Other stores</h3>
  <p>Other stores refresh on their own schedules, not on the Steam cadence above. Read <code>checkedAt</code> on each offer${statusPage && html` and see <a href="/status">service status</a> for the current state`}.</p>`;
}

/** One line for the Winter Sale guide. */
export function freshnessLine(): SafeHtml {
  const f = freshnessFacts;
  return html`<p><a href="/docs#${FRESHNESS_ANCHOR}">How fresh are Steam prices during the sale?</a> Targets from the confirmed start: the top ${number(f.hotProducts)} apps in the first hour, the top ${number(f.warmProducts)} within ${f.openingWarmWithinHours} hours, then every ${f.hotHours}, ${f.warmHours} or ${f.dailyHours} hours. Read <code>checkedAt</code> for the time of the latest successful check.</p>`;
}
