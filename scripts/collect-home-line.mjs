#!/usr/bin/env node
// Home-line collector (pipeline §0, §3). It reads a store the Worker cannot reach through the
// owner's home line with page-read (Camoufox, caller game-data-api:PRICE-<STORE>) and relays the
// store's raw answers to the Worker's signed ingest. The Worker issues every job as a single-use
// ticket and does all parsing and writes; this script never builds a price.
//
//   GDA_INGEST_URL=https://<worker host> GDA_INGEST_KEY=<INGEST_KEY_EPIC> node scripts/collect-home-line.mjs epic
//   GDA_INGEST_URL=https://<worker host> GDA_INGEST_KEY=<INGEST_KEY_BATTLENET> node scripts/collect-home-line.mjs battlenet
//
// Optional: PAGE_READ (path), COLLECTOR_CONCURRENCY (1-8, default 4; page-read caps 8 per store).
// Run hourly from cron; each run takes only the work the Worker hands out for that hour.
import { execFile } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { allowedHost as hostIn, humbleSearchLoading, isSearchUrl, pageReadMoved, readSpaced, storeAnswer } from "./collector-lib.mjs";

/** Battle.net's regional shops: plain browser GETs of public pages, never signed in. */
const BNET_SHOP_HOSTS = ["us.shop.battle.net", "eu.shop.battle.net", "kr.shop.battle.net", "tw.shop.battle.net"];

/** Hosts each store's reads may go to. Anything else from the Worker is refused. */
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
/** page-read caller per store (the job names on the owner's queue). */
const CALLER_JOB = {
  epic: "PRICE-EPIC", eshop: "PRICE-ESHOP", battlenet: "PRICE-BNET", gmg: "PRICE-GMG", humble: "PRICE-HUMBLE", allyouplay: "PRICE-ALLYOUPLAY",
  dreamgame: "PRICE-DREAMGAME", newegg: "PRICE-NEWEGG", macgamestore: "PRICE-MACGAMESTORE",
  wingamestore: "PRICE-WINGAMESTORE", gamersgate: "PRICE-GAMERSGATE", gamebillet: "PRICE-GAMEBILLET",
  gamesporium: "PRICE-GAMESPORIUM", fireflower: "PRICE-FIREFLOWER", playsum: "PRICE-PLAYSUM",
  rockstar: "PRICE-ROCKSTAR", zapagames: "PRICE-ZAPAGAMES",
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
if (!Object.hasOwn(READ_HOSTS, store ?? "")) fail(`usage: collect-home-line.mjs <${Object.keys(READ_HOSTS).join("|")}>`);
if (!key) fail("GDA_INGEST_KEY is required");
if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) fail("COLLECTOR_CONCURRENCY must be 1-8");
let ingestUrl;
try {
  ingestUrl = new URL(`/v1/ingest/${store}`, base);
} catch {
  fail("GDA_INGEST_URL is not a URL");
}
const local = ["127.0.0.1", "localhost"].includes(ingestUrl.hostname);
if (ingestUrl.protocol !== "https:" && !(local && ingestUrl.protocol === "http:")) fail("GDA_INGEST_URL must be https");
const caller = `game-data-api:${CALLER_JOB[store]}`;

// One run per store at a time: overlapping cron runs would read the same pages twice.
const lockDir = `${tmpdir()}/gda-collector-${store}.lock`;
try {
  mkdirSync(lockDir);
} catch {
  const age = Date.now() - statSync(lockDir).mtimeMs;
  if (age < 3 * 3_600_000) fail(`another ${store} collector run is in progress`);
  // A lock older than any run is left by a crash: take it over.
}
process.on("exit", () => rmSync(lockDir, { recursive: true, force: true }));

/**
 * Ingest's per-IP limit (src/ingest.ts) answers 429. Every post of the run waits out one shared,
 * jittered cool-down before it posts again, and a run retries at most RATE_LIMIT_MAX_RETRIES
 * times in all, so a limited collector slows down instead of adding load.
 */
const RATE_LIMIT_WAITS_MS = [2_000, 5_000, 10_000, 20_000];
const RATE_LIMIT_MAX_RETRIES = 12;
let rateLimitRetries = 0;
let cooldownUntil = 0;
let lastTimestamp = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitCooldown() {
  while (Date.now() < cooldownUntil) await sleep(cooldownUntil - Date.now());
}

