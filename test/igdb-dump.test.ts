import { applyD1Migrations, createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { IGDB_DUMP, igdbDumpHealth, runIgdbDump, scheduleIgdbDump } from "../src/catalog/dump";
import { dumpGame, readDimension, readGameWindow } from "../src/catalog/dump-csv";
import { getGame, importIgdbGames } from "../src/catalog/repository";
import type { IgdbGame } from "../src/catalog/model";
import worker from "../src/index";
import csv from "./fixtures/catalog/igdb-dump.json";
import token from "./fixtures/catalog/twitch-token.json";

const updated = 1_767_225_600;
const endpoints = ["genres", "platforms", "games"] as const;
const files = endpoints.map((endpoint) => ({
  endpoint, updated_at: updated, file_name: `${updated}_${endpoint}.csv`,
}));
const headers = "id,name,first_release_date,genres,platforms,summary\r\n";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare(`UPDATE igdb_dump_refresh SET state = '{"status":"pending"}'`),
    env.DB.prepare("UPDATE catalog_refresh_lock SET owner = NULL, expires_at = 0"),
    env.DB.prepare("DELETE FROM game_external_ids"),
    env.DB.prepare("DELETE FROM game_slugs"),
    env.DB.prepare("DELETE FROM games"),
  ]);
  const { objects } = await env.DATA.list({ prefix: "catalog/igdb-dumps/" });
  await env.DATA.delete(objects.map(({ key }) => key));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function bindings(test: string) {
  const send = vi.fn<(message: unknown) => Promise<void>>().mockResolvedValue(undefined);
  return {
    send,
    env: { ...env, IGDB_CLIENT_ID: `dump-${test}`, IGDB_CLIENT_SECRET: "fixture", REFRESH_QUEUE: { send } as unknown as Queue },
  };
}

function source(
  options: { listing?: Response; games?: string; badUrl?: boolean; badVersion?: boolean; downloadStatus?: number } = {},
) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "id.twitch.tv") return Response.json(token);
    if (url.hostname === "api.igdb.com") {
      expect(init?.method).toBe("GET");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-app-token");
      if (url.pathname === "/v4/dumps") return options.listing?.clone() ?? Response.json(files);
      const file = files.find(({ endpoint }) => url.pathname === `/v4/dumps/${endpoint}`)!;
      const body = file.endpoint === "games" ? options.games ?? csv.games : csv[file.endpoint];
      return Response.json({
        ...file,
        updated_at: file.updated_at + Number(options.badVersion ?? false),
        s3_url: options.badUrl ? "https://example.test/data" : `https://igdb.s3.us-east-1.amazonaws.com/${file.endpoint}?sig=fixture`,
        size_bytes: new TextEncoder().encode(body).length,
      });
    }
    expect(url.hostname).toBe("igdb.s3.us-east-1.amazonaws.com");
    expect(init?.redirect).toBe("manual");
    expect(init?.headers).toBeUndefined();
    if (options.downloadStatus) return new Response("download error", { status: options.downloadStatus });
    const endpoint = url.pathname.slice(1) as keyof typeof csv;
    return new Response(endpoint === "games" ? options.games ?? csv.games : csv[endpoint]);
  });
}

async function drain(job: ReturnType<typeof bindings>, fetcher: typeof fetch) {
  for (let count = 0; count < 10; count++) {
    const sends = job.send.mock.calls.length;
    await runIgdbDump(job.env, fetcher);
    if (job.send.mock.calls.length === sends) return;
    expect(job.send).toHaveBeenLastCalledWith({ kind: IGDB_DUMP });
  }
  throw new Error("IGDB dump did not finish in ten jobs");
}

it.each([401, 403, 204, 200])("probes only once per UTC day without access (%s)", async (status) => {
  const job = bindings(String(status));
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const fetcher = source({ listing: status === 200 ? Response.json([]) : new Response(null, { status }) });
  await scheduleIgdbDump(job.env, Date.now());
  expect(job.send).toHaveBeenCalledOnce();
  expect(job.send).toHaveBeenLastCalledWith({ kind: IGDB_DUMP });
  await runIgdbDump(job.env, fetcher);
  await runIgdbDump(job.env, fetcher);
  await scheduleIgdbDump(job.env, Date.now());
  expect(job.send).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    event: "igdb_dump_probe", status: "no access yet",
  }));
  expect(await igdbDumpHealth(job.env)).toMatchObject({ status: "no access yet" });
}, 10_000);

