# Steam news canary

The five-minute trigger is dormant until `STEAM_NEWS=canary`. It selects the 25 highest-ranked Steam apps with a current catalog mapping and uses the dedicated news queue. For shared environments, CI reads the `STEAM_NEWS` variable from the corresponding GitHub environment and defaults to `off`. Stop collection by removing the variable or setting it to `off` and redeploying through CI. The queue consumer also checks the switch before contacting Steam. The hourly price and Global scheduler uses its existing trigger and queues.

The collector polls English storefront RSS and uses the official Steam News API for daily alias and tag enrichment, with a ceiling of 600 Web API requests per UTC day. API rows need the exact community-announcements feed name, both matching app IDs, and a first-party URL. Steam's external-post IDs are joined to an app-bound storefront permalink or a unique title and publication-time match. RSS remains the authority for the stored title. Ambiguous API aliases stay unjoined.

Publisher prose is processed transiently. D1 stores a SHA-256 digest for eligible bodies and a factual rewrite when typed version, build or change facts support one. Reservations from the feed response, embedded metadata and explicit notices suppress the digest, rewrite and optional classification. A later reservation clears previously retained body-derived fields. D1 stores no source prose, and this feature creates no R2 objects. Optional Clef classification is off unless `STEAM_NEWS_AI=on`, with at most eight calls a day. There is no customer news endpoint in this change.

## Hosted proof

Use a `ts-game-data-api-<key>-api` Worker on workers.dev with isolated D1 and queues. Use the same build and the same 25 mapped titles throughout the seven-day observation window. Enable only the news cron on the test site. Record aggregate evidence and tear down each site before it reaches the lane sweep deadline. If rotating sites, tie snapshots to UTC windows, exclude initial history on every site and count transition gaps as missed polls.

Measure from Steam's published timestamp to the first successful D1 commit for each natural arrival. An item first seen on the initial poll is a backfill. Later edits and alias replays keep the original first-seen time. Compute nearest-rank p50 and p95 from the underlying delay samples across all windows, with the sample count and coverage alongside both figures. A window with insufficient natural arrivals leaves latency unverified. Customer query latency will need an end-to-end readback when the paid read endpoint ships.

- Use `steam_news_polls` for attempted and successful app-slots, 304s, HTTP status and API call counts, rejected candidates and item writes. Count missing slots against 25 expected apps per five-minute slot. Use `started_at - slot` for schedule-to-poll lag.
- Use `steam_news_items` rows where `natural=1` for `first_seen_at - published_at`. Record total and natural item counts and the number of apps that had a successful poll.
- Read existing price and Global Refresh Queue lag and backlog through the existing Workers alert analytics before and during the run. Label isolated canary and shared production measurements separately. A same-runtime impact comparison requires the production cohort under the protected release gate.
- Use p50 under 10 minutes as the latency target. Check p95, sample count, app-slot coverage, HTTP throttling, and existing workload lag before raising the cohort limit.

To undo the additive migration on an isolated copy, disable the trigger and drain its queue, then drop `steam_news_aliases`, `steam_news_items`, `steam_news_sources`, `steam_news_polls`, and `steam_news_controls` in that order. Revert the schema-version row only as part of the migration restore. A production schema rollback uses the release gate and D1 restore rehearsal.
