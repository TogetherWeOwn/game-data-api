import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HOUR_MS } from "../src/prices/engine";
import { readEntry, refreshListingEntry, type EntryFetcher } from "../src/prices/listing";
import { MAX_BODY_BYTES } from "../src/prices/refresh";
import {
  FetchFailure,
  type ListingAdapter,
  type PriceDetailMessage,
  type PriceListingMessage,
  type ResponseClass,
} from "../src/prices/types";
import { bnetAdapter } from "../src/stores/battlenet/adapter";
import { macGameStoreAdapter } from "../src/stores/macgamestore/adapter";
import { macGameStoreDetailEntry } from "../src/stores/macgamestore/plan";
import { psnAdapter } from "../src/stores/psn/adapter";
import { ubisoftAdapter, ubisoftIndexEntries } from "../src/stores/ubisoft";
import psnAkamaiBlocked from "./fixtures/psn/blocked-akamai.html?raw";

const t0 = Date.parse("2026-12-02T12:00:00Z");
const us = { code: "us", currency: "USD" };
const STALLED = Symbol("stalled");
const STALL_TIMEOUT_MS = 2_000;

interface SyntheticStream {
  body: ReadableStream<Uint8Array>;
  headers: Record<string, string>;
  reads: () => number;
  cancelled: () => number;
}

type BadStreamKind = "stalled" | "failing" | "already failed";

function syntheticStream(kind: BadStreamKind): SyntheticStream {
  let reads = 0;
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>(
    kind === "already failed"
      ? {
          start(controller) {
            controller.error(new Error("connection lost"));
          },
          pull() {
            reads += 1;
          },
          cancel() {
            cancelled += 1;
          },
        }
      : {
          pull(controller) {
            reads += 1;
            if (kind === "failing") {
              controller.error(new Error("connection lost"));
              return;
            }
            return new Promise<void>(() => {});
          },
          cancel() {
            cancelled += 1;
          },
        },
    { highWaterMark: 0 },
  );
  return {
    body,
    headers: {},
    reads: () => reads,
    cancelled: () => cancelled,
  };
}

function oversizedStream(declared: boolean): SyntheticStream {
  let reads = 0;
  let cancelled = 0;
  const chunk = new Uint8Array(MAX_BODY_BYTES);
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        reads += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled += 1;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    body,
    headers: declared ? { "Content-Length": String(MAX_BODY_BYTES + 1) } : {},
    reads: () => reads,
    cancelled: () => cancelled,
  };
}

function interruptedStream(initialText: string): SyntheticStream {
  let reads = 0;
  let cancelled = 0;
  const chunks = [new TextEncoder().encode(initialText)];
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        reads += 1;
        const chunk = chunks.shift();
        if (chunk === undefined) controller.error(new Error("connection reset"));
        else controller.enqueue(chunk);
      },
      cancel() {
        cancelled += 1;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    body,
    headers: { "Content-Length": String(initialText.length + 1024) },
    reads: () => reads,
    cancelled: () => cancelled,
  };
}

function readableStream(text: string): SyntheticStream {
  let reads = 0;
  let cancelled = 0;
  const chunks = [new TextEncoder().encode(text)];
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        reads += 1;
        const chunk = chunks.shift();
        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk);
      },
      cancel() {
        cancelled += 1;
      },
    },
    { highWaterMark: 0 },
  );
  return {
    body,
    headers: {},
    reads: () => reads,
    cancelled: () => cancelled,
  };
}

async function settlePromptly<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      work,
      new Promise<typeof STALLED>((resolve) => {
        timer = setTimeout(() => resolve(STALLED), STALL_TIMEOUT_MS);
      }),
    ]);
    if (result === STALLED) throw new Error("redirect read stalled past timeout");
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function probeAdapter(verdict: ResponseClass): ListingAdapter {
  return {
    store: "probe",
    mode: "listing",
    route: "store_api",
    fetchStep: "direct",
    apiSellable: true,
    regions: [us],
    productIdPattern: /^[a-z]+$/,
    productUrl: (id) => `https://store.test/product/${id}`,
    sweepEveryMs: 6 * HOUR_MS,
    listingPlan: () => [{ key: "probe:us:1", url: "https://store.test/list?page=1" }],
    classify: () => verdict,
    parseListing: (body) => JSON.parse(body),
    canary: async () => ({ failures: [], storeCalls: 0, productsChecked: 0 }),
  };
}

