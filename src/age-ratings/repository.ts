import { z } from "zod";
import {
  ATTRIBUTION,
  BOARDS,
  DESCRIPTORS,
  MARKETS,
  PLATFORM,
  RATINGS,
  boardLookupUrl,
  boardSourceUrl,
  type Board,
} from "./boards";
import { TARGETS } from "./targets";

const DAY = 86_400_000;
const INTEREST = 120 * DAY;
const REFRESH = 90 * DAY;
const RETRY = 7 * DAY;
const LEASE = 10 * 60_000;
const PACE = 2 * 60_000;

interface Target {
  steam_id: string;
  title: string;
  releaseAt: number;
}
interface Job {
  game_id: string;
  board: Board;
  title: string;
  checked_at: number | null;
  release_at: number;
  scheduled_at: number;
  facts: string | null;
}

export async function ratingTarget(db: D1Database, gameId: string): Promise<Target | false | null> {
  const { results } = await db
    .prepare(`
    SELECT game.display_name AS title, ids.external_id AS steam_id
    FROM games AS game
    LEFT JOIN game_external_ids AS ids ON ids.game_id = game.id AND ids.provider = 'steam'
      AND ids.external_id IN (SELECT value FROM json_each(?))
    WHERE game.id = ? AND game.merged_into IS NULL
  `)
    .bind(JSON.stringify(Object.keys(TARGETS)), gameId)
    .all<{ title: string; steam_id: string | null }>();
  if (!results.length) return null;
  const match = results.find((row) => row.steam_id && TARGETS[row.steam_id]?.title === row.title);
  if (!match?.steam_id) return false;
  return {
    steam_id: match.steam_id,
    title: match.title,
    releaseAt: TARGETS[match.steam_id].releaseAt,
  };
}

export async function requestRatings(
  db: D1Database,
  gameId: string,
  target: Target,
  now: number,
): Promise<void> {
  await db
    .prepare(`
    INSERT INTO board_rating_jobs (game_id, board, steam_id, title, release_at, interest_until, due_at)
    SELECT ?1, value, ?2, ?3, ?4, ?5, ?6 FROM json_each(?7)
    WHERE EXISTS (
      SELECT 1 FROM games JOIN game_external_ids ids ON ids.game_id = games.id
      WHERE games.id = ?1 AND games.merged_into IS NULL AND games.display_name = ?3
        AND ids.provider = 'steam' AND ids.external_id = ?2
    )
    ON CONFLICT (game_id, board) DO UPDATE SET interest_until = excluded.interest_until
    WHERE board_rating_jobs.steam_id = excluded.steam_id AND board_rating_jobs.title = excluded.title
      AND board_rating_jobs.interest_until < excluded.interest_until
  `)
    .bind(
      gameId,
      target.steam_id,
      target.title,
      target.releaseAt,
      now + INTEREST,
      now,
      JSON.stringify(BOARDS),
    )
    .run();
}

export async function ratingView(
  db: D1Database,
  gameId: string,
  target: Target | false,
  now: number,
) {
  const jobs = target
    ? (
        await db
          .prepare(`
    SELECT board, checked_at, facts FROM board_rating_jobs
    WHERE game_id = ? AND steam_id = ? AND title = ? AND interest_until > ? AND ${currentGame}
  `)
          .bind(gameId, target.steam_id, target.title, now)
          .all<Pick<Job, "board" | "checked_at" | "facts">>()
      ).results
    : [];
  return {
    data: {
      game_id: gameId,
      platform: PLATFORM,
      attribution: ATTRIBUTION,
      coverage: BOARDS.map((board) => {
        const job = jobs.find((entry) => entry.board === board);
        const identity = { board, market: MARKETS[board] };
        if (job?.checked_at == null) return { ...identity, status: job ? "pending" : "unknown" };
        const checked_at = new Date(job.checked_at).toISOString();
        if (job.facts && now - job.checked_at < INTEREST) {
          return {
            ...identity,
            status: "verified",
            checked_at,
            ...factsSchema.parse(JSON.parse(job.facts)),
          };
        }
        return { ...identity, status: "unknown", checked_at };
      }),
    },
  };
}

