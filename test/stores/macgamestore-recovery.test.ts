import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleIngest, signIngest } from "../../src/ingest";
import { DAY_MS, HOUR_MS } from "../../src/prices/engine";
import { BLOCK_BACKOFF_MS, recordBlock } from "../../src/prices/health";
import { refreshListingEntry } from "../../src/prices/listing";
import { MAX_BODY_BYTES } from "../../src/prices/refresh";
import type { FetchFailure } from "../../src/prices/types";
import { macGameStoreAdapter } from "../../src/stores/macgamestore/adapter";
import { MACGAMESTORE_REGIONS, macGameStoreDetailEntry } from "../../src/stores/macgamestore/plan";
import actionPage from "../fixtures/macgamestore/action_p1.html?raw";
import product from "../fixtures/macgamestore/product_3221.html?raw";

const [us] = MACGAMESTORE_REGIONS;
const t0 = Date.parse("2026-12-02T12:00:00Z");
const [firstPause, secondPause] = BLOCK_BACKOFF_MS;
const readAt = t0 + firstPause + 60_000;
const paused = {
  state: "blocked",
  consecutive_blocks: 1,
  blocked_until: t0 + firstPause,
  last_signal: "classified_blocked_403",
};
const ordinary = "<html><h1>Moved</h1></html>";
const challenge = "<html><h1>Access Denied</h1></html>";

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
  await env.DATA.delete([
    "ingest/outstanding/macgamestore.json",
    "ingest/outstanding-canary/macgamestore.json",
  ]);
  await env.DB.batch(
    [
      "price_current",
      "game_price_snapshot",
      "price_check",
      "store_health",
      "store_canary",
      "job_lease",
      "store_product_slug",
      "listing_dispatch",
      "listing_signal",
      "ingest_followup",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
});

const health = () =>
  env.DB.prepare(
    "SELECT state, consecutive_blocks, blocked_until, last_signal FROM store_health WHERE store = 'macgamestore'",
  ).first();

/** The outcome of one product read, or the signal of a failure the queue would retry. */
const readProduct = (response: Response, at: number) =>
  refreshListingEntry(
    env,
    macGameStoreAdapter,
    {
      kind: "price.detail",
      store: "macgamestore",
      region: us.code,
      sweepAt: t0,
      entry: macGameStoreDetailEntry("3221", us),
    },
    async () => response,
    () => at,
  ).then(
    (outcome) => outcome.result,
    (error: FetchFailure) => error.signal,
  );

/** How long the store pauses when it blocks the next read. */
async function nextPause() {
  const at = t0 + DAY_MS;
  expect(await readProduct(new Response("", { status: 403 }), at)).toBe("blocked");
  return ((await health())!.blocked_until as number) - at;
}

function redirect(
  page: string,
  location: string,
  size: "declared" | "streamed" | "within the cap",
) {
  const headers: Record<string, string> = { Location: location };
  if (size === "within the cap") return new Response(page, { status: 302, headers });
  if (size === "declared") headers["Content-Length"] = String(MAX_BODY_BYTES + 1);
  const chunks = [new TextEncoder().encode(page), new Uint8Array(MAX_BODY_BYTES)];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
  });
  return new Response(body, { status: 302, headers });
}