function probeMessage(): PriceListingMessage {
  return {
    kind: "price.listing",
    store: "probe",
    region: "us",
    entry: { key: "probe:us:1", url: "https://store.test/list?page=1" },
    sweep: "full",
    sweepAt: t0,
    first: true,
  };
}

function psnDetailMessage(index: number): PriceDetailMessage {
  return {
    kind: "price.detail",
    store: "psn",
    region: "us",
    sweepAt: t0,
    entry: psnAdapter.detailRequest(`UP0001-CUSA0000${index}_00-FIXTURE000000000`, us),
  };
}

function ubisoftListingMessage(): PriceListingMessage {
  return {
    kind: "price.listing",
    store: "ubisoft",
    region: "us",
    entry: ubisoftIndexEntries(us, "0".repeat(32))[0],
    sweep: "full",
    sweepAt: t0,
    first: true,
  };
}

function bnetListingMessage(): PriceListingMessage {
  const region = bnetAdapter.regions[0];
  return {
    kind: "price.listing",
    store: "battlenet",
    region: region.code,
    entry: bnetAdapter.listingPlan(region)[0],
    sweep: "full",
    sweepAt: t0,
    first: true,
  };
}

async function storeHealth(store: string) {
  return env.DB.prepare(
    "SELECT state, consecutive_blocks, blocked_until, last_signal FROM store_health WHERE store = ?",
  )
    .bind(store)
    .first();
}

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});

beforeEach(async () => {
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
      "price_refresh_day",
    ].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
  );
});

