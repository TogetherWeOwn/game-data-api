#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { countCanaryFailures } from "../src/prices/log-reasons.ts";
import {
  allowedHost as hostIn,
  humbleSearchLoading,
  isSearchUrl,
  pageReadMoved,
  readSpaced,
  storeAnswer,
} from "./collector-lib.mjs";
import { signedHeaders } from "./ingest-signature.mjs";
import { hostProblem } from "./public-host.mjs";

const BNET_SHOP_HOSTS = [
  "us.shop.battle.net",
  "eu.shop.battle.net",
  "kr.shop.battle.net",
  "tw.shop.battle.net",
];

const READ_HOSTS = {
  // Its Spree JSON answers the official API on the plain tier.
  fireflower: ["fireflowergames.com"],
  epic: ["store.epicgames.com", "store-site-backend-static-ipv4.ak.epicgames.com"],
  eshop: ["api.ec.nintendo.com"],
  battlenet: BNET_SHOP_HOSTS,
  gmg: ["www.greenmangaming.com"],
  humble: ["www.humblebundle.com"],
  allyouplay: ["allyouplay.com"],
  dreamgame: ["www.dreamgame.com"],
  newegg: ["www.newegg.com"],
  macgamestore: ["www.macgamestore.com"],
  wingamestore: ["www.wingamestore.com"],
  gamersgate: ["www.gamersgate.com"],
  gamebillet: ["www.gamebillet.com"],
  gamesporium: ["gamesporium.com"],
  playsum: ["store.playsum.live"],
  rockstar: ["store.rockstargames.com"],
  zapagames: ["zapagames.com"],
};
/**
 * Stores whose product page identifies the product only by the URL read: a product page that
 * redirected elsewhere is relayed as missing (404), never as the asked-for product's page.
 */
const SAME_PAGE_PRODUCTS = new Set(["gamebillet"]);

const HOME_LINE_HOSTS = {
  fireflower: [],
  epic: ["store.epicgames.com"],
  eshop: READ_HOSTS.eshop,
  battlenet: BNET_SHOP_HOSTS,
  gmg: ["www.greenmangaming.com"],
  humble: ["www.humblebundle.com"],
  allyouplay: ["allyouplay.com"],
  dreamgame: ["www.dreamgame.com"],
  newegg: ["www.newegg.com"],
  macgamestore: ["www.macgamestore.com"],
  wingamestore: ["www.wingamestore.com"],
  gamersgate: ["www.gamersgate.com"],
  gamebillet: ["www.gamebillet.com"],
  gamesporium: ["gamesporium.com"],
  playsum: ["store.playsum.live"],
  rockstar: ["store.rockstargames.com"],
  zapagames: ["zapagames.com"],
};
const CALLER_JOB = {
  epic: "PRICE-EPIC",
  eshop: "PRICE-ESHOP",
  battlenet: "PRICE-BNET",
  gmg: "PRICE-GMG",
  humble: "PRICE-HUMBLE",
  allyouplay: "PRICE-ALLYOUPLAY",
  dreamgame: "PRICE-DREAMGAME",
  newegg: "PRICE-NEWEGG",
  macgamestore: "PRICE-MACGAMESTORE",
  wingamestore: "PRICE-WINGAMESTORE",
  gamersgate: "PRICE-GAMERSGATE",
  gamebillet: "PRICE-GAMEBILLET",
  gamesporium: "PRICE-GAMESPORIUM",
  fireflower: "PRICE-FIREFLOWER",
  playsum: "PRICE-PLAYSUM",
  rockstar: "PRICE-ROCKSTAR",
  zapagames: "PRICE-ZAPAGAMES",
};
const MAX_PAGES_PER_RUN = 20_000;
const INGEST_TIMEOUT_MS = 60_000;
const homeReadsByDay = {};
const runId = randomUUID();

function fail(message) {
  console.error(message);
  process.exit(2);
}

