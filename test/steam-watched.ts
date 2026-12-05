import { env } from "cloudflare:workers";

export interface Watched {
  appId: string;
  createdAt: number;
  region?: string;
  store?: string;
  verified?: boolean;
}

/** In bulk: one game per app with its Steam id, and one drop-percent rule on that game. */
export async function seedWatched(keyId: string, watched: readonly Watched[]): Promise<void> {
  const json = JSON.stringify(watched.map((item) => ({ region: "us", store: "steam", verified: true, ...item })));
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO games (id, slug, display_name, search_name, display_source)
      SELECT 'game-' || json_extract(value, '$.appId'), 'slug-' || json_extract(value, '$.appId'),
        'Game ' || json_extract(value, '$.appId'), 'game ' || json_extract(value, '$.appId'), 'steam' FROM json_each(?1)`).bind(json),
    env.DB.prepare(`INSERT OR IGNORE INTO game_external_ids (provider, external_id, game_id)
      SELECT 'steam', json_extract(value, '$.appId'), 'game-' || json_extract(value, '$.appId') FROM json_each(?1)`).bind(json),
    env.DB.prepare(`INSERT INTO price_alerts (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency,
        drop_percent, created_at, verified_at)
      SELECT 'alert-' || json_extract(value, '$.appId') || '-' || json_extract(value, '$.region') || '-' || json_extract(value, '$.createdAt'),
        ?2, 'https://example.com/hook', 'secret', 'challenge', 'game-' || json_extract(value, '$.appId'),
        json_extract(value, '$.store'), json_extract(value, '$.region'),
        CASE json_extract(value, '$.region') WHEN 'gb' THEN 'GBP' ELSE 'USD' END,
        30, json_extract(value, '$.createdAt'),
        CASE WHEN json_extract(value, '$.verified') THEN json_extract(value, '$.createdAt') END
      FROM json_each(?1)`).bind(json, keyId),
  ]);
}
