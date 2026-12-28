import { isGameId } from "../catalog/routes";
import { HttpError, json, readJsonObject } from "../http";
import { ALL_REGIONS } from "../offers/stores";
import { ADAPTERS, adapterFor } from "../prices/engine";
import { currencyExponent } from "../prices/money";
import type { Route, RouteContext } from "../routes";
import { alertEndpoint, newAlertSecret, verifyWebhookEndpoint } from "./endpoint";
import { alertLimitSql, currentAlertKey, PRICE_ALERT_LIMITS } from "./limits";
import { DAY_MS } from "./outbox";
import { RULE_OWNER, ruleOwnerOf } from "./owner";

const ROOT = "/v1/price-alerts";
const PAGE_SIZE = 50;

interface AlertRow {
  id: string;
  endpoint: string;
  game_id: string;
  store: string;
  region: string;
  currency: string;
  drop_percent: number | null;
  target_minor: number | null;
  created_at: number;
  verified_at: number | null;
}

function alertView(row: AlertRow) {
  return {
    id: row.id,
    endpoint: row.endpoint,
    gameId: row.game_id || null,
    store: row.store || null,
    region: row.region,
    currency: row.currency,
    dropPercent: row.drop_percent,
    targetMinor: row.target_minor,
    createdAt: new Date(row.created_at).toISOString(),
    verifiedAt: row.verified_at === null ? null : new Date(row.verified_at).toISOString(),
  };
}

function invalid(message: string): never {
  throw new HttpError(400, "invalid_request", message);
}

function alertId(value: string): string {
  if (!isGameId(value)) throw alertNotFound();
  return value;
}

function alertNotFound(): HttpError {
  return new HttpError(404, "alert_not_found", "No price alert with that ID on this API key");
}

function field(body: Record<string, unknown>, name: string, pattern: RegExp): string {
  const value = body[name];
  if (typeof value !== "string" || !pattern.test(value)) invalid(`${name} has an invalid format`);
  return value;
}

