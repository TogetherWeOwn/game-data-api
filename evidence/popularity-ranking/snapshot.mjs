// Generated inputs for the ranking rebuild. Synthetic data only.
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const AT = Date.parse("2026-12-20T10:00:00Z");
export const NOW = AT + 7 * 60_000;
const RANK_FRESH = 26 * HOUR;
const IGDB_FRESH = 3 * DAY;

export function random(seed) {
  let state = (seed * 0x9e3779b9) >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n) => Math.floor(next() * n);
  const hex = (n) => Array.from({ length: n }, () => below(16).toString(16)).join("");
  return {
    next,
    below,
    chance: (p) => next() < p,
    pick: (items) => items[below(items.length)],
    uuid: () => `${hex(8)}-${hex(4)}-4${hex(3)}-${"89ab"[below(4)]}${hex(3)}-${hex(12)}`,
  };
}

const game = (id, name) => ({ id, slug: id, display_name: name, search_name: name });

/** The size of the real job: 20,000 tracked apps, 60,000 catalog games and 500 games a list. */
export function standard(seed, { apps = 20_000, catalog = 60_000, list = 500 } = {}) {
  const rng = random(seed);
  const games = [];
  const ids = [];
  const steamIds = [];
  const igdbIds = [];
  for (let n = 0; n < catalog; n++) {
    const id = rng.uuid();
    games.push(game(id, `game ${n}`));
    const steam = 10 * (n + 1) + rng.below(10);
    const igdb = n + 1;
    let store = id;
    if (rng.chance(0.05)) {
      store = rng.uuid();
      games.push(game(store, `store game ${n}`));
    }
    ids.push(["steam", String(steam), id, store]);
    steamIds.push(steam);
    if (rng.chance(0.03))
      ids.push(["steam", String(1_000_000 + n), id, rng.chance(0.5) ? id : null]);
    if (rng.chance(0.85)) {
      ids.push(["igdb", String(igdb), id, null]);
      igdbIds.push(igdb);
    }
    if (rng.chance(0.01)) ids.push(["igdb", String(1_000_000 + n), id, null]);
  }
  const chosen = new Set();
  while (chosen.size < apps)
    chosen.add(
      rng.chance(0.08)
        ? 2_000_000 + rng.below(1_000_000)
        : rng.chance(0.03)
          ? 1_000_000 + rng.below(catalog)
          : rng.pick(steamIds),
    );
  const tracked = [...chosen].map((appid, n) => {
    const peak = rng.chance(0.1)
      ? 0
      : Math.floor((1_500_000 * (0.7 + 0.6 * rng.next())) / (n + 1) ** 1.05);
    const age = rng.chance(0.03)
      ? RANK_FRESH + 1 + rng.below(DAY)
      : rng.below(n < 2_000 ? HOUR : DAY);
    const samples = n < 1_000 ? 48 : n < 2_000 ? 24 : 1;
    const minute = Math.floor((NOW - age) / 60_000);
    return {
      appid,
      tier: n < 1_000 ? 1 : n < 2_000 ? 2 : 3,
      sampled_at: NOW - age,
      peak_24h: peak,
      recent: JSON.stringify(
        Array.from({ length: samples }, (_, k) => [
          minute - 30 * (samples - 1 - k),
          Math.floor(peak * 0.8),
        ]),
      ),
    };
  });
  const lists = {};
  for (const type of [1, 2, 3, 4]) {
    const used = new Set();
    while (used.size < list)
      used.add(rng.chance(0.03) ? 3_000_000 + rng.below(100_000) : rng.pick(igdbIds));
    let value = 0.02;
    lists[type] = [...used].map((igdb_id) => {
      if (!rng.chance(0.05)) value *= 0.985 + 0.014 * rng.next();
      return { igdb_id, value: Number(value.toFixed(12)) };
    });
  }
  const yesterday = Object.fromEntries(
    Object.entries(lists).map(([type, entries]) => [type, drift(rng, entries, igdbIds)]),
  );
  return { seed, games, ids, apps: tracked, lists, yesterday };
}

/** The list one day earlier: other values, a few swaps, and one game in twenty was not on it. */
function drift(rng, entries, igdbIds) {
  const present = new Set(entries.map(({ igdb_id }) => igdb_id));
  const fresh = () => {
    for (;;) {
      const id = rng.pick(igdbIds);
      if (!present.has(id)) return present.add(id) && id;
    }
  };
  return entries
    .map(({ igdb_id, value }) => ({
      igdb_id: rng.chance(0.05) ? fresh() : igdb_id,
      value: value * (0.97 + 0.06 * rng.next()),
    }))
    .toSorted((a, b) => b.value - a.value);
}

