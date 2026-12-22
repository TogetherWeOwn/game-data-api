// Prototypes of a faster catalog matcher for #386. Nothing in src/ uses them.
//
// They make the same decision as src/stores/catalog-map.ts and only collect the evidence in another
// way. `batch` asks D1 for all of it in one statement. `batch-index` does the same through an index
// that also holds what the matcher needs. `memory` keeps the catalog in the Worker and asks nothing.
// esbuild sets OPTION.
import { searchName, TITLE_SLUG_MAX, titleSlug } from "../src/catalog/model.ts";
import {
  gamePlatforms,
  MAX_CANDIDATES,
  runsOnPlatform,
  storePlatform,
  terminals,
} from "../src/stores/catalog-map.ts";
import { titleVariants } from "../src/stores/title-variants.ts";

/* global OPTION */
export { storePlatform };

function catalogSlug(title) {
  const slug = titleSlug(title);
  if (titleSlug(title, Infinity) !== slug) return null;
  return slug.startsWith("game-") ? `title-${slug}` : slug;
}

function collect(hints) {
  const products = new Map();
  for (const hint of hints) {
    const product = products.get(hint.productId) ?? { ids: new Set(), titles: new Set() };
    if (hint.exactTitle) product.exact = true;
    if (hint.steamAppId) product.ids.add(`steam:${hint.steamAppId}`);
    if (hint.igdbId) product.ids.add(`igdb:${hint.igdbId}`);
    if (hint.title && searchName(hint.title)) product.titles.add(hint.title);
    if (hint.edition) product.edition = hint.edition;
    products.set(hint.productId, product);
  }
  for (const product of products.values()) {
    const titles = [...product.titles];
    product.names = titles.map(searchName);
    product.slugs = product.exact ? [] : titles.flatMap((title) => catalogSlug(title) || []);
  }
  return products;
}

const variantsOf = (product) =>
  (product.variants ??= [...product.titles].flatMap((title) =>
    titleVariants(title, product.edition),
  ));

/**
 * `evidence.id`, `.name` and `.slug` give the games a key leads to after merges. An id gives
 * undefined when the catalog lacks it. `evidence.runs` says if a game is on the platform.
 */
async function decide(products, evidence, platform) {
  const resolution = { mapped: new Map(), ambiguous: new Map() };
  const several = [];
  const settle = (productId, candidates, method) => {
    if (candidates.size === 1)
      resolution.mapped.set(productId, { gameId: [...candidates][0], method });
    else if (candidates.size > 1) several.push([productId, candidates, method]);
    return candidates.size > 0;
  };
  for (const [productId, product] of products) {
    const ids = [...product.ids].map(evidence.id).filter((games) => games !== undefined);
    if (ids.length > 0) {
      const games = new Set(ids.flat());
      if (ids.every((found) => found.length > 0) && games.size === 1)
        settle(productId, games, "id");
      continue;
    }
    const own = [...product.names.flatMap(evidence.name), ...product.slugs.flatMap(evidence.slug)];
    if (settle(productId, new Set(own), "title")) continue;
    for (const method of ["cleaned", "edition_base"]) {
      const names = variantsOf(product).filter((variant) => variant.method === method);
      const games = new Set(names.flatMap(({ name }) => evidence.name(name)));
      if (settle(productId, games, method)) break;
    }
  }
  const open = several.filter(([, candidates]) => candidates.size <= MAX_CANDIDATES);
  const runs = await evidence.runs(new Set(open.flatMap(([, games]) => [...games])), platform);
  for (const [productId, candidates] of open) {
    const games = [...candidates];
    const fits = games.filter((game) => runs.get(game) === true);
    if (games.every((game) => typeof runs.get(game) === "boolean") && fits.length === 1)
      resolution.mapped.set(productId, { gameId: fits[0], method: "platform" });
    else
      resolution.ambiguous.set(productId, {
        title: [...products.get(productId).titles][0],
        candidates: games.sort(),
      });
  }
  return resolution;
}

// ------------------------------------------------------------------------------- one D1 round trip

