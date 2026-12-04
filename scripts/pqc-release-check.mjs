#!/usr/bin/env node
// Post-quantum key exchange release check (PQC-VERIFY, see AGENTS.md and
// t3-handoff/PQC-INVENTORY.md). We run no TLS stack of our own, so this checks:
//   edge    each URL given negotiates hybrid X25519MLKEM768 and still accepts classic X25519
//   worker  a Worker fetch() reports a post-quantum kex (needs CLOUDFLARE_API_TOKEN and
//           CLOUDFLARE_ACCOUNT_ID; runs scripts/pqc-probe as a `wrangler dev --remote` session)
//   guard   t3-pqc-tls-guard finds no Rust/Python TLS client in this product (ops server only)
//
// Usage: node scripts/pqc-release-check.mjs [--require-worker] [--require-guard] [URL...]
// A check whose prerequisites are missing is skipped unless required. Exit 1 on any failure.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const HYBRID = "X25519MLKEM768";
const GUARD = "/home/ubuntu/t3-handoff/bin/t3-pqc-tls-guard";

const FLAGS = new Set(["--require-worker", "--require-guard"]);
const args = process.argv.slice(2);
const unknown = args.filter((a) => a.startsWith("-") && !FLAGS.has(a));
if (unknown.length) {
  console.error(`Unknown option ${unknown.join(" ")}. Usage: node scripts/pqc-release-check.mjs [--require-worker] [--require-guard] [URL...]`);
  process.exit(2);
}
const requireWorker = args.includes("--require-worker");
const requireGuard = args.includes("--require-guard");
// Edge targets must be https URLs on the default port: the handshake always goes to :443.
const hosts = args
  .filter((a) => !FLAGS.has(a))
  .map((a) => {
    const url = URL.parse(a);
    if (url?.protocol !== "https:" || url.port !== "") {
      console.error(`Edge target must be an https:// URL on port 443: ${a}`);
      process.exit(2);
    }
    return url.hostname;
  });

// Children get only what they need, so no inherited variable can redirect Wrangler's
// API calls (CLOUDFLARE_API_BASE_URL), upload the environment as bindings
// (CLOUDFLARE_INCLUDE_PROCESS_ENV) or hand the API token to the guard.
const baseEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) };

let failed = false;
const report = (check, status, detail) => {
  if (status === "FAIL") failed = true;
  console.log(`${check.padEnd(6)} ${status.padEnd(4)} ${detail}`);
};

function handshake(host, group) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host, port: 443, servername: host, ecdhCurve: group, timeout: 10_000 }, () => {
      const info = socket.getEphemeralKeyInfo();
      socket.end();
      resolve(info?.name ?? "unknown");
    });
    socket.on("timeout", () => socket.destroy(new Error("timeout")));
    socket.on("error", (err) => resolve(`error: ${err.code ?? err.message}`));
  });
}

async function checkEdge(host) {
  const hybrid = await handshake(host, HYBRID);
  const classic = await handshake(host, "X25519");
  const ok = hybrid === HYBRID && classic === "X25519";
  report("edge", ok ? "ok" : "FAIL", `${host}: hybrid-only offer -> ${hybrid}; classic-only offer -> ${classic}`);
}

const parseTrace = (text) => Object.fromEntries(text.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));

// The detached Wrangler process group, killed on every exit path (including Ctrl-C and a
// cancelled CI job) so no preview session outlives the check.
let devGroup;
const groupAlive = (pid) => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};
const signalGroup = (pid, signal) => {
  try {
    process.kill(-pid, signal);
  } catch {
    // already gone
  }
};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (devGroup) signalGroup(devGroup, "SIGKILL");
    process.exit(1);
  });
}
process.on("exit", () => {
  if (devGroup) signalGroup(devGroup, "SIGKILL");
});

async function stopGroup(pid) {
  signalGroup(pid, "SIGTERM");
  for (let waited = 0; waited < 5_000 && groupAlive(pid); waited += 250) await sleep(250);
  if (groupAlive(pid)) signalGroup(pid, "SIGKILL");
  for (let waited = 0; waited < 2_000 && groupAlive(pid); waited += 100) await sleep(100);
  devGroup = undefined;
}