const store = process.argv[2];
const base = process.env.GDA_INGEST_URL ?? "";
const key = process.env.GDA_INGEST_KEY ?? "";
const pageRead = process.env.PAGE_READ ?? "/home/ubuntu/t3-handoff/bin/page-read";
const concurrency = Number(process.env.COLLECTOR_CONCURRENCY ?? 4);
if (!Object.hasOwn(READ_HOSTS, store ?? ""))
  fail(`usage: collect-home-line.mjs <${Object.keys(READ_HOSTS).join("|")}>`);
if (!key) fail("GDA_INGEST_KEY is required");
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8)
  fail("COLLECTOR_CONCURRENCY must be 1-8");
let ingestUrl;
try {
  ingestUrl = new URL(`/v1/ingest/${store}`, base);
} catch {
  fail("GDA_INGEST_URL is not a URL");
}
const local = ["127.0.0.1", "localhost"].includes(ingestUrl.hostname);
if (ingestUrl.protocol !== "https:" && !(local && ingestUrl.protocol === "http:"))
  fail("GDA_INGEST_URL must be https");
const caller = `game-data-api:${CALLER_JOB[store]}`;

// Keep the lock in the collector account's home even when a runner changes its XDG directories.
const lockDir = join(homedir(), ".local", "state", "game-data-api");
mkdirSync(lockDir, { recursive: true, mode: 0o700 });
const lockFd = openSync(join(lockDir, `gda-collector-${store}.lock`), "a", 0o600);
// flock and this process share one open file description. The lock lasts until the collector exits.
const lock = spawnSync("flock", ["-n", "-E", "73", "3"], {
  stdio: ["ignore", "ignore", "pipe", lockFd],
  encoding: "utf8",
});
if (lock.status !== 0) {
  closeSync(lockFd);
  if (lock.status === 73) fail(`another ${store} collector run is in progress`);
  fail(
    `could not lock the ${store} collector: ${lock.error?.message ?? (lock.stderr || lock.signal)}`,
  );
}

const RATE_LIMIT_WAITS_MS = [2_000, 5_000, 10_000, 20_000];
const RATE_LIMIT_MAX_RETRIES = 12;
let rateLimitRetries = 0;
let cooldownUntil = 0;
let lastTimestamp = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitCooldown() {
  while (Date.now() < cooldownUntil) await sleep(cooldownUntil - Date.now());
}

async function post(body) {
  for (let attempt = 0; ; attempt += 1) {
    await waitCooldown();
    try {
      try {
        return await postOnce(body);
      } catch (error) {
        if (error?.status !== undefined) throw error;
        return await postOnce(body);
      }
    } catch (error) {
      if (
        error?.status !== 429 ||
        attempt >= RATE_LIMIT_WAITS_MS.length ||
        rateLimitRetries >= RATE_LIMIT_MAX_RETRIES
      )
        throw error;
      rateLimitRetries += 1;
      const wait = RATE_LIMIT_WAITS_MS[attempt] * (1 + Math.random() / 2);
      cooldownUntil = Math.max(cooldownUntil, Date.now() + wait);
    }
  }
}

async function postOnce(body) {
  const text = JSON.stringify(body);
  const timestamp = (lastTimestamp = Math.max(Date.now(), lastTimestamp + 1));
  const response = await fetch(ingestUrl, {
    method: "POST",
    headers: signedHeaders(key, ingestUrl, store, timestamp, text),
    body: text,
    redirect: "error",
    signal: AbortSignal.timeout(INGEST_TIMEOUT_MS),
  });
  const answer = await response.text();
  if (response.status === 429)
    throw Object.assign(new Error("ingest_429_rate_limited"), { status: 429 });
  let reply;
  try {
    reply = JSON.parse(answer);
  } catch {
    throw new Error("reply_truncated");
  }
  if (!response.ok) {
    throw Object.assign(new Error(`ingest_${response.status}_${reply?.error?.code ?? "error"}`), {
      status: response.status,
      code: reply?.error?.code,
    });
  }
  return reply;
}

const allowedHost = (url) => hostIn(url, READ_HOSTS[store]);

