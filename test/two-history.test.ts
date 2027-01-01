import { env } from "cloudflare:workers";
import { isDeepStrictEqual } from "node:util";
import { afterEach, assert, beforeAll, describe, expect, it, vi } from "vitest";
import { rankRows } from "../src/exports/data";
import { buildExport, latestExport, snapshotKey } from "../src/exports/storage";
import type { WorkerEnv } from "../src/index";
import { snapshotBlend, type BlendView } from "../src/global/blend";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { call, createAccount, migrate } from "./helpers";
import examples from "./fixtures/two/examples.json";
import players from "./fixtures/two/players.json";

const ms = (iso: string) => Date.parse(iso);
const iso = (at: number) => new Date(at).toISOString();

beforeAll(migrate);

afterEach(() => {
  vi.useRealTimers();
});

/** Each read gets its own origin, so the read cache never answers for an earlier state. */
async function read<T>(key: string, path: string) {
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

  async function exportSnapshot(key: string) {
    return Promise.all(
      selections.map(async (s) => {
        const lookup = await read<{ data: { id: string } }>(
          key,
          `/v1/games/external/${s.store}/${s.productId}`,
        );
        const history = await read<History>(
          key,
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
    ]);
  });

  async function priceExports() {
    const { key } = await createAccount({ name: "TWO history", plan: "pro" });
    await env.DB.batch([
      env.DB.prepare("DELETE FROM game_price_snapshot"),
      env.DB.prepare("DELETE FROM price_history_candidate"),
      env.DB.prepare("DELETE FROM price_history_minimum"),
      ...first.map(insert),
    ]);
    // The plan's history window moves with the date and would leave these rows behind.
    vi.useFakeTimers({ toFake: ["Date"], now: ms("2026-12-01T13:00:00.000Z") });
    const firstExport = await exportSnapshot(key);
    await env.DB.batch(second.map(insert));
    const secondExport = await exportSnapshot(key);
    return { firstExport, secondExport };
  }

  it("rebuilds each snapshot exactly from its export, with B's drop apart from the console discount", async () => {
    const { firstExport, secondExport } = await priceExports();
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

  it("keeps an hour with no observation unknown instead of carrying a price forward", async () => {
    const { secondExport } = await priceExports();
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
  const [first, second] = players.periods.map((p) => ({
    start: ms(p.start),
    end: ms(p.end),
    computedAt: ms(p.end) + 60_000,
    cutoff: ms(p.end) + 5 * 60_000,
  }));
  type Period = typeof first;
  const firstRows = players.rows.filter((r) => ms(r.at) <= first.end);
  const revisedAt = first.end + 2 * 60_000;
  // The next day's recount replaces the provisional Tern sighting with five
  // first-day Ash sightings, enough to reverse the first day's result.
  const lateSightings = Array.from({ length: 5 }, (_, i) => ({
    at: iso(first.end - 1),
    title: ash.slug,
    player: `late-${i}`,
  }));
  // The synthetic source reports each closed day's raw row count independently
  // of the downloaded rows. A reported zero is different from an absent day.
  const dayOne = { start: first.start, end: first.end, count: 27 };
  const dayTwo = { start: second.start, end: second.end, count: 16 };
  const sightingExports = [
    { availableAt: first.end, coverage: [dayOne], rows: firstRows },
    {
      availableAt: revisedAt,
      coverage: [{ ...dayOne, count: 28 }],
      rows: [...firstRows, { at: iso(first.end - 1), title: tern.slug, player: "tern-recount" }],
    },
    {
      availableAt: second.end,
      coverage: [{ ...dayOne, count: 32 }, dayTwo],
      rows: [...players.rows, ...lateSightings],
    },
  ];
  type SightingExport = (typeof sightingExports)[number];
  function selectExport(period: Period, files: SightingExport[]) {
    const byAvailability = new Map<number, SightingExport>();
    let latest: SightingExport | undefined;
    for (const file of files) {
      const at = file.availableAt;
      if (!(period.end <= at && at <= period.computedAt)) continue;
      const repeat = byAvailability.get(at);
      if (repeat && !isDeepStrictEqual(repeat, file)) return null;
      byAvailability.set(at, file);
      if (!latest || at > latest.availableAt) latest = file;
    }
    return latest;
  }
  const rowsBetween = (file: SightingExport, start: number, end: number) =>
    file.rows.filter((r) => start <= ms(r.at) && ms(r.at) < end);

  function covers(period: Period, file: SightingExport | null | undefined): file is SightingExport {
    if (!Array.isArray(file?.coverage) || period.start >= period.end) return false;
    let next = period.start;
    for (const day of file.coverage) {
      if (!day) return false;
      const { start, end, count } = day;
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        end - start !== DAY_MS ||
        end > file.availableAt ||
        !Number.isSafeInteger(count) ||
        count < 0
      )
        return false;
      if (end <= period.start || start >= period.end) continue;
      if (start !== next || rowsBetween(file, start, end).length !== count) return false;
      next = end;
    }
    return next === period.end;
  }

  const inPeriod = (period: Period, files = sightingExports) => {
    const file = selectExport(period, files);
    if (file === null) throw new Error("Conflicting sightings exports");
    if (!file) throw new Error("Missing sightings export");
    if (!covers(period, file)) throw new Error("Incomplete sightings coverage");
    return rowsBetween(file, period.start, period.end);
  };
  const sightings = (rows: typeof players.rows) =>
    players.titles.map((title) =>
      rows.filter((row) => row.title === title.slug).map((row) => row.player),
    );
  const countsByTitle = (rows: typeof players.rows) =>
    sightings(rows).map((ids) => new Set(ids).size);
  const distinctPlayers = (period: Period, files = sightingExports) =>
    countsByTitle(inPeriod(period, files));

  function sightingsSupportRanks(period: Period, file: SightingExport, ranks: BlendView[]) {
    const [ternCount, ashCount] = countsByTitle(rowsBetween(file, period.start, period.end));
    // Both titles need players to appear. Tern's lower Steam app ID wins a tie in this fixture.
    return (
      ternCount > 0 &&
      ashCount > 0 &&
      (ranks[0].game_id === tern.gameId ? ternCount >= ashCount : ashCount > ternCount)
    );
  }

  // Only this test supplies distinct player counts as the ranking input.
  async function observePeriod(period: Period, files = sightingExports) {
    const counts = distinctPlayers(period, files);
    vi.setSystemTime(period.computedAt);
    await env.DB.batch(
      players.titles.map((t, i) =>
        env.DB.prepare(
          `INSERT INTO global_app (appid, sampled_at, peak_24h, players) VALUES (?1, ?2, ?3, ?3)
           ON CONFLICT (appid) DO UPDATE SET sampled_at = excluded.sampled_at, peak_24h = excluded.peak_24h,
             players = excluded.players WHERE excluded.sampled_at > global_app.sampled_at`,
        ).bind(t.steamAppId, period.end, counts[i]),
      ),
    );
    await snapshotBlend(env.DB, Date.now, period.end, {});
    return counts;
  }

  async function storedInputs() {
    const { results } = await env.DB.prepare(
      "SELECT appid, players, peak_24h FROM global_app ORDER BY appid",
    ).all();
    return results.map((r) => [r.appid, r.players, r.peak_24h]);
  }

  interface RankExport {
    status: number;
    as_of?: string;
    capturedAt?: number;
    rows: BlendView[];
  }

  async function exportRanks(key: string): Promise<RankExport | null> {
    const response = await call("/v1/exports/ranks", { key });
    if (response.status !== 200) return { status: response.status, rows: [] };
    const link = await response.json<{
      as_of: string;
      download_url: string;
      rows: number;
      bytes: number;
    }>();
    const url = new URL(link.download_url);
    const download = await call(url.pathname + url.search, { key });
    expect(download.status).toBe(200);
    expect(download.headers.get("Content-Type")).toBe("application/x-ndjson");
    const bytes = await download.arrayBuffer();
    if (bytes.byteLength !== link.bytes) return null;
    try {
      const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).split("\n");
      if (lines.pop() !== "" || lines.length !== link.rows) return null;
      return {
        status: 200,
        as_of: link.as_of,
        capturedAt: Date.now(),
        rows: lines.map((line) => JSON.parse(line) as BlendView),
      };
    } catch {
      return null;
    }
  }

  type Chart = { as_of: string; compared_to: string | null; entries: BlendView[] };

  async function trendingChart(key: string) {
    const trending = await read<{ data: Chart }>(key, "/v1/charts/global-trending");
    expect(trending.status).toBe(200);
    return trending.body.data;
  }

  // as_of dates the chart. Only a copy captured by the fixture's cutoff
  // establishes what the reader could see then.
  function snapshot(archive: (RankExport | null)[], period: Period) {
    let observed: BlendView[] | null = null;
    for (const file of archive) {
      if (
        file?.status !== 200 ||
        file.as_of !== iso(period.end) ||
        file.capturedAt === undefined ||
        !(file.capturedAt >= period.computedAt && file.capturedAt <= period.cutoff)
      )
        continue;
      const rows = file.rows.toSorted((a, b) => a?.rank - b?.rank);
      if (
        rows.length !== players.titles.length ||
        rows.some((r, i) => r?.rank !== i + 1) ||
        !players.titles.every((t) => rows.some((r) => r.game_id === t.gameId)) ||
        (observed && !isDeepStrictEqual(observed, rows))
      )
        return null;
      observed = rows;
    }
    return observed;
  }

  // The API computes changes from stored ranks. Only this fixture checks the
  // downloaded files against each other and the live chart before explaining them.
  function explain(archive: (RankExport | null)[], chart: Chart | null, files = sightingExports) {
    const earlier = snapshot(archive, first);
    const later = snapshot(archive, second);
    const firstSightings = selectExport(first, files);
    const secondSightings = selectExport(second, files);
    if (
      !earlier ||
      !later ||
      !covers(first, firstSightings) ||
      !covers(second, secondSightings) ||
      chart?.compared_to !== iso(first.end) ||
      chart.as_of !== iso(second.end)
    ) {
      return { comparison: null, reason: "the period to compare is not observed" };
    }
    const priorByGame = new Map(earlier.map((r) => [r.game_id, r]));
    if (later.some((r) => r.rank_change_24h !== priorByGame.get(r.game_id)!.rank - r.rank)) {
      return { comparison: null, reason: "the rank changes do not match the earlier export" };
    }
    const requiredEntries = later.filter((r) => r.score > priorByGame.get(r.game_id)!.score);
    const laterByGame = new Map(later.map((r) => [r.game_id, r]));
    const chartByGame = new Map(chart.entries.map((entry) => [entry.game_id, entry]));
    if (chartByGame.size !== chart.entries.length) {
      return { comparison: null, reason: "the chart disagrees with the rank export" };
    }
    for (const row of requiredEntries) {
      if (!chartByGame.has(row.game_id)) {
        return { comparison: null, reason: "the chart disagrees with the rank export" };
      }
    }
    for (const entry of chart.entries) {
      const row = laterByGame.get(entry.game_id);
      const prior = row ? priorByGame.get(row.game_id) : undefined;
      if (
        !row ||
        !prior ||
        row.score < prior.score ||
        entry.score_change_24h === null ||
        entry.score_change_24h < 0 ||
        row.rank !== entry.rank ||
        row.rank_change_24h !== entry.rank_change_24h ||
        row.score !== entry.score ||
        row.score_change_24h !== entry.score_change_24h
      ) {
        return { comparison: null, reason: "the chart disagrees with the rank export" };
      }
    }
    if (
      !sightingsSupportRanks(first, firstSightings, earlier) ||
      !sightingsSupportRanks(second, secondSightings, later)
    ) {
      return { comparison: null, reason: "the downloaded ranks contradict the sightings" };
    }
    const now = later[0];
    return {
      comparison: {
        leader: now.game_id,
        previousLeader: earlier[0].game_id,
        period: { from: chart.compared_to, to: chart.as_of },
      },
      reason: `Global rank ${priorByGame.get(now.game_id)!.rank} to ${now.rank}`,
      basis: "distinct players in synthetic sightings",
    };
  }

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
  });

  async function publishFirstPeriod(files = sightingExports) {
    const { key } = await createAccount({ name: "TWO history", plan: "pro" });
    // Both the completed blend hours and the published files outlive a clock rewind.
    await env.DB.batch([
      env.DB.prepare("DELETE FROM global_app"),
      env.DB.prepare("DELETE FROM global_blend"),
      env.DB.prepare("DELETE FROM global_blend_meta"),
      env.DB.prepare(
        "DELETE FROM job_lease WHERE name LIKE 'global.blend%' OR name LIKE 'bulk.export.%:ranks'",
      ),
    ]);
    const { objects } = await env.DATA.list({ prefix: "exports/v1/files/ranks/" });
    await env.DATA.delete(["exports/v1/latest/ranks", ...objects.map((file) => file.key)]);
    vi.useFakeTimers({ toFake: ["Date"], now: first.cutoff });
    await observePeriod(first, files);
    return { key, firstRanks: await publish(first, key) };
  }

  async function publish(period: Period, key: string) {
    vi.setSystemTime(period.cutoff);
    expect(await buildExport(env as WorkerEnv, "ranks", Date.now())).toMatchObject({
      result: "published",
    });
    const file = await exportRanks(key);
    assert(file, "Expected a complete ranks download");
    expect(file).toMatchObject({ status: 200, as_of: iso(period.end), capturedAt: period.cutoff });
    return file;
  }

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
    expect(sightings(inPeriod(first)).map((ids) => ids.length)).toEqual([13, 14]);
    expect(sightings(inPeriod(second)).map((ids) => ids.length)).toEqual([7, 9]);
    expect(distinctPlayers(first)).toEqual([12, 8]);
    expect(distinctPlayers(second)).toEqual([7, 9]);
  });

  it("uses sightings available at calculation, even when the reader captures ranks later", async () => {
    const { firstRanks } = await publishFirstPeriod();
    expect(firstRanks.capturedAt).toBe(first.cutoff);
    expect(distinctPlayers({ ...first, computedAt: revisedAt - 1 })).toEqual([12, 8]);
    expect(distinctPlayers({ ...first, computedAt: revisedAt })).toEqual([13, 8]);
    expect(distinctPlayers({ ...first, cutoff: second.cutoff })).toEqual([12, 8]);
    expect(() => distinctPlayers({ ...second, computedAt: first.cutoff })).toThrow(
      "Missing sightings export",
    );
  });

  it("keeps the published first observation when the same period is recounted", async () => {
    const { key, firstRanks } = await publishFirstPeriod();
    const original = await storedInputs();
    expect(original).toEqual([
      [tern.steamAppId, 12, 12],
      [ash.steamAppId, 8, 8],
    ]);

    // Retry within the same blend hour, while the published export is still current.
    expect(await observePeriod({ ...first, computedAt: first.cutoff })).toEqual([13, 8]);
    expect(await storedInputs()).toEqual(original);
    expect(await exportRanks(key)).toEqual(firstRanks);

    expect(await observePeriod({ ...first, computedAt: second.computedAt })).toEqual([12, 13]);
    expect(await storedInputs()).toEqual(original);
    // Read the stored blend at its original cutoff, after the next day's retry.
    expect(await rankRows(env.DB, first.cutoff)).toEqual({
      asOf: first.end,
      rows: firstRanks.rows,
    });
  });

  const [previous, , current] = sightingExports;
  const partialDay = {
    ...previous,
    rows: previous.rows.filter((r) => ms(r.at) < first.start + 9 * HOUR_MS),
  };
  const empty = { ...current, coverage: [], rows: [] };
  const zeroFirst = {
    availableAt: first.computedAt,
    coverage: [{ ...dayOne, count: 0 }],
    rows: [],
  };
  const zeroSecond = {
    availableAt: second.computedAt,
    coverage: [{ ...dayTwo, count: 0 }],
    rows: [],
  };
  const revisedFirst = {
    availableAt: first.computedAt,
    coverage: [current.coverage[0]],
    rows: rowsBetween(current, first.start, first.end),
  };

  it("uses the latest eligible sightings in either arrival order", () => {
    const period = { ...first, computedAt: second.computedAt };
    expect(distinctPlayers(first, [current, previous])).toEqual([12, 8]);
    expect(distinctPlayers(period, [previous, current])).toEqual([12, 13]);
    expect(distinctPlayers(period, [current, previous])).toEqual([12, 13]);
  });

  it("rejects conflicting sightings at the same availability time in either order", () => {
    const conflict = {
      ...previous,
      rows: previous.rows.map((row, i) => (i === 0 ? { ...row, player: "conflict" } : row)),
    };
    for (const files of [
      [previous, conflict],
      [conflict, previous],
    ]) {
      expect(() => distinctPlayers(first, files)).toThrow("Conflicting sightings exports");
    }
  });

  it("accepts identical copies of the latest sightings", () => {
    const period = { ...first, computedAt: second.computedAt };
    for (const files of [
      [previous, current, structuredClone(current)],
      [structuredClone(current), current, previous],
    ]) {
      expect(distinctPlayers(period, files)).toEqual([12, 13]);
    }
  });

  it("rejects the newest partial sightings even when an older complete file arrives last", () => {
    const partial = { ...partialDay, availableAt: first.computedAt };
    expect(() => distinctPlayers(first, [partial, previous])).toThrow(
      "Incomplete sightings coverage",
    );
  });

  it("rejects a truncated day before ranking even when only repeat sightings were lost", async () => {
    const rows = rowsBetween(partialDay, first.start, first.end);
    expect(rows).toHaveLength(20);
    expect(countsByTitle(rows)).toEqual([12, 8]);
    await expect(observePeriod(first, [partialDay])).rejects.toThrow(
      "Incomplete sightings coverage",
    );
  });

  it("requires the middle day even when both ends of a three-day window are observed", () => {
    const period = { ...second, start: first.start - DAY_MS };
    const dayZero = { start: period.start, end: first.start, count: 1 };
    const gap = {
      ...current,
      coverage: [dayZero, dayTwo],
      rows: current.rows.filter((r) => ms(r.at) < first.start || ms(r.at) >= second.start),
    };
    expect(() => distinctPlayers(period, [gap])).toThrow("Incomplete sightings coverage");
    const complete = { ...current, coverage: [dayZero, ...current.coverage] };
    expect(distinctPlayers(period, [complete])).toEqual([12, 18]);
  });

  it("distinguishes an empty export from a fully observed day with zero players", () => {
    expect(() => distinctPlayers(second, [empty])).toThrow("Incomplete sightings coverage");
    expect(() => distinctPlayers(second, [{ ...current, rows: [] }])).toThrow(
      "Incomplete sightings coverage",
    );
    expect(distinctPlayers(second, [zeroSecond])).toEqual([0, 0]);
  });

  it("rejects malformed coverage without falling back to an older complete file", () => {
    for (const coverage of [
      [dayOne, dayOne],
      [{ ...dayOne, start: first.start + HOUR_MS }],
      [{ ...dayOne, start: NaN }],
      [{ ...dayOne, end: first.start }],
      [{ ...dayOne, count: -1 }],
      [{ ...dayOne, count: NaN }],
    ]) {
      const malformed = { ...previous, availableAt: first.computedAt, coverage };
      expect(() => distinctPlayers(first, [previous, malformed])).toThrow(
        "Incomplete sightings coverage",
      );
    }
  });

  it("suppresses the comparison while the second period is missing", async () => {
    const { key, firstRanks } = await publishFirstPeriod();
    vi.setSystemTime(second.cutoff);
    expect(await buildExport(env as WorkerEnv, "ranks", Date.now())).toEqual({
      result: "no_new_ranks",
    });
    const exported = await exportRanks(key);
    expect(exported).toEqual({ status: 202, rows: [] });
    const trending = await read<{ error: { code: string } }>(key, "/v1/charts/global-trending");
    expect(trending).toMatchObject({ status: 404, body: { error: { code: "chart_not_found" } } });
    expect(explain([firstRanks, exported], null)).toEqual({
      comparison: null,
      reason: "the period to compare is not observed",
    });
  });

  it("changes the leader between the two periods in the exported ranks", async () => {
    const { key, firstRanks } = await publishFirstPeriod();
    expect(firstRanks.as_of).toBe(iso(first.end));
    expect(firstRanks.rows.map((r) => [r.game_id, r.rank])).toEqual([
      [tern.gameId, 1],
      [ash.gameId, 2],
    ]);
    await observePeriod(second);
    expect(await storedInputs()).toEqual([
      [tern.steamAppId, 7, 7],
      [ash.steamAppId, 9, 9],
    ]);
    const exported = await publish(second, key);
    expect(
      exported.rows.map((r) => [r.game_id, r.rank, r.rank_change_24h, r.rank_change_7d]),
    ).toEqual([
      [ash.gameId, 1, 1, null],
      [tern.gameId, 2, -1, null],
    ]);
    const chart = await trendingChart(key);
    expect(chart).toMatchObject({
      as_of: iso(second.end),
      compared_to: iso(first.end),
      entries: [{ game_id: ash.gameId, rank: 1, rank_change_24h: 1 }],
    });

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

    // Even matching ranks and deltas cannot establish coverage of either input.
    const interrupted = { ...partialDay, availableAt: first.computedAt };
    expect(explain(archive, chart, [previous, interrupted, current])).toEqual({
      comparison: null,
      reason: "the period to compare is not observed",
    });
    expect(explain(archive, chart, [previous, empty]).comparison).toBeNull();
    const duplicate = { ...current, coverage: [dayTwo, dayTwo] };
    expect(explain(archive, chart, [previous, duplicate]).comparison).toBeNull();
    expect(explain(archive, null).comparison).toBeNull();
    expect(explain([exported], chart).comparison).toBeNull();
    const early = { ...firstRanks, capturedAt: first.computedAt - 1 };
    expect(explain([exported, early], chart).comparison).toBeNull();
  });

  it.each([
    {
      name: "an eligible first-day revision adds five Ash sightings",
      files: [previous, revisedFirst, current],
      firstCounts: [12, 13],
      secondCounts: [7, 9],
    },
    {
      name: "the first day declares a complete zero",
      files: [previous, zeroFirst, current],
      firstCounts: [0, 0],
      secondCounts: [7, 9],
    },
    {
      name: "the second day declares a complete zero",
      files: [previous, current, zeroSecond],
      firstCounts: [12, 8],
      secondCounts: [0, 0],
    },
  ])(
    "rejects the downloaded comparison when $name",
    async ({ files, firstCounts, secondCounts }) => {
      const { key, firstRanks } = await publishFirstPeriod();
      await observePeriod(second);
      const archive = [await publish(second, key), firstRanks];
      const chart = await trendingChart(key);
      expect(explain(archive, chart).comparison).toMatchObject({
        previousLeader: tern.gameId,
        leader: ash.gameId,
      });

      expect(distinctPlayers(first, files)).toEqual(firstCounts);
      expect(distinctPlayers(second, files)).toEqual(secondCounts);
      expect(explain(archive, chart, files)).toEqual({
        comparison: null,
        reason: "the downloaded ranks contradict the sightings",
      });
    },
  );

  it("explains unchanged ranks when both days have tied positive counts", async () => {
    const files = [first, second].map(({ start, end }) => ({
      availableAt: end,
      coverage: [{ start, end, count: 2 }],
      rows: players.titles.map(({ slug }) =>
        players.rows.find((row) => row.title === slug && start <= ms(row.at) && ms(row.at) < end)!,
      ),
    }));
    expect(distinctPlayers(first, files)).toEqual([1, 1]);
    const { key, firstRanks } = await publishFirstPeriod(files);
    expect(await observePeriod(second, files)).toEqual([1, 1]);
    const exported = await publish(second, key);
    expect(
      exported.rows.map(({ game_id, rank, rank_change_24h }) => [game_id, rank, rank_change_24h]),
    ).toEqual([
      [tern.gameId, 1, 0],
      [ash.gameId, 2, 0],
    ]);
    const chart = await trendingChart(key);
    expect(chart.entries).toEqual([]);
    expect(explain([exported, firstRanks], chart, files)).toEqual({
      comparison: {
        previousLeader: tern.gameId,
        leader: tern.gameId,
        period: { from: iso(first.end), to: iso(second.end) },
      },
      reason: "Global rank 1 to 1",
      basis: "distinct players in synthetic sightings",
    });
  });

  it("rejects a partial download at the cutoff and a complete one captured too late", async () => {
    const { key, firstRanks } = await publishFirstPeriod();
    const latest = await latestExport(env.DATA, "ranks", first.cutoff, env.DB);
    const path = snapshotKey("ranks", latest!.id);
    const full = await env.DATA.get(path);
    await env.DATA.put(path, JSON.stringify(firstRanks.rows[0]) + "\n");
    const partial = await exportRanks(key);
    expect(partial).toBeNull();

    vi.setSystemTime(first.cutoff + 1);
    await env.DATA.put(path, full!.body);
    const late = await exportRanks(key);
    expect(late).toEqual({ ...firstRanks, capturedAt: first.cutoff + 1 });

    await observePeriod(second);
    const exported = await publish(second, key);
    const chart = await trendingChart(key);
    expect(explain([exported, firstRanks], chart).comparison).not.toBeNull();
    expect(explain([exported, partial], chart).comparison).toBeNull();
    expect(explain([exported, late], chart).comparison).toBeNull();
  });

  it("rejects a rank download missing its final newline despite having both rows", async () => {
    const { key } = await publishFirstPeriod();
    const latest = await latestExport(env.DATA, "ranks", first.cutoff, env.DB);
    const path = snapshotKey("ranks", latest!.id);
    const file = (await env.DATA.get(path))!;
    const truncated = (await file.text()).slice(0, -1);
    expect(latest).toMatchObject({ rows: 2, bytes: file.size });
    expect(new TextEncoder().encode(truncated)).toHaveLength(file.size - 1);
    await env.DATA.put(path, truncated);
    expect(await exportRanks(key)).toBeNull();

    // Even when the advertised size matches, NDJSON must end with a newline.
    const pointer = "exports/v1/latest/ranks";
    const { customMetadata } = (await env.DATA.head(pointer))!;
    await env.DATA.put(pointer, "", {
      customMetadata: { ...customMetadata, bytes: String(file.size - 1) },
    });
    expect(await exportRanks(key)).toBeNull();
  });

  it("rejects a rank download whose advertised row count is wrong", async () => {
    const { key } = await publishFirstPeriod();
    const pointer = "exports/v1/latest/ranks";
    const { customMetadata } = (await env.DATA.head(pointer))!;
    await env.DATA.put(pointer, "", {
      customMetadata: { ...customMetadata, rows: "3" },
    });
    expect(await exportRanks(key)).toBeNull();
  });

  it("uses two equivalent captures of the same ranks in a comparison", async () => {
    const { key, firstRanks } = await publishFirstPeriod();
    vi.setSystemTime(first.cutoff - 1);
    const repeat = await exportRanks(key);
    expect(repeat).toEqual({ ...firstRanks, capturedAt: first.cutoff - 1 });
    await observePeriod(second);
    const exported = await publish(second, key);
    const chart = await trendingChart(key);
    const original = explain([exported, firstRanks], chart);
    expect(original.comparison).not.toBeNull();
    expect(explain([exported, repeat, firstRanks], chart)).toEqual(original);
  });

  it("rejects conflicting complete captures of the same ranks", async () => {
    const { key, firstRanks } = await publishFirstPeriod();
    const latest = await latestExport(env.DATA, "ranks", first.cutoff, env.DB);
    const path = snapshotKey("ranks", latest!.id);
    const file = (await env.DATA.get(path))!;
    const changed = (await file.text()).replace('"steam_appid":4400001', '"steam_appid":4400009');
    await env.DATA.put(path, changed);
    const conflict = await exportRanks(key);
    expect(conflict).toMatchObject({ rows: [{ steam_appid: 4400009 }, { steam_appid: 4400002 }] });
    await observePeriod(second);
    const exported = await publish(second, key);
    const chart = await trendingChart(key);
    expect(explain([exported, firstRanks], chart).comparison).not.toBeNull();
    expect(explain([exported, firstRanks, conflict], chart)).toEqual({
      comparison: null,
      reason: "the period to compare is not observed",
    });
  });

  it("rejects an incomplete live chart that omits ranked games", async () => {
    const { key, firstRanks } = await publishFirstPeriod();
    await observePeriod(second);
    const archive = [await publish(second, key), firstRanks];
    const chart = await trendingChart(key);
    expect(explain(archive, chart).comparison).not.toBeNull();
    expect(explain(archive, { ...chart!, entries: [] })).toEqual({
      comparison: null,
      reason: "the chart disagrees with the rank export",
    });
    expect(
      explain(archive, { ...chart!, entries: [...chart!.entries, chart!.entries[0]] }),
    ).toEqual({
      comparison: null,
      reason: "the chart disagrees with the rank export",
    });
  });

  it("rejects chart dates that do not match the two downloads", async () => {
    const { key, firstRanks } = await publishFirstPeriod();
    const wrongDate = async (at: number) => {
      await env.DB.prepare("UPDATE global_blend_meta SET at_24h = at WHERE at = ?").bind(at).run();
      const chart = await trendingChart(key);
      expect(chart).toMatchObject({ as_of: iso(at), compared_to: iso(at) });
      return chart;
    };
    const stale = await wrongDate(first.end);
    await observePeriod(second);
    const archive = [await publish(second, key), firstRanks];
    expect(explain(archive, await trendingChart(key)).comparison).not.toBeNull();
    const wrongBaseline = await wrongDate(second.end);
    for (const chart of [stale, wrongBaseline]) {
      expect(explain(archive, chart)).toEqual({
        comparison: null,
        reason: "the period to compare is not observed",
      });
    }
  });

  it("shows the first period without a prior comparison in both ranks and trending", async () => {
    const { key, firstRanks } = await publishFirstPeriod();
    expect(firstRanks).toMatchObject({
      status: 200,
      as_of: iso(first.end),
      capturedAt: first.cutoff,
      rows: [
        { game_id: tern.gameId, rank_change_24h: null },
        { game_id: ash.gameId, rank_change_24h: null },
      ],
    });
    const trending = await read<{ data: Chart }>(key, "/v1/charts/global-trending");
    expect(trending.body.data).toMatchObject({ as_of: iso(first.end), compared_to: null });
  });

  it.each([
    { prior: [null, null], ashChange: null, ternChange: null },
    { prior: [1, 2], ashChange: 0, ternChange: 0 },
    { prior: [2, null], ashChange: 1, ternChange: null },
    { prior: [2, 2], ashChange: 1, ternChange: 0 },
  ])(
    "rejects downloaded changes of $ashChange for Ash and $ternChange for Tern",
    async ({ prior, ashChange, ternChange }) => {
      const { key, firstRanks } = await publishFirstPeriod();
      await observePeriod(second);
      // Supply bad prior ranks before publication, including cases where only the runner-up is wrong.
      await env.DB.prepare(
        "UPDATE global_blend SET rank_24h = CASE rank WHEN 1 THEN ? ELSE ? END WHERE at = ?",
      )
        .bind(...prior, second.end)
        .run();
      const exported = await publish(second, key);
      expect(exported.rows).toMatchObject([
        { game_id: ash.gameId, rank: 1, rank_change_24h: ashChange },
        { game_id: tern.gameId, rank: 2, rank_change_24h: ternChange },
      ]);
      const chart = await trendingChart(key);
      expect(chart.entries).toMatchObject([
        { game_id: ash.gameId, rank: 1, rank_change_24h: ashChange },
      ]);
      expect(explain([exported, firstRanks], chart)).toEqual({
        comparison: null,
        reason: "the rank changes do not match the earlier export",
      });
    },
  );

  it("rejects a transition computed from a changed first snapshot even when both readers agree", async () => {
    const { key, firstRanks } = await publishFirstPeriod();
    expect(firstRanks.rows[1]).toMatchObject({ game_id: ash.gameId, rank: 2 });
    // Corrupt the input to snapshotBlend, leaving the downloaded day-one file intact.
    await env.DB.prepare("UPDATE global_blend SET rank = 3 WHERE at = ? AND game_id = ?")
      .bind(first.end, ash.gameId)
      .run();
    await observePeriod(second);
    const exported = await publish(second, key);
    const chart = await trendingChart(key);
    const wrong = { game_id: ash.gameId, rank: 1, rank_change_24h: 2 };
    expect(exported.rows[0]).toMatchObject(wrong);
    expect(chart.entries).toMatchObject([wrong]);
    expect(explain([exported, firstRanks], chart)).toEqual({
      comparison: null,
      reason: "the rank changes do not match the earlier export",
    });
  });

  it("rejects a live rank change that disagrees with the published export", async () => {
    const { key, firstRanks } = await publishFirstPeriod();
    await observePeriod(second);
    const exported = await publish(second, key);
    expect(exported.rows[0]).toMatchObject({ game_id: ash.gameId, rank: 1, rank_change_24h: 1 });

    // The chart still reads D1 after the rank file has been published to R2.
    await env.DB.prepare("UPDATE global_blend SET rank_24h = rank WHERE at = ? AND game_id = ?")
      .bind(second.end, ash.gameId)
      .run();
    const chart = await trendingChart(key);
    expect(chart).toMatchObject({
      as_of: iso(second.end),
      compared_to: iso(first.end),
      entries: [{ game_id: ash.gameId, rank: 1, rank_change_24h: 0 }],
    });
    expect(explain([exported, firstRanks], chart)).toEqual({
      comparison: null,
      reason: "the chart disagrees with the rank export",
    });
  });

  it("matches live trending selection by score gain even when rank moves the other way", async () => {
    const { key, firstRanks } = await publishFirstPeriod();
    await observePeriod(second);
    // Give runner-up (tern, rank_change_24h = -1) a positive score gain too,
    // matching how /v1/charts/global-trending selects rows by score > score_24h.
    await env.DB.prepare(
      "UPDATE global_blend SET score = score_24h + 1.5 WHERE at = ? AND game_id = ?",
    )
      .bind(second.end, tern.gameId)
      .run();
    const exported = await publish(second, key);
    const chart = await trendingChart(key);
    expect(chart.entries.map((entry) => entry.game_id)).toEqual([ash.gameId, tern.gameId]);
    expect(explain([exported, firstRanks], chart).comparison).not.toBeNull();
    // Dropping tern from the chart must be rejected.
    expect(
      explain([exported, firstRanks], {
        ...chart,
        entries: chart.entries.filter((entry) => entry.game_id !== tern.gameId),
      }),
    ).toEqual({
      comparison: null,
      reason: "the chart disagrees with the rank export",
    });
    // Negative or null score_change_24h must be rejected even when export and chart agree on tied rounded scores.
    const ternPrior = firstRanks.rows.find((row) => row.game_id === tern.gameId)!;
    for (const badDelta of [-0.01, null] as const) {
      const tiedExport = {
        ...exported,
        rows: exported.rows.map((row) =>
          row.game_id === tern.gameId
            ? { ...row, score: ternPrior.score, score_change_24h: badDelta }
            : row,
        ),
      };
      const tiedChart = {
        ...chart,
        entries: chart.entries.map((entry) =>
          entry.game_id === tern.gameId
            ? { ...entry, score: ternPrior.score, score_change_24h: badDelta }
            : entry,
        ),
      };
      expect(explain([tiedExport, firstRanks], tiedChart)).toEqual({
        comparison: null,
        reason: "the chart disagrees with the rank export",
      });
    }
  });
});
