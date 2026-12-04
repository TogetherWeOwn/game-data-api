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
import { createServer } from "node:net";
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

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const parseTrace = (text) => Object.fromEntries(text.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));

async function checkWorker() {
  if (!process.env.CLOUDFLARE_API_TOKEN || !process.env.CLOUDFLARE_ACCOUNT_ID) {
    report("worker", requireWorker ? "FAIL" : "skip", "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are not set");
    return;
  }
  const port = await freePort();
  const config = fileURLToPath(new URL("./pqc-probe/wrangler.jsonc", import.meta.url));
  const wrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
  if (!existsSync(wrangler)) {
    report("worker", "FAIL", "wrangler is not installed: run npm ci");
    return;
  }
  const dev = spawn(process.execPath, [wrangler, "dev", "--remote", "--config", config, "--ip", "127.0.0.1", "--port", String(port), "--show-interactive-dev-session=false"], {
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
    stdio: ["ignore", "ignore", "inherit"],
  });
  try {
    const deadline = Date.now() + 120_000;
    let text;
    while (!text && Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(15_000) });
        if (res.ok) text = await res.text();
      } catch {
        // dev session not up yet
      }
      if (!text) await new Promise((r) => setTimeout(r, 2_000));
    }
    if (!text) {
      report("worker", "FAIL", "remote dev session never answered within 120 s");
      return;
    }
    const trace = parseTrace(text);
    if (trace.h !== "pq.cloudflareresearch.com") {
      report("worker", "FAIL", `probe answered without a trace: ${text.slice(0, 120).replaceAll("\n", " ")}`);
      return;
    }
    const kex = trace.kex ?? "(none)";
    report("worker", /MLKEM/i.test(kex) ? "ok" : "FAIL", `Worker fetch() to pq.cloudflareresearch.com: kex=${kex} tls=${trace.tls ?? "?"} colo=${trace.colo ?? "?"}`);
  } finally {
    try {
      process.kill(-dev.pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
}

function checkGuard() {
  const guard = GUARD;
  if (!existsSync(guard)) {
    report("guard", requireGuard ? "FAIL" : "skip", `${guard} not found (runs on the ops server)`);
    return;
  }
  const run = spawnSync("python3", ["-I", guard, "--product", "game-data-api"], { encoding: "utf8", env: baseEnv });
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim().replaceAll("\n", " | ");
  report("guard", run.status === 0 ? "ok" : "FAIL", `t3-pqc-tls-guard exit ${run.status}: ${out}`);
}

for (const host of hosts) await checkEdge(host);
await checkWorker();
checkGuard();
process.exit(failed ? 1 : 0);
