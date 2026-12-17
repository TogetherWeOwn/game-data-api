// One D1 write budget per test-site key, across processes, retries and restarts. The ledger is an append-only JSONL
// file, written ahead: a run holds every step's budget before its setup, marks a step started before it runs, and
// replaces a hold with the step's counted rows once known. A repeated or late count replaces the earlier one, so
// nothing is counted twice; a missing count leaves the hold in place.
// A run's readings of D1's own total are partial (lagging) or final (settled). Its floor is what the ledger proves was
// written: its largest reading, its counted steps, and the deploy's measured migrations once the deploy succeeded or
// the proof ran past them.
// One final at or above the floor confirms the run, which is then charged exactly that final. Until then the run is
// pending and keeps the larger of its holds and its floor. Finals that disagree, or a final under the floor, put the
// run in conflict: it keeps that same larger charge, so no reading ever lowers it, and it stays uncertain.
// A run whose record was lost after its site deployed holds at least its whole cap and stays uncertain until confirmed.
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";

// Every complete record. A last line without its newline is an append the process died in: it never happened.
export function entries(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .slice(0, -1)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// The whole record or nothing: a short or failed write is cut back to the earlier length, and the append throws. A
// record an earlier process left unfinished is cut off first.
export function append(path, entry) {
  const bytes = Buffer.from(JSON.stringify({ ...entry, at: Date.now() }) + "\n");
  const fd = openSync(path, "a");
  const text = readFileSync(path, "utf8");
  const length = Buffer.byteLength(text.slice(0, text.lastIndexOf("\n") + 1));
  if (length < fstatSync(fd).size) ftruncateSync(fd, length);
  try {
    for (let done = 0; done < bytes.length;) {
      const wrote = writeSync(fd, bytes, done);
      if (wrote <= 0) throw new Error(`could not append to ${path}`);
      done += wrote;
    }
    fsyncSync(fd);
  } catch (error) {
    ftruncateSync(fd, length);
    throw error;
  } finally {
    closeSync(fd);
  }
}

// The deploy's own window, before any proof step. migrations holds the rows measured on the bundle: once the deploy
// succeeded, or a proof step started, they are the minimum it proves. pre-setup reserves what a hosted deploy writes
// beyond them (811 against 798 on two runs, not attributed to a statement): it is held, never proven, so no final is
// refused for falling short of it.
export const BEFORE_SETUP = ["migrations", "pre-setup"];

export function runs(list) {
  const out = new Map();
  for (const e of list) {
    if (!out.has(e.run))
      out.set(e.run, {
        holds: new Map(),
        counts: new Map(),
        started: new Set(),
        finals: new Set(),
        deployed: false,
        observed: null,
        open: null,
        lost: null,
        closed: null,
        last: 0,
      });
    const r = out.get(e.run);
    r.last = Math.max(r.last, e.at ?? 0);
    if (e.t === "open") r.open = e;
    if (e.t === "lost") {
      r.lost = e;
      r.open ??= e; // it opens a run whose record never arrived
      if (e.deploy === "success") r.deployed = true;
    }
    if (e.t === "hold") r.holds.set(e.id, e.rows);
    if (e.t === "start") r.started.add(e.id);
    if (e.t === "deployed") r.deployed = true;
    if (e.t === "count") r.counts.set(e.id, e.rows);
    if (e.t === "observed") {
      if (e.rows >= (r.observed?.rows ?? 0)) r.observed = e; // the largest reading, partial or final
      if (e.final) r.finals.add(e.rows);
    }
    if (e.t === "close") r.closed = e;
  }
  for (const r of out.values()) {
    const migrated = r.deployed || [...r.started].some((id) => !BEFORE_SETUP.includes(id));
    let held = 0;
    let proven = 0;
    for (const [id, rows] of r.holds) {
      held += r.counts.has(id) ? r.counts.get(id) : rows;
      if (r.counts.has(id)) proven += r.counts.get(id);
      else if (id === "migrations" && migrated) proven += rows;
    }
    const [final] = r.finals;
    r.held = Math.max(held, r.lost?.cap ?? 0);
    r.floor = Math.max(proven, r.observed?.rows ?? 0);
    r.state =
      r.finals.size === 0
        ? "pending"
        : r.finals.size === 1 && final >= r.floor
          ? "confirmed"
          : "conflict";
    r.charge = r.state === "confirmed" ? final : Math.max(r.held, r.floor);
    r.unsettled = [...r.holds.keys()].filter((id) => !r.counts.has(id));
    r.uncertain =
      r.state === "conflict" ||
      (r.state === "pending" && (r.closed?.code === "uncertain" || r.lost !== null));
  }
  return out;
}

export const charged = (list, except) =>
  [...runs(list)].reduce((n, [run, r]) => n + (run === except ? 0 : r.charge), 0);
