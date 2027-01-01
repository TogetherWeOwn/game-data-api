import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildExport } from "../src/exports/storage";
import type { WorkerEnv } from "../src/index";
import { snapshotBlend, type BlendView } from "../src/global/blend";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { call, createAccount, migrate } from "./helpers";
import examples from "./fixtures/two/examples.json";
import players from "./fixtures/two/players.json";

const ms = (iso: string) => Date.parse(iso);
const iso = (at: number) => new Date(at).toISOString();
let key = "";

beforeAll(async () => {
  await migrate();
  key = (await createAccount({ name: "TWO history", plan: "pro" })).key;
});

/** Each read gets its own origin, so the read cache never answers for an earlier state. */
async function read<T>(path: string) {
  const response = await call(path, { key, origin: `https://${crypto.randomUUID()}.test` });
  return { status: response.status, body: await response.json<T>() };
}

describe("Drift Vale price history rebuilt from an export", () => {
  const [B, D] = ["B", "D"].map((name) => examples.match.find((m) => m.case === name)!);
  const selections = [B, D];

  /** B and D at 12:00 from examples.json, then B's $18 at 12:15 and the console discount at 12:20. */
  const row = (
    selection: typeof B,
    observedAt: string,
    initialMinor: number,
    finalMinor: number,
    expiresAt: string,
  ) => ({
    case: selection.case,
    gameId: selection.gameId,
    edition: selection.edition,
    platform: selection.platform,
    store: selection.store,
    productId: selection.productId,
    region: selection.region,
    currency: selection.currency,
    observedAt,
    expiresAt,
    initialMinor,
    finalMinor,
  });
  const first = [
    row(B, B.quote.changedAt, B.quote.initialMinor!, B.quote.finalMinor!, B.quote.saleEndsAt!),
    row(D, D.quote.changedAt, D.quote.initialMinor!, D.quote.finalMinor!, D.quote.saleEndsAt!),
  ];
  const second = [
    row(B, "2026-12-01T12:15:00.000Z", 2400, 1800, "2026-12-01T13:00:00.000Z"),
    row(D, "2026-12-01T12:20:00.000Z", 1500, 1200, "2026-12-01T13:00:00.000Z"),
  ];
  type SourceRow = (typeof first)[number];

  const insert = (r: SourceRow) =>
    env.DB.prepare(
      `INSERT INTO game_price_snapshot (store, product_id, region, observed_at, status, currency, initial_minor,
         final_minor, discount_percent, sale_ends_at, state_key, source_route, fetch_step, api_sellable, source_ref)
       VALUES (?1, ?2, ?3, ?4, 'priced', ?5, ?6, ?7, ?8, ?9, ?10, 'store_api', 'direct', 1, 'two-history')`,
    ).bind(
      r.store,
      r.productId,
      r.region,
      ms(r.observedAt),
      r.currency,
      r.initialMinor,
      r.finalMinor,
      Math.round(100 - (r.finalMinor * 100) / r.initialMinor),
      ms(r.expiresAt),
      `${r.finalMinor}`,
    );

  interface Change {
    observedAt: string;
    saleEndsAt: string | null;
    status: string;
    price: { currency: string; initialMinor: number; finalMinor: number } | null;
    provenance: { store: string; route: string; fetchedAt: string; sourceRef: string };
  }
  interface History {
    store: string;
    productId: string;
    region: string;
    changes: Change[];
    next: number | null;
  }

  async function exportSnapshot() {
    return Promise.all(
      selections.map(async (s) => {
        const lookup = await read<{ data: { id: string } }>(
          `/v1/games/external/${s.store}/${s.productId}`,
        );
        const history = await read<History>(
          `/v1/prices/${s.store}/${s.productId}/history?region=${s.region}`,
        );
        expect([lookup.status, history.status]).toEqual([200, 200]);
        return { gameId: lookup.body.data.id, history: history.body };
      }),
    );
  }
  type Export = Awaited<ReturnType<typeof exportSnapshot>>;

  /**
   * The developer's rebuild: one row per exported observation, oldest first. The API carries no
   * edition or platform; README.md says they belong to the product ID, so they come from there.
   */
  function rebuild(exported: Export): SourceRow[] {
    return exported.flatMap(({ gameId, history }) => {
      const product = examples.match.find(
        (m) => m.store === history.store && m.productId === history.productId,
      )!;
      return history.changes.toReversed().map((change) => {
        expect(change.provenance).toMatchObject({
          store: history.store,
          route: "store_api",
          fetchedAt: change.observedAt,
          sourceRef: "two-history",
        });
        expect(change.status).toBe("priced");
        return {
          case: product.case,
          gameId,
          edition: product.edition,
          platform: product.platform,
          store: history.store,
          productId: history.productId,
          region: history.region,
          currency: change.price!.currency,
          observedAt: change.observedAt,
          expiresAt: change.saleEndsAt!,
          initialMinor: change.price!.initialMinor,
          finalMinor: change.price!.finalMinor,
        };
      });
    });
  }

  /** Observations inside each UTC hour. An hour with none is unknown, never the previous price. */
  function hourly(rows: SourceRow[], productId: string, hours: string[]) {
    return hours.map((hour) => {
      const inHour = rows.filter(
        (r) =>
          r.productId === productId &&
          ms(r.observedAt) >= ms(hour) &&
          ms(r.observedAt) < ms(hour) + HOUR_MS,
      );
      return inHour.length === 0
        ? { hour, state: "unknown" as const }
        : { hour, state: "observed" as const, finalMinor: inHour.map((r) => r.finalMinor) };
    });
  }

  const bySeries = (rows: SourceRow[]) =>
    rows.toSorted(
      (a, b) => a.productId.localeCompare(b.productId) || a.observedAt.localeCompare(b.observedAt),
    );
  let firstExport: Export;
  let secondExport: Export;

  beforeAll(async () => {
    await env.DB.batch([
      ...examples.games.map((game) =>
        env.DB.prepare(
          `INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
           VALUES (?1, ?2, ?3, lower(?3), 'igdb', '{}')`,
        ).bind(game.id, game.slug, game.name),
      ),
      ...selections.map((s) =>
        env.DB.prepare(
          "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES (?1, ?2, ?3)",
        ).bind(s.store, s.productId, s.gameId),
      ),
      ...first.map(insert),
    ]);
    // The plan's history window moves with the date and would leave these rows behind.
    vi.useFakeTimers({ toFake: ["Date"], now: ms("2026-12-01T13:00:00.000Z") });
    firstExport = await exportSnapshot();
    await env.DB.batch(second.map(insert));
    secondExport = await exportSnapshot();
    vi.useRealTimers();
  });

  it("rebuilds each snapshot exactly from its export, with B's drop apart from the console discount", () => {
    expect(rebuild(firstExport)).toEqual(bySeries(first));
    expect(rebuild(secondExport)).toEqual(bySeries([...first, ...second]));

    const series = (productId: string) =>
      rebuild(secondExport)
        .filter((r) => r.productId === productId)
        .map((r) => [r.edition, r.platform, r.observedAt, r.finalMinor]);
    expect(series(B.productId)).toEqual([
      ["deluxe", "pc", "2026-12-01T12:00:00.000Z", 2400],
      ["deluxe", "pc", "2026-12-01T12:15:00.000Z", 1800],
    ]);
    expect(series(D.productId)).toEqual([
      ["deluxe", "console", "2026-12-01T11:00:00.000Z", 1500],
      ["deluxe", "console", "2026-12-01T12:20:00.000Z", 1200],
    ]);
  });

  it("keeps an hour with no observation unknown instead of carrying a price forward", () => {
    const rows = rebuild(secondExport);
    const hours = [
      "2026-12-01T11:00:00.000Z",
      "2026-12-01T12:00:00.000Z",
      "2026-12-01T13:00:00.000Z",
    ];
    expect(hourly(rows, B.productId, hours)).toEqual([
      { hour: hours[0], state: "unknown" },
      { hour: hours[1], state: "observed", finalMinor: [2400, 1800] },
      { hour: hours[2], state: "unknown" },
    ]);
    expect(hourly(rows, D.productId, hours)).toEqual([
      { hour: hours[0], state: "observed", finalMinor: [1500] },
      { hour: hours[1], state: "observed", finalMinor: [1200] },
      { hour: hours[2], state: "unknown" },
    ]);
  });
});

