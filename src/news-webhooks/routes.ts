import { alertEndpoint, newAlertSecret, verifyWebhookEndpoint } from "../alerts/endpoint";
import { RULE_OWNER, ruleOwnerOf } from "../alerts/owner";
import { isGameId } from "../catalog/routes";
import { newsWebhooksEnabled } from "../env";
import { HttpError, json, readJsonObject } from "../http";
import type { Route, RouteContext } from "../routes";
import { terminals } from "../stores/catalog-map";
import { eligibleNewsKey } from "./eligibility";

const ROOT = "/v1/news-webhooks";
const CAP = "CASE a.plan WHEN 'pro' THEN 25 WHEN 'business' THEN 100 END";
const FIELDS = "id, game_id, endpoint, created_at, verified_at";

interface Subscription {
  id: string;
  game_id: string;
  endpoint: string;
  created_at: number;
  verified_at: number | null;
}

function view(row: Subscription) {
  return {
    id: row.id,
    gameId: row.game_id,
    endpoint: row.endpoint,
    createdAt: new Date(row.created_at).toISOString(),
    verifiedAt: row.verified_at === null ? null : new Date(row.verified_at).toISOString(),
  };
}

function notFound() {
  return new HttpError(404, "not_found", "News webhook not found");
}

function denied() {
  return new HttpError(
    403,
    "entitlement_required",
    "News webhooks are available on Pro and Business",
  );
}

async function create({
  request,
  url,
  env: { DB: db },
  principal,
}: RouteContext): Promise<Response> {
  const { endpoint: target, gameId } = await readJsonObject(request);
  const endpoint = alertEndpoint(target);
  if (
    !endpoint ||
    endpoint.hostname === url.hostname ||
    typeof gameId !== "string" ||
    !isGameId(gameId)
  ) {
    throw new HttpError(
      400,
      "invalid_request",
      "Supply a game UUID and a public HTTPS endpoint without credentials, a query, or a fragment",
    );
  }
  const { keyId } = principal;
  const cap = await db
    .prepare(`SELECT ${CAP} AS cap FROM api_keys k JOIN accounts a ON a.id = k.account_id
    WHERE k.id = ?1 AND ${eligibleNewsKey("?2")}`)
    .bind(keyId, new Date().toISOString())
    .first<number>("cap");
  if (!cap) throw denied();
  const canonical = (await terminals(db, [gameId])).get(gameId);
  if (!canonical) throw new HttpError(404, "game_not_found", "No game with that ID");

  const now = Date.now();
  const signingSecret = newAlertSecret();
  const challenge = newAlertSecret();
  const row = await db
    .prepare(`INSERT INTO news_webhook_subscriptions
    (id, key_id, game_id, endpoint, signing_secret, challenge, created_at)
    SELECT ?1, ${RULE_OWNER}, g.id, ?2, ?3, ?4, ?5
    FROM api_keys k JOIN accounts a ON a.id = k.account_id JOIN games g ON g.id = ?6
    WHERE k.id = ?7 AND ${eligibleNewsKey("?8")}
      AND (SELECT count(*) FROM news_webhook_subscriptions WHERE key_id = ${RULE_OWNER}) < (${CAP})
    ON CONFLICT (key_id, game_id, endpoint) DO NOTHING RETURNING ${FIELDS}`)
    .bind(
      crypto.randomUUID(),
      endpoint.href,
      signingSecret,
      challenge,
      now,
      canonical,
      keyId,
      new Date(now).toISOString(),
    )
    .first<Subscription>();
  if (!row) {
    throw new HttpError(
      409,
      "news_webhook_conflict",
      "This receiver is already registered for the game, the key is at its limit, or the account changed",
    );
  }
  return json({ data: view(row), signingSecret, challenge }, 201);
}

async function list({ env: { DB: db }, principal }: RouteContext): Promise<Response> {
  const { results } = await db
    .prepare(`SELECT ${FIELDS} FROM news_webhook_subscriptions
    WHERE key_id = ${ruleOwnerOf("?1")} ORDER BY created_at, id`)
    .bind(principal.keyId)
    .all<Subscription>();
  return json({ data: results.map(view) });
}

async function verify({ env: { DB: db }, principal, params }: RouteContext): Promise<Response> {
  const { id } = params;
  if (!isGameId(id)) throw notFound();
  const { keyId } = principal;
  const owner = `SELECT ${RULE_OWNER} FROM api_keys k JOIN accounts a ON a.id = k.account_id
    WHERE k.id = ?2 AND ${eligibleNewsKey("?3")}`;
  const row = await db
    .prepare(`SELECT ${FIELDS}, challenge FROM news_webhook_subscriptions
    WHERE id = ?1 AND key_id = (${owner})`)
    .bind(id, keyId, new Date().toISOString())
    .first<Subscription & { challenge: string }>();
  if (!row) throw notFound();
  if (row.verified_at !== null) return json({ data: view(row) });
  const endpoint = alertEndpoint(row.endpoint);
  if (
    !endpoint ||
    !(await verifyWebhookEndpoint(endpoint, "gda-news-webhooks", id, row.challenge))
  ) {
    throw new HttpError(
      422,
      "news_webhook_verification_failed",
      "The endpoint did not return the expected webhook challenge",
    );
  }
  const now = Date.now();
  const verified = await db
    .prepare(`UPDATE news_webhook_subscriptions SET verified_at = coalesce(verified_at, ?4)
    WHERE id = ?1 AND key_id = (${owner}) RETURNING ${FIELDS}`)
    .bind(id, keyId, new Date(now).toISOString(), now)
    .first<Subscription>();
  if (!verified) throw notFound();
  return json({ data: view(verified) });
}

async function remove({ env: { DB: db }, params, principal }: RouteContext): Promise<Response> {
  if (!isGameId(params.id)) throw notFound();
  const deleted = await db
    .prepare(
      `DELETE FROM news_webhook_subscriptions WHERE id = ?1 AND key_id = ${ruleOwnerOf("?2")}`,
    )
    .bind(params.id, principal.keyId)
    .run();
  if (!deleted.meta.changes) throw notFound();
  return new Response(null, { status: 204 });
}

export const newsWebhookRoutes: Route[] = [
  { method: "POST", pattern: ROOT, auth: "key", enabled: newsWebhooksEnabled, handler: create },
  { method: "GET", pattern: ROOT, auth: "key", enabled: newsWebhooksEnabled, handler: list },
  {
    method: "POST",
    pattern: `${ROOT}/:id/verify`,
    auth: "key",
    enabled: newsWebhooksEnabled,
    handler: verify,
  },
  {
    method: "DELETE",
    pattern: `${ROOT}/:id`,
    auth: "key",
    enabled: newsWebhooksEnabled,
    handler: remove,
  },
];
