import { finishPsnReplay } from "./psnlinks";
import { hasIgdbCredentials, IgdbClient, type IgdbCredentials } from "./igdb";
import { acquireCatalogLease, guardCatalogLease, releaseCatalogLease } from "./lease";
import type { CatalogSource, IgdbGame } from "./model";
import {
  importIgdbGames,
  importStoreGames,
  publishXbox360Mappings,
  type CatalogCheckpoint,
} from "./repository";
import { CatalogSourceError, fetchStorePage, type StorePage } from "./stores";

export const CATALOG_REFRESH = "catalog.refresh";

export interface CatalogEnv extends IgdbCredentials {
  DB: D1Database;
  REFRESH_QUEUE: Queue;
}

interface RefreshState {
  source: CatalogSource;
  cursor: number;
  next_at: number;
  completed_at: number | null;
  mapped_count: number | null;
  failures: number;
  last_error: string | null;
}

type IgdbPage = { games: IgdbGame[]; nextCursor: number | null };

const HOUR_MS = 60 * 60 * 1000;
const REFRESH_INTERVAL = { steam: 24 * HOUR_MS, gog: 24 * HOUR_MS, igdb: 7 * 24 * HOUR_MS };
const BACK_OFF = [HOUR_MS / 4, HOUR_MS, 6 * HOUR_MS];

function dueSource(env: CatalogEnv, now: number): Promise<RefreshState | null> {
  return env.DB.prepare(`
    SELECT * FROM catalog_refresh
    WHERE next_at <= ? AND (source <> 'igdb' OR ? = 1)
    ORDER BY next_at, source LIMIT 1
  `)
    .bind(now, Number(hasIgdbCredentials(env)))
    .first<RefreshState>();
}

export async function scheduleCatalogRefresh(env: CatalogEnv, now = Date.now()): Promise<void> {
  if (await dueSource(env, now)) await env.REFRESH_QUEUE.send({ kind: CATALOG_REFRESH });
}

async function hashPage(page: StorePage | IgdbPage): Promise<string> {
  const rows = [...page.games].sort((a, b) => a.external_id.localeCompare(b.external_id, "en"));
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(rows)),
  );
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function igdbPage(client: IgdbClient | null, cursor: number): Promise<IgdbPage> {
  if (!client) throw new CatalogSourceError("igdb_credentials_unavailable");
  return client.page(cursor);
}

async function importPage(
  db: D1Database,
  state: RefreshState,
  client: IgdbClient | null,
  owner: string,
  fetcher: typeof fetch,
): Promise<number | null> {
  const observedAt = Date.now();
  const imported =
    state.source === "igdb"
      ? { source: state.source, page: await igdbPage(client, state.cursor) }
      : { source: state.source, page: await fetchStorePage(state.source, state.cursor, fetcher) };
  const page = imported.page;
  const completed = page.nextCursor === null;
  const now = Date.now();
  const nextAt = completed ? now + REFRESH_INTERVAL[state.source] : now;
  const progress = [
    db
      .prepare(`
    UPDATE catalog_refresh SET cursor = ?, next_at = ?, failures = 0, last_error = NULL,
      completed_at = coalesce(?, completed_at),
      mapped_count = CASE WHEN ? = 1 THEN (
        SELECT count(*) FROM game_external_ids AS ids WHERE ids.provider = catalog_refresh.source
      ) ELSE mapped_count END
    WHERE source = ?
  `)
      .bind(page.nextCursor ?? 0, nextAt, completed ? now : null, Number(completed), state.source),
  ];
  if (state.source === "igdb") {
    // A resumed sweep may have started on the earlier writer. Only advance
    // the backfill through consecutive pages, in the same guarded batch.
    progress.push(
      completed
        ? db.prepare("DELETE FROM pc_store_backfill WHERE cursor = ?1 OR ?1 = 0").bind(state.cursor)
        : db
            .prepare("UPDATE pc_store_backfill SET cursor = ?2 WHERE cursor = ?1 OR ?1 = 0")
            .bind(state.cursor, page.nextCursor),
    );
  }
  // Pages cached by either previous writer lack one set of claims.
  const hash = (state.source === "igdb" ? "pc-psn-claims-v1:" : "") + (await hashPage(page));
  const previous = await db
    .prepare("SELECT hash FROM catalog_page_hashes WHERE source = ? AND cursor = ?")
    .bind(state.source, state.cursor)
    .first<string>("hash");
  const guard = guardCatalogLease(db, owner);
  if (state.source === "igdb" && !completed && state.cursor === 0 && state.completed_at === null) {
    // A fresh database has no legacy claims, but its first page is still incomplete.
    await db.batch([guard, db.prepare("INSERT OR IGNORE INTO psn_claim_replay VALUES (1)")]);
  }
  if (state.source === "igdb" && completed) progress.push(...finishPsnReplay(db));
  if (previous === hash) {
    await db.batch([guard, ...progress]);
  } else {
    const checkpoint: CatalogCheckpoint = {
      guard,
      progress,
      storeHash: (hasConflicts) =>
        hasConflicts
          ? db
              .prepare("DELETE FROM catalog_page_hashes WHERE source = ? AND cursor = ?")
              .bind(state.source, state.cursor)
          : db
              .prepare(`
          INSERT INTO catalog_page_hashes (source, cursor, hash) VALUES (?, ?, ?)
          ON CONFLICT(source, cursor) DO UPDATE SET hash = excluded.hash
          WHERE catalog_page_hashes.hash IS NOT excluded.hash
        `)
              .bind(state.source, state.cursor, hash),
    };
    if (imported.source === "igdb")
      await importIgdbGames(db, imported.page.games, checkpoint, { observedAt });
    else await importStoreGames(db, imported.source, imported.page.games, checkpoint);
  }
  return page.nextCursor;
}