describe("Global ranks rebuilt from an export over two equal periods", () => {
  const [tern, ash] = players.titles;
  const [first, second] = players.periods.map((p, index) => ({
    start: ms(p.start),
    end: ms(p.end),
    cutoff: ms(p.end) + (index === 0 ? 1 : 5) * 60_000,
  }));
  type Period = typeof first;
  // Five first-day sightings arrive in the next export. Using the newest
  // file for both periods would reverse the first day's result.
  const lateSightings = Array.from({ length: 5 }, (_, i) => ({
    at: iso(first.end - 1),
    title: ash.slug,
    player: `late-${i}`,
  }));
  const sightingExports = [
    { availableAt: first.end, rows: players.rows.filter((r) => ms(r.at) <= first.end) },
    { availableAt: second.end, rows: [...players.rows, ...lateSightings] },
  ];
  const inPeriod = (period: Period) => {
    const file = sightingExports.findLast(
      (f) => period.end <= f.availableAt && f.availableAt <= period.cutoff,
    );
    if (!file) throw new Error("Missing sightings export");
    return file.rows.filter((r) => ms(r.at) >= period.start && ms(r.at) < period.end);
  };
  const sightings = (period: Period) =>
    players.titles.map((title) =>
      inPeriod(period)
        .filter((row) => row.title === title.slug)
        .map((row) => row.player),
    );
  const distinctPlayers = (period: Period) => sightings(period).map((ids) => new Set(ids).size);

  // Only this test supplies distinct player counts as the ranking input.
  async function observePeriod(period: Period) {
    const counts = distinctPlayers(period);
    await env.DB.batch(
      players.titles.map((t, i) =>
        env.DB.prepare(
          `INSERT INTO global_app (appid, sampled_at, peak_24h, players) VALUES (?1, ?2, ?3, ?3)
           ON CONFLICT (appid) DO UPDATE SET sampled_at = excluded.sampled_at, peak_24h = excluded.peak_24h,
             players = excluded.players WHERE excluded.sampled_at > global_app.sampled_at`,
        ).bind(t.steamAppId, period.end, counts[i]),
      ),
    );
    await snapshotBlend(env.DB, () => period.end + 60_000, period.end, {});
  }

  interface RankExport {
    status: number;
    as_of?: string;
    capturedAt?: number;
    rows: BlendView[];
  }

  async function exportRanks(): Promise<RankExport> {
    const response = await call("/v1/exports/ranks", { key });
    if (response.status !== 200) return { status: response.status, rows: [] };
    const link = await response.json<{ as_of: string; download_url: string }>();
    const url = new URL(link.download_url);
    const file = new TextDecoder().decode(
      await (await call(url.pathname + url.search, { key })).arrayBuffer(),
    );
    return {
      status: 200,
      as_of: link.as_of,
      capturedAt: Date.now(),
      rows: file
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as BlendView),
    };
  }

  type Chart = { as_of: string; compared_to: string | null };

  // as_of dates the chart. Only a copy captured by the fixture's cutoff
  // establishes what the reader could see then.
  function snapshot(archive: RankExport[], period: Period) {
    const files = archive.filter(
      (f) =>
        f.status === 200 &&
        f.as_of === iso(period.end) &&
        f.capturedAt !== undefined &&
        f.capturedAt >= period.end &&
        f.capturedAt <= period.cutoff,
    );
    if (files.length !== 1) return null;
    const rows = files[0].rows.toSorted((a, b) => a.rank - b.rank);
    if (
      rows.length !== players.titles.length ||
      rows.some((r, i) => r.rank !== i + 1) ||
      !players.titles.every((t) => rows.some((r) => r.game_id === t.gameId))
    )
      return null;
    return rows;
  }

  function explain(archive: RankExport[], chart: Chart | null) {
    const earlier = snapshot(archive, first);
    const later = snapshot(archive, second);
    if (
      !earlier ||
      !later ||
      chart?.compared_to !== iso(first.end) ||
      chart.as_of !== iso(second.end)
    ) {
      return { comparison: null, reason: "the period to compare is not observed" };
    }
    const priorRank = (row: BlendView) => earlier.find((r) => r.game_id === row.game_id)!.rank;
    if (later.some((r) => r.rank_change_24h !== priorRank(r) - r.rank)) {
      return { comparison: null, reason: "the rank changes do not match the earlier export" };
    }
    const now = later[0];
    return {
      comparison: {
        leader: now.game_id,
        previousLeader: earlier[0].game_id,
        period: { from: chart.compared_to, to: chart.as_of },
      },
      reason: `Global rank ${priorRank(now)} to ${now.rank}`,
      basis: "distinct players in synthetic sightings",
    };
  }

  let firstRanks: RankExport;

  beforeAll(async () => {
    await env.DB.batch([
      ...players.titles.map((t) =>
        env.DB.prepare(
          `INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
           VALUES (?1, ?2, ?2, ?2, 'igdb', '{}')`,
        ).bind(t.gameId, t.slug),
      ),
      ...players.titles.map((t) =>
        env.DB.prepare(
          "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?1, ?2)",
        ).bind(String(t.steamAppId), t.gameId),
      ),
    ]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(first.cutoff);
    await observePeriod(first);
    expect(await buildExport(env as WorkerEnv, "ranks", first.cutoff)).toMatchObject({
      result: "published",
    });
    firstRanks = await exportRanks();
  });

  afterAll(() => {
    vi.useRealTimers();
  });

  it("derives 12/8 then 7/9 distinct players from dated rows with repeat sightings", () => {
    expect(first.end - first.start).toBe(DAY_MS);
    expect(second.start).toBe(first.end);
    expect(second.end - second.start).toBe(DAY_MS);
    expect(players.rows).toHaveLength(45);
    expect(inPeriod(first).some((r) => ms(r.at) === first.end)).toBe(false);
    expect(inPeriod(second).filter((r) => ms(r.at) === second.start)).toEqual([
      { at: iso(second.start), title: tern.slug, player: "v01" },
    ]);

    // Counting every sighting would put Ash Meridian first in both periods.
    expect(sightings(first).map((ids) => ids.length)).toEqual([13, 14]);
    expect(sightings(second).map((ids) => ids.length)).toEqual([7, 9]);
    expect(distinctPlayers(first)).toEqual([12, 8]);
    expect(distinctPlayers(second)).toEqual([7, 9]);
  });

  it("distinguishes a later recount from the first day's ranking inputs", () => {
    expect(distinctPlayers({ ...first, cutoff: second.cutoff })).toEqual([12, 13]);
    expect(distinctPlayers(first)).toEqual([12, 8]);
    expect(() => distinctPlayers({ ...second, cutoff: first.cutoff })).toThrow(
      "Missing sightings export",
    );
  });

  it("suppresses the comparison while the second period is missing", async () => {
    vi.setSystemTime(second.cutoff);
    expect(await buildExport(env as WorkerEnv, "ranks", Date.now())).toEqual({
      result: "no_new_ranks",
    });
    const exported = await exportRanks();
    expect(exported).toEqual({ status: 202, rows: [] });
    const trending = await read<{ error: { code: string } }>("/v1/charts/global-trending");
    expect(trending).toMatchObject({ status: 404, body: { error: { code: "chart_not_found" } } });
    expect(explain([firstRanks, exported], null)).toEqual({
      comparison: null,
      reason: "the period to compare is not observed",
    });
  });

  it("changes the leader between the two periods in the exported ranks", async () => {
    expect(firstRanks.as_of).toBe(iso(first.end));
    expect(firstRanks.rows.map((r) => [r.game_id, r.rank])).toEqual([
      [tern.gameId, 1],
      [ash.gameId, 2],
    ]);
    vi.setSystemTime(second.end + 60_000);
    await observePeriod(second);
    vi.setSystemTime(second.cutoff);
    expect(await buildExport(env as WorkerEnv, "ranks", Date.now())).toMatchObject({
      result: "published",
    });
    const exported = await exportRanks();
    expect(exported.as_of).toBe(iso(second.end));
    expect(
      exported.rows.map((r) => [r.game_id, r.rank, r.rank_change_24h, r.rank_change_7d]),
    ).toEqual([
      [ash.gameId, 1, 1, null],
      [tern.gameId, 2, -1, null],
    ]);
    const trending = await read<{ data: Chart }>("/v1/charts/global-trending");
    expect(trending.body.data).toMatchObject({
      as_of: iso(second.end),
      compared_to: iso(first.end),
    });

    const chart = trending.body.data;
    const archive = [exported, firstRanks]; // newest first
    expect(snapshot(archive, first)).toEqual(firstRanks.rows);
    expect(snapshot(archive, second)).toEqual(exported.rows);
    const explanation = explain(archive, chart);
    expect(explanation).toEqual({
      comparison: {
        leader: ash.gameId,
        previousLeader: tern.gameId,
        period: { from: iso(second.start), to: iso(second.end) },
      },
      reason: "Global rank 2 to 1",
      basis: "distinct players in synthetic sightings",
    });
    for (const entry of exported.rows) {
      expect(Object.keys(entry).sort()).toEqual([
        "game_id",
        "rank",
        "rank_change_24h",
        "rank_change_7d",
        "score",
        "score_change_24h",
        "score_change_7d",
        "steam_appid",
      ]);
    }
    expect(JSON.stringify(explanation)).not.toMatch(/group|opening|edition|platform|product/i);

    expect(explain(archive, null).comparison).toBeNull();
    expect(explain(archive, { ...chart, compared_to: iso(second.end) }).comparison).toBeNull();
    expect(explain(archive, { ...chart, as_of: iso(first.end) }).comparison).toBeNull();
    expect(explain([exported], chart).comparison).toBeNull();
    const late = { ...firstRanks, capturedAt: first.cutoff + 1 };
    expect(explain([exported, late], chart).comparison).toBeNull();
    const partial = { ...firstRanks, rows: firstRanks.rows.slice(0, 1) };
    expect(explain([exported, partial], chart).comparison).toBeNull();
    for (const change of [null, 0]) {
      const rows = exported.rows.map((r) => ({ ...r, rank_change_24h: change }));
      expect(explain([{ ...exported, rows }, firstRanks], chart).comparison).toBeNull();
    }
  });
});
