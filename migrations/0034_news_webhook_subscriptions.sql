CREATE TABLE news_webhook_subscriptions (
  id TEXT PRIMARY KEY,
  key_id TEXT NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  game_id TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  signing_secret TEXT NOT NULL,
  challenge TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  verified_at INTEGER,
  UNIQUE (key_id, game_id, endpoint)
) STRICT, WITHOUT ROWID;

CREATE INDEX news_webhook_subscriptions_game ON news_webhook_subscriptions(game_id, id)
  WHERE verified_at IS NOT NULL;

INSERT INTO schema_version (version) VALUES (34);
