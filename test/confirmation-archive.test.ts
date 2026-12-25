import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { archiveConfirmation } from "../src/prices/archive";
import { HOUR_MS } from "../src/prices/engine";
import { archivedText } from "./archived-text";

const midnight = Date.parse("2026-12-17T00:00:00Z");
const observation = {
  store: "steam",
  region: "us",
  checkKey: "bucket-42",
  fetchedAt: midnight,
  productIds: ["620", "730"],
  sourceRoute: "store_api",
  fetchStep: "direct",
  apiSellable: true,
  sourceRef: "raw/steam/us/bucket-42/example.json",
  notModifiedReads: 0,
} as const;

function trackBucket(prefix: string, calls = { heads: 0, puts: 0, gets: 0, lists: 0 }) {
  const head = vi.fn((key: string) => {
    calls.heads += 1;
    return env.DATA.head(prefix + key);
  });
  const put = vi.fn((key: string, body: string | ArrayBuffer, options?: R2PutOptions) => {
    calls.puts += 1;
    return env.DATA.put(prefix + key, body, options);
  });
  const get = vi.fn((key: string) => {
    calls.gets += 1;
    return env.DATA.get(prefix + key);
  });
  const list = vi.fn((options?: R2ListOptions) => {
    calls.lists += 1;
    return env.DATA.list({ ...options, prefix: prefix + (options?.prefix ?? "") });
  });
  return { bucket: { head, put, get, list } as unknown as R2Bucket, head, put };
}

async function replay(warm: boolean, clock: { mockReturnValue: (at: number) => unknown }) {
  const prefix = warm ? "warm/" : "cold/";
  const calls = { heads: 0, puts: 0, gets: 0, lists: 0 };
  let { bucket } = trackBucket(prefix, calls);
  for (let hour = 0; hour <= 24; hour += 1) {
    const fetchedAt = midnight + hour * HOUR_MS;
    clock.mockReturnValue(fetchedAt);
    if (hour === 11) ({ bucket } = trackBucket(prefix, calls));
    for (const [store, region] of [
      ["steam", "us"],
      ["steam", "gb"],
      ["epic", "us"],
    ]) {
      if (!warm) ({ bucket } = trackBucket(prefix, calls));
      const sourceRef = `raw/${store}/${region}/bucket-42/${hour}.json`;
      const productIds =
        store === "epic" && hour >= 8 && hour < 16
          ? ["620"]
          : hour % 2 === 0
            ? observation.productIds
            : ["730", "620", "620"];
      await archiveConfirmation(
        bucket,
        {
          ...observation,
          store,
          region,
          fetchedAt,
          productIds,
          sourceRef,
          notModifiedReads: hour % 2,
        },
        async () => {
          await bucket.put(sourceRef, JSON.stringify({ hour, store, region, productIds }));
        },
      );
    }
  }

  const { objects } = await env.DATA.list({ prefix: `${prefix}history/` });
  const evidence = await Promise.all(
    objects.map(async ({ key }) => {
      const object = (await env.DATA.get(key))!;
      const body = await archivedText(key);
      const { sourceRef } = JSON.parse(body) as { sourceRef: string };
      const raw = await (await env.DATA.get(prefix + sourceRef))!.text();
      return { key: key.slice(prefix.length), body, raw, httpMetadata: object.httpMetadata };
    }),
  );
  return { calls, evidence };
}

it("reduces confirmation HEADs across a UTC day with identical archive and source bytes", async () => {
  const clock = vi.spyOn(Date, "now");
  try {
    const baseline = await replay(false, clock);
    const candidate = await replay(true, clock);
    expect(baseline.calls).toEqual({ heads: 75, puts: 14, gets: 0, lists: 0 });
    expect(candidate.calls).toEqual({ heads: 24, puts: 14, gets: 0, lists: 0 });
    expect(candidate.evidence).toHaveLength(7);
    expect(candidate.evidence).toEqual(baseline.evidence);
    const first = candidate.evidence.find(({ key }) =>
      key.startsWith("history/steam/2026/12/17/confirmations/us/"),
    );
    expect(JSON.parse(first!.body)).toEqual({
      ...observation,
      sourceRef: "raw/steam/us/bucket-42/0.json",
    });
  } finally {
    clock.mockRestore();
  }
});

