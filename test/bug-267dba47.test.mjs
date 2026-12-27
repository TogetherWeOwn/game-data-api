import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { load } from "cheerio/slim";
import { beforeAll, expect, it, vi } from "vitest";
import worker from "../src/index";
import { BASE, migrate } from "./helpers";

async function steamSection(DB = env.DB) {
  const response = await worker.fetch(
    new Request(`${BASE}/docs/coverage`),
    { ...env, DB },
    createExecutionContext(),
  );
  expect(response.status).toBe(200);
  const $ = load(await response.text());
  const steam = $("#live-stores, #awaiting-stores")
    .next("ul")
    .find("code")
    .filter((_, element) => $(element).text() === "steam");
  expect(steam).toHaveLength(1);
  return steam.closest("ul").prev("h3").text();
}

async function pendingVisit(expectedSection) {
  const read = Promise.withResolvers();
  const release = Promise.withResolvers();
  const page = steamSection({
    prepare: (sql) => env.DB.prepare(sql),
    async batch(statements) {
      const rows = await env.DB.batch(statements);
      read.resolve();
      await release.promise;
      return rows;
    },
  });
  await Promise.race([read.promise, page]);
  return async () => {
    release.resolve();
    expect(await page).toBe(expectedSection);
  };
}

async function recordPasses(launch, passes) {
  const hour = 3_600_000;
  const last = launch - (6 - passes) * hour;
  await env.DB.prepare(
    `INSERT OR REPLACE INTO store_canary
       (store, streak_started_at, last_run_at, last_pass_at, runs, passes,
        streak_runs, streak_slot, streak_hour, enabled_at)
     VALUES ('steam', ?1, ?2, ?2, ?3, ?3, ?3, ?4, ?4, ?5)`,
  )
    .bind(launch - 5 * hour, last, passes, Math.floor(last / hour), passes === 6 ? last : null)
    .run();
}

async function nextVisit(launch, olderFinishesLast) {
  const clock = vi.spyOn(Date, "now").mockReturnValue(launch - 1);
  try {
    await recordPasses(launch, 5);
    const finishOlder = await pendingVisit("Awaiting launch");
    clock.mockReturnValue(launch);
    await recordPasses(launch, 6);
    const finishNewer = await pendingVisit("Live stores");

    if (olderFinishesLast) {
      await finishNewer();
      await finishOlder();
    } else {
      await finishOlder();
      await finishNewer();
    }
    clock.mockReturnValue(launch + 1);
    return await steamSection();
  } finally {
    clock.mockRestore();
  }
}

let inOrder;
let reversed;
// Keep the response and fixture checks outside the expected failure.
beforeAll(async () => {
  await migrate();
  inOrder = await nextVisit(Date.parse("2030-01-01T00:00:00Z"), false);
  reversed = await nextVisit(Date.parse("2030-01-02T00:00:00Z"), true);
});

it("keeps Steam live for the next visitor when the two coverage reads finish in order", () => {
  expect(inOrder).toBe("Live stores");
});

it("bug 267dba47: the next visitor still sees Steam live when the older coverage read finishes last", () => {
  expect(reversed).toBe("Live stores");
});