function logReadFailure(entry, code) {
  console.error(
    JSON.stringify({
      event: "collector_read_failed",
      key: String(entry.key).slice(0, 120),
      code,
    }),
  );
}

const relayed = (answer) =>
  answer !== null && store === "eshop" ? { ...answer, observedAt: Date.now() } : answer;

async function read(entry) {
  const host = allowedHost(entry?.url);
  if (host === null || entry.init) return null;
  const refusal = await hostProblem(host);
  if (refusal !== null) {
    logReadFailure(entry, refusal);
    // Like a redirect off the store's hosts, a private address stops the store. A name that does
    // not resolve is not the store's answer, so the read is tried again.
    return relayed(refusal === "private_address" ? { status: 403, body: "" } : null);
  }
  const tier = HOME_LINE_HOSTS[store].includes(host) ? "home" : "plain";
  if (tier === "home") {
    const day = new Date().toISOString().slice(0, 10);
    homeReadsByDay[day] = (homeReadsByDay[day] ?? 0) + 1;
  }
  return new Promise((resolve) => {
    const child = spawn(
      pageRead,
      ["--tier", tier, "--fresh", "-f", "html", "--caller", caller, "--", entry.url],
      {
        // An in-flight reader must keep the collector lock if the collector is killed.
        stdio: ["ignore", "pipe", "pipe", lockFd],
        timeout: 120_000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
      },
    );
    let readError;
    function capture(stream) {
      const chunks = [];
      let bytes = 0;
      stream.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 32 * 1024 * 1024) {
          readError = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
          child.kill();
        } else chunks.push(chunk);
      });
      return chunks;
    }
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    child.once("error", (error) => {
      readError = error.code ?? "page_read_failed";
    });
    child.once("close", (status, signal) => {
      const error =
        readError ?? (status === 0 && signal === null ? null : (status ?? "page_read_failed"));
      const details = Buffer.concat(stderr).toString();
      let { answer, problem } = storeAnswer(
        error !== null,
        Buffer.concat(stdout).toString(),
        details,
        READ_HOSTS[store],
      );
      if (
        answer !== null &&
        answer.status === 200 &&
        SAME_PAGE_PRODUCTS.has(store) &&
        String(entry.key).includes(":product:") &&
        pageReadMoved(details, entry.url)
      ) {
        answer = { status: 404, body: "" };
        problem = "product_moved";
      }
      if (
        answer !== null &&
        answer.status === 200 &&
        store === "humble" &&
        isSearchUrl(entry.url) &&
        humbleSearchLoading(answer.body)
      ) {
        answer = null;
        problem = "unrendered_page";
      }
      if (problem !== null)
        logReadFailure(entry, problem === "no_answer" ? (error ?? problem) : problem);
      resolve(relayed(answer));
    });
  });
}

/**
 * Pauses before each further try of a read that had no store answer. DreamGame cut a page off
 * after its <head> in about one read of ten (29 of ~300, 2026-12-04/05) and did it to the same
 * page twice within 15 s on 2026-12-05 16:37; the store's origin recovers within a minute or two,
 * so an immediate second try is not enough for the canary, which gates a store's sweeps.
 */
const CANARY_RETRY_WAITS_MS = [20_000, 60_000, 120_000];
const PAGE_RETRY_WAITS_MS = [10_000, 45_000];

const readWithRetries = (entry, waitsMs) =>
  readSpaced(
    () => {
      summary.reads += 1;
      return read(entry);
    },
    !entry?.init && allowedHost(entry?.url) !== null,
    waitsMs,
    sleep,
  );

const summary = {
  store,
  reads: 0,
  pages: 0,
  changes: 0,
  blocked: null,
  canary: null,
  failures: 0,
  skipped: 0,
};
let due;
try {
  due = await post({ type: "due" });
} catch (error) {
  if (error?.status === 403 && error?.code === "ingest_disabled") {
    console.log(
      JSON.stringify({
        event: "collector_skipped",
        at: new Date().toISOString(),
        store,
        reason: "ingest_disabled",
      }),
    );
    process.exit(0);
  }
  throw error;
}

