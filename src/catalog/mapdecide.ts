import type { WorkerEnv } from "../env";
import { gamePlatforms, runsOnPlatform, storePlatform, type Platform } from "../stores/catalog-map";
import { isResellerLinkedProvider, isStoreLinkedProvider } from "./model";
import { runMeasuredAi } from "../workers-ai";

export const MAP_DECIDE = "catalog.map_decide";
/** Decisions per job run; the hourly cron queues one run while undecided rows remain. */
export const DECISIONS_PER_RUN = 40;
/** A pick below this probability stays on the review list. */
export const CONFIDENCE_THRESHOLD = 0.9;
export const DEFAULT_DECISION_MODEL = "@cf/cloudflare/clef";
/** Failed or unreadable answers a row may get before it is left for review without one. */
export const MAX_ATTEMPTS = 3;

interface ReviewRow {
  provider: string;
  external_id: string;
  title: string;
  candidates: string;
  attempts: number;
  observed_at: number;
  judged_at: number;
}

interface Candidate {
  id: string;
  name: string;
  source: string;
  /** First release date, YYYY-MM-DD. */
  released: string | null;
  platforms: string[];
}

export interface Decision {
  decision: "applied" | "review";
  gameId: string | null;
  confidence: number | null;
  decidedBy: string;
}

const PLATFORM_LABEL: Record<Platform, string> = { pc: "PC (Windows)", mac: "Mac" };

/** The decision model's input: the product, and each candidate as one labelled choice. */
export function decisionInput(
  store: string, platform: Platform, title: string, candidates: readonly Candidate[], now: number,
  model = DEFAULT_DECISION_MODEL,
) {
  const criteria: Record<string, string> = {};
  candidates.forEach((candidate, index) => {
    const released = candidate.released === null ? "release date unknown" : `first released ${candidate.released}`;
    const platforms = candidate.platforms.length > 0 ? candidate.platforms.join(", ") : "unknown";
    criteria[`g${index + 1}`] = `${candidate.name} (${released}); platforms: ${platforms}`;
  });
  criteria.none = "None of these, or the title alone cannot tell them apart";
  const today = new Date(now).toISOString().slice(0, 10);
  return {
    model: model === "@cf/cloudflare/clef-flash" ? "clef-flash" : "clef",
    state:
      `Today is ${today}. A ${PLATFORM_LABEL[platform]} game store (${store}) sells a product whose title is the JSON ` +
      `string ${JSON.stringify(title)}. Several catalog games share that name. Pick the catalog game this product is, ` +
      "only if the title and store make it clear. A game first released after today is not out yet.",
    questions: { game: { type: "choice", instructions: "Which catalog game is the store product?", criteria } },
  };
}

/**
 * Reads the model's answer: `{ answers: { game: { choice, probabilities } } }`, possibly wrapped in
 * `result`. Applied only for a candidate label at or above the threshold; "none" or a low
 * probability leaves the row for review. Null for an answer that is not of that shape: it is
 * retried like a failed call, never recorded as a decision.
 */
export function readDecision(raw: unknown, candidates: readonly Candidate[], model: string): Decision | null {
  const body = raw !== null && typeof raw === "object" && "result" in raw ? (raw as { result: unknown }).result : raw;
  const game = (body as { answers?: { game?: { choice?: unknown; probabilities?: Record<string, unknown> } } } | null)?.answers?.game;
  const choice = game?.choice;
  const probability = typeof choice === "string" ? game?.probabilities?.[choice] : undefined;
  if (typeof choice !== "string" || typeof probability !== "number" || !Number.isFinite(probability) || probability < 0 || probability > 1) {
    return null;
  }
  const confidence = Math.round(probability * 10_000) / 10_000;
  if (choice === "none") return { decision: "review", gameId: null, confidence, decidedBy: model };
  const candidate = candidates.find((_, index) => choice === `g${index + 1}`);
  if (candidate === undefined) return null;
  return { decision: probability >= CONFIDENCE_THRESHOLD ? "applied" : "review", gameId: candidate.id, confidence, decidedBy: model };
}

async function candidateDetails(db: D1Database, ids: string[]): Promise<Map<string, Candidate>> {
  const { results } = await db
    .prepare(
      `SELECT id, display_name, display_source, display_metadata->>'$.first_release_date' AS released,
              display_metadata->>'$.platforms' AS platforms
       FROM games WHERE id IN (SELECT value FROM json_each(?1))`,
    )
    .bind(JSON.stringify(ids))
    .all<{ id: string; display_name: string; display_source: string; released: number | null; platforms: string | null }>();
  return new Map(results.map((row) => {
    const released = typeof row.released === "number" ? new Date(row.released * 1000).toISOString().slice(0, 10) : null;
    return [row.id, { id: row.id, name: row.display_name, source: row.display_source, released, platforms: gamePlatforms(row.platforms) }];
  }));
}

/**
 * Asks the decision model about up to DECISIONS_PER_RUN undecided review rows, fewest failed
 * attempts first, then oldest. An unreadable answer counts an attempt (a failing call ends the run
 * uncounted: that is an outage, not the row); after
 * MAX_ATTEMPTS the row is left for review (`error:<reason>`), so a row the model cannot answer
 * never holds up the rest. Each
 * decision is written only if the evidence and its observation are still current. The review
 * update and any new link commit together. The next listing sweep uses the committed decision.
 */