/**
 * Posts once more on a network error (a lost reply is recovered by ticket), and again after a
 * rate limit (429), each time freshly signed. Other HTTP answers are final.
 */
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
      if (error?.status !== 429 || attempt >= RATE_LIMIT_WAITS_MS.length || rateLimitRetries >= RATE_LIMIT_MAX_RETRIES) throw error;
      rateLimitRetries += 1;
      const wait = RATE_LIMIT_WAITS_MS[attempt] * (1 + Math.random() / 2);
      cooldownUntil = Math.max(cooldownUntil, Date.now() + wait);
    }
  }
}

async function postOnce(body) {
  const text = JSON.stringify(body);
  // Strictly increasing, so no two posts of a run share a timestamp and signature.
  const timestamp = (lastTimestamp = Math.max(Date.now(), lastTimestamp + 1));
  const signature = createHmac("sha256", key).update(`${timestamp}.${store}.${text}`).digest("hex");
  const response = await fetch(ingestUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "x-gda-timestamp": String(timestamp), "x-gda-signature": signature },
    body: text,
    redirect: "error",
    signal: AbortSignal.timeout(INGEST_TIMEOUT_MS),
  });
  const answer = await response.text();
  if (response.status === 429) throw Object.assign(new Error("ingest_429_rate_limited"), { status: 429 });
  let reply;
  try {
    reply = JSON.parse(answer);
  } catch {
    // A cut-off reply is a lost reply: re-posted, and the Worker answers again from the ticket.
    throw new Error("reply_truncated");
  }
  if (!response.ok) {
    throw Object.assign(new Error(`ingest_${response.status}_${reply?.error?.code ?? "error"}`), { status: response.status, code: reply?.error?.code });
  }
  return reply;
}

/** Only https reads to this store's hosts; returns the host or null. */
const allowedHost = (url) => hostIn(url, READ_HOSTS[store]);

/**
 * One live read of a plan entry. Returns the store's answer as { status, body }, or null when no
 * store answer exists (page-read or the home line failed, or the entry cannot be read faithfully),
 * which is never relayed as if the store had said it.
 */
