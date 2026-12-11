import { dumpGame, readDimension, readGameWindow } from "./dump-csv";
import {
  dumpKey,
  listDumpFiles,
  pruneDumpFiles,
  stageDumpFile,
  type DumpFile,
} from "./dump-source";
import { hasIgdbCredentials, IgdbClient, type IgdbCredentials } from "./igdb";
import { acquireCatalogLease, guardCatalogLease, releaseCatalogLease } from "./lease";
import { importIgdbGames } from "./repository";
import { CatalogSourceError } from "./stores";

export const IGDB_DUMP = "catalog.igdb-dump";
const BATCH_SIZE = 200;
const FILE_ERRORS = new Set([
  "invalid_igdb_dump_manifest",
  "invalid_igdb_dump_download",
  "igdb_dump_version_changed",
  "igdb_dump_file_missing",
  "invalid_igdb_dump_csv",
  "invalid_igdb_game",
]);

interface DumpEnv extends IgdbCredentials {
  DB: D1Database;
  DATA: R2Bucket;
  REFRESH_QUEUE: Queue;
}

interface Progress {
  files: DumpFile[];
  staged: number;
  offset: number;
  header?: string[];
  done?: boolean;
  games: number;
  changed: number;
}

interface Completion {
  keys: string[];
  at: number;
  games: number;
  changed: number;
}

