#!/usr/bin/env node
// Stand-in for page-read in scripts/replay-home-line-ledger.mjs. It answers a collector read from
// page-read's own response cache (the latest recorded read of that URL), never the network, and
// prints the same stdout and `[page-read]` summary line that scripts/collector-lib.mjs parses.
//
//   page-read-replay.mjs --cache <page-reader.sqlite> --log <reads.jsonl> [--delay-ms <n>] [page-read args] -- <url>
//
// --delay-ms paces each answer. Real home-line reads take 5-20 s, so a collector relays far below
// the ingest's per-IP limit; answers with no delay would trip that limit and inflate re-reads.
import { appendFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const cache = option("--cache");
const log = option("--log");
const delayMs = Number(option("--delay-ms") ?? 0);
const url = args.at(-1);
if (!cache || !log || !url) {
  console.error("usage: page-read-replay.mjs --cache <sqlite> --log <jsonl> ... -- <url>");
  process.exit(2);
}

const db = new DatabaseSync(cache, { readOnly: true });
const row = db.prepare("SELECT status, html, final_url FROM cache WHERE url = ? ORDER BY fetched_at DESC LIMIT 1").get(url);
db.close();
if (delayMs > 0) await new Promise((done) => setTimeout(done, delayMs));
appendFileSync(log, `${JSON.stringify({ url, hit: row !== undefined, status: row?.status ?? null })}\n`);
if (row === undefined) {
  console.error("[page-read] final=- :: home: error: not in the replay cache");
  process.exit(1);
}
const status = Number(row.status) || 200;
const final = row.final_url || url;
if (status >= 400) {
  console.error(`[page-read] final=${final} :: home: HTTP ${status}`);
  process.exit(1);
}
process.stdout.write(row.html ?? "");
console.error(`[page-read] status=${status} final=${final}`);
