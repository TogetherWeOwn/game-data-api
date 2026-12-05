-- Existing publications keep a NULL cursor. Only new natural publications enter fan-out.
ALTER TABLE steam_news_publications ADD COLUMN webhook_cursor TEXT;
ALTER TABLE steam_news_publications ADD COLUMN webhook_first_seen_at INTEGER;
CREATE INDEX steam_news_publications_webhooks ON steam_news_publications(webhook_first_seen_at, appid, event_id)
  WHERE webhook_cursor IS NOT NULL;

DROP TRIGGER steam_news_capture_publication;
CREATE TRIGGER steam_news_capture_publication AFTER INSERT ON steam_news_items
WHEN NEW.natural = 1
BEGIN
  INSERT INTO steam_news_publications (appid, event_id, webhook_cursor, webhook_first_seen_at)
    VALUES (NEW.appid, NEW.event_id, '', NEW.first_seen_at);
END;

CREATE TABLE news_webhook_deliveries (
  id TEXT PRIMARY KEY,
  appid INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL REFERENCES news_webhook_subscriptions(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'dead_letter', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  redriven INTEGER NOT NULL DEFAULT 0 CHECK (redriven IN (0, 1)),
  dispatch_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  last_http_status INTEGER,
  FOREIGN KEY (appid, event_id) REFERENCES steam_news_publications(appid, event_id) ON DELETE CASCADE,
  UNIQUE (appid, event_id, subscription_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX news_webhook_deliveries_subscription ON news_webhook_deliveries(subscription_id);
CREATE INDEX news_webhook_deliveries_dispatch ON news_webhook_deliveries(dispatch_at, id) WHERE state = 'pending';
CREATE INDEX news_webhook_deliveries_expiry ON news_webhook_deliveries(expires_at);

INSERT INTO schema_version (version) VALUES (45);