async function collectCanary() {
  if (due.canary?.ticket) {
    const responses = {};
    for (let round = 0; round < 16; round += 1) {
      const reply = await post({ type: "canary", ticket: due.canary.ticket, responses });
      if (reply.need) {
        const answer = await readWithRetries(reply.need, CANARY_RETRY_WAITS_MS);
        if (answer === null) {
          summary.canary = { passed: false, failures: { no_store_answer: 1 } };
          summary.failures += 1;
          break;
        }
        responses[reply.need.key] = answer;
        continue;
      }
      summary.canary = {
        passed: reply.passed,
        failures: countCanaryFailures(reply.failures ?? []),
        enabledAt: reply.enabledAt,
      };
      if (!reply.passed) summary.failures += 1;
      break;
    }
  }
}

const queue = [...(due.pages ?? [])];
const seen = new Set(queue.map((page) => page.ticket));
let inFlight = 0;
async function worker() {
  for (;;) {
    if (summary.blocked !== null) return;
    const page = queue.shift();
    if (page === undefined) {
      if (inFlight === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
      continue;
    }
    inFlight += 1;
    try {
      if (page.direct === true) {
        const outcome = await post({ type: "page", ticket: page.ticket });
        summary.pages += 1;
        summary.changes += outcome.changes ?? 0;
        if (outcome.result === "failed") summary.failures += 1;
        if (outcome.result === "broken") summary.failures += 1;
        if (outcome.result === "blocked" || outcome.result === "skipped_backoff")
          summary.blocked = page.entry.key;
        for (const next of outcome.next ?? []) {
          if (seen.size >= MAX_PAGES_PER_RUN || seen.has(next.ticket)) continue;
          seen.add(next.ticket);
          if (next.direct === true) queue.unshift(next);
          else queue.push(next);
        }
        continue;
      }
      const answer = await readWithRetries(page.entry, PAGE_RETRY_WAITS_MS);
      if (answer === null) {
        summary.skipped += 1;
        summary.failures += 1;
        continue;
      }
      const outcome = await post({ type: "page", ticket: page.ticket, ...answer });
      summary.pages += 1;
      summary.changes += outcome.changes ?? 0;
      if (outcome.result === "failed") {
        if ((page.attempts ?? 0) < 1) queue.push({ ...page, attempts: (page.attempts ?? 0) + 1 });
        else summary.failures += 1;
      }
      if (outcome.result === "broken") summary.failures += 1;
      if (outcome.result === "blocked" || outcome.result === "skipped_backoff")
        summary.blocked = page.entry.key;
      for (const next of outcome.next ?? []) {
        if (seen.size >= MAX_PAGES_PER_RUN || seen.has(next.ticket)) continue;
        seen.add(next.ticket);
        queue.push(next);
      }
    } catch (error) {
      summary.failures += 1;
      console.error(
        JSON.stringify({
          event: "collector_page_failed",
          key: String(page.entry?.key).slice(0, 120),
          error: String(error?.message ?? error).slice(0, 120),
        }),
      );
    } finally {
      inFlight -= 1;
    }
  }
}
try {
  await collectCanary();
  const results = await Promise.allSettled(
    Array.from({ length: store === "eshop" ? 1 : concurrency }, worker),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure !== undefined) throw failure.reason;
} finally {
  console.log(
    JSON.stringify({
      event: "collector_run",
      at: new Date().toISOString(),
      ...summary,
      homeReadsByDay,
    }),
  );
  if (Object.keys(homeReadsByDay).length > 0) {
    try {
      await post({ type: "usage", runId, days: homeReadsByDay });
    } catch (error) {
      console.error(
        JSON.stringify({ event: "collector_usage_failed", store, status: error?.status ?? null }),
      );
      summary.failures += 1;
    }
  }
}
process.exitCode = summary.failures > 0 || summary.blocked !== null ? 1 : 0;