async function checkWorker() {
  if (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID) {
    report("worker", requireWorker ? "FAIL" : "skip", "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are not set");
    return;
  }
  const config = fileURLToPath(new URL("./pqc-probe/wrangler.jsonc", import.meta.url));
  const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  if (!existsSync(wrangler)) {
    report("worker", "FAIL", "wrangler is not installed: run npm ci");
    return;
  }
  const deadline = Date.now() + 120_000;
  const remaining = () => Math.max(0, deadline - Date.now());
  // Port 0: Wrangler binds a free port itself and announces it, so no other listener
  // on this host can answer in its place.
  const dev = spawn(process.execPath, [wrangler, "dev", "--remote", "--config", config, "--ip", "127.0.0.1", "--port", "0", "--show-interactive-dev-session=false", "--env-file", "/dev/null"], {
    // --env-file /dev/null replaces the implicit .env/.env.local/.dev.vars loading, and the
    // probe directory as cwd keeps the caller's directory out of it.
    cwd: dirname(config),
    detached: true,
    env: {
      ...baseEnv,
      CI: "true",
      CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_INCLUDE_PROCESS_ENV: "false",
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
      WRANGLER_SEND_METRICS: "false",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (dev.pid) devGroup = dev.pid;
  const exited = new Promise((resolve) => {
    dev.once("exit", (code, signal) => resolve({ exited: `exit ${code ?? signal}` }));
    dev.once("error", (err) => resolve({ exited: `spawn error: ${err.message}` }));
  });
  const ready = new Promise((resolve) => {
    let out = "";
    dev.stdout.on("data", (chunk) => {
      if (out === null) return; // keep draining the pipe after the port is known
      out += chunk;
      // Only complete lines: a chunk can end partway through the port number.
      const lines = out.split("\n");
      out = lines.pop();
      for (const line of lines) {
        const match = line.replace(/\x1b\[[0-9;]*m/g, "").match(/Ready on http:\/\/127\.0\.0\.1:(\d+)\s*$/);
        if (match) {
          out = null;
          resolve({ port: Number(match[1]) });
          return;
        }
      }
    });
  });
  const timedOut = (ms) => sleep(ms, { timedOut: true }, { ref: false });
  try {
    const started = await Promise.race([ready, exited, timedOut(remaining())]);
    if (!started.port) {
      report("worker", "FAIL", started.exited ? `wrangler dev --remote stopped before it was ready (${started.exited})` : "wrangler dev --remote was not ready within 120 s");
      return;
    }
    let text;
    let lastError = "no answer";
    while (text === undefined && remaining() > 0) {
      try {
        const res = await fetch(`http://127.0.0.1:${started.port}/`, { signal: AbortSignal.timeout(Math.min(15_000, remaining())) });
        if (res.ok) text = await res.text();
        else lastError = `HTTP ${res.status}`;
      } catch (err) {
        lastError = err.message;
      }
      if (text === undefined) {
        const early = await Promise.race([exited, timedOut(Math.min(2_000, remaining()))]);
        if (early.exited) {
          report("worker", "FAIL", `wrangler dev --remote stopped (${early.exited}); last probe: ${lastError}`);
          return;
        }
      }
    }
    if (text === undefined) {
      report("worker", "FAIL", `probe never answered within 120 s (${lastError})`);
      return;
    }
    const trace = parseTrace(text);
    if (trace.h !== "pq.cloudflareresearch.com") {
      report("worker", "FAIL", `probe answered without a trace: ${text.slice(0, 120).replaceAll("\n", " ")}`);
      return;
    }
    const kex = trace.kex ?? "(none)";
    report("worker", kex === HYBRID ? "ok" : "FAIL", `Worker fetch() to pq.cloudflareresearch.com: kex=${kex} tls=${trace.tls ?? "?"} colo=${trace.colo ?? "?"}`);
  } finally {
    if (dev.pid) await stopGroup(dev.pid);
  }
}

function checkGuard() {
  if (!existsSync(GUARD)) {
    report("guard", requireGuard ? "FAIL" : "skip", `${GUARD} not found (runs on the ops server)`);
    return;
  }
  // System interpreter and PATH: a shadowed python3 or git on the caller's PATH could fake a pass.
  const run = spawnSync("/usr/bin/python3", ["-I", GUARD, "--json", "--product", "game-data-api"], {
    encoding: "utf8",
    env: { ...baseEnv, PATH: "/usr/bin:/bin" },
    timeout: 120_000,
  });
  let result;
  try {
    result = JSON.parse(run.stdout)["game-data-api"];
  } catch {
    // reported below
  }
  // A pass needs a real scan: status ok with no findings and no coverage gaps
  // (a missing checkout shows up as a gap, not a finding).
  const ok = run.status === 0 && result?.status === "ok" && result.findings?.length === 0 && result.gaps?.length === 0;
  const detail = result
    ? `status=${result.status} findings=${JSON.stringify(result.findings)} gaps=${JSON.stringify(result.gaps)}`
    : `${run.error?.message ?? ""} ${run.stderr ?? ""}`.trim() || "no JSON result";
  report("guard", ok ? "ok" : "FAIL", `t3-pqc-tls-guard exit ${run.status}: ${detail}`);
}

for (const host of hosts) await checkEdge(host);
await checkWorker();
checkGuard();
process.exit(failed ? 1 : 0);