describe("MacGameStore reads after a pause has run out", () => {
  beforeEach(async () => {
    expect(await readProduct(new Response("", { status: 403 }), t0)).toBe("blocked");
    expect(await health()).toEqual(paused);
  });

  it.each(
    (["declared", "streamed"] as const).flatMap((size) =>
      ["/", "https://www.macgamestore.com/"].flatMap((location) =>
        [
          { kind: "ordinary", page: ordinary },
          { kind: "challenge", page: challenge },
        ].map((body) => ({ size, location, ...body })),
      ),
    ),
  )(
    "keeps the block after a redirect to $location with an oversized $kind body ($size)",
    async ({ size, location, page }) => {
      const result = await readProduct(redirect(page, location, size), readAt);
      expect(await health()).toEqual(paused);
      expect(result).toBe("body_too_large");
      expect(await nextPause()).toBe(secondPause);
    },
  );

  it.each([
    {
      name: "a removed product's readable redirect home",
      response: () => redirect(ordinary, "/", "within the cap"),
      result: "unchanged",
    },
    {
      name: "a valid product page",
      response: () => new Response(product, { status: 200 }),
      result: "written",
    },
  ])("clears the block after $name", async ({ response, result }) => {
    expect(await readProduct(response(), readAt)).toBe(result);
    expect(await health()).toMatchObject({
      state: "ok",
      consecutive_blocks: 0,
      blocked_until: null,
    });
    expect(await nextPause()).toBe(firstPause);
  });

  it.each([
    {
      name: "a readable challenge page redirecting home",
      response: () => redirect(challenge, "/", "within the cap"),
      signal: "challenge_access_denied",
    },
    {
      name: "a redirect elsewhere",
      response: () => redirect(ordinary, "/moved", "within the cap"),
      signal: "classified_blocked_302",
    },
    {
      name: "an oversized redirect elsewhere",
      response: () => redirect(ordinary, "/moved", "streamed"),
      signal: "classified_blocked_302",
    },
  ])("pauses for longer after $name", async ({ response, signal }) => {
    expect(await readProduct(response(), readAt)).toBe("blocked");
    expect(await health()).toEqual({
      state: "blocked",
      consecutive_blocks: 2,
      blocked_until: readAt + secondPause,
      last_signal: signal,
    });
  });
});

describe("MacGameStore reads relayed after a pause has run out", () => {
  const target = {
    ...env,
    INGEST_KEY_MACGAMESTORE: "test-collector-key",
    INGEST_TICKET_SECRET: "test-ticket-secret",
  };
  let clock = 0;

  async function ingest(message: unknown, at: number) {
    const text = JSON.stringify(message);
    const signedAt = at + (clock += 1);
    const request = new Request("https://game-data-api.test/v1/ingest/macgamestore", {
      method: "POST",
      headers: {
        "X-GDA-Timestamp": String(signedAt),
        "X-GDA-Signature": await signIngest(
          target.INGEST_KEY_MACGAMESTORE,
          signedAt,
          "macgamestore",
          text,
        ),
      },
      body: text,
    });
    vi.useFakeTimers({ toFake: ["Date"], now: at });
    const response = await handleIngest(request, target, "macgamestore", at, async () => {
      throw new Error("a relayed read must not reach the store");
    }).finally(() => vi.useRealTimers());
    return (await response.json()) as Record<string, unknown>;
  }

  it.each([
    { size: "under the cap", page: ordinary },
    { size: "over the cap", page: ordinary + " ".repeat(MAX_BODY_BYTES) },
  ])(
    "pauses for longer after a 302 with a body $size, relayed without Location",
    async ({ page }) => {
      await env.DB.prepare(
        "INSERT INTO store_canary (store, streak_started_at, last_run_at, last_pass_at, runs, passes, enabled_at) VALUES ('macgamestore', ?1, ?2, ?2, 5, 5, ?2)",
      )
        .bind(t0 - DAY_MS, t0 - 6 * HOUR_MS)
        .run();
      type Tickets = { ticket: string; entry: { key: string } }[];
      const due = (await ingest({ type: "due" }, t0)).pages as Tickets;
      const { ticket } = due.find((page) => page.entry.key === "macgamestore:us:cat:1:1")!;
      const listing = await ingest({ type: "page", ticket, status: 200, body: actionPage }, t0);
      const detail = (listing.next as Tickets).find((next) =>
        next.entry.key.includes(":product:"),
      )!;
      await recordBlock(env.DB, "macgamestore", paused.last_signal, t0, "home_proxy");
      expect(await health()).toEqual(paused);

      const reply = await ingest(
        { type: "page", ticket: detail.ticket, status: 302, body: page },
        readAt,
      );
      expect(reply).toMatchObject({ result: "blocked" });
      expect(await health()).toEqual({
        state: "blocked",
        consecutive_blocks: 2,
        blocked_until: readAt + secondPause,
        last_signal: "classified_blocked_302",
      });
    },
  );
});
