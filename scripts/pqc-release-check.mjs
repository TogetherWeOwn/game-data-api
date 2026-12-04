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
const DEFAULT_GUARD = "/home/ubuntu/t3-handoff/bin/t3-pqc-tls-guard";

const args = process.argv.slice(2);
const requireWorker = args.includes("--require-worker");
const requireGuard = args.includes("--require-guard");
const urls = args.filter((a) => !a.startsWith("--"));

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

async function checkEdge(url) {
  const host = new URL(url).hostname;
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
  const dev = spawn("npx", ["wrangler", "dev", "--remote", "--config", config, "--ip", "127.0.0.1", "--port", String(port), "--show-interactive-dev-session=false"], {
    detached: true,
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
  const guard = process.env.T3_PQC_GUARD ?? DEFAULT_GUARD;
  if (!existsSync(guard)) {
    report("guard", requireGuard ? "FAIL" : "skip", `${guard} not found (runs on the ops server)`);
    return;
  }
  const run = spawnSync("python3", ["-I", guard, "--product", "game-data-api"], { encoding: "utf8" });
  const out = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim().replaceAll("\n", " | ");
  report("guard", run.status === 0 ? "ok" : "FAIL", `t3-pqc-tls-guard exit ${run.status}: ${out}`);
}

for (const url of urls) await checkEdge(url);
await checkWorker();
checkGuard();
process.exit(failed ? 1 : 0);
