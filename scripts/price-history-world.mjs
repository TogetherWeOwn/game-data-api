// Seeded synthetic price history for #384. No store data and no network.
import { createHash } from "node:crypto";
import { canonicalKey } from "./price-history-codec.mjs";

const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const START = Date.UTC(2026, 11, 3);

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const random = (...parts) => {
  let state = createHash("sha256").update(parts.join("\u0000")).digest().readUInt32BE(0);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};
const pick = (next, list) => list[Math.floor(next() * list.length)];
// ---------------------------------------------------------------------------------------- world

const CURRENCY = { us: "USD", gb: "GBP", de: "EUR", jp: "JPY", br: "BRL", ca: "CAD", kr: "KRW" };
const RATE = { USD: 1, GBP: 0.84, EUR: 1, JPY: 1.4, BRL: 3.4, CAD: 1.35, KRW: 11 };

/** src/prices/engine.ts bucketOf: 128 buckets by FNV-1a. */
const bucketOf = (id) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < id.length; index++)
    hash = Math.imul(hash ^ id.charCodeAt(index), 0x01000193);
  return (hash >>> 0) % 128;
};
export const chunks = (list, size) =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, n) =>
    list.slice(n * size, (n + 1) * size),
  );
const digits = (next, length) => Array.from({ length }, () => Math.floor(next() * 10)).join("");

/** One entry per kind of read. `reads` groups the products one store read covers, at full size. */
const STORES = {
  // 10,000 tracked products in 128 buckets. Eight whole buckets are kept.
  steam: {
    regions: ["us", "gb", "de", "jp", "br", "ca"],
    everyHours: 12,
    route: "store_api",
    step: "direct",
    ids(next) {
      const ids = new Set();
      while (ids.size < 10_000) ids.add(String(10 * (1 + Math.floor(next() * 420_000))));
      return [...ids].filter((id) => bucketOf(id) < 8);
    },
    reads: (ids) =>
      Array.from({ length: 8 }, (_, bucket) => ({
        key: () => `bucket:${bucket}`,
        ids: ids.filter((id) => bucketOf(id) === bucket),
      })),
  },
  // Listing pages of 100.
  gog: {
    regions: ["us", "gb", "de", "jp", "br", "ca"],
    everyHours: 6,
    route: "store_api",
    step: "direct",
    ids: (next) => Array.from({ length: 400 }, () => String(1_200_000_000 + digits(next, 9) * 1)),
    reads: (ids) =>
      chunks(ids, 100).map((page, n) => ({
        key: (region) => `gog:${region}:game:${n + 1}`,
        ids: page,
      })),
  },
  // Listing pages of up to 1,000.
  eshop: {
    regions: ["us", "ca", "gb", "de"],
    everyHours: 6,
    route: "store_api",
    step: "direct",
    ids: (next) => Array.from({ length: 600 }, () => `70010000${digits(next, 6)}`),
    reads: (ids) => [{ key: (region) => `eshop:all:${region}:p0`, ids }],
  },
  // Listing pages of up to 1,000, with member prices.
  psn: {
    regions: ["us", "gb", "de", "jp", "kr"],
    everyHours: 24,
    route: "store_api",
    step: "direct",
    member: "PS_PLUS",
    ids: (next) =>
      Array.from({ length: 480 }, () => {
        const title = Array.from({ length: 16 }, () =>
          pick(next, [..."ABCDEFGHJKLMNPRSTUVWXYZ0123"]),
        );
        return `UP${digits(next, 4)}-PPSA${digits(next, 5)}_00-${title.join("")}`;
      }),
    reads: (ids) => [
      { key: (region) => `psn:grid:${region}:4cbf39e2-5749-4970-ba81-93a489e4570c:0`, ids },
    ],
  },
  // A page per product, read when the listing signals a change and once a week.
  gmg: {
    regions: ["us"],
    everyHours: 6,
    detail: true,
    route: "scrape",
    step: "home_proxy",
    ids: (next) => Array.from({ length: 600 }, () => String(10_000 + Math.floor(next() * 80_000))),
    reads: (ids) =>
      ids.map((id) => ({ key: (region) => `gmg:${region}:product:${id}`, ids: [id] })),
  },
};