interface State {
  status: "pending" | "no access yet" | "importing" | "ready" | "failed";
  day?: string;
  active?: Progress;
  completed?: Completion;
  error?: string;
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

async function readState(db: D1Database): Promise<State> {
  const json = await db
    .prepare("SELECT state FROM igdb_dump_refresh WHERE id = 1")
    .first<string>("state");
  if (json === null) throw new CatalogSourceError("igdb_dump_state_missing");
  return JSON.parse(json) as State;
}

function writeState(db: D1Database, state: State): D1PreparedStatement {
  return db
    .prepare("UPDATE igdb_dump_refresh SET state = ? WHERE id = 1")
    .bind(JSON.stringify(state));
}

async function save(
  db: D1Database,
  owner: string,
  state: State,
  extra: D1PreparedStatement[] = [],
): Promise<void> {
  await db.batch([guardCatalogLease(db, owner), writeState(db, state), ...extra]);
}

function invalidateApiHashes(db: D1Database, changed: number): D1PreparedStatement[] {
  return changed ? [db.prepare("DELETE FROM catalog_page_hashes WHERE source = 'igdb'")] : [];
}

function due(state: State, day: string): boolean {
  return state.active !== undefined || state.day === undefined || state.day < day;
}

export async function scheduleIgdbDump(env: DumpEnv, scheduledAt: number): Promise<void> {
  if (hasIgdbCredentials(env) && due(await readState(env.DB), utcDay(scheduledAt))) {
    await env.REFRESH_QUEUE.send({ kind: IGDB_DUMP });
  }
}

async function importWindow(
  env: DumpEnv,
  owner: string,
  state: State,
  progress: Progress,
): Promise<void> {
  const [genreFile, platformFile, gameFile] = progress.files;
  const [genres, platforms, window] = await Promise.all([
    readDimension(env.DATA, dumpKey(genreFile)),
    readDimension(env.DATA, dumpKey(platformFile)),
    readGameWindow(env.DATA, dumpKey(gameFile), progress.offset, progress.header),
  ]);
  if (window.done && progress.games + window.rows.length === 0) {
    throw new CatalogSourceError("invalid_igdb_dump_csv");
  }
  const observedAt = Math.min(genreFile.updatedAt, platformFile.updatedAt, gameFile.updatedAt);
  progress.header = window.header;
  const startOffset = progress.offset;
  for (let index = 0; index < window.rows.length; index += BATCH_SIZE) {
    const batch = window.rows.slice(index, index + BATCH_SIZE);
    const games = batch.map(({ record }) => dumpGame(record, genres, platforms));
    if (new Set(games.map(({ external_id }) => external_id)).size !== games.length) {
      throw new CatalogSourceError("invalid_igdb_dump_csv");
    }
    const last = index + batch.length === window.rows.length;
    await importIgdbGames(
      env.DB,
      games,
      {
        guard: guardCatalogLease(env.DB, owner),
        recordChanges: (changed) => {
          progress.offset = last ? window.next : startOffset + batch.at(-1)!.info.bytes;
          progress.done = last && window.done;
          progress.games += games.length;
          progress.changed += changed;
          return writeState(env.DB, state);
        },
      },
      { observedAt, metadataOnly: true },
    );
  }
  if (window.rows.length === 0) {
    progress.offset = window.next;
    progress.done = window.done;
    await save(env.DB, owner, state);
  }
}

async function advance(
  env: DumpEnv,
  client: IgdbClient,
  owner: string,
  state: State,
  day: string,
  fetcher: typeof fetch,
): Promise<boolean> {
  if (!state.active) {
    const files = await listDumpFiles(client);
    if (!files) {
      await save(env.DB, owner, { day, status: "no access yet", completed: state.completed });
      console.log({ event: "igdb_dump_probe", status: "no access yet", day });
      return false;
    }
    if (JSON.stringify(files.map(dumpKey)) === JSON.stringify(state.completed?.keys)) {
      await save(env.DB, owner, { ...state, day, status: "ready" });
      return false;
    }
    await save(env.DB, owner, {
      ...state,
      day,
      status: "importing",
      active: { files, staged: 0, offset: 0, games: 0, changed: 0 },
    });
    return true;
  }

  const progress = state.active;
  if (progress.staged < progress.files.length) {
    await stageDumpFile(env.DATA, client, progress.files[progress.staged], fetcher);
    progress.staged++;
    await save(env.DB, owner, state);
    return true;
  }
  if (!progress.done) {
    await importWindow(env, owner, state, progress);
    return true;
  }

  const keys = progress.files.map(dumpKey);
  await pruneDumpFiles(env.DATA, progress.files);
  const { games, changed } = progress;
  const completed = { keys, games, changed, at: Date.now() };
  await save(
    env.DB,
    owner,
    { day: state.day, status: "ready", completed },
    invalidateApiHashes(env.DB, changed),
  );
  console.log({ event: "igdb_dump_imported", games, changed });
  return false;
}

export async function runIgdbDump(env: DumpEnv, fetcher: typeof fetch = fetch): Promise<void> {
  const client = IgdbClient.fromEnv(env, fetcher);
  if (!client) return;
  const now = Date.now();
  const day = utcDay(now);
  const owner = await acquireCatalogLease(env.DB, now);
  if (!owner) throw new CatalogSourceError("catalog_refresh_busy");
  let more = false;
  try {
    const state = await readState(env.DB);
    if (!due(state, day)) return;
    try {
      more = await advance(env, client, owner, { ...state, error: undefined }, day, fetcher);
    } catch (error) {
      if (!(error instanceof CatalogSourceError)) throw error;
      if (error.code === "upstream_http_401" || error.code === "upstream_http_403") {
        await save(env.DB, owner, { day, status: "no access yet", completed: state.completed });
        console.log({ event: "igdb_dump_probe", status: "no access yet", day, code: error.code });
      } else if (FILE_ERRORS.has(error.code)) {
        await save(
          env.DB,
          owner,
          { day, status: "failed", error: error.code, completed: state.completed },
          invalidateApiHashes(env.DB, state.active?.changed ?? 0),
        );
        console.warn({ event: "igdb_dump_failed", day, code: error.code });
      } else {
        throw error;
      }
    }
  } finally {
    await client.waitForNextRequest();
    await releaseCatalogLease(env.DB, owner);
  }
  if (more) await env.REFRESH_QUEUE.send({ kind: IGDB_DUMP });
}

export async function igdbDumpHealth(env: DumpEnv) {
  if (!hasIgdbCredentials(env)) return { status: "disabled: no credentials" };
  const { status, day, completed, error } = await readState(env.DB);
  return {
    status,
    last_probe_day: day ?? null,
    ...(completed
      ? {
          last_completed_at: new Date(completed.at).toISOString(),
          games: completed.games,
          changed: completed.changed,
        }
      : {}),
    ...(error ? { error } : {}),
  };
}