/** A tiny snapshot made of edge cases. Peaks and values repeat, so most places are decided by a tie. */
export function edge(seed) {
  const rng = random(seed + 1_000_000);
  const games = Array.from({ length: 1 + rng.below(rng.pick([40, 400])) }, (_, n) =>
    game(rng.uuid(), `edge ${n}`),
  );
  const ids = new Map();
  const link = (provider, id) => {
    if (!rng.chance(0.75)) return;
    const owner = rng.pick(games).id;
    const store = rng.chance(0.4) ? null : rng.chance(0.5) ? owner : rng.pick(games).id;
    ids.set(`${provider}:${id}`, [provider, String(id), owner, store]);
  };
  for (let id = 1; id <= 60; id++) link("steam", id);
  for (let id = 1; id <= 120; id++) link("igdb", id);
  const sampledAt = () =>
    rng.pick([NOW, NOW - HOUR, NOW - RANK_FRESH, NOW - RANK_FRESH - 1, NOW - 3 * DAY]);
  const nothing = rng.chance(0.05);
  const apps = Array.from({ length: 60 }, (_, n) => n + 1)
    .filter(() => !nothing && rng.chance(0.7))
    .map((appid) => ({
      appid,
      tier: 3,
      sampled_at: sampledAt(),
      peak_24h: rng.pick([0, 1, 1, 2, 2, 3, 1_000]),
      recent: "[]",
    }));
  const lists = {};
  const yesterday = {};
  const listOf = () => {
    const used = new Set();
    const wanted = nothing ? 0 : rng.pick([0, 1, 5, 40]);
    while (used.size < wanted) used.add(1 + rng.below(60));
    let value = 1;
    return [...used].map((igdb_id) => {
      if (rng.chance(0.4)) value = Math.max(0, value - rng.next() / 5);
      return { igdb_id, value };
    });
  };
  for (const type of [1, 2, 3, 4]) {
    if (rng.chance(0.8)) yesterday[type] = listOf();
    if (rng.chance(0.6))
      lists[type] = rng.chance(0.2) && yesterday[type] ? yesterday[type] : listOf();
  }
  // Types 2 and 3 weigh the same, so other games in the same places get equal scores.
  if (lists[2] && rng.chance(0.4))
    lists[3] = lists[2].map(({ igdb_id, value }) => ({
      igdb_id: igdb_id + 60,
      value,
    }));
  return {
    seed,
    games,
    ids: [...ids.values()],
    apps,
    lists,
    yesterday,
    ages: Object.fromEntries(
      [1, 2, 3, 4].map((type) => [type, rng.pick([DAY, IGDB_FRESH, IGDB_FRESH + 1])]),
    ),
    rowAges: Object.fromEntries(
      [1, 2, 3, 4].map((type) => [type, rng.pick([DAY, IGDB_FRESH, IGDB_FRESH + 1])]),
    ),
    fresh: Object.fromEntries([1, 2, 3, 4].map((type) => [type, rng.chance(0.8)])),
    past: pastOf(rng, games),
  };
}

/** Earlier hours: none, one, both, late by up to three hours, or too late, with their own ties. */
function pastOf(rng, games) {
  const rows = [];
  for (const window of [DAY, 7 * DAY]) {
    if (rng.chance(0.25)) continue;
    const at = AT - window - rng.pick([0, 0, HOUR, 3 * HOUR, 4 * HOUR]);
    const subjects = new Set();
    for (let n = rng.below(30); n >= 0; n--)
      subjects.add(rng.chance(0.6) ? `game:${rng.pick(games).id}` : `steam:${1 + rng.below(60)}`);
    let score = 90;
    [...subjects].forEach((subject, index) => {
      if (rng.chance(0.6)) score = Math.round(1_000 * score * rng.next()) / 1_000;
      const [kind, id] = subject.split(/:(.*)/s);
      rows.push({
        at,
        rank: index + 1,
        subject,
        game_id: kind === "game" ? id : null,
        steam_appid: kind === "steam" ? Number(id) : null,
        score,
      });
    });
  }
  return rows;
}