const currentGame = `EXISTS (
  SELECT 1 FROM games AS game
  JOIN game_external_ids AS ids ON ids.game_id = game.id AND ids.provider = 'steam'
  WHERE game.id = board_rating_jobs.game_id AND game.merged_into IS NULL
    AND game.display_name = board_rating_jobs.title AND ids.external_id = board_rating_jobs.steam_id
)`;

export async function claimRating(db: D1Database, board: Board, now: number) {
  const lease = crypto.randomUUID();
  const [, claim] = await db.batch<Job>([
    db
      .prepare(`DELETE FROM board_rating_jobs
      WHERE interest_until <= ?1 AND due_at <= ?1 AND (started_at IS NULL OR started_at <= ?2)`)
      .bind(now, now - PACE),
    db
      .prepare(`
      WITH due AS MATERIALIZED (
        SELECT game_id, board, due_at FROM board_rating_jobs
        WHERE board = ?5 AND due_at <= ?3 AND interest_until > ?3
          AND (lease_until IS NULL OR lease_until <= ?3) AND ${currentGame}
          AND NOT EXISTS (SELECT 1 FROM board_rating_jobs WHERE board = ?5 AND started_at > ?6)
        ORDER BY due_at, game_id LIMIT 1
      )
      UPDATE board_rating_jobs SET lease = ?1, lease_until = ?2, started_at = ?3,
        due_at = CASE WHEN release_at > ?3 THEN min(release_at, ?4) ELSE ?4 END
      WHERE (game_id, board) = (SELECT game_id, board FROM due)
      RETURNING game_id, board, title, checked_at, release_at, (SELECT due_at FROM due) AS scheduled_at
    `)
      .bind(lease, now + LEASE, now, now + RETRY, board, now - PACE),
  ]);
  const job = claim.results[0];
  if (!job) return null;
  const reason =
    job.checked_at === null
      ? "initial"
      : job.scheduled_at === job.release_at ||
          (job.checked_at < job.release_at && job.release_at <= now)
        ? "release"
        : "refresh";
  return {
    game_id: job.game_id,
    board,
    title: job.title,
    reason,
    lease,
    url: boardLookupUrl(board, job.title),
  };
}

const factsSchema = z.strictObject({
  rating: z.string().max(24),
  descriptors: z.array(z.string().max(40)).max(16),
  rating_date: z.iso.date().optional(),
  source_url: z.string().max(512),
});

export const collectionRequest = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("due"), board: z.enum(BOARDS) }),
  z.strictObject({ type: z.literal("result"), lease: z.uuid(), facts: factsSchema.nullable() }),
]);

export async function saveRating(
  db: D1Database,
  lease: string,
  facts: z.infer<typeof factsSchema> | null,
  now: number,
) {
  const job = await db
    .prepare(`
    SELECT board, title FROM board_rating_jobs WHERE lease = ? AND lease_until > ? AND interest_until > ?
  `)
    .bind(lease, now, now)
    .first<Pick<Job, "board" | "title">>();
  if (!job) return "expired";
  if (facts) {
    const ratings: readonly string[] = RATINGS[job.board];
    const descriptors: readonly string[] = DESCRIPTORS[job.board];
    if (
      !ratings.includes(facts.rating) ||
      !facts.descriptors.every((label) => descriptors.includes(label)) ||
      !boardSourceUrl(job.board, job.title, facts.source_url) ||
      (facts.rating_date && facts.rating_date > new Date(now).toISOString().slice(0, 10))
    )
      return "invalid";
    facts.descriptors = [...new Set(facts.descriptors)];
  }
  const result = await db
    .prepare(`
    UPDATE board_rating_jobs SET facts = ?1, checked_at = ?2, lease = NULL, lease_until = NULL,
      due_at = CASE WHEN started_at < release_at THEN min(release_at, ?3) ELSE ?3 END
    WHERE lease = ?4 AND lease_until > ?2 AND interest_until > ?2 AND ${currentGame}
  `)
    .bind(facts ? JSON.stringify(facts) : null, now, now + REFRESH, lease)
    .run();
  return result.meta.changes === 1 ? "saved" : "expired";
}
