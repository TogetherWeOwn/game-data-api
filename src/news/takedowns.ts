import { HttpError, json, readJsonObject } from "../http";
import type { Route } from "../routes";
import { releaseTitleHash } from "./content";
import { invalidateNews } from "./invalidation";
import { readSteamNewsItem } from "./projection";
import { OFFICIAL_FEED, permalink, STOREFRONT, validApp } from "./steam";
import { businessDaysAfter } from "./takedown-clock";
import { receivedAt, requiredReference } from "./takedown-request";

interface Takedown {
  id: string;
  appid: number;
  requested_url: string;
  requested_gid: string | null;
  event_id: string | null;
  assigned_to: string;
  received_at: number;
  recorded_at: number;
  escalate_at: number;
  deadline_at: number;
  escalated_at: number | null;
  completed_at: number | null;
  completed_by: string | null;
  verification_ref: string | null;
}

const path = "/v1/admin/news/takedowns";
const aliasPath = new RegExp(`^/news/externalpost/${OFFICIAL_FEED}/([1-9]\\d{0,24})/?$`);
const completionTarget = `SELECT coalesce(c.event_id, a.event_id, t.event_id, ?2) AS event_id
  FROM steam_news_takedowns c
  LEFT JOIN steam_news_aliases a ON a.appid = c.appid AND a.api_gid = c.requested_gid
  LEFT JOIN steam_news_tombstone_aliases t ON t.appid = c.appid AND t.api_gid = c.requested_gid
  WHERE c.id = ?1 AND (?2 IS NULL OR coalesce(c.event_id, a.event_id, t.event_id, ?2) = ?2)`;