const SEASONS = [
  ["2026-12-17T18:00:00Z", "2027-01-04T18:00:00Z"],
  ["2027-03-18T17:00:00Z", "2027-03-25T17:00:00Z"],
  ["2027-06-24T17:00:00Z", "2027-07-08T17:00:00Z"],
  ["2027-10-07T17:00:00Z", "2027-10-14T17:00:00Z"],
  ["2027-12-16T18:00:00Z", "2028-01-03T18:00:00Z"],
  ["2028-03-16T17:00:00Z", "2028-03-23T17:00:00Z"],
  ["2028-06-22T17:00:00Z", "2028-07-06T17:00:00Z"],
  ["2028-10-05T17:00:00Z", "2028-10-12T17:00:00Z"],
].map((season) => season.map((time) => Date.parse(time)));

const DISCOUNTS = [10, 15, 20, 25, 33, 40, 50, 50, 60, 66, 70, 75, 80, 85, 90];
const LADDER = [499, 799, 999, 1_499, 1_999, 1_999, 2_499, 2_999, 3_999, 4_999, 5_999, 6_999];

/** What happens to one release over time. Its editions share the sales and not the prices. */
function calendar(next, publisherSales, end) {
  const sales = publisherSales.filter(() => next() < 0.8);
  for (const [from, to] of SEASONS)
    if (from < end && next() < 0.6) sales.push({ from, to, percent: pick(next, DISCOUNTS) });
  for (let at = START + next() * 200 * DAY; at < end; at += (80 + next() * 260) * DAY)
    sales.push({
      from: Math.floor(at / DAY) * DAY + 17 * HOUR,
      to: Math.floor(at / DAY + pick(next, [1, 3, 7, 14])) * DAY + 17 * HOUR,
      percent: next() < 0.03 ? 100 : pick(next, DISCOUNTS),
    });
  for (const sale of sales) {
    const known = next();
    sale.ends = known < 0.12 ? null : known < 0.15 ? sale.to - 3_600_000 + 999 : sale.to;
    // A store sometimes moves the end while the sale runs. The price stays the same.
    if (next() < 0.03) sale.moved = { at: (sale.from + sale.to) / 2, ends: sale.to + DAY };
  }
  const gaps = [];
  if (next() < 0.06) {
    const from = START + next() * (end - START);
    gaps.push({
      from,
      to: from + (1 + next() * 40) * DAY,
      status: pick(next, ["no_price", "unavailable"]),
    });
  }
  const prices = [{ from: 0, factor: 1 }];
  for (let at = START + next() * 900 * DAY; at < end; at += 300 * DAY)
    prices.push({ from: at, factor: pick(next, [0.5, 0.67, 0.75, 1.2]) });
  const times = [
    ...sales.flatMap((sale) => [sale.from, sale.to, ...(sale.moved ? [sale.moved.at] : [])]),
    ...gaps.flatMap((gap) => [gap.from, gap.to]),
    ...prices.map((price) => price.from),
  ].filter((time) => time > START && time < end);
  return { sales, gaps, prices, times: times.toSorted((a, b) => a - b) };
}

const localPrice = (cents, currency) => {
  if (currency === "JPY" || currency === "KRW")
    return Math.max(10, Math.round((cents * RATE[currency]) / 10) * 10);
  return Math.max(49, Math.round((cents * RATE[currency]) / 100) * 100 - 1);
};