it("retries failed probes, source writes and confirmation writes before reusing proof", async () => {
  const { bucket, head, put } = trackBucket("retry/");
  const ensureSource = vi.fn(async () => {
    await env.DATA.put(`retry/${observation.sourceRef}`, "source");
  });
  const archive = () => archiveConfirmation(bucket, observation, ensureSource);

  head.mockRejectedValueOnce(new Error("head unavailable"));
  await expect(archive()).rejects.toThrow("head unavailable");
  expect(ensureSource).not.toHaveBeenCalled();

  ensureSource.mockRejectedValueOnce(new Error("source unavailable"));
  await expect(archive()).rejects.toThrow("source unavailable");
  expect(put).not.toHaveBeenCalled();

  put.mockRejectedValueOnce(new Error("put unavailable"));
  await expect(archive()).rejects.toThrow("put unavailable");
  await archive();
  await archive();
  expect(head).toHaveBeenCalledTimes(4);
  expect(put).toHaveBeenCalledTimes(2);
  expect(ensureSource).toHaveBeenCalledTimes(3);
});

it("keeps the first concurrent writer's evidence and reuses the conditional loser’s proof", async () => {
  const first = trackBucket("race/");
  const second = trackBucket("race/");
  const checked = Promise.withResolvers<void>();
  const putAllowed = Promise.withResolvers<void>();
  const later = { ...observation, fetchedAt: midnight + HOUR_MS, sourceRef: "raw/later.json" };
  const lose = archiveConfirmation(second.bucket, later, async () => {
    checked.resolve();
    await putAllowed.promise;
    await second.bucket.put(later.sourceRef, "later source");
  });
  await checked.promise;
  try {
    await archiveConfirmation(first.bucket, observation, async () => {
      await first.bucket.put(observation.sourceRef, "first source");
    });
  } finally {
    putAllowed.resolve();
    await lose;
  }

  const [key] = first.head.mock.calls[0];
  expect(await second.put.mock.results[1].value).toBeNull();
  await archiveConfirmation(second.bucket, later);
  expect(second.head).toHaveBeenCalledTimes(1);
  expect(second.put).toHaveBeenCalledTimes(2);
  expect(JSON.parse(await archivedText(`race/${key}`))).toEqual(observation);
  expect(await (await second.bucket.get(observation.sourceRef))?.text()).toBe("first source");
});

it("expires proof even when hit and keeps cache entries separate by binding and PSN path", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(midnight);
  try {
    const first = trackBucket("first/");
    const second = trackBucket("second/");
    await archiveConfirmation(first.bucket, observation);
    await archiveConfirmation(second.bucket, observation);
    expect(second.put).toHaveBeenCalledTimes(1);

    const [key] = first.head.mock.calls[0];
    await env.DATA.delete(`first/${key}`);
    clock.mockReturnValue(midnight + 3 * HOUR_MS);
    await archiveConfirmation(first.bucket, observation);
    expect(first.head).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(midnight + 4 * HOUR_MS);
    await archiveConfirmation(first.bucket, observation);
    expect(first.head).toHaveBeenCalledTimes(2);
    expect(first.put).toHaveBeenCalledTimes(2);

    const psn = trackBucket("psn/");
    const detail = { ...observation, store: "psn" };
    await archiveConfirmation(psn.bucket, detail, undefined, true);
    await archiveConfirmation(psn.bucket, detail, undefined, true);
    expect(psn.head).not.toHaveBeenCalled();
    expect(psn.put).toHaveBeenCalledTimes(2);
    await archiveConfirmation(psn.bucket, detail);
    await archiveConfirmation(psn.bucket, detail);
    expect(psn.head).toHaveBeenCalledTimes(2);
    expect(psn.put).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

it("evicts the oldest proof when a binding reaches the entry limit", async () => {
  const head = vi.fn(async () => ({}) as R2Object);
  const bucket = { head } as unknown as R2Bucket;
  const first = { ...observation, checkKey: "0" };
  for (let index = 0; index <= 4_096; index += 1) {
    await archiveConfirmation(bucket, { ...observation, checkKey: String(index) });
  }
  await archiveConfirmation(bucket, { ...observation, checkKey: "4096" });
  expect(head).toHaveBeenCalledTimes(4_097);
  await archiveConfirmation(bucket, first);
  expect(head).toHaveBeenCalledTimes(4_098);
});