function parseTarget(value: unknown, appid: unknown) {
  let url: URL | undefined;
  if (typeof value === "string" && value.length <= 1_000) {
    try {
      url = new URL(value);
    } catch {}
  }
  if (!url || url.username || url.password) {
    throw new HttpError(400, "invalid_news_url", "Use an official Steam announcement URL");
  }
  const canonicalApp = Number(/^\/news\/app\/([1-9]\d{0,9})\/view\//.exec(url.pathname)?.[1]);
  const canonical = validApp(canonicalApp) && permalink(url.href, canonicalApp);
  if (canonical && (appid === undefined || appid === canonicalApp)) {
    return { appid: canonicalApp, url: canonical.url, event: canonical.id, gid: null };
  }
  const alias = aliasPath.exec(url.pathname);
  if (
    alias &&
    validApp(appid) &&
    [STOREFRONT, "https://steamstore-a.akamaihd.net"].includes(url.origin)
  ) {
    return {
      appid,
      url: `${STOREFRONT}/news/externalpost/${OFFICIAL_FEED}/${alias[1]}`,
      event: null,
      gid: alias[1],
    };
  }
  throw new HttpError(
    400,
    "invalid_news_url",
    "Use an official Steam announcement URL and include appid for an external-post URL",
  );
}

async function getCase(db: D1Database, id: string): Promise<Takedown> {
  const row = await db
    .prepare("SELECT * FROM steam_news_takedowns WHERE id = ?")
    .bind(id)
    .first<Takedown>();
  if (!row)
    throw new HttpError(404, "takedown_not_found", "No publisher takedown has that reference");
  return row;
}

const view = (row: Takedown) => ({
  ...row,
  completed_on_time: row.completed_at === null ? null : row.completed_at <= row.deadline_at,
});

async function caseDetail(db: D1Database, row: Takedown) {
  const event =
    row.event_id ??
    (row.requested_gid === null
      ? null
      : await db
          .prepare(`
    SELECT event_id FROM steam_news_aliases WHERE appid = ?1 AND api_gid = ?2
    UNION ALL SELECT event_id FROM steam_news_tombstone_aliases WHERE appid = ?1 AND api_gid = ?2
  `)
          .bind(row.appid, row.requested_gid)
          .first<string>("event_id"));
  const aliases =
    event === null
      ? []
      : (
          await db
            .prepare(`
    SELECT api_gid FROM steam_news_aliases WHERE appid = ?1 AND event_id = ?2
    UNION SELECT api_gid FROM steam_news_tombstone_aliases WHERE appid = ?1 AND event_id = ?2
    ORDER BY api_gid
  `)
            .bind(row.appid, event)
            .all<{ api_gid: string }>()
        ).results.map((alias) => alias.api_gid);
  return {
    ...view(row),
    aliases,
    removal:
      row.completed_at === null || event === null
        ? null
        : await readSteamNewsItem(db, row.appid, event),
  };
}

const markEscalation = `UPDATE steam_news_takedowns SET escalated_at = ?1
  WHERE completed_at IS NULL AND escalated_at IS NULL AND escalate_at <= ?1`;

function logEscalations(rows: readonly Pick<Takedown, "id">[]) {
  for (const { id } of rows) console.error({ event: "steam_news_takedown_escalated", case_id: id });
}

export async function escalateTakedowns(db: D1Database, now: number): Promise<void> {
  const { results } = await db
    .prepare(`${markEscalation} RETURNING id`)
    .bind(now)
    .all<Pick<Takedown, "id">>();
  logEscalations(results);
}

async function intake(db: D1Database, body: Record<string, unknown>, now: number) {
  const id = requiredReference(body.id, "id");
  const assignedTo = requiredReference(body.assigned_to, "assigned_to");
  const target = parseTarget(body.source_url, body.appid);
  const received = receivedAt(body.received_at, now);
  const [insert, escalation] = await db.batch<Pick<Takedown, "id">>([
    db
      .prepare(`INSERT INTO steam_news_takedowns
        (id, appid, requested_url, requested_gid, event_id, assigned_to, received_at, recorded_at, escalate_at, deadline_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id`)
      .bind(
        id,
        target.appid,
        target.url,
        target.gid,
        target.event,
        assignedTo,
        received,
        now,
        businessDaysAfter(received, 1),
        businessDaysAfter(received, 2),
      ),
    db.prepare(`${markEscalation} AND id = ?2 RETURNING id`).bind(now, id),
  ]);
  logEscalations(escalation.results);
  const row = await getCase(db, id);
  if (
    row.appid !== target.appid ||
    row.requested_url !== target.url ||
    row.received_at !== received ||
    row.assigned_to !== assignedTo
  ) {
    throw new HttpError(
      409,
      "takedown_reference_in_use",
      "That ticket reference already identifies a different request",
    );
  }
  return json({ data: await caseDetail(db, row) }, insert.results.length ? 201 : 200);
}

async function complete(db: D1Database, id: string, body: Record<string, unknown>, now: number) {
  const operator = requiredReference(body.completed_by, "completed_by");
  const verification = requiredReference(body.verification_ref, "verification_ref");
  const prior = await getCase(db, id);
  const supplied =
    body.verified_source_url === undefined
      ? null
      : parseTarget(body.verified_source_url, prior.appid).event;
  if (body.verified_source_url !== undefined && supplied === null) {
    throw new HttpError(
      400,
      "invalid_news_url",
      "verified_source_url must be the canonical Steam post URL",
    );
  }
  const legacy =
    prior.completed_at === null
      ? await db
          .prepare(`
    WITH target AS (${completionTarget})
    SELECT item.event_id, item.title_key FROM steam_news_items item JOIN target USING (event_id)
    WHERE item.appid = ?3 AND item.title_hash IS NULL`)
          .bind(id, supplied, prior.appid)
          .first<{ event_id: string; title_key: string }>()
      : null;
  await db.batch([
    ...(legacy
      ? [
          db
            .prepare(`UPDATE steam_news_items SET title_hash = ?4
      WHERE appid = ?1 AND event_id = ?2 AND title_key = ?3 AND title_hash IS NULL`)
            .bind(
              prior.appid,
              legacy.event_id,
              legacy.title_key,
              await releaseTitleHash(legacy.title_key),
            ),
        ]
      : []),
    db
      .prepare(`
      WITH target AS (${completionTarget})
      UPDATE steam_news_takedowns SET event_id = (SELECT event_id FROM target),
        completed_at = max(recorded_at, ?3), completed_by = ?4, verification_ref = ?5
      WHERE id = ?1 AND completed_at IS NULL AND (SELECT event_id FROM target) IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM steam_news_items item JOIN target USING (event_id)
          WHERE item.appid = steam_news_takedowns.appid AND item.title_hash IS NULL)
    `)
      .bind(id, supplied, now, operator, verification),
    ...invalidateNews(db, { caseId: id }),
    db
      .prepare(`
      INSERT INTO steam_news_tombstone_aliases (appid, api_gid, event_id)
      SELECT appid, requested_gid, event_id FROM steam_news_takedowns
      WHERE id = ?1 AND completed_at IS NOT NULL AND requested_gid IS NOT NULL
      ON CONFLICT(appid, api_gid) DO NOTHING
    `)
      .bind(id),
  ]);
  const row = await getCase(db, id);
  if (row.completed_at === null) {
    throw new HttpError(
      409,
      "unresolved_news_target",
      "Verify the alias and provide its matching canonical Steam post URL.",
    );
  }
  return json({ data: await caseDetail(db, row) });
}

export const newsTakedownRoutes: Route[] = [
  {
    method: "POST",
    pattern: path,
    auth: "admin",
    handler: async (c) => intake(c.env.DB, await readJsonObject(c.request), Date.now()),
  },
  {
    method: "GET",
    pattern: path,
    auth: "admin",
    handler: async (c) => {
      const { results } =
        await c.env.DB.prepare(`SELECT * FROM steam_news_takedowns WHERE completed_at IS NULL
      ORDER BY deadline_at, id LIMIT 100`).all<Takedown>();
      return json({ data: results.map(view) });
    },
  },
  {
    method: "GET",
    pattern: `${path}/:caseId`,
    auth: "admin",
    handler: async (c) =>
      json({
        data: await caseDetail(
          c.env.DB,
          await getCase(c.env.DB, requiredReference(c.params.caseId, "id")),
        ),
      }),
  },
  {
    method: "POST",
    pattern: `${path}/:caseId/complete`,
    auth: "admin",
    handler: async (c) =>
      complete(
        c.env.DB,
        requiredReference(c.params.caseId, "id"),
        await readJsonObject(c.request),
        Date.now(),
      ),
  },
];
