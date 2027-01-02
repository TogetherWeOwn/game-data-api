# Official-store registry

Every official store that CheapShark, IsThereAnyDeal or gg.deals supports, and whether this API has a price adapter for it. **Store id** is the adapter key in `src/prices/engine.ts` `ADAPTERS` and the `provider` value in `game_external_ids`; ids of stores not built yet are reserved here, so every batch uses the same one. **Status** is `have` when the adapter is registered; otherwise it says why there is none. The batch that ships or drops a store updates its row here in the same PR.

Sources were read on 2026-12-03 for this list only. None of them is a price source: CheapShark, IsThereAnyDeal and gg.deals are banned as data sources ([architecture, data sources](internals/01_architecture.md#data-sources-owner-rules-2026-12-02)).

- CheapShark `GET /api/1.0/stores`: 35 stores; `inactive` = `isActive: 0`.
- IsThereAnyDeal `GET /service/shops/v1`: 35 shops.
- gg.deals `/stores/`, read once through `page-read` on the home line: 36 stores tagged Official Store. Its 27 keyshops are excluded (below).

**Ship gate.** A store with a live canary publishes no prices until its canary has passed six consecutive runs. The canary runs hourly while the gate is closed or a sale window is open for that store, and every six hours otherwise. A window that opens or closes does not restart the count. At most one pass per UTC hour counts toward the gate. A failure restarts the count and logs `price_canary_failed` in Workers Logs.

## Store health

`GET /v1/health` shows the canary status, gate, current `cadence_hours`, the current or next Steamworks `sale_window` (`source: "steamworks_calendar"`), the current or next `operator_sale_window` (`source: "operator"`) and the latest `observed_sale_window` (`source: "observed_discount_share"`). The Starter+ calendar and sale lows use only the D1 `price_sale_event` table. The canary runs hourly while any of the three windows is open.

- Observed windows (`src/prices/observed-sale.ts`) apply to every store with a canary. The hourly cron samples the share of priced products in the store's default region that are discounted. Minute 35 of the five-minute cron repeats the sample only for stores with an elevated last sample or an open window. A window opens when consecutive samples stay at least 10 share points and 5 products above the median of the store's last 7 days of samples taken outside a window, and the discounted products whose prices a read re-confirmed after the first raised sample clear that threshold by themselves. Prices a single sweep, partial refresh or rotating deals page left in D1 do not count, and neither do reads of other pages, so a store opens once its HOT or full sweeps have re-read the sale after it starts (within 3–6 h for most stores, up to 24 h for daily sweeps). Each store is read with its own statement. The count reads only the default region's priced entries, through the covering index `price_current_region_discount` (migration 0051); before it, the price key led with store and product, so the statement read every region of the store. A store needs 12 samples over at least 3 days before it has a baseline, and at least 20 priced products. The window closes when the share falls within 5 points of the baseline it opened on, after 28 days, or when the store has fewer than 20 priced products. Windows live in `store_observed_sale` and samples (kept 8 days) in `store_discount_sample`.

- Operator windows live in the D1 table `store_sale_window`, one row per sale. With no rows, nothing changes. Set one for any store whose sale is announced in advance: an observed window opens only after the store's discounted prices have been read again, so it cannot open if the store's page breaks as the sale starts. A window changes only how often the canary runs. The public calendar and sale lows ignore it.

  ```sh
  npx wrangler d1 execute DB --env production --remote --command "INSERT INTO store_sale_window (store, starts_at, ends_at)
    VALUES ('gog', unixepoch('2027-03-01T14:00:00Z') * 1000, unixepoch('2027-03-08T14:00:00Z') * 1000)"
  ```

  Times are UTC milliseconds and a window lasts at most 28 days. Then check that `operator_sale_window` for that store shows it in `GET /v1/health` within a few minutes. A mistyped store id is stored but has no effect. To end a sale early, delete its row. The store goes back to six-hourly checks at the next hourly tick.

- The daily `scripts/collect-steam-sale-calendar.mjs` job reads the [Steamworks calendar](https://partner.steamgames.com/doc/marketing/upcoming_events) through `page-read` on the ops home line. It relays confirmed seasonal dates through the existing signed ingest route. Unchanged dates, missing headings and unavailable pages leave D1 untouched. An event omitted from the source keeps its saved window. Steam's 10 a.m. Pacific changeover is converted separately for each boundary using `America/Los_Angeles`.
- Install the job from a reviewed checkout with `npm ci` on the ops host. Use a dedicated mode-600 environment file with `GDA_INGEST_URL` and `PAGE_READ` set to the absolute path of the home-line `page-read` executable. Set the environment's paired key with `scripts/set-ingest-key.sh steam-sale-calendar <staging|production> <env-file>`. Once the protected deployment has picked up the key, schedule `node --env-file=<env-file> <checkout>/scripts/collect-steam-sale-calendar.mjs` daily under `flock`. A `steam_sale_calendar_refresh` record reports the number of dates read and rows changed. A failure or a nonempty `review` list merits checking the official source.
- Apply date or region corrections to the same ID. For upcoming store-wide dates the collector uses the Steamworks calendar as its source of truth. Pause the collector before applying a deliberate temporary override. Set `cancelled_at` in UTC milliseconds to withdraw an event. D1 rebuilds affected lows from public discounted observations in the corrected window or removes them on cancellation, in the same transaction. Rehearse corrections on local D1 before applying them to started sales. The canary's store-wide gate uses store-wide windows.
- Pause collection by removing its ops cron entry. Set the GitHub environment variable `SALE_CALENDAR=off` and use the protected deploy to close the public calendar and stop ingest with HTTP 503. Set it to `on` to reopen.
- Rehearse recovery from a pre-migration snapshot in local D1. Check the schema version, event IDs, price snapshot counts and sale and all-time minima against their pre-migration values. Capture a D1 Time Travel bookmark before the protected migration. If price writes have landed after migration, use a forward fix to preserve them. Time Travel restores the entire database to its bookmark.

### D1 index builds

Put each index build on a populated table in its own numbered migration with the line `-- d1: planned index build`. Size and rehearse it on local D1: the next production deploy applies it with no approval step. Applied migrations are skipped by the D1 ledger, including on retries. A build D1 rejects as overloaded rolls back with the ledger unchanged, so start **Deploy production** on `main` again (not a re-run of the old run, which would redeploy its older commit) and check the ledger and schema first.

Staging and production already applied the two price history index migrations. The public history paging index remains in place. The history candidate trigger uses its primary key to maintain each product, market and currency.

`GET /v1/prices/status?view=stores` uses the operator token and returns one record per registered store. `current_route` identifies where prices are read, and `home_line_reads_today` counts Camoufox attempts reported by completed collector runs, including canaries and retries. The count resets at UTC midnight. The UTC-day refresh success rate counts successful listing, detail and batch refresh attempts over recorded attempts. It is null before the first attempt.

A store becomes `stale` once it has been enabled for 24 hours and has no current price confirmed in the last 24 hours. An unchanged price confirmed by a live read is fresh. At stores that use the listing as a change signal, an unchanged entry counts when the collector confirms a price it already verified on the product page. Empty, unpriced and canary-only responses leave the freshness clock running. The Worker snapshots the state each hour for `GET /v1/health`. The operator view calculates it on demand.

Run `scripts/check-store-health.mjs <API URL> <state file>` on the ops host every 15 minutes under `flock`, using a separate state file per environment. It groups newly failing canaries and newly stale stores into one OpenMausBot alert to the Head of Engineering. A store can alert again after recovery. Failed canaries can alert while the freshness snapshot is unavailable. Four consecutive failed monitor checks also trigger an alert. Set `OMB_CLI_BIN` to the installed OpenMausBot CLI path if it is outside cron's PATH. Add `--dry-run` to preview alerts without sending or changing state. On rollout, deploy the Worker before enabling the production monitor and verify the first freshness snapshot. To stop the monitor, remove its cron entry.

### Keyed synthetic probe

`scripts/check-keyed-synthetic.mjs <API URL> <state file> [--dry-run]` catches the outages the store-health poller needs about 45 minutes to see: a down API, and 401, 403 or 429 on a keyed read. Run it on the ops host every 5 minutes under `flock`, with a separate state file per environment, and `OMB_CLI_BIN` set as for the store-health poller. It reads `GDA_SMOKE_STARTER_KEY` and `GDA_SMOKE_FREE_KEY` from the environment (`node --env-file=<smoke env file>`), never prints them, and sends them only to the given https origin.

Each run makes at most three read-only requests with a 10 s timeout and `redirect: "manual"`: `GET /v1/health` (must be 200), `GET /v1/prices/steam/1245620?region=us` with the Starter key (must be 200 with a JSON `prices` array), and the same path with the Free key, at most once per 15 minutes. The page text names each failure with a stable code: `invalid_api_key`, `wrong_environment_key`, `entitlement_required`, `quota_exceeded` and `rate_limited` (both 429, called out as the key being capped rather than an outage), `server_error` (any 5xx), `timeout`, `network_error`, `malformed_json`, `empty_body`, `prices_missing`, `unexpected_redirect`, or `http_<status>` for anything else.

A check pages once after two failed runs in a row (so within about 10 minutes for health and the Starter key, about 30 for the Free key), stays quiet for the rest of the outage, and sends one recovery line when it passes again. One failure, or fail, pass, fail, never pages. A page or recovery that fails to send is retried on the next run. State is written atomically with mode 0600, and an unreadable state file is treated as fresh. `--dry-run` prints per-check results, exits 0 and writes and sends nothing.

Quota cost: the Starter key makes 288 reads a day, about 8,640 of its 250,000 a month. The Free key makes 96 a day, about 2,880 of its 10,000 a month. The monitor shares these accounts with the Winter Sale smoke, so a Free key near its cap shows up as `quota_exceeded`.

## Battle.net production collector

`BATTLENET_INGEST` defaults to off. To activate after the preceding production release and its 30-minute watch, set the production GitHub environment variable to `on` and provide `INGEST_KEY_BATTLENET` and the dedicated `INGEST_TICKET_SECRET_BATTLENET` through the protected deployment. Check that `/v1/health` reports `battlenetIngestEnabled: true` and the approved commit. Use the paired collector key in the ops production ingest env file. The dedicated ticket secret belongs only to the Worker.

On the ops host, run `scripts/run-battlenet-production.sh pin <approved-sha>` (a wrapper for `scripts/run-home-line-production.sh battlenet`) from the reviewed build, then schedule that script with `run` once per hour. The pin uses a separate checkout from the other stores. Both commands check the live switch before accessing the checkout, and the runner requires an exact match to the healthy production commit. Advance the pin after each subsequent production deploy. The signed canary still needs six consecutive hourly passes before the first full sweep. To deactivate, stop the hourly runner and redeploy through the protected workflow with `BATTLENET_INGEST` off.

## Other home-line stores in production

Battle.net and eShop keep their own switches. For the other home-line stores, production accepts signed ingest only from stores listed in the production GitHub environment variable `INGEST_STORES` (comma-separated home-line store ids, for example `gmg,humble`; unset means none). Each listed store needs its collector key `INGEST_KEY_<STORE>` and a dedicated Worker-only ticket secret `INGEST_TICKET_SECRET_<STORE>`. The deploy fails when either is missing, and the Worker never signs production tickets with the shared `INGEST_TICKET_SECRET`. Collectors sign each request for the host they send it to, so one environment's request never passes on the other, even with the same key. The Worker also accepts the older signature without a host, and logs `ingest_legacy_signature` for each run that uses it. Remove that path in `src/ingest.ts` when no collector logs the event any more. Ticket keys are bound to the deployment's key environment, so a staging ticket never verifies on production. Every new ticket secret must also be passed through the deploy environment in `.github/workflows/deploy-production.yml` and the secrets file in `scripts/ci-deploy.sh`. Staging keeps its shared ticket secret and needs no allowlist. `/v1/health` lists the open stores in `ingestStores`.

On the ops host, run `scripts/run-home-line-production.sh <store> pin <approved-sha>` from the reviewed build, then schedule `scripts/run-home-line-production.sh <store> run` hourly from that pinned checkout (`$HOME/gda-collector/<store>`). It reads `GDA_INGEST_KEY_<STORE>` from the production ingest env file. Like the Battle.net runner, it exits quietly while the store is closed and refuses to post unless the checkout matches the healthy production commit. Advance each pin after every production deploy. To deactivate a store, remove its cron entry and redeploy without it in `INGEST_STORES`.

A closed gate (a store missing from `INGEST_STORES`, `BATTLENET_INGEST` or `ESHOP_PRICE_INGEST` off, `SALE_CALENDAR` off, a snapshot collector (`age-ratings`, `steam-sale-calendar`) without its `INGEST_KEY_*`, or a sweep page on shared staging) answers `403 ingest_disabled`. The collectors log a clean skip when their first `due` post gets it. A later page post that gets a 403 (a ticket issued before the cutover) still counts as a failed page, as before. An opened store whose key or ticket secret is missing answers `503 ingest_disabled`, because that is a broken deploy. Staging has no per-store switch, so an unprovisioned staging store also answers 503. To see which stores are wired, read the deployed config: the `INGEST_STORES` variable in the `production` GitHub environment, `ingestStores` and `battlenetIngestEnabled` in production `/v1/health`, or the same request against staging. Never POST to production `/v1/ingest/<store>` to probe the gate. Probes add noise to production logs and error metrics, and before this gate answered 403 they paged the 5xx alert.

Relayed pages of one sweep (one store, region, kind and start time) can plan at most 3,000 follow-up pages and product reads in total. Each page can still plan at most 1,000 follow-up pages. A page that would pass that total is refused as a whole with `broken_followup_budget` in the `price_listing_broken` event: its prices are not written and it is not issued again in that sweep. Pages already issued are still read, and the next sweep starts with a new budget.

## Nintendo eShop regional price collector

Each six-hour GB and DE full sweep can plan one batch of up to 50 distinct NSUIDs from the first accepted Solr page with grouped titles. The ops collector reads Nintendo's price API over the home line and signs the result and read time against the work ticket. It reads one batch at a time and uses the existing back-off ladder for blocks on the price API. The eShop listing and canary keep their own back-off and freshness checks. Omitted NSUIDs keep their previous price and confirmation times. A matching later Solr discount preserves the exact sale end.

The protected deploy defaults `ESHOP_PRICE_INGEST` to `off`. Set it to `on` alongside `INGEST_KEY_ESHOP` and the Worker-only `INGEST_TICKET_SECRET_ESHOP` in the GitHub environment to enable the relay. After production health reports the approved commit, run `node scripts/collect-home-line.mjs eshop` hourly on the ops host with the production Worker URL in `GDA_INGEST_URL` and the paired collector key in `GDA_INGEST_KEY`. To stop collection, remove the eShop cron entry and redeploy with `ESHOP_PRICE_INGEST=off`. The `price_home_batch_planned` and `eshop_exact_prices_received` events report candidate and recovered ID counts per region. `home_line_reads_today` includes actual attempts and retries.

The December 5 first-page source probe found 45 distinct GB candidates and 47 DE candidates. One exact-price call per region returned 42 GBP offers and 44 EUR offers. Nintendo marked three NSUIDs unavailable in each region and omitted none.

## Nintendo eShop catalog links

Each full sweep of the US eShop links its base games (NSUIDs that start with `7001`) to catalog games. A product links when exactly one catalog game has its name and runs on a Nintendo Switch or Switch 2. It stays unlinked when a game of that name has no platform data, or when the name is only that of an edition, an add-on or a former name. A new same-name Switch game, missing platform data, or a new Steam or GOG entry with the same name and no platform data removes an existing title link on the next full US sweep until the catalog is unambiguous again. The Canadian eShop shares the US NSUIDs, so it gets the same links. Great Britain and Germany have their own NSUIDs and get links only from IGDB. Full US sweeps commit title link updates in the same D1 batch as prices, so a failed link read or batch does not publish that sweep's prices under an older link. US hot sweeps and Canadian sweeps write prices without re-judging titles, so a renamed NSUID settles on the next full US sweep.

The eShop sells a game once per console. When more US products have the name of a game than it has Switch consoles in IGDB, some of them are other games. IGDB links from other regions (such as Great Britain, Germany or Japan) do not count toward this US limit. All of those US products stay unlinked and are listed at `/v1/catalog/mappings/review/eshop`. No model decides about them. A product that left the store keeps its row there, and so keeps its twin unlinked, until an operator deletes the row.

A US product whose price is refused, such as an unconfirmed zero, still counts as a product of its name. It keeps a title link that its current name supports, with the last good price. It gets no new link until a full US sweep reads a valid price. Until then it is listed at `/v1/catalog/mappings/review/eshop` too. A product that IGDB links keeps that link and counts as well. If it has no US price yet, it gets a row in that list, and the row stays after a valid price arrives.

IGDB's own eShop links always win. A link from a title has a row in `reseller_link_judged`, and a link from IGDB has none. A catalog import keeps the first kind, and removes the second when IGDB no longer lists it. After that a title can link the product again. To remove every link from a title after a rollback, run these in order:

```sql
DELETE FROM game_external_ids WHERE provider = 'eshop'
  AND external_id IN (SELECT external_id FROM reseller_link_judged WHERE provider = 'eshop');
DELETE FROM catalog_map_review WHERE provider = 'eshop';
DELETE FROM reseller_link_confirmed WHERE provider = 'eshop';
DELETE FROM reseller_link_judged WHERE provider = 'eshop';
```

## Price scheduling

Shared staging refreshes the Steam and Xbox products in `STAGING_PRICE_SAMPLE` at 00:07 and 12:07 UTC in the US and Great Britain. The regular canary gates and hourly health snapshots still run for the sample. The staging profile pauses full store sweeps, manifest seeds, Global sampling, catalog imports and mapping decisions, and subscription refreshes. The signed ingest endpoint accepts opted-in canaries and returns empty sweep plans. Use local D1 for bulk imports and isolated test sites with small fixtures for release checks that need additional data.

Steam tracks up to 10,000 products in six regions. The hourly scheduler uses the latest eligible Global player ranks for tracked products, then the daily manifest's Steam top-seller and review order. It reads a game every 4 h if it is in the top 500 or has a known discount or sale ending within 48 h in any supported region. Other games in the top 5,000 run every 12 h. Every tracked game is included in a daily bulk pass, which also discovers new sales outside the faster schedules. Steam's batch price endpoint reports discounts and supplies the storefront price directly. It supplies no sale end or separate product-page data. Game Data API has no wishlist or alert signal.

PlayStation product reads can be held to a daily cap. Set the production GitHub environment variable `PSN_DETAIL_DAILY_CAP` to a whole number of reads per UTC day and use the protected deploy. It is unset by default, which means no cap. A value that is not a whole number stops these reads and logs `psn_detail_cap_invalid`. The PSN canary (`psnCanary`) reads up to one product page per run outside the cap. It skips that page when no discounted offer is available. Sweep product reads count on the UTC day they start, including retries. Allow for unused reads when choosing a cap. A read can be charged but never made if the Worker stops before contacting the store and cannot prove the read was unissued.

Under a cap, newly discounted products and changed sale prices take priority over routine member price rechecks. Routine checks wait while sale reads are pending or for up to one minute after dispatch if a sale read remains outstanding. Within each priority, regions take turns by reads used that day and rotate across UTC days when tied. Outstanding requests wait in `listing_dispatch` for capacity or the end of a back-off. A product whose own read the store refuses waits for the next sweep. `psn_detail_cap_reached` logs the reads per region when the cap stops the queue. If daily demand exceeds the cap, routine checks can accumulate. To remove the cap, delete the variable and deploy again. Waiting reads resume after any back-off. Expect repeat reads when several waiting sweeps requested the same product.

Pending PlayStation details stay in `listing_dispatch` while the canary gate is closed. If the gate closes after dispatch, the consumer stages work that still needs a read. Dispatch and the consumer use the product detail's durable `price_check` confirmation to skip work already satisfied by a later read, including after the queue and lease records have been pruned. The comparison uses the staged time (the sweep time for older messages), so age alone never drops an outstanding detail.

The hourly scheduler and the dispatch consumer recover a bounded batch of expired unstarted reservations and proofs of unissued reads. If an authorization may have committed and the Worker can prove it never called the store, a separate D1 write after the refund and queue attempts saves the claim and original message for recovery from a fresh isolate. Recovery refunds the claim's original UTC day, restages any outstanding detail and clears the proof in one D1 batch. It can run with the canary closed. Pruning keeps the ledger while recoverable records remain. Proofs and reservations from the earlier format carry no message and still require original redelivery. A committed authorization without proof of an unissued read stays counted for that UTC day.

A queued refund can also restage an outstanding detail after its original UTC ledger has aged out and been pruned. The original request time still determines whether a later read covers the work. The restaged read uses the day it runs and the usual canary gate and cap. Duplicate refunds keep an equal or newer pending or dispatched detail in place. If the dispatched row has also aged out, a later refund can restage the detail again if no successful read has confirmed it. Recovery after pruning requires a refund delivery or another request for the detail.

The earlier `0071_psn_read_reservations` index had no production range query. Recovery uses the partial timestamp index in `0072_psn_read_recovery`, which orders only records eligible for recovery and lets each tick examine at most 16. The migration retires the old index on databases that already applied it.

The daily hash buckets drive stale-region alerts. The additional Steam batches reuse the same store endpoint, back-off and ship gate. Consumers use the latest product confirmation across the daily and faster batches. The `price_heat_schedule` event records the planned reads and due products each hour. The operator status reports completed store reads by UTC day.

An hour whose prices job failed before sending is made up once (an hour skipped on purpose, while backing off or with the canary gate closed, is not). After a batch store finishes its send for an hour (refresh messages queued, or skipped on purpose), the scheduler writes the R2 marker `prices/slot/<store>/<epoch hour>` (one small PUT per batch store per hour; markers older than the previous hour are deleted). The next tick looks for the previous hour's marker. If it is missing while the store is not backing off and its canary gate is open, that hour's daily buckets and Steam HOT, WARM and watched batches are queued again with a delay spread over ten minutes and at most 2,020 messages in the tick (the six-hourly sweep burst). Only one hour is made up per tick, and a store with no marker at all (the first tick of a build that writes them) is not treated as a loss. Each lost hour writes one `price_slot_catchup` line with `result` `queued`, `dropped` (the cap left no room), `failed` or `no_markers`, the hour, the number queued and the number dropped by the cap. The hourly `cron_summary` row of a rejected job carries `error_class` (`d1_busy`, `d1_error`, `r2`, `subrequests`, `timeout` or `other`), never the exception text.

A follow-up listing page that arrives while its store backs off is held: the consumer queues a delayed copy marked `held` and then acks the original. If that send fails, the original is retried like any other failed message. If the original is delivered again after the send, there can be a second copy, which costs one more read and writes no duplicate price. A copy is never held again.

One held page is due when the back-off ends. The others are due the length of the back-off after their own arrival, plus a minute, which spreads them out as they were sent. Queues can still deliver them late, together or out of order. A page that would be due after its own sweep's slot ends is left to the next sweep. If the store refuses a held page, other held pages delivered in the next hour are dropped (`skipped_held_refusal`) and the store's back-off does not change, so a held page cannot pause a canary or a sweep. The `held_page_refused` event and the page's price check record the refusal. Ordinary pages and their error retries back the store off as usual, also during that hour. First pages, product reads and batch stores are not held. The original's `queue_done` line gives the wait as `heldSeconds`.

When a confirmed store-wide Steamworks sale starts (a `price_sale_event` row with its Steamworks source and no cancellation), the first hourly tick at or after the start also reads every HOT app in all six regions, and the next five ticks each read one fifth of the other WARM apps. A tick queues a bucket and region again until it has a successful read since the start, so reads lost to back-off, blocked or failed upstream reads, or missed ticks are retried for 12 hours. Catch-up never queues more than a regular WARM tick (12 messages per region per tick), HOT first. A repeated delivery of the same tick queues nothing, a moved start begins again, and a cancelled event stops. The `price_opening_schedule` event records each tick's planned reads.

The opening-day replay (`STEAM_OPENING_REPLAY=on npx vitest run test/steam-opening-replay.test.ts`) runs the deployed planners and `refreshBucket` on local D1 with 10,000 tracked apps in six regions. It starts six hours before an 18:00 UTC opening, and 70% of apps go on sale at the start. Queue time assumes 2 s per storefront read, 0.5 s per message and two sequential consumers. The budget is the deployed schedule's own ceiling with every app HOT, measured in the same run.

| Opening day, 24 hourly ticks                       | Without the opening | With the opening | All-HOT ceiling |
| -------------------------------------------------- | ------------------: | ---------------: | --------------: |
| Top 500 checked in every region after the start    |               3.1 h |           0.15 h |               — |
| Top 5,000 checked in every region after the start  |              11.2 h |            5.2 h |               — |
| Steam storefront reads                             |               2,010 |            2,502 |           3,900 |
| Peak reads in one tick                             |                 132 |              168 |             168 |
| Queue messages (peak per tick)                     |          1,056 (48) |      1,464 (114) |               — |
| D1 rows written (prices, sale minimums and checks) |             380,856 |          346,128 |               — |

Both runs keep the confirmed event and its sale minimums; the first skips only the opening planner. The opening adds 408 queue messages and 408 check rows. Price and minimum rows follow price changes, so finding them sooner adds none, and the run with the opening wrote fewer rows in total. The busiest tick drains in 3.3 modelled minutes.

Xbox keeps its six-hour full batch sweep and three-hour sale and Game Pass sweeps. Other sale sweeps include PlayStation, Nintendo eShop, Fanatical and Epic. Signal-only listing adapters use spare capacity in their existing page-read budget to revalidate unchanged pages after seven days. Changed listings and pending confirmations take priority. Dense slices can take longer than a week. Discover and Zapagames keep their two-day revalidation. Stores whose listings supply exact prices use details when the adapter needs additional data, such as a member price or an edition.

### Watched apps

A Steam app joins the HOT 4 h set in a region when a verified price-alert rule in that region covers it. The rule must be on a game, directly or through a game merged into it, with the store left open or set to Steam, and in the region's own currency. Its key must be active and unexpired, and its account active on a plan with webhook deliveries. A store-wide Steam rule adds nothing, because it covers the whole catalog and would use the cap. An app leaves the set when its last such rule is deleted or stops being current. Apps outside the tracked manifest are ignored. If the rule read fails, that hour plans HOT and WARM apps as before and skips the watched ones.

Each region and hour reads at most `WATCHED_PER_HOUR` (400) watched apps that are not already HOT or due WARM, newest rule first and app ID second. The planner reads at most `WATCH_RULE_SCAN` (4,000) of the newest rules. Watched apps share the existing two shard messages per region and hour, so they add storefront calls and never more than those two messages. At 100 apps per call, the cap adds at most four calls per region and hour. Overflow apps keep their normal cadence.

The replay (`STEAM_WATCHED_REPLAY=on npx vitest run test/steam-watched-replay.test.ts`) uses the opening-day replay's 10,000 apps, six regions and queue model, with 0, 200 and 2,000 watched apps outside the top 500 (every app has a US rule and every fourth also a GB rule). Per day:

| Watched apps | Storefront calls | Messages | Peak messages in an hour | Planner D1 rows read per hour | Longest gap between checks |
| -----------: | ---------------: | -------: | -----------------------: | ----------------------------: | -------------------------: |
|    0 (today) |            1,344 |    1,056 |                       48 |                        21,667 |                       12 h |
|          200 |            1,346 |    1,056 |                       48 |                        25,722 |                        4 h |
|        2,000 |            1,441 |    1,056 |                       48 |                        62,172 |                        4 h |

The all-HOT ceiling in the same run is 3,900 calls a day with a peak of 168 in an hour. The 2 × 40 consumers drain every hour in under two minutes. D1 rows written do not change, because unchanged reads write only their usual bookkeeping and a drop writes one `price_alert_drops` row.

### Steam reads and monthly cost

The December 4 production snapshot at `5eff688` contained 10,000 tracked apps. The new schedule classifies 3,634 as HOT, 2,777 as WARM and 3,589 as COLD using that snapshot. The baseline uses the deployed six-hour bucket cycle. The replay uses the same IDs, six regions and 100-app request limit. Both figures cover scheduled Steam price batches. The daily manifest seed and store canary are counted separately.

| Per day                        | Deployed baseline | Replay on production snapshot |
| ------------------------------ | ----------------: | ----------------------------: |
| Steam batch reads              |             3,072 |                         2,136 |
| Queue messages for those reads |             3,072 |                         1,056 |
| D1 check and counter writes    |             6,144 |                         2,112 |

At Cloudflare list rates, the 30-day queue, D1 bookkeeping and R2 request subtotal is up to about **$0.74 before and $0.26 after**. That prices three queue operations, two D1 rows written, one R2 read and up to one R2 write per successful message. It excludes usage allowances, Worker CPU, D1 reads and price-change writes, storage, and other stores. Official Steam storefront reads have no per-call fee. If all 10,000 apps were HOT, the same catalog would use 3,900 batch reads per day across 1,056 queue messages. [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/) · [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) · [R2 pricing](https://developers.cloudflare.com/r2/pricing/)

| Store                          | CheapShark | ITAD | gg.deals | Store id       | Status                                         |
| ------------------------------ | ---------- | ---- | -------- | -------------- | ---------------------------------------------- |
| AllYouPlay                     | yes        | yes  | yes      | `allyouplay`   | have                                           |
| Amazon (PC digital)            | inactive   |      | yes      | `amazon`       | not built: see "No adapter yet"                |
| Battle.net (Blizzard Shop)     | inactive   | yes  | yes      | `battlenet`    | have                                           |
| Discover Games Store           |            |      | yes      | `discover`     | have                                           |
| DLGamer                        | inactive   | yes  |          | `dlgamer`      | no route³                                      |
| DreamGame                      | yes        | yes  | yes      | `dreamgame`    | have (USD only²)                               |
| EA app / EA Store (was Origin) | inactive   | yes  | yes      | `ea`           | have                                           |
| Epic Games Store               | yes        | yes  | yes      | `epic`         | have                                           |
| Fanatical                      | yes        | yes  | yes      | `fanatical`    | have                                           |
| FireFlower Games               |            | yes  |          | `fireflower`   | have                                           |
| Fortuna Digital                |            | yes  | yes      | `fortuna`      | have                                           |
| 2Game                          | inactive   |      |          | `2game`        | have                                           |
| GameBillet                     | yes        | yes  | yes      | `gamebillet`   | have (USD only; timed sales and full prices¹³) |
| GamersGate                     | yes        | yes  | yes      | `gamersgate`   | have (USD only¹²)                              |
| Gamesload                      | inactive   | yes  | yes      | `gamesload`    | no route⁴                                      |
| Gamesplanet DE                 |            | yes  | yes      | `gamesplanet`  | have                                           |
| Gamesplanet FR                 |            | yes  | yes      | `gamesplanet`  | have                                           |
| Gamesplanet UK                 |            | yes  | yes      | `gamesplanet`  | have                                           |
| Gamesplanet US                 | yes¹       | yes  | yes      | `gamesplanet`  | have                                           |
| Gamesporium                    |            | yes  | yes      | `gamesporium`  | have                                           |
| GameStop (PC digital)          | inactive   |      | yes      | `gamestop`     | **unassigned**                                 |
| GOG                            | yes        | yes  | yes      | `gog`          | have                                           |
| Green Man Gaming               | yes        | yes  | yes      | `gmg`          | have                                           |
| Humble Store                   | inactive   | yes  | yes      | `humble`       | have                                           |
| IndieGala Store                | yes        | yes  |          | `indiegala`    | have                                           |
| JoyBuggy                       |            | yes  | yes      | `joybuggy`     | have (US, worldwide and North American keys⁵)  |
| MacGameStore                   |            | yes  |          | `macgamestore` | have (home line, USD, genre listings⁹)         |
| Microsoft Store / Xbox         |            | yes  | yes      | `xbox`         | have                                           |
| Muve                           |            | yes  |          | `muve`         | have                                           |
| Newegg                         |            | yes  | yes      | `newegg`       | have (home line, sold by Newegg¹⁰)             |
| Nintendo eShop                 |            |      | yes      | `eshop`        | have                                           |
| Nuuvem                         |            | yes  | yes      | `nuuvem`       | featured prices (BR, US⁸)                      |
| PlanetPlay                     |            | yes  | yes      | `planetplay`   | have                                           |
| PlayerLand                     |            | yes  | yes      | `playerland`   | no route⁶                                      |
| PlayStation Store              |            |      | yes      | `psn`          | have                                           |
| Playsum                        |            | yes  | yes      | `playsum`      | have                                           |
| Rockstar Store                 |            |      | yes      | `rockstar`     | have                                           |
| Startselect                    |            |      | yes      | `startselect`  | **unassigned**                                 |
| Steam                          | yes        | yes  | yes      | `steam`        | have                                           |
| Ubisoft Store (was Uplay)      | yes        | yes  | yes      | `ubisoft`      | have                                           |
| WinGameStore                   | yes        | yes  | yes      | `wingamestore` | have (USD only¹¹)                              |
| Zapagames                      |            | yes  | yes      | `zapagames`    | have (four landing pages)                      |
| ZOOM Platform                  |            | yes  |          | `zoom`         | have                                           |

¹ CheapShark lists Gamesplanet as a single store; the four regional Gamesplanet storefronts are separate rows here, as ITAD and gg.deals list them. They are one store id, `gamesplanet`, with regions `us`, `gb`, `de` and `fr`.

² DreamGame prices in the reader's country currency, and its only switch (`/changecurrency`) is disallowed by its robots.txt, so only the home line's own region (US, USD) is read.

³ DLGamer (rechecked 2026-12-04): the current US marketplace model and the product page sampled over the home line reported zero stock. The search API requires a server token. The live US route supplies no purchasable prices to canary.

⁴ Gamesload (rechecked 2026-12-04): its homepage and sitemap still say the site is under maintenance.

⁵ JoyBuggy (JoyBuggy ApS, Denmark) charges one USD price everywhere and labels each key's activation territory (`GLBL`, `EU`, `ROW (...)`, `EFIGS`, ...). Only worldwide and North American keys count as US offers; `ROW`, `EU` and similar territories may exclude the US and are recorded as unavailable (2,895 of 4,408 products were US-eligible and in stock on 2026-12-03).

⁶ PlayerLand (rechecked 2026-12-04): playerland.com is a parked domain (a script redirect to a `/lander` domain-parking page). There is no store.

⁸ The Worker reads Nuuvem's anonymous best-seller and campaign widgets over HTTP every three hours for BRL and USD featured prices, including timed sales. The payloads are HTML fragments, so price provenance is `scrape` with fetch step `direct`. Catalog, product and search routes returned empty 403s on direct checks. Availability follows the products shown in the widgets.

⁹ MacGameStore charges USD only. Its 18 genre categories list 4,813 of the 5,451 products in its sitemap; products in no genre are not swept. Category pages show the price now and the discount but not the regular price, so they only signal changes, and the product page (regular price, sale-end countdown, JSON-LD) is what gets written. It has no price feed or API, so the home-line collector reads the pages, with at most 2 product pages per category page per sweep; product pages behind its age gate stay pending.

¹⁰ Newegg: www.newegg.com answers our server with a challenge, so the home-line collector reads its "Downloadable Games" search pages, "Sold by Newegg" only (no marketplace sellers). It sweeps the Game, DLC, mDLC and Bundle Type partitions (about 4,780 items). About 1,800 listings carry no Type facet and are not reachable, and points/credits and subscriptions are left out.

¹¹ WinGameStore (checked 2026-12-03) sells in USD only. It has no feed or JSON API, so its public pages are scraped through Camoufox on the home line (`page-read`, caller `game-data-api:PRICE-WINGAMESTORE`). Its listings (`/listing/all/` and `/listing/Specials/`, 100 a page) supply exact regular prices for unambiguous off-sale cards. Discounts remain change signals. The product page gives the regular price and a timed sale's end from its countdown (JSON-LD `priceValidUntil` is a rolling six-month date on other products, so it is not read).

¹² GamersGate (checked 2026-12-03) prices by the reader's IP country with no currency switch (our server reads EUR), so its storefront catalog JSON (`/api/games/` and `/api/offers/`, 90 a page; robots.txt allows both) is read over the home line (`page-read`, caller `game-data-api:PRICE-GAMERSGATE`), which reads USD. The JSON has exact current and regular prices; neither it nor the product pages publish sale ends.

¹³ GameBillet (checked 2026-12-03) answers our server only with a Cloudflare challenge and has no feed or search JSON, so its public pages are scraped through the home line (`page-read`, caller `game-data-api:PRICE-GAMEBILLET`), which it prices in USD ("ACTIVATES IN US"). A plain Buy Now price or an undiscounted price summary with an Add button supplies the regular price. Listing cards do not confirm activation. Only a previously priced US product qualifies. New and unavailable products require a product-page read. Discounts remain change signals for the product page, which shows the activation region, the regular price and a UTC end for timed sales. A product page that redirects elsewhere is treated as missing. Untimed discounts (a standing -15% to -17%, about 4 in 10 discounted products) publish only the sale price and a percentage, so those products are not priced until the store shows a regular price (as for DLGamer³).

During a mixed-version rollout, a legacy GameBillet or WinGameStore worker can still dispatch a detail it planned before an exact card won. The database ignores stale signal changes and attempts against the exact key. Updated workers discard details requested at or before that exact observation. A legacy listing can repeat a pending sale without recording its product ID in the check, so a concurrent page can defer an existing signal's replacement until the next listing.

**Unassigned:** Startselect and GameStop are official on gg.deals but are in no queue row yet.

## No adapter yet

- **Amazon (PC digital)** (`amazon`): its partner API requires a licence for redistribution. Public PC download searches returned an error on the home line on 2026-12-04. The accessible best-seller listing returned hardware, subscriptions and gift cards, with no qualifying PC downloads to verify.

## STORES-E sources

- **FireFlower Games** reads EUR prices from the public Spree storefront JSON API. The collector uses the plain tier for JSON. The canary compares the catalog and product endpoints.
- **Playsum** reads USD prices, stock and sale dates from the structured product-card data in the public search pages. Its public product JSON returns 403. A full sweep runs daily and is capped at 200 reads. The sampled search pages were about 2.5 MB each, so a sweep relays at most about 500 MB at that size. The canary compares the listing, product model and product structured offer.
- **Rockstar Store** reads US prices from the publisher's store listing data for nine verified PC download SKUs. The same storefront returns prices for different countries according to the reader's IP. The canary compares the listing with the Red Dead Redemption 2 product page.
- **Zapagames** checks listings on the Steam, On Sale, New Releases and Bestsellers landing pages. Their page-two links redirect back to page one. Each product page must verify US activation, stock and the visible USD price before the adapter publishes it.

Partial coverage in built adapters:

- **Discover Games** reads EUR only, from the German SKU of each product read: its listing prices by the reader's IP country (whatever region is asked) and converts by exchange rate, so listing cards are change signals only (discount and its end). Other currencies would need their country's SKU.
- **ZOOM Platform** reads its public front-page and sale-event lists: 432 of ~950 products. Its full search needs a session (Laravel CSRF).
- **Gamesporium** reads Germany's EUR variant: other countries' variants are EUR amounts converted at checkout.

## Excluded

**Keyshops and grey-market resellers**, as gg.deals tags them: Bitcodes, Difmark, Driffle, Eldorado.gg, Electronic First, Eneba, Eww.gg, G2A, G2Play, GameBoost, Gameplug.net, GamerAll, Gamers-Outlet, GAMESEAL, GAMIVO, HRK Game, Instant Gaming, K4G.com, Keycense, Kinguin, LDShop, Loaded, LootBar, MTCGame, Play-Asia, PremiumCDKeys, Yuplay. A queued store that turns out to resell grey-market keys is dropped and listed here with the reason.

**Closed stores** that CheapShark still lists as inactive: Desura, Direct2Drive, FunStockDigital, Games Republic, Gamesrocket, Get Games, ImperialGames, IndieGameStand, Noctre, Playfield, Razer Game Store, Shiny Loot, SilaGames, Voidu.
