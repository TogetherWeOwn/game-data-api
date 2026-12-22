// The replay for #389. It runs the real scheduler and queue consumer on local D1 and R2, on a virtual
// clock, against synthetic stores and a synthetic queue. `#src` is main or the working tree, and
// nothing in here depends on which. Started by scripts/benchmark-refresh-calls.mjs.
import { ADAPTERS, manifestKey, utcDay } from "#src/prices/engine";
import { runScheduler } from "#src/prices/scheduler";
import { handleQueue } from "#src/queue";
import { handleQueue as handleOther } from "#other/queue";
import { judge } from "./refresh-calls-judge.mjs";
import { chance, HOUR, makeWorld, PRODUCTS, STORES } from "./refresh-calls-world.mjs";

const MINUTE = 60_000;
const TICK = 7 * MINUTE;
const WAIT = { read: 8, write: 15, get: 25, put: 60, send: 15 };
const BATCH = 40;
const BATCH_WAIT = 5_000;
const MAX_RETRIES = 3;
const never = new Promise(() => {});
const real = { log: console.log, Date: Date.now, random: Math.random };

const SAVES =
  /INSERT INTO price_check \(store, region, check_key, checked_at, last_success_at, body_hash, confirmed/;
const ASKS_DETAILS = /^\s*INSERT INTO listing_dispatch \(name, payload, created_at\) VALUES/;
const WRITES = /^\s*(?:INSERT|UPDATE|DELETE|WITH[\s\S]*?\bINSERT INTO)\b/i;

// ------------------------------------------------------------------------------------------- clock

class Clock {
  constructor(now, macro) {
    this.now = now;
    this.macro = macro;
    this.timers = [];
    this.order = 0;
    this.io = 0;
  }

  sleep(ms) {
    return new Promise((resolve) => {
      const timer = { at: this.now + Math.max(0, Math.round(ms)), order: this.order++, resolve };
      let at = this.timers.push(timer) - 1;
      while (at > 0) {
        const parent = (at - 1) >> 1;
        if (!this.before(at, parent)) break;
        [this.timers[at], this.timers[parent]] = [this.timers[parent], this.timers[at]];
        at = parent;
      }
    });
  }

  before(a, b) {
    const [x, y] = [this.timers[a], this.timers[b]];
    return x.at < y.at || (x.at === y.at && x.order < y.order);
  }

  pop() {
    const [first] = this.timers;
    const last = this.timers.pop();
    if (this.timers.length > 0) {
      this.timers[0] = last;
      for (let at = 0; ;) {
        const [left, right] = [2 * at + 1, 2 * at + 2];
        let least = at;
        if (left < this.timers.length && this.before(left, least)) least = left;
        if (right < this.timers.length && this.before(right, least)) least = right;
        if (least === at) break;
        [this.timers[at], this.timers[least]] = [this.timers[least], this.timers[at]];
        at = least;
      }
    }
    return first;
  }

  /** Runs `work` for real. The clock stands still until it is done. */
  async work(work) {
    this.io += 1;
    try {
      return await work();
    } finally {
      this.io -= 1;
      if (this.io === 0) this.idle?.();
    }
  }

  /**
   * Lets every handler run until it waits for the clock. Bodies are streams made here and digests are
   * immediate, so once no binding call is open the rest are microtasks. `macro` also gives the event
   * loop a turn each time, which is slower and must give the same log.
   */
  async settle() {
    for (;;) {
      if (this.io > 0) await new Promise((resolve) => (this.idle = resolve));
      const { order } = this;
      for (let turn = 0; turn < 200; turn += 1) await null;
      if (this.macro) await new Promise((resolve) => setTimeout(resolve, 0));
      if (this.io === 0 && order === this.order) return;
    }
  }

  async run(done) {
    for (;;) {
      await this.settle();
      if (done()) return;
      if (this.timers.length === 0) throw new Error("the replay is stuck");
      const timer = this.pop();
      this.now = timer.at;
      timer.resolve();
    }
  }
}

// ----------------------------------------------------------------------------------------- bindings

const newCosts = () => ({
  trips: 0,
  rowsRead: 0,
  rowsWritten: 0,
  r2Writes: 0,
  r2Reads: 0,
  queueOps: 0,
  /** Rows written, by statement. */
  writes: {},
});

function wrapDb(db, costs, call) {
  const statement = (sql, args = []) => {
    const native = () => (args.length === 0 ? db.prepare(sql) : db.prepare(sql).bind(...args));
    const one = async () => (await call([{ sql, args }], async () => [await native().all()]))[0];
    return {
      sql,
      args,
      native,
      bind: (...values) => statement(sql, values),
      all: one,
      run: one,
      first: async (column) => {
        const row = (await one()).results[0];
        return row === undefined ? null : column === undefined ? row : (row[column] ?? null);
      },
    };
  };
  const count = (statements, results) => {
    costs.trips += 1;
    results.forEach(({ meta }, n) => {
      const written = meta.rows_written ?? 0;
      costs.rowsRead += meta.rows_read ?? 0;
      costs.rowsWritten += written;
      if (written === 0) return;
      const [, verb, table] = /\b(INSERT|UPDATE|DELETE)\b(?: OR \w+)?(?: INTO| FROM)? (\w+)/.exec(
        statements[n].sql,
      );
      const name = `${verb} ${table}`;
      costs.writes[name] = (costs.writes[name] ?? 0) + written;
    });
    return results;
  };
  const counted = call;
  call = (statements, run) => counted(statements, async () => count(statements, await run()));
  return {
    prepare: (sql) => statement(sql),
    batch: (statements) =>
      call(
        statements.map(({ sql, args }) => ({ sql, args })),
        () => db.batch(statements.map(({ native }) => native())),
      ),
  };
}

function textStream(text) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

function wrapBucket(bucket, costs, call) {
  const buffered = async (object) => {
    if (object === null) return null;
    const text = await object.text();
    const { key, etag, size, uploaded, customMetadata, httpMetadata } = object;
    const copy = {
      key,
      etag,
      size,
      uploaded,
      customMetadata,
      httpMetadata,
      body: textStream(text),
    };
    return { ...copy, text: async () => text, json: async () => JSON.parse(text) };
  };
  const read = (run) => call("get", (costs.r2Reads += 1), run);
  const write = (key, run) => call("put", (costs.r2Writes += 1), run, key);
  return {
    get: (key) => read(async () => buffered(await bucket.get(key))),
    head: (key) => read(() => bucket.head(key)),
    put: (key, body, options) => write(key, () => bucket.put(key, body, options)),
    list: (options) => write(undefined, () => bucket.list(options)),
    delete: (keys) => call("put", 0, () => bucket.delete(keys)),
  };
}

// ------------------------------------------------------------------------------------------- replay

const keyOf = (body) =>
  body.kind === "price.refresh" ? `bucket:${body.bucket}` : (body.entry?.key ?? "");
const dueOf = (body) => body.scheduledAt ?? body.sweepAt;
const nameOf = (body) =>
  [body.kind, body.store, body.region, body.sweep, keyOf(body), dueOf(body)].join("|");
/** One page, whichever sweep asks for it. */
const pageOf = ({ store, region, entry }) =>
  `${store}|${region}|${Math.floor(chance(entry.url, entry.init?.body ?? "") * 2 ** 48).toString(36)}`;
const readsStore = (body) => ["price.refresh", "price.listing", "price.detail"].includes(body.kind);
const chunksOf = (body) => {
  const size = ADAPTERS[body.store].maxBatch;
  return Array.from({ length: Math.ceil(body.productIds.length / size) }, (_, n) =>
    body.productIds.slice(n * size, (n + 1) * size).join(","),
  );
};
/** The bucket or the page a message reads, whichever sweep asked for it. */
const unitOf = (body) =>
  body.entry ? pageOf(body) : `${body.store}|${body.region}|${keyOf(body)}`;

async function replay(
  env,
  { seed, scenario, start, ticks, measured = true, macro = false, waits = 0 },
) {
  const world = makeWorld(seed);
  const clock = new Clock(start, macro);
  const mixed = scenario === "mixed";
  const luck = (...parts) => chance(seed, scenario, ...parts);
  const pick = (count, ...parts) => Math.floor(luck(...parts) * count);

  // -- faults, all from the seed and the message, never from the order of events
  const tickAt = (n) => start + TICK + n * HOUR;
  const hourOf = (n) => new Date(tickAt(n)).getUTCHours();
  const some = Array.from({ length: ticks }, (_, n) => n).sort(
    (a, b) => luck("tick", a) - luck("tick", b),
  );
  const kills = mixed
    ? some.slice(0, 8).map((n) => ({ at: tickAt(n) + 5_000 + pick(85_000, "kill", n), n }))
    : [];
  const twice = mixed ? [...some.slice(8, 10)] : [];
  const secondCron = mixed ? some.find((n) => n > 0 && n < ticks - 1) : -1;
  const lostMarkers = new Map(
    mixed
      ? ["steam", "xbox"].map((store) => [
          store,
          some.filter((n) => n > 0 && n < ticks - 1 && n !== secondCron)[store === "steam" ? 0 : 1],
        ])
      : [],
  );
  const outage = mixed ? tickAt(some[10 % ticks]) + 30_000 : Infinity;
  const inOutage = (at) => at >= outage && at < outage + 3 * MINUTE;
  const down = new Map(
    mixed
      ? STORES.map((store) => {
          const fits = some.filter((n) => {
            const hour = hourOf(n);
            if (store === "gog" || store === "ea") return hour === 6;
            if (store === "psn") return hour > 0 && hour % 3 === 0;
            return true;
          });
          return [
            store,
            tickAt(fits[pick(fits.length, "down", store)]) + pick(MINUTE, "from", store),
          ];
        })
      : [],
  );
  const isDown = (store, at) =>
    down.has(store) && at >= down.get(store) && at < down.get(store) + 4 * MINUTE;
  const stopped =
    scenario === "backlog" ? [start + 2 * HOUR, start + 9 * HOUR] : [Infinity, Infinity];
  const lateShare = mixed ? 0.04 : scenario === "backlog" ? 0.02 : 0;

  // -- what happened
  const costs = newCosts();
  const events = {};
  const calls = [];
  const items = [];
  const obligations = new Map();
  const askedAt = new Map();
  const readAt = new Map();
  const savedAt = new Map();
  const pagesRead = {};
  const lags = [];
  const saves = [];
  const samples = [];
  const outcomes = { delivered: 0, acked: 0, retried: 0, dropped: 0, killed: 0, overstated: 0 };
  const retries = {};
  const blocks = new Map();
  const backingOff = {};
  const cuts = new Set();
  const failedSends = new Set();
  let uid = 0;
  let wake;
  let changed = new Promise((resolve) => (wake = resolve));
  let ticking = true;
  let busy = 0;

  const arrive = () => {
    wake();
    changed = new Promise((resolve) => (wake = resolve));
  };
  function enqueue(body, { delay = 0, cause, again, due, urgent = false } = {}) {
    const name = nameOf(body);
    const reads = readsStore(body);
    // A product page is due when its listing asked for it.
    due ??=
      body.kind === "price.detail"
        ? (askedAt.get(`${body.store}|${body.region}|${body.entry.key}`) ?? clock.now)
        : dueOf(body);
    const work = `${name}|${due}`;
    cause ??= reads && obligations.has(work) ? again : "first";
    const item = {
      id: ++uid,
      body,
      name,
      due,
      cause,
      urgent,
      attempts: 1,
      from: clock.now + Math.round(delay * 1000),
      copies: cause === "first" && reads,
    };
    if (item.copies) {
      const obligation = { item, due };
      obligations.set(work, obligation);
      // A paced product page can be queued after a read that already covers it.
      if (isMet(obligation)) obligation.met = clock.now;
    }
    items.push(item);
    arrive();
  }

  /** The producer side of the queue. `inside` is the invocation that sends, or null for the cron. */
  function producer(inside) {
    const sendBatch = async (messages) => {
      const [{ body: first }] = messages;
      const page = nameOf(first);
      if (
        mixed &&
        inside &&
        readsStore(first) &&
        luck("send", page) < 0.05 &&
        !failedSends.has(page)
      ) {
        failedSends.add(page);
        inside.fault = "follow-up";
        await clock.sleep(WAIT.send);
        throw new Error("synthetic queue error");
      }
      costs.queueOps += messages.length;
      await clock.sleep(WAIT.send);
      if (inside?.killed) return never;
      for (const { body, delaySeconds = 0 } of messages)
        enqueue(structuredClone(body), {
          delay: delaySeconds,
          again: inside ? "follow-up" : "tick",
        });
    };
    return {
      sendBatch,
      send: (body, options) => sendBatch([{ body, delaySeconds: options?.delaySeconds }]),
    };
  }

  /** Bindings for one invocation. `inside` is null for the cron. */
  function bindings(inside) {
    const guarded = async (wait, run) => {
      if (inside?.killed) return never;
      let out;
      let failure;
      try {
        out = await clock.work(run);
      } catch (error) {
        failure = error;
      }
      await clock.sleep(wait);
      if (inside?.killed) return never;
      if (failure !== undefined) throw failure;
      return out;
    };
    const database = async (statements, run) => {
      const writes = statements.some(({ sql }) => WRITES.test(sql));
      const wait = writes ? WAIT.write : WAIT.read;
      const saves = statements.filter(({ sql }) => SAVES.test(sql));
      if (inOutage(clock.now)) {
        if (inside) inside.fault = "save";
        await clock.sleep(wait);
        throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
      }
      const message = inside && saves.length > 0 ? inside.at(saves[0].args) : undefined;
      if (inside?.kill && message && inside.kill.point === "before-save") return inside.die();
      if (mixed && message && !message.saveFailed && message.cause === "first") {
        const roll = luck("save", message.name);
        if (roll < 0.03) {
          message.saveFailed = true;
          inside.fault = "save";
          // Half of the failures come after D1 applied the batch.
          if (roll < 0.015) await guarded(wait, () => run().then(noted));
          else await clock.sleep(wait);
          throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
        }
      }
      function noted(results) {
        for (const { sql, args } of statements)
          if (/^\s*INSERT INTO store_health/.test(sql))
            blocks.set(args[0], results[0].results[0]?.blocked_until ?? blocks.get(args[0]));
        for (const { args } of saves) save(args);
        if (message) message.saved = true;
        if (message?.body.entry) (pagesRead[pageOf(message.body)] ??= []).push(saves[0].args[3]);
        for (const { sql, args } of statements)
          if (ASKS_DETAILS.test(sql))
            for (const { key } of JSON.parse(args[1]).details ?? [])
              askedAt.set(`${args[0].split(":").slice(1, 3).join("|")}|${key}`, args[2]);
        return results;
      }
      const results = await guarded(wait, () => run().then(noted));
      if (inside?.kill && message && inside.kill.point === "after-save") return inside.die();
      return results;
    };
    const bucket = (kind, _count, run, key) => {
      const marker = /^prices\/slot\/(\w+)\/(\d+)$/.exec(key ?? "");
      if (
        marker &&
        lostMarkers.has(marker[1]) &&
        Number(marker[2]) === Math.floor(tickAt(lostMarkers.get(marker[1])) / HOUR) &&
        clock.now < tickAt(lostMarkers.get(marker[1])) + HOUR / 2
      )
        return clock.sleep(WAIT.put).then(() => {
          throw new Error("synthetic R2 error");
        });
      return guarded(WAIT[kind], run);
    };
    return {
      DB: wrapDb(env.DB, costs, database),
      DATA: wrapBucket(env.DATA, costs, bucket),
      REFRESH_QUEUE: producer(inside),
      PRICE_ALERT_QUEUE: { send: async () => {}, sendBatch: async () => {} },
      KEY_ENV: "live",
      BUILD_COMMIT: "synthetic",
    };
  }

  // -- saved prices
  function save([store, region, checkKey, fetchedAt, , confirmed, rejected]) {
    if (!STORES.includes(store)) return;
    // Ids that were read at one time, or each id with its own time.
    const times = JSON.parse(confirmed).map((id) => (Array.isArray(id) ? id : [id, fetchedAt]));
    for (const id of JSON.parse(rejected ?? "[]")) times.push([id, fetchedAt]);
    savedAt.set(`${store}|${region}|${checkKey}`, { at: clock.now, fetchedAt });
    for (const [id, at] of times) {
      const name = `${store}|${region}|${id}`;
      saves.push({ name, answer: `${store}|${region}|${fetchedAt}`, at, now: clock.now });
      const before = readAt.get(name)?.fetchedAt ?? -Infinity;
      if (at <= before) continue;
      readAt.set(name, { fetchedAt: at, at: clock.now });
      const lag = lagOf(name, before, at, clock.now);
      if (lag !== undefined) lags.push(lag);
    }
    meet(store, region);
  }
  /** How long the price read at `at` had been in the store when it was saved, if it was new. */
  function lagOf(name, before, at, now) {
    const [store, , id] = name.split("|");
    const since = world.changedAt(store, id.replace(":standard", ""), at);
    return before > -Infinity && since > before && since >= start ? now - since : undefined;
  }
  /** The same lags, had each redundant call returned the answer that was already in hand. */
  function lagsWithoutRepeats(verdicts) {
    const inHand = new Map();
    calls.forEach(({ covers, arrived }, n) => {
      const [store, region] = covers[0].split("|");
      const answer = `${store}|${region}|${arrived}`;
      if (!verdicts[n].redundant) inHand.set(answer, arrived);
      else if (!inHand.has(answer)) inHand.set(answer, verdicts[n].answered);
    });
    const read = new Map(readAtStart);
    return saves.flatMap(({ name, answer, at: saved, now }) => {
      const at = Math.min(saved, inHand.get(answer) ?? saved);
      const before = read.get(name) ?? -Infinity;
      if (at <= before) return [];
      read.set(name, at);
      return lagOf(name, before, at, now) ?? [];
    });
  }
  function isMet({ item: { body }, due }) {
    const { kind, store, region } = body;
    if (kind !== "price.refresh")
      return savedAt.get(`${store}|${region}|${keyOf(body)}`)?.fetchedAt >= due;
    return body.productIds.every((id) => readAt.get(`${store}|${region}|${id}`)?.fetchedAt >= due);
  }
  function meet(store, region) {
    for (const obligation of obligations.values()) {
      const { body } = obligation.item;
      if (obligation.met === undefined && body.store === store && body.region === region)
        if (isMet(obligation)) obligation.met = clock.now;
    }
  }

  // -- the stores
  function open(inside) {
    return async ({ url, headers = {}, body }) => {
      if (inside.killed) return never;
      const asked = world.identify({ url, body });
      const message = inside.asking(asked, url, headers, body);
      const n = calls.length;
      const at = clock.now;
      const isCanary = message.body.kind === "price.canary";
      const region = message.body.region ?? "us";
      const items = isCanary
        ? [`canary|${asked.store}|${n}`]
        : asked.products
          ? asked.products.map((id) => `${asked.store}|${region}|${id}`)
          : [`${asked.store}|${region}|${asked.page}`];
      const call = {
        n,
        at,
        arrived: null,
        valid: false,
        lost: false,
        due: message.due,
        covers: items,
        cause: message.cause,
        store: asked.store,
        kind: message.body.kind,
        sweep: message.body.sweep,
        key: keyOf(message.body),
        message: message.id,
        attempts: message.attempts,
      };
      calls.push(call);
      message.calls.push(call);
      if (mixed && message.copies && message.cause === "first" && !message.copied)
        if (luck("concurrent", message.name) < 0.04) {
          message.copied = true;
          enqueue(message.body, { cause: "concurrent", due: message.due, urgent: true });
        }
      const minute = Math.floor(at / MINUTE);
      const roll = chance(seed + waits / 100, "latency", url, body ?? "", region, minute);
      const spread = chance(seed + waits / 100, "spread", url, region, minute);
      const latency = Math.min(
        15_000,
        400 * Math.exp(0.6 * Math.sqrt(-2 * Math.log(1 - roll)) * Math.cos(2 * Math.PI * spread)),
      );
      if (inside.kill?.message === message && inside.kill.point === "during") {
        await clock.sleep(latency / 2);
        return inside.die();
      }
      await clock.sleep(latency);
      if (inside.killed) return never;
      call.arrived = clock.now;
      const json = { "Content-Type": "application/json" };
      if (isDown(asked.store, at)) return new Response(textStream("busy"), { status: 503 });
      const parts = asked.products && !isCanary ? chunksOf(message.body) : [];
      if (
        mixed &&
        parts.length > 1 &&
        message.cause === "first" &&
        luck("part", message.name) < 0.1 &&
        parts.indexOf(asked.products.join(",")) ===
          1 + pick(parts.length - 1, "which", message.name)
      ) {
        inside.fault = "part";
        return new Response(textStream("{}"), { status: 404, headers: json });
      }
      const { ids, json: answer, tagged } = world.answer({ url, headers, body }, clock.now);
      call.ids = ids.length;
      const text = JSON.stringify(answer);
      const cut = `${items[0]}|${items.length}|${Math.floor(call.due / HOUR)}`;
      if (mixed && !isCanary && luck("cut", cut) < 0.002 && !cuts.has(cut)) {
        cuts.add(cut);
        return new Response(textStream(text.slice(0, text.length >> 1).replace(/^\s*{/, "[")), {
          headers: json,
        });
      }
      call.valid = true;
      if (!tagged) return new Response(textStream(text), { headers: json });
      const tag = `"${Math.floor(chance(text) * 2 ** 32).toString(16)}"`;
      return headers["If-None-Match"] === tag
        ? new Response(null, { status: 304 })
        : new Response(textStream(text), { headers: { ...json, ETag: tag } });
    };
  }

  // -- the queue
  let forced;
  function take() {
    if (clock.now >= stopped[0] && clock.now < stopped[1]) return null;
    if (forced !== undefined) {
      const batch = forced;
      forced = undefined;
      return batch;
    }
    const ready = items.filter((item) => item.from <= clock.now);
    if (ready.length === 0) return null;
    ready.sort((a, b) => b.urgent - a.urgent || a.from - b.from || a.id - b.id);
    const oldest = Math.min(...ready.map((item) => item.from));
    if (ready.length < BATCH && !ready[0].urgent && clock.now - oldest < BATCH_WAIT) return null;
    const batch = ready.slice(0, BATCH);
    for (const item of batch) items.splice(items.indexOf(item), 1);
    return batch;
  }
  function nextTime() {
    if (clock.now >= stopped[0] && clock.now < stopped[1]) return stopped[1];
    let at = Infinity;
    for (const item of items)
      at = Math.min(at, item.from > clock.now ? item.from : item.from + BATCH_WAIT);
    return at;
  }

  let batches = 0;
  async function deliver(batch, twin, handle) {
    const inside = {
      killed: false,
      fault: undefined,
      kill: undefined,
      at: ([store, region, key]) =>
        messages.find(
          ({ item }) =>
            !item.done &&
            item.body.store === store &&
            item.body.region === region &&
            keyOf(item.body) === key,
        )?.item,
      asking: (asked, url, headers, body) => {
        // Messages run in order. A canary can ask for the same page as a sweep behind it.
        const wanted = asked.products?.join(",");
        const asks = ({ body: { kind, store, region, entry }, chunks }) => {
          if (kind === "price.canary") return store === asked.store;
          if (kind === "price.refresh")
            return store === asked.store && region === asked.region && chunks.includes(wanted);
          return (
            entry?.url === url &&
            entry.init?.body === body &&
            Object.entries(entry.init?.headers ?? {}).every(
              ([name, value]) => headers[name] === value,
            )
          );
        };
        const match = messages.find(({ item }) => !item.done && asks(item))?.item;
        if (match === undefined) throw new Error(`no message asks for ${url}`);
        return match;
      },
      die: () => {
        inside.killed = true;
        outcomes.killed += 1;
        ended();
        return never;
      },
    };
    let ended;
    const dead = new Promise((resolve) => (ended = resolve));
    batches += 1;
    for (const item of batch) {
      item.done = false;
      item.saved = false;
      item.calls = [];
      item.chunks = item.body.kind === "price.refresh" ? chunksOf(item.body) : [];
    }
    const retry = (item, cause, delay) => {
      if (item.attempts > MAX_RETRIES) {
        const obligation = obligations.get(`${item.name}|${item.due}`);
        if (obligation !== undefined) obligation.why = "dropped";
        outcomes.dropped += 1;
        return;
      }
      outcomes.retried += 1;
      retries[cause] = (retries[cause] ?? 0) + 1;
      items.push({
        ...item,
        attempts: item.attempts + 1,
        cause: item.cause === "first" || cause === "killed" ? cause : item.cause,
        copies: false,
        urgent: false,
        from: clock.now + delay * 1000,
      });
      arrive();
    };
    const finish = (item) => {
      item.done = true;
      if (inside.kill?.message === item) inside.die();
    };
    const messages = batch.map((item) => ({
      item,
      id: String(item.id),
      timestamp: new Date(item.from),
      attempts: item.attempts,
      body: item.body,
      ack() {
        if (inside.killed) return;
        outcomes.acked += 1;
        costs.queueOps += 1;
        const obligation = obligations.get(`${item.name}|${item.due}`);
        if (obligation !== undefined && obligation.met === undefined) {
          obligation.why = blocks.get(item.body.store) > clock.now ? "back-off" : "answered";
          // It stays true when a later read covers the page. The pages behind it were never queued.
          if (obligation.why === "back-off") obligation.backedOff = true;
        }
        if (lateShare > 0 && item.copies && luck("late", item.name) < lateShare)
          enqueue(item.body, {
            cause: "late",
            due: item.due,
            delay: 60 * Math.exp(luck("delay", item.name) * Math.log(90)),
          });
        finish(item);
      },
      retry({ delaySeconds = 0 } = {}) {
        if (inside.killed) return;
        const cause = inside.fault ?? "other";
        inside.fault = undefined;
        finish(item);
        if (!inside.killed) retry(item, cause, delaySeconds);
      },
    }));
    const reads = batch.filter((item) => readsStore(item.body));
    const kill = kills.find(({ at, used }) => !used && clock.now >= at);
    if (kill !== undefined && !twin && reads.length >= 4) {
      kill.used = true;
      const points = ["during", "before-save", "after-save"];
      inside.kill = {
        message: reads[pick(reads.length, "victim", kill.n)],
        point: points[pick(3, "point", kill.n)],
      };
    }
    const double = twice.find((n) => n >= 0 && clock.now >= tickAt(n) + 2_000);
    if (double !== undefined && !twin && busy === 1 && reads.length >= 4 && forced === undefined) {
      twice[twice.indexOf(double)] = -1;
      forced = batch.map((item) => ({ ...item, id: ++uid, cause: "concurrent", copies: false }));
      forced.twin = true;
      arrive();
    }
    outcomes.delivered += batch.length;
    costs.queueOps += batch.length;
    const fetchStore = open(inside);
    const run = handle({ queue: "synthetic-refresh", messages }, bindings(inside), {
      now: () => clock.now,
      sleep: (ms) => clock.sleep(ms),
      fetcher: (url, conditional) => fetchStore({ url, headers: { ...conditional } }),
      fetchEntry: (entry) => fetchStore({ url: entry.url, ...entry.init }),
    });
    await Promise.race([run, dead]);
    if (!inside.killed) return;
    // Nothing the consumer said reached the queue, so the whole batch comes back.
    for (const item of batch) {
      for (const call of item.calls) if (call.valid && !item.saved && !item.done) call.lost = true;
      retry(item, "killed", 0);
    }
  }

  async function consume(handle) {
    for (;;) {
      const batch = take();
      if (batch !== null) {
        busy += 1;
        await deliver(batch, batch.twin === true, handle);
        busy -= 1;
        arrive();
        continue;
      }
      if (!ticking && items.length === 0 && busy === 0) return;
      const next = nextTime();
      await Promise.race([changed, ...(next < Infinity ? [clock.sleep(next - clock.now)] : [])]);
    }
  }

  async function cron() {
    for (let n = 0; n < ticks; n += 1) {
      await clock.sleep(tickAt(n) - clock.now);
      const at = tickAt(n);
      backingOff[at] = STORES.filter((store) => blocks.get(store) > at);
      const tick = () =>
        runScheduler(bindings(null), at).catch(
          () => (outcomes.cronFailed = (outcomes.cronFailed ?? 0) + 1),
        );
      await tick();
      if (n === secondCron) {
        await clock.sleep(2 * MINUTE + pick(18 * MINUTE, "again"));
        await tick();
      }
      await clock.sleep(at + 48 * MINUTE - clock.now);
      sample(at);
    }
    ticking = false;
    arrive();
  }

  function sample() {
    const ages = [...readAt.values()]
      .map(({ fetchedAt }) => clock.now - fetchedAt)
      .sort((a, b) => a - b);
    samples.push({
      at: clock.now,
      ageMean: ages.reduce((sum, age) => sum + age, 0) / (ages.length || 1),
      ageP95: ages[Math.floor(ages.length * 0.95)] ?? 0,
      ageMax: ages.at(-1) ?? 0,
    });
  }

  // -- run
  const readAtStart = [...readAt].map(([name, { fetchedAt }]) => [name, fetchedAt]);
  let finished = 0;
  let failure;
  Date.now = () => clock.now;
  let random = 0;
  Math.random = () => chance(seed, "random", (random += 1));
  for (const level of ["log", "warn", "error"])
    console[level] = (entry) => {
      const name =
        typeof entry === "object"
          ? `${entry.event}${entry.result ? `:${entry.result}` : ""}`
          : String(entry).slice(0, 80);
      events[name] = (events[name] ?? 0) + 1;
      if (entry?.event === "queue_failed") {
        const error = `queue_failed:${String(entry.error).slice(0, 90)}`;
        events[error] = (events[error] ?? 0) + 1;
      }
    };
  try {
    for (const job of [cron(), consume(handleQueue), consume(handleOther)])
      job.then(
        () => (finished += 1),
        (error) => (failure = error),
      );
    await clock.run(() => failure !== undefined || finished === 3);
    if (failure !== undefined) throw failure;
  } finally {
    Date.now = real.Date;
    Math.random = real.random;
    console.log = console.warn = console.error = real.log;
  }

  if (!measured) return { calls: calls.length, outcomes, events, end: clock.now };
  return summarize();

  function summarize() {
    const verdicts = judge(calls);
    const redundant = {};
    let overlapped = 0;
    verdicts.forEach((verdict) => {
      if (!verdict.redundant) return;
      const cause =
        scenario === "backlog" && verdict.cause === "schedule" ? "backlog" : verdict.cause;
      redundant[cause] = (redundant[cause] ?? 0) + 1;
      if (verdict.overlapped) overlapped += 1;
    });
    // Two sweeps can owe the same page at the same moment. That is one obligation.
    const owed = Map.groupBy(
      obligations.values(),
      ({ item: { body }, due }) => `${unitOf(body)}|${due}`,
    );
    const once = [...owed.values()].map((same) => ({
      unit: unitOf(same[0].item.body),
      due: same[0].due,
      met: same.find((obligation) => obligation.met !== undefined)?.met,
    }));
    const met = once.filter((obligation) => obligation.met !== undefined);
    const waits = met.map((obligation) => obligation.met - obligation.due).sort((a, b) => a - b);
    const at = (list, share) =>
      list[Math.min(list.length - 1, Math.floor(list.length * share))] ?? 0;
    lags.sort((a, b) => a - b);
    const unrepeated = lagsWithoutRepeats(verdicts).sort((a, b) => a - b);
    return {
      calls: calls.length,
      byStore: Object.fromEntries(
        STORES.map((store) => [store, calls.filter((call) => call.store === store).length]),
      ),
      canary: calls.filter((call) => call.kind === "price.canary").length,
      valid: calls.filter((call) => call.valid).length,
      afterLoss: calls.filter((call, n) => !verdicts[n].redundant && call.cause === "killed")
        .length,
      lostAnswers: calls.filter((call) => call.lost).length,
      redundant,
      redundantCalls: Object.values(redundant).reduce((sum, count) => sum + count, 0),
      overlapped,
      outcomes,
      retries,
      batches,
      obligations: once.length,
      metAfterAnHour: waits.filter((wait) => wait > HOUR).length,
      met: met.length,
      waitP50: at(waits, 0.5),
      waitP95: at(waits, 0.95),
      waitMax: waits.at(-1) ?? 0,
      lagP50: at(lags, 0.5),
      lagP95: at(lags, 0.95),
      changesSeen: lags.length,
      lagP50WithoutRepeats: at(unrepeated, 0.5),
      lagP95WithoutRepeats: at(unrepeated, 0.95),
      // The buckets and pages that were due by then, and those not read since. Counted after the run,
      // because a page can be queued long after it was due.
      samples: samples.map(({ at: when, ...ages }) => {
        const due = once.filter((obligation) => obligation.due <= when);
        const overdue = due.filter(({ met: time }) => time === undefined || time > when);
        const units = (list) => new Set(list.map(({ unit }) => unit)).size;
        return { due: units(due), overdue: units(overdue), ...ages };
      }),
      costs,
      events,
      end: clock.now,
      log: calls.map((call, n) => ({
        n,
        at: call.at - start,
        arrived: call.arrived === null ? null : call.arrived - start,
        store: call.store,
        kind: call.kind,
        sweep: call.sweep,
        key: call.key,
        covers:
          call.covers.length === 1
            ? call.covers[0].slice(0, 200)
            : `${call.covers[0]}+${call.covers.length - 1}`,
        due: call.due - start,
        message: call.message,
        attempts: call.attempts,
        from: call.cause,
        valid: call.valid,
        lost: call.lost,
        ...(verdicts[n].redundant && {
          redundant: verdicts[n].cause,
          overlapped: verdicts[n].overlapped,
        }),
      })),
      unmet: [...obligations]
        .filter(([, obligation]) => obligation.met === undefined)
        .map(([name]) => name),
      // A product page is asked for at a time that depends on the run, so its sweep names it.
      obliged: [...obligations.values()].map(
        ({ item: { name, body }, due, met: at, why, backedOff }) => ({
          name: body.kind === "price.detail" ? name : `${name}|${due}`,
          why: at === undefined ? why : undefined,
          wait: at === undefined ? null : at - due,
          backedOff,
          ...(body.entry && { page: pageOf(body), due: dueOf(body) }),
        }),
      ),
      pagesRead,
      backingOff,
    };
  }
}

// ------------------------------------------------------------------------------------- other requests

/** Opens the gates of the five stores, holds the other stores back, and tracks the products. */
async function prepare(env, { start, days = 4 }) {
  const held = Object.keys(ADAPTERS).filter((store) => !STORES.includes(store));
  const far = start + 365 * 24 * HOUR;
  await env.DB.batch([
    ...STORES.map((store) =>
      env.DB.prepare(
        "INSERT INTO store_canary (store, last_run_at, last_pass_at, enabled_at) VALUES (?1, ?2, ?2, ?2)",
      ).bind(store, start - 30 * 24 * HOUR),
    ),
    ...held.map((store) =>
      env.DB.prepare(
        "INSERT INTO store_health (store, state, blocked_until, updated_at) VALUES (?1, 'blocked', ?2, ?3)",
      ).bind(store, far, start),
    ),
    env.DB.prepare(
      `INSERT INTO global_app (appid, sampled_at, peak_24h)
       SELECT CAST(value AS INTEGER), ?2, 100000 - key FROM json_each(?1) WHERE key < 2000`,
    ).bind(JSON.stringify(PRODUCTS.steam), far),
  ]);
  for (const store of ["steam", "xbox"])
    await env.DATA.put(
      manifestKey(store),
      JSON.stringify({
        store,
        generatedAt: far,
        firstGeneratedAt: start - 40 * 24 * HOUR,
        productIds: PRODUCTS[store],
        sources: [],
      }),
    );
  // Every day is archived already, so the scheduler plans store reads only.
  for (let day = -9; day <= days; day += 1)
    await Promise.all(
      Object.keys(ADAPTERS).map((store) =>
        env.DATA.put(`history/_complete/${utcDay(start + day * 24 * HOUR)}/${store}.json`, "{}"),
      ),
    );
  return { stores: STORES.length, held: held.length };
}

/** Every stored price against the store's price at the time src/prices/read.ts shows for it. */
async function audit(env, { seed }) {
  const world = makeWorld(seed);
  const confirmed = new Map();
  for (const store of STORES) {
    const { results } = await env.DB.prepare(
      "SELECT region, confirmed FROM price_check WHERE store = ?1",
    )
      .bind(store)
      .all();
    for (const { region, confirmed: map } of results)
      for (const [id, at] of Object.entries(JSON.parse(map))) {
        const name = `${store}|${region}|${id}`;
        confirmed.set(name, Math.max(at, confirmed.get(name) ?? 0));
      }
  }
  const wrong = [];
  const state = {};
  let prices = 0;
  for (const store of STORES) {
    const { results } = await env.DB.prepare(
      "SELECT region, product_id AS id, status, initial_minor AS initial, final_minor AS final, changed_at AS changed FROM price_current WHERE store = ?1",
    )
      .bind(store)
      .all();
    for (const row of results) {
      const name = `${store}|${row.region}|${row.id}`;
      const at = Math.max(confirmed.get(name) ?? 0, row.changed);
      prices += 1;
      const truth = world.price(store, row.region, row.id.replace(":standard", ""), at);
      if (row.status !== "priced" || row.initial !== truth.initial || row.final !== truth.final)
        wrong.push({ name, at, row, truth });
      state[store] = (state[store] ?? 0) + 1;
    }
  }
  return { prices, wrong: wrong.length, examples: wrong.slice(0, 5), state };
}

export default {
  async fetch(request, env) {
    const { op, ...options } = await request.json();
    const ops = { prepare, replay, audit };
    try {
      return Response.json(await ops[op](env, options));
    } catch (error) {
      return new Response(`${error?.stack ?? error}`, { status: 500 });
    }
  },
};
