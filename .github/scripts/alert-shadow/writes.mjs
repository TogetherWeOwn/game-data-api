// One D1 write budget per test-site key, across processes, retries and restarts. The ledger is an append-only JSONL
// file, written ahead: a run holds every step's budget before its setup, marks a step started before it runs, and
// replaces a hold with the step's counted rows once known. A run's charge is the sum of its holds and counts, or the
// database's own observed total when that is larger, or exactly a final observed total. A repeated or late count
// replaces the earlier one, so nothing is counted twice; a missing count leaves the hold in place.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";

export function entries(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function append(path, entry) {
  const fd = openSync(path, "a");
  try {
    writeSync(fd, JSON.stringify({ ...entry, at: Date.now() }) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function runs(list) {
  const out = new Map();
  for (const e of list) {
    if (!out.has(e.run))
      out.set(e.run, {
        holds: new Map(),
        counts: new Map(),
        started: new Set(),
        observed: null,
        open: null,
        closed: null,
        last: 0,
      });
    const r = out.get(e.run);
    r.last = Math.max(r.last, e.at ?? 0);
    if (e.t === "open") r.open = e;
    if (e.t === "hold") r.holds.set(e.id, e.rows);
    if (e.t === "start") r.started.add(e.id);
    if (e.t === "count") r.counts.set(e.id, e.rows);
    if (e.t === "observed" && !r.observed?.final && (e.final || e.rows >= (r.observed?.rows ?? 0)))
      r.observed = e;
    if (e.t === "close") r.closed = e;
  }
  for (const r of out.values()) {
    const steps = [...r.holds].reduce(
      (n, [id, rows]) => n + (r.counts.has(id) ? r.counts.get(id) : rows),
      0,
    );
    r.charge = r.observed?.final ? r.observed.rows : Math.max(steps, r.observed?.rows ?? 0);
    r.unsettled = [...r.holds.keys()].filter((id) => !r.counts.has(id));
  }
  return out;
}

export const charged = (list, except) =>
  [...runs(list)].reduce((n, [run, r]) => n + (run === except ? 0 : r.charge), 0);