it("activates on the next day, streams all three CSVs and writes only changed metadata", async () => {
  const job = bindings("fixture");
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const known: IgdbGame = {
    external_id: "1942", name: "Old title", external_ids: [{ provider: "steam", external_id: "292030" }],
    metadata: { first_release_date: null, genres: [], platforms: [] },
  };
  await importIgdbGames(env.DB, [
    { ...known, metadata: { ...known.metadata, ...{
      cover_image_id: "co123", screenshot_image_ids: ["shot123"], summary: "API summary",
      igdb_game_url: "https://www.igdb.com/games/the-witcher-3-wild-hunt",
    } } },
    { ...known, external_id: "3457", name: "Newer API title, fixed", external_ids: [] },
    { ...known, external_id: "3458", name: "Unchanged", metadata: { ...known.metadata, first_release_date: 0 }, external_ids: [] },
  ]);
  await env.DB.prepare(`
    UPDATE games SET igdb_metadata_at = ? WHERE display_name = 'Newer API title, fixed'
  `).bind(updated * 1000 + 1).run();
  const before = await getGame(env.DB, { provider: "igdb", external_id: "1942" });
  await env.DB.prepare("INSERT INTO catalog_page_hashes VALUES ('igdb', 0, 'old')").run();
  await env.DATA.put("catalog/igdb-dumps/games/1-older.csv", "obsolete");

  await runIgdbDump(job.env, source({ listing: Response.json([]) }));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 86_400_000);
  const fetcher = source();
  await drain(job, fetcher);
  expect(await igdbDumpHealth(job.env)).toMatchObject({ status: "ready", games: 4, changed: 2 });
  expect(log).toHaveBeenCalledWith({ event: "igdb_dump_imported", games: 4, changed: 2 });
  expect(fetcher.mock.calls.filter(([url]) => new URL(String(url)).origin === "https://api.igdb.com")).toHaveLength(4);
  expect(await getGame(env.DB, { provider: "steam", external_id: "292030" })).toMatchObject({
    id: before?.id, slug: before?.slug, display_name: 'Café, "Wild Hunt"',
  });
  const game = await getGame(env.DB, { provider: "igdb", external_id: "1942" });
  expect(JSON.parse(game!.display_metadata!)).toEqual({
    first_release_date: 1_431_993_600, genres: ["Adventure", "Role-playing (RPG)"], platforms: ["PC (Microsoft Windows)"],
    cover_image_id: "co123", screenshot_image_ids: ["shot123"], summary: "API summary",
    igdb_game_url: "https://www.igdb.com/games/the-witcher-3-wild-hunt",
  });
  const { results: images } = await env.DB.prepare("SELECT image_id FROM catalog_image_ids ORDER BY image_id").all();
  expect(images).toEqual([{ image_id: "co123" }, { image_id: "shot123" }]);
  expect(await getGame(env.DB, { provider: "igdb", external_id: "3457" })).toMatchObject({
    display_name: "Newer API title, fixed",
  });
  expect(await getGame(env.DB, { provider: "igdb", external_id: "3456" })).toMatchObject({
    display_name: "Synthetic Sequel",
  });
  expect(await env.DB.prepare("SELECT hash FROM catalog_page_hashes").first()).toBeNull();
  expect(await env.DATA.head("catalog/igdb-dumps/games/1-older.csv")).toBeNull();
  for (const endpoint of endpoints) {
    const stored = await env.DATA.get(`catalog/igdb-dumps/${endpoint}/${updated * 1000}-${updated}_${endpoint}.csv`);
    // TextDecoder strips the UTF-8 byte order mark.
    expect(await stored?.text()).toBe(csv[endpoint].replace(/^\uFEFF/, ""));
  }

  vi.setSystemTime(Date.now() + 86_400_000);
  await drain(job, fetcher);
  expect(fetcher.mock.calls.filter(([url]) => new URL(String(url)).origin === "https://api.igdb.com")).toHaveLength(5);
  const response = await worker.fetch(new Request("https://example.test/v1/health"), job.env, createExecutionContext());
  expect(await response.json()).toMatchObject({ igdbDump: { status: "ready", games: 4, changed: 2 } });
}, 15_000);

it("continues after an interrupted enqueue and checkpoints a multi-batch file", async () => {
  const job = bindings("resume");
  const games = headers + Array.from({ length: 805 }, (_, index) =>
    `${index + 1},Title ${index + 1},0,,,${index}\r\n`).join("");
  const fetcher = source({ games });
  job.send.mockRejectedValueOnce(new Error("queue down"));
  await expect(runIgdbDump(job.env, fetcher)).rejects.toThrow("queue down");
  await scheduleIgdbDump(job.env, Date.now());
  expect(job.send).toHaveBeenLastCalledWith({ kind: IGDB_DUMP });
  await drain(job, fetcher);
  expect(await igdbDumpHealth(job.env)).toMatchObject({ status: "ready", games: 805, changed: 805 });
  expect(await getGame(env.DB, { provider: "igdb", external_id: "805" })).toMatchObject({ display_name: "Title 805" });
}, 15_000);