function read(entry) {
  const host = allowedHost(entry?.url);
  if (host === null || entry.init) return Promise.resolve(null);
  const tier = HOME_LINE_HOSTS[store].includes(host) ? "home" : "plain";
  if (tier === "home") {
    const day = new Date().toISOString().slice(0, 10);
    homeReadsByDay[day] = (homeReadsByDay[day] ?? 0) + 1;
  }
  return new Promise((resolve) => {
    execFile(
      pageRead,
      ["--tier", tier, "--fresh", "-f", "html", "--caller", caller, "--", entry.url],
      // page-read needs only its own config; the collector's signing key stays out of its environment.
      { maxBuffer: 32 * 1024 * 1024, timeout: 120_000, env: { PATH: process.env.PATH, HOME: process.env.HOME } },
      (error, stdout, stderr) => {
        // Checked against the store's hosts after every redirect: an off-site read is a block.
        let { answer, problem } = storeAnswer(Boolean(error), stdout, stderr, READ_HOSTS[store]);
        if (answer !== null && answer.status === 200 && SAME_PAGE_PRODUCTS.has(store) && String(entry.key).includes(":product:") && pageReadMoved(stderr, entry.url)) {
          answer = { status: 404, body: "" };
          problem = "product_moved";
        }
        // A Humble search page captured before its results rendered is no store answer either.
        if (answer !== null && answer.status === 200 && store === "humble" && isSearchUrl(entry.url) && humbleSearchLoading(answer.body)) {
          answer = null;
          problem = "unrendered_page";
        }
        if (problem !== null) {
          // A fixed code only, never a store body or page-read's verdict text (it can carry
          // upstream diagnostics) or the off-site URL.
          const code = problem === "no_answer" ? (error?.code ?? (error ? "page_read_failed" : "no_answer")) : problem;
          console.error(JSON.stringify({ event: "collector_read_failed", key: String(entry.key).slice(0, 120), code }));
        }
        resolve(answer !== null && store === "eshop" ? { ...answer, observedAt: Date.now() } : answer);
      },
    );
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

const summary = { store, reads: 0, pages: 0, changes: 0, blocked: null, canary: null, failures: 0, skipped: 0 };
let due;
try {
  due = await post({ type: "due" });
} catch (error) {
  // A deliberately closed ingest gate (403 ingest_disabled) is a clean skip, not a failure or a retry.
  if (error?.status === 403 && error?.code === "ingest_disabled") {
    console.log(JSON.stringify({ event: "collector_skipped", at: new Date().toISOString(), store, reason: "ingest_disabled" }));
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
          summary.canary = { passed: false, failures: ["no store answer for a canary read"] };
          summary.failures += 1;
          break;
        }
        responses[reply.need.key] = answer;
        continue;
      }
      summary.canary = { passed: reply.passed, failures: reply.failures?.slice(0, 5), enabledAt: reply.enabledAt };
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
      // Another worker may still add follow-up pages.
      if (inFlight === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
      continue;
    }
    inFlight += 1;
    try {
      // The Worker reads `direct` pages itself (an official feed): relay only the ticket.
      if (page.direct === true) {
        const outcome = await post({ type: "page", ticket: page.ticket });
        summary.pages += 1;
        summary.changes += outcome.changes ?? 0;
        if (outcome.result === "failed") summary.failures += 1;
        // The Worker could not use the answer (an error page, a 404): the read is lost, and the run says so.
      if (outcome.result === "broken") summary.failures += 1;
      if (outcome.result === "blocked" || outcome.result === "skipped_backoff") summary.blocked = page.entry.key;
        for (const next of outcome.next ?? []) {
          if (seen.size >= MAX_PAGES_PER_RUN || seen.has(next.ticket)) continue;
          seen.add(next.ticket);
          // Index pages first: their product pages wait behind them (FIFO), so every slice is read early.
          if (next.direct === true) queue.unshift(next);
          else queue.push(next);
        }
        continue;
      }
      const answer = await readWithRetries(page.entry, PAGE_RETRY_WAITS_MS);
      if (answer === null) {
        // No store answer (page-read or the home line is down): the run reports failure.
        summary.skipped += 1;
        summary.failures += 1;
        continue;
      }
      const outcome = await post({ type: "page", ticket: page.ticket, ...answer });
      summary.pages += 1;
      summary.changes += outcome.changes ?? 0;
      if (outcome.result === "failed") {
        // Transient (the Worker freed the ticket): read the page once more, then give up.
        if ((page.attempts ?? 0) < 1) queue.push({ ...page, attempts: (page.attempts ?? 0) + 1 });
        else summary.failures += 1;
      }
      // The Worker could not use the answer (an error page, a 404): the read is lost, and the run says so.
      if (outcome.result === "broken") summary.failures += 1;
      if (outcome.result === "blocked" || outcome.result === "skipped_backoff") summary.blocked = page.entry.key;
      for (const next of outcome.next ?? []) {
        if (seen.size >= MAX_PAGES_PER_RUN || seen.has(next.ticket)) continue;
        seen.add(next.ticket);
        queue.push(next);
      }
    } catch (error) {
      summary.failures += 1;
      console.error(JSON.stringify({ event: "collector_page_failed", key: String(page.entry?.key).slice(0, 120), error: String(error?.message ?? error).slice(0, 120) }));
    } finally {
      inFlight -= 1;
    }
  }
}
try {
  await collectCanary();
  const results = await Promise.allSettled(Array.from({ length: store === "eshop" ? 1 : concurrency }, worker));
  const failure = results.find((result) => result.status === "rejected");
  if (failure !== undefined) throw failure.reason;
} finally {
  console.log(JSON.stringify({ event: "collector_run", at: new Date().toISOString(), ...summary, homeReadsByDay }));
  if (Object.keys(homeReadsByDay).length > 0) {
    try {
      await post({ type: "usage", runId, days: homeReadsByDay });
    } catch (error) {
      console.error(JSON.stringify({ event: "collector_usage_failed", store, status: error?.status ?? null }));
      summary.failures += 1;
    }
  }
}
process.exitCode = summary.failures > 0 || summary.blocked !== null ? 1 : 0;
