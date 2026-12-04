import { HttpError, json, readJsonObject } from "../http";
import type { Route } from "../routes";
import { readPublisherNewsItem } from "./projection";
import { publisherPostUrl, publisherSourceIds, type PublisherSourceId } from "./publisher-sources";
import { businessDaysAfter } from "./takedown-clock";
import { receivedAt, requiredReference } from "./takedown-request";

interface Case {
  id: string;
  source: PublisherSourceId;
  source_url: string;
  assigned_to: string;
  received_at: number;
  deadline_at: number;
  completed_at: number | null;
}

const path = "/v1/admin/news/takedowns/publishers";
const escalation = `UPDATE publisher_news_takedowns SET escalated_at = ?1
  WHERE completed_at IS NULL AND escalated_at IS NULL AND escalate_at <= ?1`;

const view = (row: Case) => ({ ...row,
  completed_on_time: row.completed_at === null ? null : row.completed_at <= row.deadline_at,
});

function logEscalations(rows: readonly Pick<Case, "id">[]) {
  for (const { id } of rows) console.error({ event: "publisher_news_takedown_escalated", case_id: id });
}

export async function escalatePublisherTakedowns(db: D1Database, now: number): Promise<void> {
  const { results } = await db.prepare(`${escalation} RETURNING id`).bind(now).all<Pick<Case, "id">>();
  logEscalations(results);
}

async function getCase(db: D1Database, id: string): Promise<Case> {
  const row = await db.prepare("SELECT * FROM publisher_news_takedowns WHERE id = ?").bind(id).first<Case>();
  if (!row) throw new HttpError(404, "takedown_not_found", "No publisher takedown has that reference");
  return row;
}

async function detail(db: D1Database, row: Case) {
  return { ...view(row), removal: row.completed_at === null ? null : await readPublisherNewsItem(db, row.source, row.source_url) };
}

async function intake(db: D1Database, input: Record<string, unknown>, now: number) {
  const id = requiredReference(input.id, "id");
  const assignedTo = requiredReference(input.assigned_to, "assigned_to");
  const requested = input.source_url;
  const source = typeof requested === "string" && publisherSourceIds.find(pin => publisherPostUrl(pin, requested));
  const url = source && typeof requested === "string" && publisherPostUrl(source, requested);
  if (!source || !url) throw new HttpError(400, "invalid_news_url", "Use a pinned publisher news URL");
  const received = receivedAt(input.received_at, now);
  const [insert, escalated] = await db.batch<Pick<Case, "id">>([
    db.prepare(`INSERT INTO publisher_news_takedowns
      (id, source, source_url, assigned_to, received_at, recorded_at, escalate_at, deadline_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING RETURNING id`)
      .bind(id, source, url, assignedTo, received, now, businessDaysAfter(received, 1), businessDaysAfter(received, 2)),
    db.prepare(`${escalation} AND id = ?2 RETURNING id`).bind(now, id),
  ]);
  logEscalations(escalated.results);
  const row = await getCase(db, id);
  if (row.source !== source || row.source_url !== url || row.assigned_to !== assignedTo || row.received_at !== received) {
    throw new HttpError(409, "takedown_reference_in_use", "That ticket reference already identifies a different request");
  }
  return json({ data: await detail(db, row) }, insert.results.length ? 201 : 200);
}

export const publisherTakedownRoutes: Route[] = [
  { method: "POST", pattern: path, auth: "admin", handler: async c =>
    intake(c.env.DB, await readJsonObject(c.request), Date.now()) },
  { method: "GET", pattern: path, auth: "admin", handler: async c => {
    const { results } = await c.env.DB.prepare(`SELECT * FROM publisher_news_takedowns WHERE completed_at IS NULL
      ORDER BY deadline_at, id LIMIT 100`).all<Case>();
    return json({ data: results.map(view) });
  } },
  { method: "GET", pattern: `${path}/:caseId`, auth: "admin", handler: async c =>
    json({ data: await detail(c.env.DB, await getCase(c.env.DB, requiredReference(c.params.caseId, "id"))) }) },
  { method: "POST", pattern: `${path}/:caseId/complete`, auth: "admin", handler: async c => {
    const id = requiredReference(c.params.caseId, "id");
    const input = await readJsonObject(c.request);
    const operator = requiredReference(input.completed_by, "completed_by");
    const verification = requiredReference(input.verification_ref, "verification_ref");
    await c.env.DB.prepare(`UPDATE publisher_news_takedowns SET completed_at = max(recorded_at, ?2),
      completed_by = ?3, verification_ref = ?4 WHERE id = ?1 AND completed_at IS NULL`)
      .bind(id, Date.now(), operator, verification).run();
    return json({ data: await detail(c.env.DB, await getCase(c.env.DB, id)) });
  } },
];
