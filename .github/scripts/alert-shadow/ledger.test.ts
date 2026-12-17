// The ledger's regression cases (ledger.ts), on both stores, from K20 and K21. run.mjs ledger copies this file to
// test/zz-ledger.test.ts of the pinned candidate, beside ledger.ts as test/zz-ledger.ts with a CANDIDATE_DB binding, as
// a verifier pass runs. A reading missing a part or repeating one stops a replay before anything is applied, and the
// gate refuses a pass that covered fewer rows or a lower MAX(seq) than live, or a capture at its cap. Whole multipart,
// retried and gapped captures still verify. Synthetic data only. Not one of the repo's tests.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { CAPTURE_ROWS } from "../src/prices/capture";
import { bucketCheckKey, bucketOf, HOUR_MS, sha256Hex } from "../src/prices/engine";
import { steamCheckKeys } from "../src/prices/heat";
import { type WorkerEnv } from "../src/env";
import { type ApplyInput, applyOffers } from "../src/prices/refresh";
import { steamAdapter } from "../src/prices/steam";
import { xboxAdapter } from "../src/stores/xbox/adapter";
import { activation, replay, shadowPass, target } from "./zz-ledger";

type Store = "steam" | "xbox";
const iso = env as unknown as {
  UNMIGRATED_DB: D1Database;
  CANDIDATE_DB: D1Database;
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
};
const queue = { send: async () => {}, sendBatch: async () => {} } as unknown as Queue;
const day = Math.ceil((Date.now() + 2 * HOUR_MS) / HOUR_MS) * HOUR_MS;
let n = 0;
async function read(store: Store, final: number, extra = 0, at?: number) {
  n += 1;
  const id = store === "steam" ? String(9_700_000 + n) : `9NKTWO${String(n).padStart(6, "0")}`;
  const fetchedAt = at ?? day + n * HOUR_MS;
  const checkKey = store === "steam" ? steamCheckKeys(id)[0] : bucketCheckKey(bucketOf(id));
  const raw = [{ url: "https://store.example/prices", body: `${store}:${id}:${final}` }];
  const ids = [
    id,
    ...Array.from({ length: extra }, (_, i) =>
      store === "steam" ? String(600_000_000 + n * 2_000 + i) : `${id}S${i}`,
    ),
  ];
  const input: ApplyInput = {
    checkKey,
    ...(store === "steam" && {
      crossCheckKeys: (x: string) => steamCheckKeys(x).filter((k) => k !== checkKey),
    }),
    region: "us",
    unconfirmedIds: [],
    fetchedAt,
    rawResponses: raw,
    bodyHash: await sha256Hex(JSON.stringify(raw)),
    offers: ids.map((productId) => ({
      productId,
      status: "priced" as const,
      currency: "USD",
      initialMinor: 2400,
      finalMinor: final,
      discountPercent: 50,
    })),
  };
  await applyOffers(
    { ...env, PRICE_ALERT_QUEUE: queue } as WorkerEnv,
    store === "steam" ? steamAdapter : xboxAdapter,
    input,
  );
  return { id, at: fetchedAt, ids, input };
}
const capture = async () =>
  (await env.DB.prepare(
    "SELECT COALESCE(MAX(seq), 0) AS m, COUNT(*) AS c FROM price_input_capture",
  ).first<{ m: number; c: number }>())!;
const priced = async (db: D1Database, ids: string[]) =>
  (await db
    .prepare(
      "SELECT COUNT(*) AS c FROM price_current WHERE product_id IN (SELECT value FROM json_each(?))",
    )
    .bind(JSON.stringify(ids))
    .first<{ m: number; c: number }>())!.c;
const outcome = <T>(p: Promise<T>) =>
  p.then(
    (value) => ({ value, error: "" }),
    (e: unknown) => ({ value: null, error: String(e instanceof Error ? e.message : e) }),
  );
const report: Record<string, unknown> = {};

async function fresh() {
  for (const db of [env.DB, iso.UNMIGRATED_DB, iso.CANDIDATE_DB]) {
    await applyD1Migrations(db, iso.TEST_MIGRATIONS);
    const { results } = await db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('price_input_capture', 'price_current', 'price_alert_drops', 'shadow_verdict', 'game_price_snapshot', 'price_point', 'price_check')",
      )
      .all<{ name: string }>();
    await db.batch([
      ...results.map(({ name }) => db.prepare(`DELETE FROM ${name}`)),
      db.prepare("DELETE FROM sqlite_sequence WHERE name = 'price_input_capture'"),
    ]);
  }
}
beforeEach(fresh);

it.each([
  ["steam", 1000],
  ["xbox", 600],
] as const)(
  "%s: a reading missing a tail part stops replay before anything is applied",
  async (store, extra) => {
    const before = await read(store, 2400);
    const big = await read(store, 1199, extra);
    await env.DB.prepare("DELETE FROM price_input_capture WHERE fetched_at = ? AND part = 1")
      .bind(big.at)
      .run();
    const run = await outcome(replay(env.DB, target(iso.UNMIGRATED_DB)));
    const result = {
      error: run.error.slice(0, 160),
      applied: run.value,
      liveProducts: await priced(env.DB, big.ids),
      replayedProducts: await priced(iso.UNMIGRATED_DB, big.ids),
      earlierReadingApplied: await priced(iso.UNMIGRATED_DB, before.ids),
    };
    report[`${store}.missingTail`] = result;
    console.log(JSON.stringify({ k21: { [`${store}.missingTail`]: result } }));
    expect(result.error).toMatch(/incomplete capture/);
    expect(result.replayedProducts).toBe(0);
    expect(result.earlierReadingApplied).toBe(0);
  },
);

