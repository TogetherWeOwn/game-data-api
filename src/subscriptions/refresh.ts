import { CatalogSourceError } from "../catalog/stores";
import { PROVIDER, REGION, SERVICES, type Membership, type Service } from "./model";
import { collectMemberships } from "./sources";

export const SUBSCRIPTION_REFRESH = "subscription.refresh";
const HOUR = 60 * 60 * 1000;
const ROWS_PER_STATEMENT = 100;

interface RefreshEnv {
  DB: D1Database;
  REFRESH_QUEUE: Queue;
}

interface RefreshMessage {
  kind: typeof SUBSCRIPTION_REFRESH;
  service: Service;
  slot: number;
}

export async function scheduleSubscriptions(env: RefreshEnv, now: number): Promise<void> {
  const { results } = await env.DB.prepare("SELECT service, slot FROM subscription_refreshes WHERE region = ?")
    .bind(REGION).all<{ service: Service; slot: number }>();
  const accepted = new Map(results.map(({ service, slot }) => [service, slot]));
  const messages = SERVICES.flatMap((service) => {
    const interval = (service === "game-pass" ? 6 : 24) * HOUR;
    const slot = Math.floor(now / interval) * interval;
    return (accepted.get(service) ?? -1) < slot ? [{ body: { kind: SUBSCRIPTION_REFRESH, service, slot } }] : [];
  });
  if (messages.length > 0) await env.REFRESH_QUEUE.sendBatch(messages);
}

function distinctMemberships(rows: Membership[]): Membership[] {
  const distinct = new Map<string, Membership>();
  for (const row of rows) {
    const key = `${row.platform}/${row.plan}/${row.storeId}`;
    const previous = distinct.get(key);
    if (previous?.conceptId !== undefined && previous.conceptId !== row.conceptId) {
      throw new CatalogSourceError("subscription_conflicting_concept");
    }
    if (!previous || (!previous.streamingSupported && row.streamingSupported)) distinct.set(key, row);
  }
  return [...distinct.values()];
}

async function publish(db: D1Database, { service, slot }: RefreshMessage, rows: Membership[], now: number) {
  const token = crypto.randomUUID();
  const counts: Record<string, number> = Object.create(null);
  for (const { plan, platform } of rows) {
    const key = `${plan}/${platform}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  // In addition to source-specific page validation, quarantine drops of more than half of any
  // previous plan/platform. Apple has no declared total and a plausible partial body can parse.
  const batch = [db.prepare(`
    INSERT INTO subscription_refreshes (service, region, slot, run_token, counts) VALUES (?1, ?2, ?3, ?4, ?5)
    ON CONFLICT(service, region) DO UPDATE SET slot = excluded.slot, run_token = excluded.run_token, counts = excluded.counts
    WHERE excluded.slot > subscription_refreshes.slot AND NOT EXISTS (
      SELECT 1 FROM json_each(subscription_refreshes.counts) AS old
      LEFT JOIN json_each(excluded.counts) AS incoming ON incoming.key = old.key
      WHERE old.value > 2 * coalesce(incoming.value, 0)
    )
  `).bind(service, REGION, slot, token, JSON.stringify(counts))];
  const ownsSlot = `EXISTS (SELECT 1 FROM subscription_refreshes WHERE service = ?1 AND region = ?2 AND run_token = ?3)`;
  for (let offset = 0; offset < rows.length; offset += ROWS_PER_STATEMENT) {
    batch.push(db.prepare(`
      INSERT INTO subscription_memberships (service, region, provider, plan, platform, store_id, source_url,
        store_concept_id, streaming_supported, first_seen, last_verified, slot)
      SELECT ?1, ?2, ?4, value->>'plan', value->>'platform', value->>'storeId', value->>'sourceUrl',
        value->>'conceptId', value->>'streamingSupported', ?5, ?5, ?6
      FROM json_each(?7) WHERE ${ownsSlot}
      ON CONFLICT(service, region, platform, plan, store_id) DO UPDATE SET source_url = excluded.source_url,
        store_concept_id = excluded.store_concept_id, streaming_supported = excluded.streaming_supported,
        last_verified = excluded.last_verified, slot = excluded.slot
    `).bind(service, REGION, token, PROVIDER[service], now, slot, JSON.stringify(rows.slice(offset, offset + ROWS_PER_STATEMENT))));
  }
  batch.push(db.prepare(`
    DELETE FROM subscription_memberships WHERE service = ?1 AND region = ?2 AND slot < ?4 AND ${ownsSlot}
  `).bind(service, REGION, token, slot));
  const [accepted] = await db.batch(batch);
  return accepted.meta.changes > 0;
}

const acceptedSlot = (db: D1Database, service: Service) => db.prepare(
  "SELECT slot FROM subscription_refreshes WHERE service = ? AND region = ?",
).bind(service, REGION).first<number>("slot");

export async function refreshSubscriptions(
  env: Pick<RefreshEnv, "DB">,
  message: RefreshMessage,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
  now = Date.now,
) {
  const { service, slot } = message;
  if (!SERVICES.includes(service) || !Number.isSafeInteger(slot) || slot < 0 || slot > now()) {
    throw new CatalogSourceError("invalid_subscription_message");
  }
  if ((await acceptedSlot(env.DB, service) ?? -1) >= slot) return { service, result: "already_current" };
  const rows = distinctMemberships(await collectMemberships(service, fetcher));
  if (rows.length === 0) throw new CatalogSourceError("subscription_empty");
  if (await publish(env.DB, message, rows, now())) return { service, result: "published", observed: rows.length };
  if ((await acceptedSlot(env.DB, service) ?? -1) >= slot) return { service, result: "already_current" };
  throw new CatalogSourceError("subscription_unexpected_catalog_drop");
}
