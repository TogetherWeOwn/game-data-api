import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkerEnv } from "../../src/env";
import { handleIngest, signIngest } from "../../src/ingest";
import { PAGE_TICKET_MS } from "../../src/prices/followups";
import type { PlanEntry } from "../../src/prices/types";
import { gmgAdapter, GMG_DETAILS_PER_SLICE } from "../../src/stores/gmg/adapter";

const at = Date.parse("2026-12-03T12:00:00Z");
const slice = "gmg:us:ids:58000-60000";
const collectorKey = "gmg-ack-test-key";
const products = Array.from({ length: GMG_DETAILS_PER_SLICE + 1 }, (_, i) => `game-${58000 + i}`);
const hits = products.map((id, i) => ({
  GameVariantId: 58000 + i,
  Url: `/games/${id}/`,
  Regions: { US: { CurrencyCode: "USD", Rrp: 10, Drp: 9 } },
}));
const detailBody =
  '<script>var games = {"Currency":"USD","platforms":[{"Drms":[{"Editions":[{"Url":"/games/game-58000/","IsSellable":false}]}]}]}</script>';

type Page = { ticket: string; entry: PlanEntry };
type Reply = { pages: Page[]; next: Page[]; error?: { code: string } };

const direct = vi.fn(async ({ key }: PlanEntry) => {
  expect(key).toBe(slice);
  return new Response(JSON.stringify({ hits, nbHits: hits.length, exhaustiveNbHits: true }));
});

const queue = { send: vi.fn(async () => {}), sendBatch: vi.fn(async () => {}) };
const mockQueue = queue as unknown as Queue;

async function ingest(body: object, now: number, DATA = env.DATA) {
  const text = JSON.stringify(body);
  const target: WorkerEnv = {
    ...env,
    DATA,
    REFRESH_QUEUE: mockQueue,
    PRICE_ALERT_QUEUE: mockQueue,
    STEAM_NEWS_QUEUE: mockQueue,
    KEY_ENV: "test",
    INGEST_KEY_GMG: collectorKey,
    INGEST_TICKET_SECRET: "gmg-ack-test-ticket",
  };
  const request = new Request("https://gmg-ack.test/v1/ingest/gmg", {
    method: "POST",
    headers: {
      "X-GDA-Timestamp": String(now),
      "X-GDA-Signature": await signIngest(collectorKey, now, "gmg", text),
    },
    body: text,
  });
  const response = await handleIngest(request, target, "gmg", now, direct);
  return { status: response.status, body: await response.json<Reply>() };
}

const relay = (ticket: string, now: number, DATA?: R2Bucket) =>
  ingest({ type: "page", ticket }, now, DATA);
const readDetail = (ticket: string, now: number) =>
  ingest({ type: "page", ticket, status: 200, body: detailBody }, now);

function interceptReply(
  write: (put: () => Promise<R2Object | null>, reply: Reply) => Promise<R2Object | null>,
  read?: (key: string) => Promise<R2ObjectBody | null>,
) {
  return new Proxy(env.DATA, {
    get(bucket, property) {
      if (property === "put") {
        return (key: string, value: string, options: R2PutOptions) =>
          key.startsWith("ingest/replies/gmg/")
            ? write(() => bucket.put(key, value, options), JSON.parse(value) as Reply)
            : bucket.put(key, value, options);
      }
      if (property === "get" && read) return read;
      const value = Reflect.get(bucket, property) as unknown;
      return typeof value === "function" ? value.bind(bucket) : value;
    },
  });
}

async function attempts() {
  return (
    await env.DB.prepare(
      "SELECT attempts, attempted_at, read_at FROM listing_signal WHERE store = 'gmg' ORDER BY product_id",
    ).all()
  ).results;
}

const uncharged = { attempts: 0, attempted_at: null, read_at: null };
const charged = (when: number) => [
  ...Array.from({ length: GMG_DETAILS_PER_SLICE }, () => ({
    ...uncharged,
    attempts: 1,
    attempted_at: when,
  })),
  uncharged,
];