export async function runMapDecisions(env: WorkerEnv, now: number): Promise<{ result: string; decided?: number; applied?: number }> {
  if (env.AI === undefined) return { result: "no_ai_binding" };
  const model = env.MAP_DECISION_MODEL || DEFAULT_DECISION_MODEL;
  const { results: rows } = await env.DB
    .prepare(
      `SELECT review.provider, review.external_id, review.title, review.candidates, review.attempts, review.observed_at,
              max(review.observed_at, coalesce(judged.judged_at, review.observed_at)) AS judged_at
       FROM catalog_map_review AS review
       LEFT JOIN reseller_link_judged AS judged ON judged.provider = review.provider AND judged.external_id = review.external_id
       WHERE review.decision IS NULL ORDER BY review.attempts, review.observed_at LIMIT ${DECISIONS_PER_RUN}`,
    )
    .all<ReviewRow>();
  if (rows.length === 0) return { result: "nothing_due", decided: 0, applied: 0 };
  const ids = rows.map((row) => JSON.parse(row.candidates) as string[]);
  const details = await candidateDetails(env.DB, [...new Set(ids.flat())]);

  const decisions: { index: number; applied: boolean }[] = [];
  const statements: D1PreparedStatement[] = [];
  const currentReview = `provider = ?1 AND external_id = ?2 AND title = ?3 AND candidates = ?4
    AND observed_at = ?5 AND attempts = ?6 AND decision IS NULL
    AND max(observed_at, coalesce((SELECT judged_at FROM reseller_link_judged
      WHERE provider = ?1 AND external_id = ?2), observed_at)) = ?7`;
  for (const [index, row] of rows.entries()) {
    const found = ids[index].flatMap((id) => details.get(id) ?? []);
    const platform = storePlatform(row.provider);
    const candidates = found.filter((candidate) => runsOnPlatform(platform, candidate.source, candidate.platforms) !== false);
    // Only listing-linked providers: IGDB-owned links are never written here.
    const linkable = isResellerLinkedProvider(row.provider) || isStoreLinkedProvider(row.provider);
    let decision: Decision | null;
    let failure = "";
    if (!linkable || found.length !== ids[index].length || candidates.length === 0) {
      const reason = !linkable ? "unlinkable_provider" : found.length !== ids[index].length ? "stale_candidates" : "incompatible_platform";
      decision = { decision: "review", gameId: null, confidence: null, decidedBy: `error:${reason}` };
    } else {
      try {
        const input = decisionInput(row.provider, platform, row.title, candidates, now, model);
        const answer = await runMeasuredAi(env.AI, env.KEY_ENV, "catalog-mapping", model, input);
        decision = readDecision(answer, candidates, model);
        if (decision === null) failure = "malformed";
      } catch (error) {
        // A failing call is the model's outage, not this row's: stop the run without counting it,
        // so an outage never uses up the rows' attempts. Decisions made so far are still written.
        console.log({ event: "map_decision_failed", provider: row.provider, error: String(error).slice(0, 200) });
        break;
      }
    }
    const same = [row.provider, row.external_id, row.title, row.candidates, row.observed_at, row.attempts, row.judged_at] as const;
    if (decision === null) {
      console.log({ event: "map_decision_retry", provider: row.provider, failure, attempts: row.attempts + 1 });
      if (row.attempts + 1 < MAX_ATTEMPTS) {
        statements.push(env.DB
          .prepare(
            `UPDATE catalog_map_review SET attempts = attempts + 1 WHERE ${currentReview}`,
          )
          .bind(...same));
        continue;
      }
      decision = { decision: "review", gameId: null, confidence: null, decidedBy: `error:${failure}` };
    }
    decisions.push({ index: statements.length, applied: decision.decision === "applied" });
    statements.push(env.DB
      .prepare(
        `UPDATE catalog_map_review SET decision = ?8, game_id = ?9, confidence = ?10, decided_at = ?11, decided_by = ?12
         WHERE ${currentReview}`,
      )
      .bind(...same, decision.decision, decision.gameId, decision.confidence, now, decision.decidedBy));
    if (decision.decision === "applied") {
      // changes() refers to the guarded UPDATE immediately above in this D1 batch.
      statements.push(env.DB
        .prepare(
          `INSERT INTO game_external_ids (provider, external_id, game_id, store_game_id)
           SELECT ?1, ?2, ?3, NULL WHERE changes() = 1
           ON CONFLICT (provider, external_id) DO NOTHING`,
        )
        .bind(row.provider, row.external_id, decision.gameId));
    }
  }
  const results = statements.length > 0 ? await env.DB.batch(statements) : [];
  const committed = decisions.filter(({ index }) => results[index].meta.changes === 1);
  return { result: "decided", decided: committed.length, applied: committed.filter(({ applied }) => applied).length };
}

/** Hourly: queue one decision run while any review row is undecided. */
export async function scheduleMapDecisions(env: WorkerEnv): Promise<void> {
  if (env.AI === undefined) return;
  const due = await env.DB.prepare("SELECT 1 AS due FROM catalog_map_review WHERE decision IS NULL LIMIT 1").first<number>("due");
  if (due === null) return;
  await env.REFRESH_QUEUE.send({ kind: MAP_DECIDE }, { contentType: "json" });
}
