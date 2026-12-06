import { HOUR_MS, STALE_AFTER_MS, TRACKED_PRODUCTS } from "../prices/engine";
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
  trackedProducts: TRACKED_PRODUCTS,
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
  return html`<code>checkedAt</code> is the UTC time of our latest successful read of that store for that product and region, so it moves only when a read succeeds, even when the price has not changed; compare it with the cadence below and a price whose <code>checkedAt</code> is more than ${f.staleHours} hours old is returned as <code>stale</code>.`;
}

/** `statusPage` is false while the public status page is dormant, so the section never links a 404. */
export function freshnessSection(statusPage: boolean): SafeHtml {
  const f = freshnessFacts;
  return html`<h2 id="${FRESHNESS_ANCHOR}">How fresh are prices</h2>
  <p>${checkedAtRule()}</p>
  <h3 id="steam-refresh-cadence">Steam refresh cadence</h3>
  <p>These are targets, not guarantees. A read can be delayed, blocked or fail, and then <code>checkedAt</code> does not move. An old <code>checkedAt</code> on a less popular app is expected, not a defect.</p>
  <ul>
    <li><strong>HOT, every ${f.hotHours} hours:</strong> the top ${number(f.hotProducts)} tracked Steam apps by popularity, and any tracked app whose latest stored price in any region shows a discount or whose sale ends within ${f.saleLookaheadHours} hours.</li>
    <li><strong>WARM, every ${f.warmHours} hours:</strong> the top ${number(f.warmProducts)} tracked Steam apps by popularity.</li>
    <li><strong>All other tracked Steam apps, every ${f.dailyHours} hours.</strong> We track up to ${number(f.trackedProducts)} Steam apps; an app outside that list is not refreshed on a schedule.</li>
    <li><strong>Price-alert rules, every ${f.hotHours} hours:</strong> a tracked app named by a verified single-game price-alert rule for Steam or any store, on an active key whose plan has webhook deliveries, is read on the HOT cadence in that rule's region, for up to ${number(f.watchedPerHour)} apps an hour per region, newest rules first. Store-wide rules do not count, and the rest keep their normal cadence.</li>
    <li><strong>Stale after ${f.staleHours} hours:</strong> a price not confirmed for ${f.staleHours} hours is returned as <code>stale</code> with <code>price: null</code>.</li>
  </ul>
  <h3 id="steam-sale-opening">When a store-wide Steam sale opens</h3>
  <p>Targets, not guarantees: we start from the Steamworks start time once we confirm it. The top ${number(f.hotProducts)} tracked apps are read in the first hourly slot, the next ${number(f.warmProducts - f.hotProducts)} within ${f.openingWarmWithinHours} hours, and reads still missing are queued again until ${f.openingWindowHours} hours after the start. The cadence above keeps running throughout; after ${f.openingWindowHours} hours it is the only schedule. Read <code>checkedAt</code> to see whether a given price has been confirmed since the start.</p>
  <h3 id="other-store-refresh">Other stores</h3>
  <p>Other stores refresh on their own schedules, not on the Steam cadence above. Read <code>checkedAt</code> on each offer${statusPage && html` and see <a href="/status">service status</a> for the current state`}.</p>`;
}

/** One line for the Winter Sale guide. */
export function freshnessLine(): SafeHtml {
  const f = freshnessFacts;
  return html`<p><a href="/docs#${FRESHNESS_ANCHOR}">How fresh are Steam prices during the sale?</a> Targets from the confirmed start: the top ${number(f.hotProducts)} tracked apps in the first hour, the top ${number(f.warmProducts)} within ${f.openingWarmWithinHours} hours, then every ${f.hotHours}, ${f.warmHours} or ${f.dailyHours} hours for the up to ${number(f.trackedProducts)} Steam apps we track. Read <code>checkedAt</code> for the time of the latest successful check.</p>`;
}