const NAMES_INDEX = OPTION === "batch-index" ? "games_match" : "games_search_name_all";
const byId = (tier, provider, input) => `
  SELECT ${tier}, keys.key, coalesce(games.id, ''), games.merged_into, NULL FROM json_each(${input}) AS keys
  CROSS JOIN game_external_ids AS ids ON ids.provider = '${provider}' AND ids.external_id = keys.value
  LEFT JOIN games ON games.id = ids.game_id`;
// Most records are merged once or not at all, so one join finds the end of the chain. A longer chain
// comes back with `deeper` set. Platforms come along only for a key that leads to several games.
const BATCH_SQL = `
  WITH found(tier, k, id, merged, name) AS (
    ${byId(0, "steam", "?1")} UNION ALL ${byId(1, "igdb", "?2")}
    UNION ALL
    SELECT 2, keys.key, games.id, games.merged_into, NULL FROM json_each(?3) AS keys
    CROSS JOIN games INDEXED BY ${NAMES_INDEX} ON games.search_name = keys.value
    UNION ALL
    SELECT 3, keys.key, games.id, games.merged_into,
      CASE WHEN length(keys.value) >= ${TITLE_SLUG_MAX - 1} THEN games.display_name END
    FROM json_each(?4) AS keys CROSS JOIN games ON games.slug = keys.value
  ), ends AS (
    SELECT tier, k, found.id, name, coalesce(next.id, found.id) AS game, next.merged_into IS NOT NULL AS deeper
    FROM found LEFT JOIN games AS next ON next.id = found.merged
  ), spread AS (
    SELECT *, min(game) OVER key <> max(game) OVER key AS several FROM ends WINDOW key AS (PARTITION BY tier, k)
  )
  SELECT json_group_array(json_array(tier, k, id, name, game, deeper, CASE WHEN several THEN (
    SELECT display_source || ' ' || coalesce(display_metadata->>'$.platforms', '') FROM games WHERE id = game
  ) END)) AS found FROM spread`;
const PLATFORMS_SQL = `SELECT games.id, games.display_source AS source, games.display_metadata->>'$.platforms' AS platforms
  FROM json_each(?) AS keys JOIN games ON games.id = keys.value`;

async function fromD1(db, products) {
  const all = [...products.values()];
  const list = (values) => [...new Set(values)];
  const ids = (provider) =>
    list(
      all.flatMap((product) =>
        [...product.ids].flatMap((id) =>
          id.startsWith(`${provider}:`) ? id.slice(provider.length + 1) : [],
        ),
      ),
    );
  const keys = [
    ids("steam"),
    ids("igdb"),
    list(all.flatMap((product) => [...product.names, ...variantsOf(product).map((v) => v.name)])),
    list(all.flatMap((product) => product.slugs)),
  ];
  const games = keys.map(() => new Map());
  const platforms = new Map();
  if (keys.some((values) => values.length > 0)) {
    const row = await db
      .prepare(BATCH_SQL)
      .bind(...keys.map((values) => JSON.stringify(values)))
      .first();
    const found = JSON.parse(row.found);
    const deep = list(found.flatMap(([, , id, , , deeper]) => (deeper ? id : [])));
    const ends = deep.length > 0 ? await terminals(db, deep) : new Map();
    for (const [tier, k, id, name, game, deeper, runs] of found) {
      const key = keys[tier][k];
      if (name !== null && tier === 3 && catalogSlug(name) !== key) continue;
      const led = games[tier].get(key) ?? [];
      games[tier].set(key, led);
      const end = deeper ? ends.get(id) : game;
      if (end) led.push(end);
      if (runs && !deeper) {
        const space = runs.indexOf(" ");
        platforms.set(game, [runs.slice(0, space), runs.slice(space + 1)]);
      }
    }
  }
  const [steam, igdb, names, slugs] = games;
  return {
    id: (id) => (id[0] === "s" ? steam.get(id.slice(6)) : igdb.get(id.slice(5))),
    name: (name) => names.get(name) ?? [],
    slug: (slug) => slugs.get(slug) ?? [],
    async runs(wanted, platform) {
      const missing = [...wanted].filter((game) => !platforms.has(game));
      if (missing.length > 0) {
        const { results } = await db.prepare(PLATFORMS_SQL).bind(JSON.stringify(missing)).all();
        for (const row of results) platforms.set(row.id, [row.source, row.platforms]);
      }
      return new Map(
        [...wanted].flatMap((game) => {
          const known = platforms.get(game);
          return known ? [[game, runsOnPlatform(platform, known[0], gamePlatforms(known[1]))]] : [];
        }),
      );
    },
  };
}