it.each([
  ["steam", 1000],
  ["xbox", 600],
] as const)(
  "%s: a reading missing part 0 or repeating a part stops replay",
  async (store, extra) => {
    const big = await read(store, 1199, extra);
    const rows = (
      await env.DB.prepare("SELECT * FROM price_input_capture ORDER BY seq").all<
        Record<string, unknown>
      >()
    ).results;
    const repeated = await outcome(
      replay(env.DB, target(iso.UNMIGRATED_DB), undefined, [
        ...rows,
        { ...rows.at(-1)!, seq: (rows.at(-1)!.seq as number) + 1 },
      ]),
    );
    await env.DB.prepare("DELETE FROM price_input_capture WHERE fetched_at = ? AND part = 0")
      .bind(big.at)
      .run();
    const headless = await outcome(replay(env.DB, target(iso.UNMIGRATED_DB)));
    const result = {
      repeated: repeated.error.slice(0, 160),
      headless: headless.error.slice(0, 160),
      replayedProducts: await priced(iso.UNMIGRATED_DB, big.ids),
    };
    console.log(JSON.stringify({ k21: { [`${store}.partsMissingOrRepeated`]: result } }));
    expect(result.repeated).toMatch(/incomplete capture/);
    expect(result.headless).toMatch(/incomplete capture/);
    expect(result.replayedProducts).toBe(0);
  },
);

it.each(["steam", "xbox"] as const)(
  "%s: complete multipart, retried and gapped readings verify, then a capped capture does not",
  async (store) => {
    const multi = await read(store, 1199, store === "steam" ? 1000 : 600);
    await applyOffers(
      { ...env, PRICE_ALERT_QUEUE: queue } as WorkerEnv,
      store === "steam" ? steamAdapter : xboxAdapter,
      multi.input,
    ); // a retry
    await env.DB.prepare(
      "UPDATE sqlite_sequence SET seq = seq + 5 WHERE name = 'price_input_capture'",
    ).run(); // a legitimate gap
    const single = await read(store, 2400);
    const live = await capture();
    const pass = await shadowPass(Date.now(), target(iso.UNMIGRATED_DB), target(iso.CANDIDATE_DB));
    const verified = await activation(env.DB, iso.UNMIGRATED_DB);
    await read(store, 1999);
    const behind = await activation(env.DB, iso.UNMIGRATED_DB);
    const second = await shadowPass(
      Date.now(),
      target(iso.UNMIGRATED_DB),
      target(iso.CANDIDATE_DB),
    );
    const caughtUp = await activation(env.DB, iso.UNMIGRATED_DB);
    // one row fewer under the same MAX(seq): the covered capture is no longer the live one
    await env.DB.prepare("DELETE FROM price_input_capture WHERE fetched_at = ?")
      .bind(single.at)
      .run();
    const fewerRows = await activation(env.DB, iso.UNMIGRATED_DB);
    // fill to the cap with whole private readings, then a pass that covers it, then three readings capture cannot hold
    const { m } = await capture();
    await env.DB.prepare(`WITH RECURSIVE k(i) AS (SELECT ?1 + 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?2)
    INSERT INTO price_input_capture (store, region, check_key, fetched_at, body_hash, part, reading)
    SELECT 'filler', 'us', 'filler:' || i, i, 'filler' || i, 0, '{"private":true}' FROM k`)
      .bind(m, CAPTURE_ROWS - 1)
      .run();
    await read(store, 2400);
    const atCap = await capture();
    const capPass = await shadowPass(
      Date.now(),
      target(iso.UNMIGRATED_DB),
      target(iso.CANDIDATE_DB),
    );
    const atCapGate = await activation(env.DB, iso.UNMIGRATED_DB);
    const after = [await read(store, 1199), await read(store, 999), await read(store, 1099, 600)];
    const pastCap = await capture();
    const pastCapGate = await activation(env.DB, iso.UNMIGRATED_DB);
    const result = {
      live,
      gap: live.m - live.c,
      multipartRows: (
        await env.DB.prepare("SELECT COUNT(*) AS c FROM price_input_capture WHERE fetched_at = ?")
          .bind(multi.at)
          .first<{ m: number; c: number }>()
      ).c,
      pass: pass.state,
      verified,
      behind,
      second: second.state,
      caughtUp,
      fewerRows,
      atCap,
      capPass: capPass.state,
      atCapGate,
      pastCap,
      uncapturedProducts: await priced(
        env.DB,
        after.flatMap((r) => r.ids),
      ),
      pastCapGate,
    };
    console.log(JSON.stringify({ k21: { [`${store}.gate`]: result } }));
    expect(result.gap).toBe(5);
    expect(pass.state).toBe("match");
    expect(verified).toEqual({ allowed: true, reason: "verified" });
    expect(behind.allowed).toBe(false);
    expect(second.state).toBe("match");
    expect(caughtUp).toEqual({ allowed: true, reason: "verified" });
    expect(fewerRows.allowed).toBe(false);
    expect(atCap.m).toBeGreaterThanOrEqual(CAPTURE_ROWS);
    expect(atCapGate.allowed).toBe(false);
    expect(pastCap).toEqual(atCap);
    expect(pastCapGate.allowed).toBe(false);
  },
);