async function dueTicket() {
  const due = await ingest({ type: "due" }, at);
  expect(due.status).toBe(200);
  return due.body.pages.find(({ entry }) => entry.key === slice)!.ticket;
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  direct.mockClear();
  queue.send.mockClear();
  queue.sendBatch.mockClear();
  await env.DATA.delete(["ingest/outstanding/gmg.json", "ingest/outstanding-canary/gmg.json"]);
  await env.DB.batch(
    [
      "store_canary",
      "store_health",
      "job_lease",
      "ingest_followup",
      "listing_dispatch",
      "listing_signal",
      "price_check",
      "price_current",
      "store_product_slug",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
  await env.DB.prepare(
    "INSERT INTO store_canary (store, last_run_at, enabled_at) VALUES ('gmg', ?1, ?1)",
  )
    .bind(at - 1)
    .run();
});

afterEach(() => {
  expect(queue.send).not.toHaveBeenCalled();
  expect(queue.sendBatch).not.toHaveBeenCalled();
});

describe("GMG relay acknowledgements", () => {
  const failingReadback = async () => {
    throw new Error("reply readback failed");
  };

  async function simulateUpgrade() {
    // Migration 0077 leaves the legacy timestamp and failed reply marker intact.
    const result = await env.DB.prepare(
      "UPDATE listing_dispatch SET claim_owner = NULL WHERE sent_at = ?",
    )
      .bind(at + 1)
      .run();
    expect(result.meta.changes).toBe(1);
  }

  it("releases an owned dispatch when legacy Discover replaces a UUID in the same sweep", async () => {
    const payload = (productUuid: string) =>
      JSON.stringify({ details: [{ key: "discover:us:product:42", productUuid }] });
    await env.DB.prepare(
      "INSERT INTO listing_dispatch (name, payload, created_at, sent_at, claim_owner) VALUES (?1, ?2, ?3, ?3, 'winner')",
    )
      .bind("page", payload("original"), at)
      .run();

    // The rollback worker stages a replacement without knowing about claim_owner.
    const replacement = payload("replacement");
    await env.DB.prepare(
      `INSERT INTO listing_dispatch (name, payload, created_at)
         SELECT ?1, ?2, ?3 WHERE NOT EXISTS (
           SELECT 1 FROM price_check WHERE store = ?4 AND region = ?5 AND check_key = ?6 AND last_success_at >= ?3
         )
         ON CONFLICT (name) DO UPDATE SET payload = excluded.payload, created_at = excluded.created_at, sent_at = NULL
         WHERE listing_dispatch.created_at < excluded.created_at AND (
           listing_dispatch.sent_at IS NULL OR EXISTS (
             SELECT 1 FROM json_each(excluded.payload, '$.details') AS detail
             WHERE NOT EXISTS (
               SELECT 1 FROM json_each(listing_dispatch.payload, '$.details') AS sent
               WHERE sent.value->>'key' = detail.value->>'key'
                 AND sent.value->>'productUuid' = detail.value->>'productUuid'
             )
           )
         )`,
    )
      .bind("page", replacement, at + 1, "discover", "us", "page")
      .run();
    const state = await env.DB.prepare(
      "SELECT payload, created_at, sent_at, claim_owner FROM listing_dispatch WHERE name = 'page'",
    ).first();
    expect(state).toEqual({
      payload: replacement,
      created_at: at + 1,
      sent_at: null,
      claim_owner: null,
    });
  });

  it("protects an owned claim from legacy refusal at the same timestamp", async () => {
    await env.DB.prepare(
      "INSERT INTO listing_dispatch (name, payload, created_at, sent_at, claim_owner) VALUES ('page', '{}', ?1, ?1, 'winner')",
    )
      .bind(at)
      .run();
    const legacyRelease = env.DB.prepare(
      "UPDATE listing_dispatch SET sent_at = NULL WHERE name = ?1 AND sent_at = ?2",
    ).bind("page", at);
    await legacyRelease.run();
    const state = env.DB.prepare(
      "SELECT sent_at, claim_owner FROM listing_dispatch WHERE name = 'page'",
    );
    expect(await state.first()).toEqual({ sent_at: at, claim_owner: "winner" });
    await env.DB.prepare(
      "UPDATE listing_dispatch SET sent_at = NULL, claim_owner = NULL WHERE claim_owner = 'winner'",
    ).run();
    await env.DB.prepare(
      "UPDATE listing_dispatch SET sent_at = ? WHERE name = 'page' AND sent_at IS NULL",
    )
      .bind(at)
      .run();
    expect(await state.first()).toEqual({ sent_at: at, claim_owner: null });
    await legacyRelease.run();
    expect(await state.first()).toEqual({ sent_at: null, claim_owner: null });
  });

  it.each([
    [true, true],
    [false, false],
    [true, false],
  ])(
    "releases an unpublished put without charging details (readback fails: %s, legacy: %s)",
    async (readbackFails, legacy) => {
      const ticket = await dueTicket();
      const failing = interceptReply(
        async () => {
          throw new Error("reply put failed before commit");
        },
        readbackFails ? failingReadback : undefined,
      );
      await expect(relay(ticket, at + 1, failing)).rejects.toThrow(
        "reply put failed before commit",
      );
      if (legacy) await simulateUpgrade();
      expect(await attempts()).toEqual(products.map(() => uncharged));

      const retry = await relay(ticket, at + 2);
      expect(retry.status).toBe(200);
      expect(retry.body.next.map(({ entry }) => entry.key)).toEqual(
        products.slice(0, GMG_DETAILS_PER_SLICE).map((id) => `gmg:us:product:${id}`),
      );
      expect(await attempts()).toEqual(charged(at + 2));
      expect(await relay(ticket, at + 3)).toEqual(retry);
      expect(direct).toHaveBeenCalledTimes(2);
    },
  );

  it.each([false, true])(
    "reuses a committed reply after a lost ack (readback fails: %s)",
    async (readbackFails) => {
      const ticket = await dueTicket();
      let stored: Reply | undefined;
      const lostAck = interceptReply(
        async (put, reply) => {
          await put();
          stored = reply;
          throw new Error("reply put acknowledgement lost");
        },
        readbackFails ? failingReadback : undefined,
      );
      if (readbackFails) {
        await expect(relay(ticket, at + 1, lostAck)).rejects.toThrow(
          "reply put acknowledgement lost",
        );
      } else {
        expect(await relay(ticket, at + 1, lostAck)).toEqual({ status: 200, body: stored });
      }

      expect(stored?.next).toHaveLength(GMG_DETAILS_PER_SLICE);
      const retry = await relay(ticket, at + 2);
      expect(retry.body.next).toHaveLength(GMG_DETAILS_PER_SLICE);
      expect(retry).toEqual({ status: 200, body: stored });
      expect(await attempts()).toEqual(charged(at + 1));
      expect(direct).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [false, true],
    [false, false],
    [true, false],
  ])(
    "recovers after parent expiry when neither R2 operation responds (reply committed: %s, legacy: %s)",
    async (committed, legacy) => {
      const ticket = await dueTicket();
      const failed = interceptReply(async (put) => {
        if (committed) await put();
        throw new Error("reply put failed");
      }, failingReadback);
      await expect(relay(ticket, at + 1, failed)).rejects.toThrow("reply put failed");
      if (legacy) await simulateUpgrade();
      expect(await attempts()).toEqual(products.map(() => uncharged));

      const expired = at + PAGE_TICKET_MS + 1;
      expect(await relay(ticket, expired)).toMatchObject({ status: 400 });
      await ingest({ type: "due" }, expired);
      expect(await attempts()).toEqual(committed ? charged(at + 1) : products.map(() => uncharged));

      const later = at + gmgAdapter.sweepEveryMs;
      const due = await ingest({ type: "due" }, later);
      const parent = due.body.pages.find(({ entry }) => entry.key === slice)!;
      direct.mockResolvedValueOnce(
        new Response(JSON.stringify({ hits: [], nbHits: 0, exhaustiveNbHits: true })),
      );
      const accepted = await relay(parent.ticket, later + 1);
      expect(accepted.status).toBe(200);
      expect(accepted.body.next.map(({ entry }) => entry.key)).toEqual(
        committed
          ? []
          : products.slice(0, GMG_DETAILS_PER_SLICE).map((id) => `gmg:us:product:${id}`),
      );
      expect(await attempts()).toEqual(charged(committed ? at + 1 : later + 1));
    },
  );

  it("repairs a failed D1 attempt write once from the stored reply", async () => {
    const ticket = await dueTicket();
    await env.DB.prepare(`CREATE TRIGGER gmg_interrupt_attempt BEFORE UPDATE OF attempts ON listing_signal
      WHEN NEW.attempts > OLD.attempts BEGIN SELECT RAISE(ABORT, 'attempt write failed'); END`).run();
    let stored: Reply | undefined;
    const capture = interceptReply(async (put, reply) => {
      const result = await put();
      stored = reply;
      return result;
    });
    try {
      await expect(relay(ticket, at + 1, capture)).rejects.toThrow("attempt write failed");
    } finally {
      await env.DB.prepare("DROP TRIGGER gmg_interrupt_attempt").run();
    }

    expect(await attempts()).toEqual(products.map(() => uncharged));
    const retry = await relay(ticket, at + 2);
    expect(stored?.next.length).toBe(GMG_DETAILS_PER_SLICE);
    expect(retry).toEqual({ status: 200, body: stored });
    expect(await relay(ticket, at + 3)).toEqual(retry);
    expect(await attempts()).toEqual(charged(at + 1));
    expect(direct).toHaveBeenCalledTimes(1);
  });

  it("keeps the same live tickets while dropping a detail consumed during the R2 put", async () => {
    const ticket = await dueTicket();
    let outstanding: Page[] = [];
    const racingAck = interceptReply(async (put, reply) => {
      expect(await relay(ticket, at + 2)).toMatchObject({
        status: 409,
        body: { error: { code: "ticket_used" } },
      });
      const result = await put();
      const cached = await relay(ticket, at + 3);
      expect(cached).toEqual({ status: 200, body: reply });
      const [first, ...rest] = cached.body.next;
      expect((await readDetail(first.ticket, at + 4)).status).toBe(200);
      outstanding = rest;
      return result;
    });

    const accepted = await relay(ticket, at + 1, racingAck);
    expect(outstanding).toHaveLength(GMG_DETAILS_PER_SLICE - 1);
    expect(accepted.body.next).toHaveLength(outstanding.length);
    expect(accepted.body.next).toEqual(outstanding);
    expect((await relay(ticket, at + 5)).body.next).toEqual(outstanding);
    expect(await attempts()).toEqual([
      { ...uncharged, read_at: at + 1 },
      ...charged(at + 1).slice(1),
    ]);
    expect(direct).toHaveBeenCalledTimes(1);
  });

  it("drops a split child settled from the cache before the original parent returns", async () => {
    const ticket = await dueTicket();
    direct.mockResolvedValueOnce(new Response(JSON.stringify({ hits: [], nbHits: 1 })));
    let remaining: Page[] = [];
    const racingAck = interceptReply(async (put) => {
      const result = await put();
      const cached = await relay(ticket, at + 2);
      expect(cached.body.next).toHaveLength(2);
      const [child, ...rest] = cached.body.next;
      direct.mockResolvedValueOnce(
        new Response(JSON.stringify({ hits: [], nbHits: 0, exhaustiveNbHits: true })),
      );
      expect(await relay(child.ticket, at + 3)).toMatchObject({ status: 200, body: { next: [] } });
      remaining = rest;
      return result;
    });

    const accepted = await relay(ticket, at + 1, racingAck);
    expect(remaining).toHaveLength(1);
    expect(accepted.body.next).toEqual(remaining);
    expect(await relay(ticket, at + 4)).toEqual(accepted);
    expect(direct.mock.calls.map(([entry]) => entry.key)).toEqual([
      slice,
      "gmg:us:ids:58000-59000",
    ]);
    expect(await attempts()).toEqual([]);
  });

  it("does not restore an older attempt after a newer listing changes its signal", async () => {
    const ticket = await dueTicket();
    const racingAck = interceptReply(async (put) => {
      const result = await put();
      await env.DB.prepare(`UPDATE listing_signal
        SET signal_since = ?1, signal_key = 'new signal', attempts = 0, attempted_at = NULL
        WHERE store = 'gmg' AND product_id = ?2`)
        .bind(at + 2, products[0])
        .run();
      return result;
    });

    const accepted = await relay(ticket, at + 1, racingAck);
    expect(accepted.body.next).toHaveLength(GMG_DETAILS_PER_SLICE);
    expect(await relay(ticket, at + 3)).toEqual(accepted);
    expect(await attempts()).toEqual([uncharged, ...charged(at + 1).slice(1)]);
    expect(direct).toHaveBeenCalledTimes(1);
  });
});