it("resumes a byte-range window at the next complete quoted record", async () => {
  const row = `1,One,,,,"${"ø".repeat(780_000)}\r\nsummary"\r\n`;
  const second = `2,Two,,,,"${"ø".repeat(400_000)}\r\nsummary"`;
  await env.DATA.put("games-window", headers + row + second);
  const first = await readGameWindow(env.DATA, "games-window", 0);
  expect(first).toMatchObject({ rows: [{ record: { id: "1" } }], done: false });
  const rest = await readGameWindow(env.DATA, "games-window", first.next, first.header);
  expect(rest).toMatchObject({ rows: [{ record: { id: "2" } }], done: true });
}, 10_000);

it.each([
  [{ badVersion: true }, "igdb_dump_version_changed"],
  [{ badUrl: true }, "invalid_igdb_dump_download"],
  [{ games: "id,name\n1,Missing fields" }, "invalid_igdb_dump_csv"],
  [{ games: headers }, "invalid_igdb_dump_csv"],
] as const)("reports invalid exports without changing the API path (%j)", async (options, error) => {
  const job = bindings(error);
  await drain(job, source(options));
  expect(await igdbDumpHealth(job.env)).toMatchObject({ status: "failed", error });
  expect(await env.DB.prepare("SELECT last_error FROM catalog_refresh WHERE source = 'igdb'").first()).toEqual({ last_error: null });
}, 12_000);

it("retries a transient S3 failure without advancing the staging checkpoint", async () => {
  const job = bindings("s3");
  await runIgdbDump(job.env, source());
  await expect(runIgdbDump(job.env, source({ downloadStatus: 503 }))).rejects.toThrow("igdb_dump_download_failed");
  await drain(job, source());
  expect(await igdbDumpHealth(job.env)).toMatchObject({ status: "ready", games: 4 });
}, 12_000);

it("distinguishes upstream errors and lease contention from an access denial", async () => {
  const job = bindings("errors");
  await expect(runIgdbDump(job.env, source({ listing: new Response(null, { status: 429 }) }))).rejects.toThrow("upstream_http_429");
  await expect(runIgdbDump(bindings("wrong-token").env, async () => new Response(null, { status: 403 })))
    .rejects.toThrow("igdb_token_rejected");
  await env.DB.prepare("UPDATE catalog_refresh_lock SET expires_at = ?").bind(Date.now() + 10_000).run();
  await expect(runIgdbDump(job.env, source())).rejects.toThrow("catalog_refresh_busy");
  expect(await igdbDumpHealth(job.env)).toEqual({ status: "pending", last_probe_day: null });
});

it("rejects malformed rows and lookup files before creating catalog identities", async () => {
  const noNames = new Map<number, string>();
  const valid = { id: "1", name: "Game", first_release_date: "2020-12-01T12:00:00.500Z", genres: "5", platforms: "null" };
  expect(dumpGame(valid, noNames, noNames).metadata).toEqual({ first_release_date: 1_606_824_000, genres: [], platforms: [] });
  const gameUrl = "https://www.igdb.com/games/fixture-game";
  expect(dumpGame({ ...valid, url: gameUrl }, noNames, noNames).metadata).toHaveProperty("igdb_game_url", gameUrl);
  expect(dumpGame({ ...valid, url: "https://example.com/games/fixture-game" }, noNames, noNames).metadata)
    .not.toHaveProperty("igdb_game_url");
  for (const bad of [{ id: "0" }, { first_release_date: "not a date" }, { first_release_date: "2020-99-99 00:00:00" }]) {
    expect(() => dumpGame({ ...valid, ...bad }, noNames, noNames)).toThrow("invalid_igdb_dump_csv");
  }
  await env.DATA.put("duplicates", "id,name\n1,One\n1,Two\n");
  await expect(readDimension(env.DATA, "duplicates")).rejects.toThrow("invalid_igdb_dump_csv");
  await expect(readDimension(env.DATA, "missing")).rejects.toThrow("igdb_dump_file_missing");
  await expect(readGameWindow(env.DATA, "missing", 0)).rejects.toThrow("igdb_dump_file_missing");
});
