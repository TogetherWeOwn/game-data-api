import { CatalogSourceError } from "../catalog/stores";
import { sha256Hex } from "../keys";
import { PROVIDER, REGION, SERVICES, type Membership, type Service } from "./model";
import { collectMemberships } from "./sources";

export const SUBSCRIPTION_REFRESH = "subscription.refresh";
const HOUR = 60 * 60 * 1000;
const CONFIRM_AFTER = HOUR / 2;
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

interface RefreshState {
  service: Service;
  slot: number;
  last_verified: number;
  complete: number;
  pending_at: number | null;
  pending_slot: number | null;
}

const selectState = "SELECT service, slot, last_verified, complete, pending_at, pending_slot FROM subscription_refreshes WHERE region = ?";

async function subscriptionState(db: D1Database) {
  const { results } = await db.prepare(selectState).bind(REGION).all<RefreshState>();
  return new Map(results.map((state) => [state.service, state]));
}

export async function subscriptionHealth(db: D1Database) {
  const states = await subscriptionState(db);
  return Object.fromEntries(SERVICES.map((service) => {
    const state = states.get(service);
    return [service, {
      status: !state ? "pending" : state.pending_at !== null ? "pending_confirmation" : state.complete ? "ready" : "incomplete",
      last_verified: state ? new Date(state.last_verified).toISOString() : null,
    }];
  }));
}

export async function scheduleSubscriptions(env: RefreshEnv, now: number): Promise<void> {
  const states = await subscriptionState(env.DB);
  const messages = SERVICES.flatMap((service) => {
    const interval = (service === "game-pass" ? 6 : 24) * HOUR;
    const slot = Math.floor(now / interval) * interval;
    const state = states.get(service);
    const due = (state?.slot ?? -1) < slot && !awaitingConfirmation(state, now);
    return due ? [{ body: { kind: SUBSCRIPTION_REFRESH, service, slot } }] : [];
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

async function publish(db: D1Database, { service, slot }: RefreshMessage, rows: Membership[], complete: boolean, now: number) {
  const token = crypto.randomUUID();
  const counts: Record<string, number> = Object.create(null);
  for (const { plan, platform } of rows) {
    const key = `${plan}/${platform}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const digest = await sha256Hex(JSON.stringify(rows.map(({ plan, platform, storeId }) => [plan, platform, storeId].join("/")).sort()));
  // In addition to source-specific page validation, quarantine drops of more than half of any
  // plan/platform until an independent later refresh confirms the same set of memberships.
  const batch = [db.prepare(`
    INSERT INTO subscription_refreshes (service, region, slot, run_token, counts, last_verified, complete) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?9)
    ON CONFLICT(service, region) DO UPDATE SET slot = excluded.slot, run_token = excluded.run_token, counts = excluded.counts,
      last_verified = excluded.last_verified, complete = excluded.complete, pending_digest = NULL, pending_at = NULL, pending_slot = NULL
    WHERE excluded.slot > subscription_refreshes.slot AND excluded.slot >= coalesce(subscription_refreshes.pending_slot, 0)
      AND (excluded.complete = 0 OR (subscription_refreshes.pending_digest = ?7 AND subscription_refreshes.pending_at <= ?8) OR NOT EXISTS (
        SELECT 1 FROM json_each(subscription_refreshes.counts) AS old
        LEFT JOIN json_each(excluded.counts) AS incoming ON incoming.key = old.key
        WHERE old.value > 2 * coalesce(incoming.value, 0)
      ))
  `).bind(service, REGION, slot, token, JSON.stringify(counts), now, digest, now - CONFIRM_AFTER, Number(complete)), db.prepare(`
    UPDATE subscription_refreshes SET pending_digest = ?4, pending_slot = ?3,
      pending_at = CASE WHEN pending_digest = ?4 THEN pending_at ELSE ?5 END
    WHERE service = ?1 AND region = ?2 AND slot < ?3 AND coalesce(pending_slot, 0) <= ?3
  `).bind(service, REGION, slot, digest, now)];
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
  if (complete) {
    batch.push(db.prepare(`
      DELETE FROM subscription_memberships WHERE service = ?1 AND region = ?2 AND slot < ?4 AND ${ownsSlot}
    `).bind(service, REGION, token, slot));
  } else {
    // Keep the drop baseline aligned with all retained rows, including those absent from this read.
    batch.push(db.prepare(`
      UPDATE subscription_refreshes SET counts = (
        SELECT json_group_object(bucket, n) FROM (
          SELECT plan || '/' || platform AS bucket, count(*) AS n FROM subscription_memberships
          WHERE service = ?1 AND region = ?2 GROUP BY plan, platform
        )
      ) WHERE service = ?1 AND region = ?2 AND run_token = ?3
    `).bind(service, REGION, token));
  }
  const [accepted, pending] = await db.batch(batch);
  if (accepted.meta.changes > 0) return { service, result: complete ? "published" : "published_partial", observed: rows.length };
  return { service, result: pending.meta.changes > 0 ? "pending_confirmation" : "already_current" };
}

function awaitingConfirmation(state: RefreshState | null | undefined, now: number): boolean {
  return state?.pending_at != null && state.pending_at > now - CONFIRM_AFTER;
}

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
  const state = await env.DB.prepare(`${selectState} AND service = ?`).bind(REGION, service).first<RefreshState>();
  if (state && (state.slot >= slot || (state.pending_slot ?? -1) > slot)) return { service, result: "already_current" };
  if (awaitingConfirmation(state, now())) return { service, result: "pending_confirmation" };
  const { rows: observed, complete } = await collectMemberships(service, fetcher);
  const rows = distinctMemberships(observed);
  if (rows.length === 0) throw new CatalogSourceError("subscription_empty");
  return publish(env.DB, message, rows, complete, now());
}