function stateAt(product, region, time, member) {
  const { plan } = product;
  const gap = plan.gaps.find(({ from, to }) => from <= time && time < to);
  const none = { member_program: null, member_price_minor: null, member_price_ends_at: null };
  if (gap)
    return {
      status: gap.status,
      currency: null,
      initial_minor: null,
      final_minor: null,
      discount_percent: null,
      sale_ends_at: null,
      ...none,
    };
  const currency = CURRENCY[region];
  const factor = plan.prices.findLast(({ from }) => from <= time).factor;
  const initial = product.free ? 0 : localPrice(product.cents * factor, currency);
  let sale = null;
  for (const candidate of plan.sales)
    if (candidate.from <= time && time < candidate.to && (!sale || candidate.from > sale.from))
      sale = candidate;
  const cut = sale && !product.free ? Math.floor((initial * (100 - sale.percent)) / 100) : initial;
  const members = member && sale && !product.free && product.member;
  const final = members ? initial : cut;
  const ends =
    !sale || product.free
      ? null
      : sale.moved && time >= sale.moved.at
        ? sale.moved.ends
        : sale.ends;
  // One product in 40 rounds its percentage down, as some stores do.
  const percent = initial === 0 ? 0 : (1 - final / initial) * 100;
  return {
    status: "priced",
    currency,
    initial_minor: initial,
    final_minor: final,
    discount_percent: product.floors ? Math.floor(percent) : Math.round(percent),
    sale_ends_at: final < initial ? ends : null,
    ...(members
      ? { member_program: member, member_price_minor: cut, member_price_ends_at: ends }
      : none),
  };
}

export const slug = (key) => key.replace(/[^a-z0-9_-]/gi, "_");
const makeRow = (store, id, region, at, state, source) => ({
  store,
  product_id: id,
  region,
  observed_at: at,
  status: state.status,
  currency: state.currency,
  initial_minor: state.initial_minor,
  final_minor: state.final_minor,
  discount_percent: state.discount_percent,
  sale_ends_at: state.sale_ends_at,
  state_key: canonicalKey(state),
  source_route: source.route,
  fetch_step: source.step,
  api_sellable: source.sellable ?? 1,
  source_ref: `raw/${store}/${region}/${slug(source.key)}/${source.hash}.json`,
  member_program: state.member_program,
  member_price_minor: state.member_price_minor,
  member_price_ends_at: state.member_price_ends_at,
});

