# Glossary

- **Account / plan / key:** every client is an account on a plan (Free, Starter, Pro, Business). An account holds up to 10 active API keys. `gda_test_` keys work on local and staging, `gda_live_` keys only on production.
- **Entitlement:** a plan capability a route requires (for example `news_read`). A denied request reloads the key row from the D1 primary before refusing.
- **Home line:** the owner's residential connection that the `page-read` collectors use. It is the only allowed scraping path.
- **Collector:** an ops-server job that reads a store through the home line and posts normalised offers to signed ingest. It never writes to D1.
- **Signed ingest:** the route collectors post to, authorised by a per-store ticket secret and collector key.
- **Canary / ship gate:** a per-store route check. A store's price sweep ships only after 6 consecutive passing canary runs.
- **Global:** popularity, rank and trend scores sampled from Steam; capped at 90,000 Steam Web API calls a day.
- **HOT shard:** the frequently refreshed set of watched apps whose prices are re-read first.
- **Test site:** an isolated per-PR Worker with its own D1, R2, queues, KV and Durable Objects, built and deployed by the Deploy preview workflow when a PR has the `test-site` label.
- **Row budget:** the lifetime D1 write allowance of a disposable cloud database (5,000 rows).
