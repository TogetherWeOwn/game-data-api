-- Run against the isolated canary D1 with Wrangler d1 execute --file.
-- Sample counts and exact windows across rotated sites are combined in the
-- canary evidence. Initial imports are recorded as natural=0.
SELECT 'coverage' AS metric, appid, count(*) AS attempted_slots,
       sum(status IN ('ok', 'unchanged')) AS successful_slots,
       min(slot) AS first_attempted_slot, max(slot) AS last_attempted_slot
FROM steam_news_polls
GROUP BY appid
ORDER BY appid;

SELECT 'polls' AS metric, status, rss_status, api_status, rights,
       count(*) AS polls, sum(accepted) AS accepted, sum(rejected) AS rejected,
       sum(unconfirmed) AS unconfirmed, sum(item_writes) AS item_writes,
       round(avg(started_at - slot)) AS mean_lag_ms,
       max(started_at - slot) AS max_lag_ms
FROM steam_news_polls
GROUP BY status, rss_status, api_status, rights;

SELECT 'stored' AS metric, rights, count(*) AS items, count(summary) AS summaries,
       count(body_hash) AS hashes
FROM steam_news_items
GROUP BY rights;

WITH delays AS (
  SELECT first_seen_at - published_at AS delay_ms,
         row_number() OVER (ORDER BY first_seen_at - published_at) AS position,
         count(*) OVER () AS samples
  FROM steam_news_items WHERE natural = 1
)
SELECT 'natural_arrivals' AS metric, count(*) AS samples,
       max(CASE WHEN position = (50 * samples + 99) / 100 THEN delay_ms END) AS p50_ms,
       max(CASE WHEN position = (95 * samples + 99) / 100 THEN delay_ms END) AS p95_ms
FROM delays;