/** Every arrival in delivery order, the daily confirmations and what the seed contains. */
export function buildWorld({ seed, days, stores = Object.keys(STORES), volatile = false }) {
  const end = START + days * DAY;
  const arrivals = [];
  const confirmations = [];
  const events = [];
  const editions = [];
  const stats = {};
  for (const store of stores) {
    const config = STORES[store];
    const next = random(seed, store);
    for (const [n, [starts_at, ends_at]] of SEASONS.entries())
      if (starts_at < end) events.push({ id: `${store}-season-${n}`, store, starts_at, ends_at });
    const ids = [...new Set(config.ids(next))];
    const publishers = Array.from({ length: Math.ceil(ids.length / 12) }, () => {
      const sales = [];
      for (let at = START + next() * 60 * DAY; at < end; at += (25 + next() * 70) * DAY) {
        const from = Math.floor(at / DAY) * DAY + 17 * HOUR;
        sales.push({
          from,
          to: from + pick(next, [7, 7, 14]) * DAY,
          percent: pick(next, DISCOUNTS),
        });
      }
      return sales;
    });
    const products = new Map();
    let release = null;
    for (const id of ids) {
      const edition = release !== null && next() < 0.15;
      if (edition) editions.push({ store, release: release.id, edition: id });
      const plan = edition
        ? release.plan
        : calendar(
            next,
            pick(next, publishers).map((s) => ({ ...s })),
            end,
          );
      const product = {
        id,
        plan,
        cents: edition ? release.cents + 1_000 : pick(next, LADDER),
        free: !edition && next() < 0.02,
        floors: next() < 0.025,
        member: next() < 0.3,
      };
      if (!edition) release = product;
      products.set(id, product);
    }
    const count = (stats[store] = {
      offers: ids.length * config.regions.length,
      reads: 0,
      changed: 0,
    });
    for (const read of config.reads(ids)) {
      for (const region of config.regions) {
        const key = read.key(region);
        const timer = random(seed, store, region, key);
        const phase = Math.floor(timer() * config.everyHours) * HOUR + 7 * 60_000;
        const outage = timer() < 0.25 ? START + timer() * (end - START) : Infinity;
        const outageEnd = outage + (1 + timer() * 9) * DAY;
        const due = read.ids
          .flatMap((id) => products.get(id).plan.times.map((time) => [time, id]))
          .toSorted((a, b) => a[0] - b[0]);
        const stored = new Map();
        let cursor = 0;
        let hash = null;
        let confirmedDay = -1;
        const member = config.member;
        for (let n = 0; ; n++) {
          const at = Math.floor(
            START + phase + n * config.everyHours * HOUR + 5_000 + timer() * 1_200_000,
          );
          if (at >= end) break;
          if (at >= outage && at < outageEnd) continue;
          const dirty = new Set(n === 0 ? read.ids : []);
          while (cursor < due.length && due[cursor][0] <= at) dirty.add(due[cursor++][1]);
          const changed = [];
          for (const id of dirty) {
            const state = stateAt(products.get(id), region, at, member);
            const text = canonicalKey(state);
            if (stored.get(id)?.text === text) continue;
            stored.set(id, { text, state });
            changed.push(id);
          }
          if (config.detail && changed.length === 0 && n % 28 !== 0) continue;
          if (changed.length > 0 || hash === null || volatile)
            hash = sha256(
              [
                seed,
                key,
                ...(volatile ? [n] : []),
                ...[...stored.values()].map((s) => s.text),
              ].join("\n"),
            );
          count.reads++;
          const source = { key, hash, route: config.route, step: config.step };
          if (changed.length > 0) {
            count.changed++;
            const rows = changed.map((id) =>
              makeRow(store, id, region, at, stored.get(id).state, source),
            );
            const roll = timer();
            const late = roll < 0.004;
            arrivals.push({
              kind: "read",
              deliver: late ? at + (1 + timer() * 71) * HOUR : at,
              late,
              rows,
            });
            if (roll > 0.995) arrivals.push({ kind: "again", deliver: at + 5 * 60_000, rows });
            for (const row of rows) {
              const odd = timer();
              if (odd < 0.003) {
                // The same price stored again from another read.
                const again = {
                  key: `${key}:hot`,
                  hash: sha256(`${hash}hot`),
                  route: config.route,
                  step: config.step,
                };
                const when = at + 37 * 60_000 + Math.floor(timer() * 60_000);
                arrivals.push({
                  kind: "repeat",
                  deliver: when,
                  rows: [makeRow(store, row.product_id, region, when, row, again)],
                });
              } else if (odd < 0.0035 && row.status === "priced" && row.final_minor > 1) {
                const state = { ...row, final_minor: row.final_minor - 1 };
                state.discount_percent = Math.round(
                  (1 - state.final_minor / state.initial_minor) * 100,
                );
                arrivals.push({
                  kind: "correct",
                  deliver: at + (4 + timer() * 20) * DAY,
                  rows: [{ ...row, ...state, state_key: canonicalKey(state) }],
                });
              } else if (odd < 0.006 && n === 0) {
                const feed = {
                  key: "feed",
                  hash: sha256(`${hash}feed`),
                  route: "affiliate_feed",
                  step: "direct",
                  sellable: 0,
                };
                const when = at + 90 * 60_000 + Math.floor(timer() * 60_000);
                arrivals.push({
                  kind: "feed",
                  deliver: when,
                  rows: [makeRow(store, row.product_id, region, when, row, feed)],
                });
              }
            }
          }
          const day = Math.floor(at / DAY);
          if (day !== confirmedDay) {
            confirmedDay = day;
            confirmations.push({
              store,
              region,
              checkKey: key,
              fetchedAt: at,
              productIds: read.ids.toSorted(),
              sourceRoute: config.route,
              fetchStep: config.step,
              apiSellable: true,
              sourceRef: `raw/${store}/${region}/${slug(key)}/${hash}.json`,
              notModifiedReads: 0,
            });
          }
        }
      }
    }
  }
  // The clock stops at the end. What is still in flight arrives then.
  for (const arrival of arrivals) arrival.deliver = Math.min(arrival.deliver, end);
  arrivals.sort((a, b) => a.deliver - b.deliver);
  return { seed, days, end, stores, arrivals, confirmations, events, editions, stats };
}