export async function runCatalogRefresh(
  env: CatalogEnv,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const now = Date.now();
  const owner = await acquireCatalogLease(env.DB, now);
  if (!owner) return;
  let state: RefreshState | null = null;
  let client: IgdbClient | null = null;
  try {
    state = await dueSource(env, now);
    if (!state) return;
    if (state.cursor === 0) await publishXbox360Mappings(env.DB, guardCatalogLease(env.DB, owner));
    if (state.source === "igdb") client = IgdbClient.fromEnv(env, fetcher);
    const pages = state.source === "igdb" ? 1 : 3;
    for (let page = 0; page < pages; page++) {
      const cursor = await importPage(env.DB, state, client, owner, fetcher);
      if (cursor === null) break;
      state = { ...state, cursor, failures: 0 };
    }
  } catch (error) {
    if (!state) throw error;
    const code = error instanceof CatalogSourceError ? error.code : "catalog_import_failed";
    console.warn({
      event: "catalog_refresh_failed",
      source: state.source,
      cursor: state.cursor,
      code,
    });
    const retryAt = Date.now() + BACK_OFF[Math.min(state.failures, BACK_OFF.length - 1)];
    await env.DB.batch([
      guardCatalogLease(env.DB, owner),
      env.DB.prepare(
        "UPDATE catalog_refresh SET next_at = ?, failures = failures + 1, last_error = ? WHERE source = ?",
      ).bind(retryAt, code, state.source),
    ]);
  } finally {
    await client?.waitForNextRequest();
    await releaseCatalogLease(env.DB, owner);
  }
  await scheduleCatalogRefresh(env);
}

export async function catalogHealth(env: CatalogEnv) {
  const { results } = await env.DB.prepare(
    "SELECT source, completed_at, mapped_count, last_error, cursor FROM catalog_refresh",
  ).all<Pick<RefreshState, "source" | "completed_at" | "mapped_count" | "last_error" | "cursor">>();
  return Object.fromEntries(
    results.map((state) => [
      state.source,
      state.source === "igdb" && !hasIgdbCredentials(env)
        ? { status: "disabled: no credentials" }
        : {
            ...(state.source === "igdb" ? { enabled: true } : {}),
            status: state.last_error
              ? "degraded"
              : state.cursor
                ? "refreshing"
                : state.completed_at
                  ? "ready"
                  : "pending",
            last_completed_at:
              state.completed_at === null ? null : new Date(state.completed_at).toISOString(),
            mapped_count: state.mapped_count,
            ...(state.last_error ? { error: state.last_error } : {}),
          },
    ]),
  );
}