describe("readEntryResponse redirect read-order regression guard", () => {
  it.each(
    ([301, 303, 307, 308] as const).flatMap((status) =>
      (["stalled", "failing", "already failed"] as const).flatMap((streamKind) =>
        (
          [
            {
              label: "login redirect",
              verdict: "ok" as const,
              headers: { Location: "/account/sign-in" },
              signal: "login_redirect",
            },
            {
              label: "challenge header redirect",
              verdict: "empty" as const,
              headers: { Location: "/", "cf-mitigated": "challenge" },
              signal: "challenge_cloudflare",
            },
            {
              label: "classified blocked redirect",
              verdict: "blocked" as const,
              headers: { Location: "/queue" },
              signal: `classified_blocked_${status}`,
            },
          ] as const
        ).map((scenario) => ({ status, streamKind, ...scenario })),
      ),
    ),
  )(
    "pauses the store on HTTP $status $label with a $streamKind body before reading",
    async ({ status, streamKind, verdict, headers, signal }) => {
      const adapter = probeAdapter(verdict);
      const streams: SyntheticStream[] = [];
      const fetcher = vi.fn<EntryFetcher>(async () => {
        const stream = syntheticStream(streamKind);
        streams.push(stream);
        return new Response(stream.body, { status, headers });
      });

      const first = await settlePromptly(
        refreshListingEntry(env, adapter, probeMessage(), fetcher, () => t0),
      );
      const second = await settlePromptly(
        refreshListingEntry(env, adapter, probeMessage(), fetcher, () => t0 + 60_000),
      );

      expect([first.result, second.result]).toEqual(["blocked", "skipped_backoff"]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(streams).toHaveLength(1);
      expect(streams[0].reads()).toBe(0);
      if (streamKind !== "already failed") expect(streams[0].cancelled()).toBe(1);
      expect(await storeHealth("probe")).toEqual({
        state: "blocked",
        consecutive_blocks: 1,
        blocked_until: t0 + 15 * 60_000,
        last_signal: signal,
      });
    },
  );

  it.each(
    ([302, 307] as const).flatMap((status) =>
      (["stalled", "failing", "oversized"] as const).map((bodyKind) => ({ status, bodyKind })),
    ),
  )(
    "pauses PSN on HTTP $status login redirect classified as broken when its body is $bodyKind",
    async ({ status, bodyKind }) => {
      expect(psnAdapter.classify?.({ status, location: "/account/sign-in", body: "" })).toBe(
        "broken",
      );
      const streams: SyntheticStream[] = [];
      const fetcher = vi.fn<EntryFetcher>(async () => {
        const stream = bodyKind === "oversized" ? oversizedStream(true) : syntheticStream(bodyKind);
        streams.push(stream);
        return new Response(stream.body, {
          status,
          headers: { ...stream.headers, Location: "/account/sign-in" },
        });
      });

      const results: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        const at = t0 + index * 60_000;
        const outcome = await settlePromptly(
          refreshListingEntry(env, psnAdapter, psnDetailMessage(index), fetcher, () => at),
        );
        results.push(outcome.result);
      }

      expect(results).toEqual(["blocked", "skipped_backoff", "skipped_backoff"]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(streams[0].reads()).toBe(0);
      expect(streams[0].cancelled()).toBe(1);
      expect(await storeHealth("psn")).toEqual({
        state: "blocked",
        consecutive_blocks: 1,
        blocked_until: t0 + 15 * 60_000,
        last_signal: "login_redirect",
      });
    },
  );

  it.each(["stalled", "failing"] as const)(
    "pauses Ubisoft on a 307 login redirect classified as broken when its body is %s",
    async (bodyKind) => {
      expect(ubisoftAdapter.classify?.({ status: 307, location: "/login", body: "" })).toBe(
        "broken",
      );
      const streams: SyntheticStream[] = [];
      const fetcher = vi.fn<EntryFetcher>(async () => {
        const stream = syntheticStream(bodyKind);
        streams.push(stream);
        return new Response(stream.body, { status: 307, headers: { Location: "/login" } });
      });

      const first = await settlePromptly(
        refreshListingEntry(env, ubisoftAdapter, ubisoftListingMessage(), fetcher, () => t0),
      );
      const second = await settlePromptly(
        refreshListingEntry(
          env,
          ubisoftAdapter,
          ubisoftListingMessage(),
          fetcher,
          () => t0 + 60_000,
        ),
      );

      expect([first.result, second.result]).toEqual(["blocked", "skipped_backoff"]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(streams[0].reads()).toBe(0);
      expect(streams[0].cancelled()).toBe(1);
      expect(await storeHealth("ubisoft")).toEqual({
        state: "blocked",
        consecutive_blocks: 1,
        blocked_until: t0 + 15 * 60_000,
        last_signal: "login_redirect",
      });
    },
  );

  it("handles Battle.net anonymous SSO probe redirects separately from real login redirects", async () => {
    const ssoLocation = "https://us.shop.battle.net/api/auth/login?optLogin=true";
    const oversizedStreams: SyntheticStream[] = [];
    const oversizedFetcher = vi.fn<EntryFetcher>(async () => {
      const stream = oversizedStream(true);
      oversizedStreams.push(stream);
      return new Response(stream.body, {
        status: 307,
        headers: { ...stream.headers, Location: ssoLocation },
      });
    });

    const first = await refreshListingEntry(
      env,
      bnetAdapter,
      bnetListingMessage(),
      oversizedFetcher,
      () => t0,
    );
    const second = await refreshListingEntry(
      env,
      bnetAdapter,
      bnetListingMessage(),
      oversizedFetcher,
      () => t0 + 60_000,
    );
    expect([first.result, second.result]).toEqual(["unchanged", "unchanged"]);
    expect(oversizedFetcher).toHaveBeenCalledTimes(2);
    expect(oversizedStreams.every((stream) => stream.cancelled() === 1)).toBe(true);
    expect(await storeHealth("battlenet")).toBeNull();

    const interruptedStreams: SyntheticStream[] = [];
    const interruptedFetcher = vi.fn<EntryFetcher>(async () => {
      const stream = interruptedStream("<html><body>Redirecting</body></html>");
      interruptedStreams.push(stream);
      return new Response(stream.body, {
        status: 307,
        headers: { ...stream.headers, Location: ssoLocation },
      });
    });
    const interruptedFirst = await refreshListingEntry(
      env,
      bnetAdapter,
      bnetListingMessage(),
      interruptedFetcher,
      () => t0 + 120_000,
    );
    const interruptedSecond = await refreshListingEntry(
      env,
      bnetAdapter,
      bnetListingMessage(),
      interruptedFetcher,
      () => t0 + 180_000,
    );
    expect([interruptedFirst.result, interruptedSecond.result]).toEqual([
      "blocked",
      "skipped_backoff",
    ]);
    expect(interruptedFetcher).toHaveBeenCalledTimes(1);
    expect(interruptedStreams[0].reads()).toBeGreaterThanOrEqual(1);
    expect(await storeHealth("battlenet")).toEqual({
      state: "blocked",
      consecutive_blocks: 1,
      blocked_until: t0 + 120_000 + 15 * 60_000,
      last_signal: "body_read_error",
    });

    await env.DB.prepare("DELETE FROM store_health").run();

    const challengeStreams: SyntheticStream[] = [];
    const challengeFetcher = vi.fn<EntryFetcher>(async () => {
      const stream = syntheticStream("stalled");
      challengeStreams.push(stream);
      return new Response(stream.body, {
        status: 307,
        headers: { Location: ssoLocation, "cf-mitigated": "challenge" },
      });
    });
    const challenged = await settlePromptly(
      refreshListingEntry(env, bnetAdapter, bnetListingMessage(), challengeFetcher, () => t0),
    );
    expect(challenged.result).toBe("blocked");
    expect(challengeStreams[0].reads()).toBe(0);
    expect(challengeStreams[0].cancelled()).toBe(1);
    expect(await storeHealth("battlenet")).toEqual({
      state: "blocked",
      consecutive_blocks: 1,
      blocked_until: t0 + 15 * 60_000,
      last_signal: "challenge_cloudflare",
    });

    await env.DB.prepare("DELETE FROM store_health").run();

    const loginStreams: SyntheticStream[] = [];
    const loginFetcher = vi.fn<EntryFetcher>(async () => {
      const stream = syntheticStream("stalled");
      loginStreams.push(stream);
      return new Response(stream.body, {
        status: 307,
        headers: { Location: "https://account.battle.net/login" },
      });
    });
    const loginFirst = await settlePromptly(
      refreshListingEntry(env, bnetAdapter, bnetListingMessage(), loginFetcher, () => t0),
    );
    const loginSecond = await settlePromptly(
      refreshListingEntry(env, bnetAdapter, bnetListingMessage(), loginFetcher, () => t0 + 60_000),
    );
    expect([loginFirst.result, loginSecond.result]).toEqual(["blocked", "skipped_backoff"]);
    expect(loginFetcher).toHaveBeenCalledTimes(1);
    expect(loginStreams[0].reads()).toBe(0);
    expect(loginStreams[0].cancelled()).toBe(1);
    expect(await storeHealth("battlenet")).toEqual({
      state: "blocked",
      consecutive_blocks: 1,
      blocked_until: t0 + 15 * 60_000,
      last_signal: "login_redirect",
    });
  });

  it("classifies ordinary 307 PSN redirects using the local Akamai fixture for readable, interrupted, and oversized streams", async () => {
    const readableStreams: SyntheticStream[] = [];
    const readableFetcher = vi.fn<EntryFetcher>(async () => {
      const stream = readableStream(psnAkamaiBlocked);
      readableStreams.push(stream);
      return new Response(stream.body, { status: 307, headers: { Location: "/moved" } });
    });

    const readableResults: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const at = t0 + index * 60_000;
      readableResults.push(
        (
          await refreshListingEntry(
            env,
            psnAdapter,
            psnDetailMessage(index),
            readableFetcher,
            () => at,
          )
        ).result,
      );
    }
    expect(readableResults).toEqual(["blocked", "skipped_backoff", "skipped_backoff"]);
    expect(readableFetcher).toHaveBeenCalledTimes(1);
    expect(readableStreams[0].reads()).toBeGreaterThanOrEqual(1);
    expect(await storeHealth("psn")).toEqual({
      state: "blocked",
      consecutive_blocks: 1,
      blocked_until: t0 + 15 * 60_000,
      last_signal: "challenge_access_denied",
    });

    await env.DB.prepare("DELETE FROM store_health").run();

    const interruptedStreams: SyntheticStream[] = [];
    const interruptedFetcher = vi.fn<EntryFetcher>(async () => {
      const stream = interruptedStream(psnAkamaiBlocked);
      interruptedStreams.push(stream);
      return new Response(stream.body, {
        status: 307,
        headers: { ...stream.headers, Location: "/moved" },
      });
    });

    const interruptedResults: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const at = t0 + index * 60_000;
      interruptedResults.push(
        (
          await refreshListingEntry(
            env,
            psnAdapter,
            psnDetailMessage(index),
            interruptedFetcher,
            () => at,
          )
        ).result,
      );
    }
    expect(interruptedResults).toEqual(["blocked", "skipped_backoff", "skipped_backoff"]);
    expect(interruptedFetcher).toHaveBeenCalledTimes(1);
    expect(interruptedStreams[0].reads()).toBeGreaterThanOrEqual(1);
    expect(await storeHealth("psn")).toEqual({
      state: "blocked",
      consecutive_blocks: 1,
      blocked_until: t0 + 15 * 60_000,
      last_signal: "body_read_error",
    });

    await env.DB.prepare("DELETE FROM store_health").run();

    const oversizedStreams: SyntheticStream[] = [];
    const oversizedFetcher = vi.fn<EntryFetcher>(async () => {
      const stream = oversizedStream(false);
      oversizedStreams.push(stream);
      return new Response(stream.body, { status: 307, headers: { Location: "/moved" } });
    });

    const oversizedOutcome = await refreshListingEntry(
      env,
      psnAdapter,
      psnDetailMessage(0),
      oversizedFetcher,
      () => t0,
    );
    expect(oversizedOutcome).toMatchObject({ result: "broken", changes: 0 });
    expect(oversizedStreams[0].reads()).toBeGreaterThanOrEqual(2);
    expect(oversizedStreams[0].cancelled()).toBe(1);
    expect(await storeHealth("psn")).toBeNull();
  });

  it("prioritizes challenge headers over login and blocked redirect verdicts without reading a stalled body", async () => {
    const adapter = probeAdapter("blocked");
    const stream = syntheticStream("stalled");
    const outcome = await settlePromptly(
      refreshListingEntry(
        env,
        adapter,
        probeMessage(),
        async () =>
          new Response(stream.body, {
            status: 307,
            headers: { Location: "/account/sign-in", "cf-mitigated": "challenge" },
          }),
        () => t0,
      ),
    );
    expect(outcome.result).toBe("blocked");
    expect(stream.reads()).toBe(0);
    expect(stream.cancelled()).toBe(1);
    expect(await storeHealth("probe")).toEqual({
      state: "blocked",
      consecutive_blocks: 1,
      blocked_until: t0 + 15 * 60_000,
      last_signal: "challenge_cloudflare",
    });
  });

  it.each([true, false])(
    "rethrows body_too_large for a non-login ok redirect when declared=%s",
    async (declared) => {
      const adapter = probeAdapter("ok");
      const stream = oversizedStream(declared);
      const error = await refreshListingEntry(
        env,
        adapter,
        probeMessage(),
        async () =>
          new Response(stream.body, {
            status: 307,
            headers: { ...stream.headers, Location: "/moved" },
          }),
        () => t0,
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(FetchFailure);
      expect(error).toMatchObject({ signal: "body_too_large", blocked: false });
      expect(stream.cancelled()).toBe(1);
      expect(await storeHealth("probe")).toBeNull();
    },
  );

  it("enforces redirect read order through the exported readEntry path", async () => {
    const psnEntry = psnDetailMessage(0).entry;
    const stalledLogin = syntheticStream("stalled");
    const loginError = await settlePromptly(
      readEntry(
        psnAdapter,
        async () =>
          new Response(stalledLogin.body, {
            status: 307,
            headers: { Location: "/account/sign-in" },
          }),
        psnEntry,
      ).catch((caught: unknown) => caught),
    );
    expect(loginError).toBeInstanceOf(FetchFailure);
    expect(loginError).toMatchObject({ signal: "login_redirect", blocked: true });
    expect(stalledLogin.reads()).toBe(0);
    expect(stalledLogin.cancelled()).toBe(1);

    const mgsRegion = macGameStoreAdapter.regions[0];
    const mgsEntry = macGameStoreDetailEntry("1", mgsRegion);
    const failingChallenge = syntheticStream("failing");
    const challengeError = await settlePromptly(
      readEntry(
        macGameStoreAdapter,
        async () =>
          new Response(failingChallenge.body, {
            status: 307,
            headers: { Location: "/", "cf-mitigated": "challenge" },
          }),
        mgsEntry,
      ).catch((caught: unknown) => caught),
    );
    expect(challengeError).toBeInstanceOf(FetchFailure);
    expect(challengeError).toMatchObject({ signal: "challenge_cloudflare", blocked: true });
    expect(failingChallenge.reads()).toBe(0);
    expect(failingChallenge.cancelled()).toBe(1);

    const interruptedOrdinary = interruptedStream(psnAkamaiBlocked);
    const interruptedError = await readEntry(
      psnAdapter,
      async () =>
        new Response(interruptedOrdinary.body, {
          status: 307,
          headers: { ...interruptedOrdinary.headers, Location: "/moved" },
        }),
      psnEntry,
    ).catch((caught: unknown) => caught);
    expect(interruptedError).toBeInstanceOf(FetchFailure);
    expect(interruptedError).toMatchObject({ signal: "body_read_error", blocked: true });
    expect(interruptedOrdinary.reads()).toBeGreaterThanOrEqual(1);
  });
});