// ------------------------------------------------------------------------------- catalog in memory

const LOAD_STEP = 20_000;
let catalog = null;

export const forget = () => (catalog = null);
export const versionOf = () => catalog?.version;

/** Every name, slug, merge, platform and store id the matcher can ask for. */
async function load(db) {
  const version = await db.prepare("SELECT version FROM catalog_version").first("version");
  const games = [];
  const at = new Map();
  const names = new Map();
  const slugs = new Map();
  const ids = new Map();
  const push = (map, key, value) => {
    const known = map.get(key);
    if (known === undefined) map.set(key, value);
    else if (typeof known === "number") map.set(key, [known, value]);
    else known.push(value);
  };
  for (let after = 0; ;) {
    const row = await db
      .prepare(
        `SELECT max(row) AS last, json_group_array(json_array(id, search_name, slug, long, merged_into, display_source, platforms)) AS page
         FROM (SELECT rowid AS row, id, search_name, CASE WHEN slug NOT LIKE 'game-%' THEN slug END AS slug,
           CASE WHEN length(slug) >= ${TITLE_SLUG_MAX - 1} THEN display_name END AS long, merged_into, display_source, display_metadata->>'$.platforms' AS platforms
           FROM games WHERE rowid > ?1 ORDER BY rowid LIMIT ${LOAD_STEP})`,
      )
      .bind(after)
      .first();
    for (const [id, name, slug, long, merged, source, platforms] of JSON.parse(row.page)) {
      const n = games.length;
      const listed = gamePlatforms(platforms);
      games.push({
        id,
        merged,
        pc: runsOnPlatform("pc", source, listed),
        mac: runsOnPlatform("mac", source, listed),
      });
      at.set(id, n);
      push(names, name, n);
      if (slug && (long === null || catalogSlug(long) === slug)) push(slugs, slug, n);
    }
    if (row.last === null) break;
    after = row.last;
  }
  for (let after = ["", ""]; ;) {
    const row = await db
      .prepare(
        `SELECT json_group_array(json_array(provider, external_id, game_id)) AS page FROM (
           SELECT provider, external_id, game_id FROM game_external_ids
           WHERE provider IN ('igdb', 'steam') AND (provider, external_id) > (?1, ?2)
           ORDER BY provider, external_id LIMIT ${LOAD_STEP})`,
      )
      .bind(...after)
      .first();
    const page = JSON.parse(row.page);
    for (const [provider, id, game] of page) ids.set(`${provider}:${id}`, at.get(game));
    if (page.length < LOAD_STEP) break;
    after = page.at(-1).slice(0, 2);
  }
  return { version, games, at, names, slugs, ids };
}

function fromMemory({ games, at, names, slugs, ids }) {
  const end = (n) => {
    for (let hops = 0; hops <= 32; hops++) {
      const { id, merged } = games[n];
      if (merged === null) return id;
      n = at.get(merged);
    }
    return undefined;
  };
  const ends = (found) => (found === undefined ? [] : [found].flat().flatMap((n) => end(n) ?? []));
  return {
    id: (id) => (ids.has(id) ? ends(ids.get(id)) : undefined),
    name: (name) => ends(names.get(name)),
    slug: (slug) => ends(slugs.get(slug)),
    runs: (wanted, platform) =>
      new Map([...wanted].map((game) => [game, games[at.get(game)][platform]])),
  };
}

export async function resolveCatalogMatches(db, hints, platform = "pc") {
  const products = collect(hints);
  if (OPTION === "memory") catalog ??= await load(db);
  const evidence = OPTION === "memory" ? fromMemory(catalog) : await fromD1(db, products);
  return decide(products, evidence, platform);
}