function integer(value: unknown, min: number, max: number, name: string): number | null {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

async function createAlert(c: RouteContext): Promise<Response> {
  const db = c.env.DB;
  const keyId = c.principal.keyId;
  const now = Date.now();
  const at = new Date(now).toISOString();
  const body = await readJsonObject(c.request);
  const endpoint = alertEndpoint(body.endpoint);
  if (!endpoint || endpoint.hostname === c.url.hostname)
    invalid("endpoint must be a public HTTPS URL without credentials, a query, or a fragment");
  const gameId = body.gameId === undefined ? "" : field(body, "gameId", /^[0-9a-f-]{36}$/);
  if (gameId && !isGameId(gameId)) invalid("gameId must be a game UUID from the Game Data API");
  const store = body.store === undefined ? "" : field(body, "store", /^[a-z0-9]{1,40}$/);
  if (!gameId && !store) invalid("Supply gameId, store, or both");
  const region = field(body, "region", /^[a-z]{2}$/);
  if (!ALL_REGIONS.has(region)) invalid("region must be a supported lowercase region code");
  const currency = field(body, "currency", /^[A-Z]{3}$/);
  if (currencyExponent(currency) === null)
    invalid("currency must be a supported ISO 4217 currency code");
  const sold = (store ? [adapterFor(store)] : Object.values(ADAPTERS)).some(
    (adapter) =>
      adapter?.apiSellable &&
      adapter.regions.some(
        (candidate) => candidate.code === region && candidate.currency === currency,
      ),
  );
  if (!sold)
    invalid(
      `${store ? "This store does not publish" : "No store publishes"} API prices for that region and currency`,
    );
  const dropPercent = integer(body.dropPercent, 1, 100, "dropPercent");
  const targetMinor = integer(body.targetMinor, 0, Number.MAX_SAFE_INTEGER, "targetMinor");
  if ((dropPercent === null) === (targetMinor === null))
    invalid("Supply exactly one of dropPercent or targetMinor");
  const id = crypto.randomUUID();
  const signingSecret = newAlertSecret();
  const challenge = newAlertSecret();
  const limit = alertLimitSql("subscriptions");
  const created = await db
    .prepare(`INSERT INTO price_alerts
      (id, key_id, endpoint, signing_secret, challenge, game_id, store, region, currency, drop_percent, target_minor, created_at)
    SELECT ?1, ${RULE_OWNER}, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
    FROM api_keys k JOIN accounts a ON a.id = k.account_id WHERE k.id = ?12 AND ${currentAlertKey("?13")}
      AND (?5 = '' OR EXISTS (SELECT 1 FROM games WHERE id = ?5))
      AND (SELECT COUNT(*) FROM price_alerts WHERE key_id = ${RULE_OWNER}) < (${limit})
    RETURNING id, endpoint, game_id, store, region, currency, drop_percent, target_minor, created_at, verified_at`)
    .bind(
      id,
      endpoint.href,
      signingSecret,
      challenge,
      gameId,
      store,
      region,
      currency,
      dropPercent,
      targetMinor,
      now,
      keyId,
      at,
    )
    .first<AlertRow>();
  if (!created) {
    const allowed = await db
      .prepare(`SELECT (${limit}) AS cap
      FROM api_keys k JOIN accounts a ON a.id = k.account_id WHERE k.id = ?1 AND ${currentAlertKey("?2")}`)
      .bind(keyId, at)
      .first<number>("cap");
    if (!allowed)
      throw new HttpError(
        403,
        "entitlement_required",
        "Price alerts are available on Starter, Pro and Business",
      );
    if (gameId && !(await db.prepare("SELECT 1 FROM games WHERE id = ?").bind(gameId).first())) {
      throw new HttpError(404, "game_not_found", "No game with that ID");
    }
    throw new HttpError(
      409,
      "price_alert_limit",
      `This key can register up to ${allowed} price alerts`,
    );
  }
  return json({ data: alertView(created), signingSecret, challenge }, 201);
}

async function listAlerts({ env, principal }: RouteContext): Promise<Response> {
  const { results } = await env.DB.prepare(`SELECT id, endpoint, game_id, store, region, currency,
    drop_percent, target_minor, created_at, verified_at FROM price_alerts WHERE key_id = ${ruleOwnerOf("?1")} ORDER BY created_at, id`)
    .bind(principal.keyId)
    .all<AlertRow>();
  return json({ data: results.map(alertView), limits: PRICE_ALERT_LIMITS[principal.plan] });
}

async function verifyAlert({ env, principal, params }: RouteContext): Promise<Response> {
  const id = alertId(params.id);
  const db = env.DB;
  const keyId = principal.keyId;
  const row = await db
    .prepare(`SELECT alert.id, endpoint, game_id, store, region, currency,
    drop_percent, target_minor, alert.created_at, verified_at, challenge FROM price_alerts alert
    JOIN api_keys k ON ${RULE_OWNER} = alert.key_id JOIN accounts a ON a.id = k.account_id
    WHERE alert.id = ?1 AND k.id = ?2 AND ${currentAlertKey("?3")} AND (${alertLimitSql("subscriptions")}) > 0`)
    .bind(id, keyId, new Date().toISOString())
    .first<AlertRow & { challenge: string }>();
  if (!row) throw alertNotFound();
  if (row.verified_at !== null) return json({ data: alertView(row) });
  const endpoint = alertEndpoint(row.endpoint);
  if (
    !endpoint ||
    !(await verifyWebhookEndpoint(endpoint, "gda-price-alerts", id, row.challenge))
  ) {
    throw new HttpError(
      422,
      "price_alert_verification_failed",
      "The endpoint did not return the expected webhook challenge",
    );
  }
  const now = Date.now();
  const verified = await db
    .prepare(`UPDATE price_alerts SET verified_at = COALESCE(verified_at, ?1)
    WHERE id = ?2 AND key_id = (
      SELECT ${RULE_OWNER} FROM api_keys k JOIN accounts a ON a.id = k.account_id
      WHERE k.id = ?3 AND ${currentAlertKey("?4")} AND (${alertLimitSql("subscriptions")}) > 0
    ) RETURNING id, endpoint, game_id, store, region, currency, drop_percent, target_minor, created_at, verified_at`)
    .bind(now, id, keyId, new Date(now).toISOString())
    .first<AlertRow>();
  if (!verified) throw alertNotFound();
  return json({ data: alertView(verified) });
}

async function deleteAlert({ env, params, principal }: RouteContext): Promise<Response> {
  const deleted = await env.DB.prepare(
    `DELETE FROM price_alerts WHERE id = ?1 AND key_id = ${ruleOwnerOf("?2")}`,
  )
    .bind(alertId(params.id), principal.keyId)
    .run();
  if (deleted.meta.changes === 0) throw alertNotFound();
  return json({ id: params.id, deleted: true });
}

interface DeliveryLogRow {
  sequence: number;
  id: string;
  alertId: string;
  payload: string;
  state: string;
  attempts: number;
  lastAttemptAt: number | null;
  lastHttpStatus: number | null;
  lastError: string | null;
  finishedAt: number | null;
}

async function deliveries({ env, principal, url }: RouteContext): Promise<Response> {
  const cursor = url.searchParams.get("cursor");
  const before = cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor);
  if (cursor !== null && (!/^[1-9][0-9]*$/.test(cursor) || !Number.isSafeInteger(before))) {
    invalid("cursor must be a positive delivery cursor");
  }
  const { results } =
    await env.DB.prepare(`SELECT sequence, id, alert_id AS alertId, payload, state, attempts,
    last_attempt_at AS lastAttemptAt, last_http_status AS lastHttpStatus, last_error AS lastError, finished_at AS finishedAt
    FROM price_alert_deliveries WHERE key_id = ${ruleOwnerOf("?1")} AND sequence < ?2 AND observed_at >= ?3 ORDER BY sequence DESC LIMIT ?4`)
      .bind(principal.keyId, before, Date.now() - 30 * DAY_MS, PAGE_SIZE + 1)
      .all<DeliveryLogRow>();
  const page = results.slice(0, PAGE_SIZE);
  return json({
    data: page.map((row) => ({
      id: row.id,
      alertId: row.alertId,
      event: JSON.parse(row.payload) as unknown,
      state: row.state,
      attempts: row.attempts,
      lastAttemptAt: row.lastAttemptAt,
      lastHttpStatus: row.lastHttpStatus,
      lastError: row.lastError,
      finishedAt: row.finishedAt,
    })),
    nextCursor: results.length > PAGE_SIZE ? String(page[PAGE_SIZE - 1].sequence) : null,
  });
}

export const priceAlertRoutes: Route[] = [
  { method: "POST", pattern: ROOT, auth: "key", handler: createAlert },
  { method: "GET", pattern: ROOT, auth: "key", handler: listAlerts },
  { method: "GET", pattern: `${ROOT}/deliveries`, auth: "key", handler: deliveries },
  { method: "POST", pattern: `${ROOT}/:id/verify`, auth: "key", handler: verifyAlert },
  { method: "DELETE", pattern: `${ROOT}/:id`, auth: "key", handler: deleteAlert },
];
