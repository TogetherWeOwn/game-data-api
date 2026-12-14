import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { buildExport } from "../src/exports/storage";
import type { WorkerEnv } from "../src/index";
import { snapshotBlend } from "../src/global/blend";
import { DAY_MS, HOUR_MS } from "../src/prices/engine";
import { call, createAccount, migrate } from "./helpers";
import examples from "./fixtures/two/examples.json";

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
       VALUES (?1, ?2, ?3, ?4, 'priced', ?5, ?6, ?7, ?8, ?9, ?10, 'store_api', 'direct', 1, 'two-a4')`,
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
          sourceRef: "two-a4",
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
    firstExport = await exportSnapshot();
    await env.DB.batch(second.map(insert));
    secondExport = await exportSnapshot();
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
  const titles = [
    { gameId: "a4000000-0000-4000-8000-000000000001", slug: "tern-hollow", appid: 4400001 },
    { gameId: "a4000000-0000-4000-8000-000000000002", slug: "ash-meridian", appid: 4400002 },
  ];
  const [tern, ash] = titles;
  const second = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
  const firstAt = second - DAY_MS;
  /** Distinct sample players per title and 24 h period; the API ranks them as each period's peak. */
  const counts = { [firstAt]: [12, 8], [second]: [7, 9] };

  interface RankRow {
    rank: number;
    game_id: string | null;
    steam_appid: number | null;
    score: number;
    rank_change_24h: number | null;
    rank_change_7d: number | null;
    score_change_24h: number | null;
    score_change_7d: number | null;
  }

  async function observePeriod(at: number) {
    await env.DB.batch(
      titles.map((t, i) =>
        env.DB.prepare(
          `INSERT INTO global_app (appid, sampled_at, peak_24h, players) VALUES (?1, ?2, ?3, ?3)
           ON CONFLICT (appid) DO UPDATE SET sampled_at = excluded.sampled_at, peak_24h = excluded.peak_24h,
             players = excluded.players`,
        ).bind(t.appid, at, counts[at][i]),
      ),
    );
    await snapshotBlend(env.DB, () => at + 60_000, at, {});
  }

  async function exportRanks() {
    const response = await call("/v1/exports/ranks", { key });
    if (response.status !== 200) return { status: response.status, rows: [] as RankRow[] };
    const link = await response.json<{ as_of: string; download_url: string }>();
    const url = new URL(link.download_url);
    const file = new TextDecoder().decode(
      await (await call(url.pathname + url.search, { key })).arrayBuffer(),
    );
    return {
      status: 200,
      as_of: link.as_of,
      rows: file
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as RankRow),
    };
  }

  /**
   * The developer's reading: a leader change needs the current period and the one 24 h before it.
   * The export names the current period; `compared_to` from the trending chart names the earlier one.
   */
  function explain(exported: Awaited<ReturnType<typeof exportRanks>>, comparedTo: string | null) {
    const rows = exported.rows.filter((r) => titles.some((t) => t.gameId === r.game_id));
    const now = rows.find((r) => r.rank === Math.min(...rows.map((r) => r.rank)));
    if (exported.status !== 200 || !now || comparedTo === null) {
      return { comparison: null, reason: "the period to compare is not observed" };
    }
    const before = rows.find((r) => r.rank + r.rank_change_24h! === 1);
    if (!before || rows.some((r) => r.rank_change_24h === null)) {
      return { comparison: null, reason: "a title has no rank in the earlier period" };
    }
    return {
      comparison: {
        leader: now.game_id,
        previousLeader: before.game_id,
        period: { from: comparedTo, to: exported.as_of },
      },
      reason: `Global rank ${now.rank + now.rank_change_24h!} to ${now.rank} from Steam sampled players`,
    };
  }

  beforeAll(async () => {
    await env.DB.batch([
      ...titles.map((t) =>
        env.DB.prepare(
          `INSERT INTO games (id, slug, display_name, search_name, display_source, display_metadata)
           VALUES (?1, ?2, ?2, ?2, 'igdb', '{}')`,
        ).bind(t.gameId, t.slug),
      ),
      ...titles.map((t) =>
        env.DB.prepare(
          "INSERT INTO game_external_ids (provider, external_id, game_id) VALUES ('steam', ?1, ?2)",
        ).bind(String(t.appid), t.gameId),
      ),
    ]);
  });

  it("suppresses the comparison while the second period is missing", async () => {
    await observePeriod(firstAt);
    expect(await buildExport(env as WorkerEnv, "ranks", firstAt + 60_000)).toMatchObject({
      result: "published",
    });
    expect(await buildExport(env as WorkerEnv, "ranks", Date.now())).toEqual({
      result: "no_new_ranks",
    });
    const exported = await exportRanks();
    expect(exported).toEqual({ status: 202, rows: [] });
    const trending = await read<{ error: { code: string } }>("/v1/charts/global-trending");
    expect(trending).toMatchObject({ status: 404, body: { error: { code: "chart_not_found" } } });
    expect(explain(exported, null)).toEqual({
      comparison: null,
      reason: "the period to compare is not observed",
    });
  });

  it("changes the leader from 12 to 8 in the first period to 7 to 9 in the second", async () => {
    await observePeriod(second);
    expect(await buildExport(env as WorkerEnv, "ranks", Date.now())).toMatchObject({
      result: "published",
    });
    const exported = await exportRanks();
    expect(exported.as_of).toBe(iso(second));
    expect(
      exported.rows.map((r) => [r.game_id, r.rank, r.rank_change_24h, r.rank_change_7d]),
    ).toEqual([
      [ash.gameId, 1, 1, null],
      [tern.gameId, 2, -1, null],
    ]);
    const trending = await read<{ data: { as_of: string; compared_to: string | null } }>(
      "/v1/charts/global-trending",
    );
    expect(trending.body.data).toMatchObject({ as_of: iso(second), compared_to: iso(firstAt) });

    const explanation = explain(exported, trending.body.data.compared_to);
    expect(explanation).toEqual({
      comparison: {
        leader: ash.gameId,
        previousLeader: tern.gameId,
        period: { from: iso(firstAt), to: iso(second) },
      },
      reason: "Global rank 2 to 1 from Steam sampled players",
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
  });
});
