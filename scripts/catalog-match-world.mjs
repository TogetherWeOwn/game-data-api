// Synthetic catalogs and store pages for #386. Every title is made up.
//
// A listing starts from a release that the world picks. The label is that release, so it never comes
// from the matcher. This file imports nothing from src/ for the same reason.

export const PC = "PC (Microsoft Windows)";
const CONSOLES = [
  "PlayStation 4",
  "PlayStation 5",
  "Xbox One",
  "Xbox Series X|S",
  "Nintendo Switch",
];
const GENRES = ["Adventure", "Role-playing (RPG)", "Shooter", "Puzzle", "Strategy", "Indie"];
const SYLLABLES =
  "ka lo ven tor mi ra shel dun or ith bel ga no ru wick far el sto pra zen ul cor hav min tes ob lar quin dre sy vor am pel gri son tal ex ur bri mo".split(
    " ",
  );
const NOUNS =
  "Harbor Tide Ember Hollow Reach Crown Signal Orchard Vale Engine Choir Meridian Garden Winter Circuit Lantern Throne Drift Archive Spire".split(
    " ",
  );
/** Editions the catalog lists as games of their own when they exist, next to an older original. */
const REMASTERS = [
  " Remastered",
  ": Definitive Edition",
  " HD",
  ": Director's Cut",
  ": Enhanced Edition",
  ": Anniversary Edition",
];
/** Editions that sell the same release with extras. */
const EDITIONS = ["Deluxe Edition", "Gold Edition", "Ultimate Edition", "Premium Edition"];

/** Listings per 1,000 on a normal page. An assumption, the same for every option. */
const NORMAL = {
  plain: 480,
  mark: 60,
  dash: 40,
  tag: 40,
  edition: 110,
  ownEdition: 10,
  ownEditionPlain: 5,
  remaster: 30,
  original: 30,
  remasterMissing: 10,
  twinConsole: 20,
  twinPc: 15,
  twinUnknown: 5,
  twinNew: 5,
  crowd: 1,
  region: 14,
  collection: 5,
  bundleMisfiled: 5,
  bundle: 25,
  extra: 40,
  extraMisfiled: 10,
  missing: 40,
};
const HARD = Object.fromEntries(
  Object.keys(NORMAL)
    .filter((name) => !["plain", "mark", "dash", "tag"].includes(name))
    .map((name) => [name, name === "crowd" ? 10 : 50]),
);

export const PAGES = {
  ids: { products: 400, linker: "reseller", mix: NORMAL, ids: 0.9 },
  titles: { products: 400, linker: "reseller", mix: NORMAL, ids: 0 },
  exact: { products: 90, linker: "reseller", mix: NORMAL, ids: 0, exact: true },
  store: { products: 100, linker: "store", mix: NORMAL, ids: 0 },
  small: { products: 20, linker: "reseller", mix: NORMAL, ids: 0, exact: true },
  hard: { products: 100, linker: "reseller", mix: HARD, ids: 0 },
};

export function random(seed) {
  let state = (seed * 0x9e3779b1) >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const below = (count) => Math.floor(next() * count);
  return { next, below, pick: (items) => items[below(items.length)], chance: (p) => next() < p };
}

const capital = (text) => text[0].toUpperCase() + text.slice(1);
const plainSlug = (text) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/**
 * `size` counts IGDB games. Steam and GOG records come on top, most of them merged into an IGDB game,
 * so the `games` table ends up about 1.55 times as large.
 */
export function buildWorld({ seed, size = 70_000 }) {
  const rng = random(seed);
  const used = new Set();
  const word = () =>
    capital(Array.from({ length: 2 + rng.below(3) }, () => rng.pick(SYLLABLES)).join(""));
  const freshName = () => {
    for (;;) {
      const shape = rng.below(10);
      const name =
        shape < 3
          ? `${word()} ${word()}`
          : shape < 5
            ? `${word()} ${rng.pick(NOUNS)}`
            : shape < 7
              ? `${word()}: ${rng.pick(NOUNS)} of ${word()}`
              : shape < 8
                ? `The ${rng.pick(NOUNS)} of ${word()}`
                : shape < 9
                  ? `${word()}’s ${rng.pick(NOUNS)}`
                  : `${word()} ${word()} ${2 + rng.below(6)}`;
      const key = name.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (used.has(key)) continue;
      used.add(key);
      return name;
    }
  };

  const igdb = [];
  const steam = [];
  const gog = [];
  let nextSteam = 1_000_000;
  let nextGog = 1_200_000_000;
  const games = [];
  /** One IGDB game. A PC game may also have a Steam or GOG record, which IGDB links to it. */
  const add = (name, { platforms, steamChance = 0.75 } = {}) => {
    const id = String(10_000 + igdb.length);
    const onPc = platforms ? platforms.includes(PC) : rng.chance(0.75);
    const listed = platforms ?? [
      ...(onPc ? [PC] : []),
      ...CONSOLES.filter(() => rng.chance(onPc ? 0.25 : 0.4)),
    ];
    const known = platforms ?? (listed.length > 0 ? listed : [rng.pick(CONSOLES)]);
    const external = [];
    const game = { ref: `igdb:${id}`, name, steam: null };
    if (onPc && rng.chance(steamChance)) {
      const appId = String((nextSteam += 10));
      const style = rng.below(10);
      const storeName =
        style === 0
          ? name.replace(/^(\S+)/, "$1™")
          : style === 1
            ? name.replace(": ", " - ")
            : name;
      steam.push({ external_id: appId, name: storeName });
      external.push({ provider: "steam", external_id: appId });
      game.steam = appId;
    } else if (onPc && rng.chance(0.1)) {
      const productId = String((nextGog += 7));
      gog.push({ external_id: productId, name });
      external.push({ provider: "gog", external_id: productId });
    }
    const image = () => `${rng.pick(["co", "sc", "ar"])}${(rng.below(1e9) + 1e8).toString(36)}`;
    igdb.push({
      external_id: id,
      name,
      metadata: {
        first_release_date: 600_000_000 + rng.below(1_200_000_000),
        genres: GENRES.filter(() => rng.chance(0.3)),
        platforms: known,
        cover_image_id: image(),
        screenshot_image_ids: Array.from({ length: rng.below(9) }, image),
        igdb_game_url: `https://www.igdb.com/games/${plainSlug(name)}-${id}`,
      },
      external_ids: external,
      app_store_ids: [],
    });
    games.push(game);
    return game;
  };

  const pools = {
    plain: [],
    ownEdition: [],
    remaster: [],
    twinConsole: [],
    twinPc: [],
    twinUnknown: [],
    crowd: [],
    collection: [],
  };
  while (igdb.length < size) {
    const roll = rng.below(1000);
    const name = freshName();
    if (roll < 780) {
      const game = add(name);
      if (igdb.at(-1).metadata.platforms.includes(PC)) pools.plain.push(game);
    } else if (roll < 840) {
      const original = add(name, { platforms: [PC] });
      const remaster = add(`${name}${rng.pick(REMASTERS)}`, {
        platforms: [PC, "PlayStation 5"],
        steamChance: 0.8,
      });
      pools.remaster.push({ original, remaster });
    } else if (roll < 870) {
      const base = add(name, { platforms: [PC] });
      const edition = rng.pick(EDITIONS);
      const own = add(`${name}: ${edition}`, { platforms: [PC], steamChance: 0.8 });
      pools.ownEdition.push({ base, own, edition });
    } else if (roll < 910) {
      const pcGame = add(name, { platforms: [PC] });
      add(name, { platforms: [rng.pick(CONSOLES)] });
      pools.twinConsole.push(pcGame);
    } else if (roll < 945) {
      pools.twinPc.push(
        rng.pick([add(name, { platforms: [PC] }), add(name, { platforms: [PC, "PlayStation 5"] })]),
      );
    } else if (roll < 965) {
      const pcGame = add(name, { platforms: [PC] });
      add(name, { platforms: [] });
      pools.twinUnknown.push(pcGame);
    } else if (roll < 967) {
      pools.crowd.push(Array.from({ length: 9 }, () => add(name, { platforms: [PC] }))[4]);
    } else if (roll < 985) {
      add(name, { platforms: [PC] });
      add(`${name} II`, { platforms: [PC] });
      pools.collection.push(add(`${name} Collection`, { platforms: [PC], steamChance: 0.8 }));
    } else {
      const only = { external_id: String((nextSteam += 10)), name };
      steam.push(only);
      pools.plain.push({ ref: `steam:${only.external_id}`, name, steam: only.external_id });
    }
  }

  const some = (game, title, more = {}) => ({
    game,
    title,
    means: [game.ref],
    known: true,
    ...more,
  });
  const none = (title, more = {}) => ({ title, means: [], known: true, ...more });
  /** Each recipe picks a release and writes the listing a store would show for it. */
  const recipes = {
    plain: () => {
      const game = rng.pick(pools.plain);
      return some(game, rng.chance(0.1) ? game.name.toUpperCase() : game.name);
    },
    mark: () => {
      const game = rng.pick(pools.plain);
      return some(game, game.name.replace(/^(\S+)/, rng.pick(["$1™", "$1®"])));
    },
    dash: () => {
      const game = rng.pick(pools.plain);
      return some(game, game.name.replace(": ", " - ").replace("’", "'"));
    },
    tag: () => {
      const game = rng.pick(pools.plain);
      return some(game, game.name + rng.pick([" (PC)", " (Steam)", " - PC", " Steam Key"]));
    },
    edition: () => {
      const game = rng.pick(pools.plain);
      const edition = rng.pick(EDITIONS);
      return some(game, `${game.name}${rng.pick([" ", " - ", ": "])}${edition}`, {
        kind: "edition",
        edition,
        parentSlug: rng.chance(0.5) ? plainSlug(game.name) : undefined,
        // The store's id is that of the edition's package, which the catalog lacks.
        steam: null,
      });
    },
    ownEdition: () => {
      const { own, edition } = rng.pick(pools.ownEdition);
      return some(own, own.name, { kind: "edition", edition });
    },
    ownEditionPlain: () => {
      const { own, edition } = rng.pick(pools.ownEdition);
      return some(own, own.name.replace(`: ${edition}`, ` ${edition}`), {
        kind: "edition",
        edition,
      });
    },
    remaster: () => {
      const { remaster } = rng.pick(pools.remaster);
      return some(remaster, rng.chance(0.3) ? remaster.name.replace(": ", " - ") : remaster.name);
    },
    original: () => {
      const { original } = rng.pick(pools.remaster);
      return some(original, original.name);
    },
    remasterMissing: () => none(rng.pick(pools.plain).name + rng.pick(REMASTERS)),
    twinConsole: () => {
      const game = rng.pick(pools.twinConsole);
      return some(game, game.name);
    },
    twinPc: () => {
      const game = rng.pick(pools.twinPc);
      return some(game, game.name, { known: false });
    },
    twinUnknown: () => {
      const game = rng.pick(pools.twinUnknown);
      return some(game, game.name, { known: false });
    },
    twinNew: () => none(rng.pick(pools.plain).name, { known: false }),
    crowd: () => {
      const game = rng.pick(pools.crowd);
      return some(game, game.name, { known: false });
    },
    region: () => {
      const game = rng.pick(pools.plain);
      return some(game, game.name + rng.pick([" (EU)", " (ROW)", " (US)", " EMEA"]));
    },
    collection: () => {
      const game = rng.pick(pools.collection);
      return some(game, game.name);
    },
    bundleMisfiled: () =>
      none(`${rng.pick(pools.plain).name} + ${rng.pick(pools.plain).name} Bundle`),
    bundle: () => none(`${rng.pick(pools.plain).name} Bundle`, { kind: "bundle" }),
    extra: () => none(`${rng.pick(pools.plain).name} - Season Pass`, { kind: "dlc" }),
    extraMisfiled: () =>
      none(rng.pick(pools.plain).name + rng.pick([" - Season Pass", " Original Soundtrack"])),
    missing: () => none(freshName()),
  };

  const page = (name, index) => {
    const { products, mix, ids, exact } = PAGES[name];
    const total = Object.values(mix).reduce((sum, weight) => sum + weight, 0);
    return Array.from({ length: products }, (_, n) => {
      let at = rng.below(total);
      const group = Object.keys(mix).find((key) => (at -= mix[key]) < 0);
      const made = recipes[group]();
      const kind = made.kind ?? "game";
      const appId = made.steam === null ? null : made.game?.steam;
      const byId = appId && rng.chance(ids);
      const { means } = made;
      return {
        productId: `${name}-${index}-${n}`,
        group,
        kind,
        title: made.title,
        ...(made.edition && { edition: made.edition }),
        ...(byId && { steamAppId: appId }),
        ...(exact && { exactTitle: true }),
        slug: plainSlug(made.title),
        ...(made.parentSlug && { parentSlug: made.parentSlug }),
        means,
        known: made.known || Boolean(byId),
      };
    });
  };

  return { seed, size, igdb, steam, gog, games, rng, page };
}

/** What a linker passes on for a listing: nothing but the id when it is not a game. */
export function hintOf({ productId, kind, title, edition, steamAppId, igdbId, exactTitle }) {
  if (kind !== "game" && kind !== "edition") return { productId };
  return { productId, title, edition, steamAppId, igdbId, exactTitle };
}

export function productOf({ productId, kind, title, edition, slug, parentSlug }) {
  if (kind !== "game" && kind !== "edition") return { productId };
  return { productId, title, edition, slug, parentSlug };
}

/** `answer` is a catalog reference such as `igdb:12`, or null. Any of its references may be the label. */
export function judge({ means, known }, answers) {
  if (answers.length > 0) return means.some((ref) => answers.includes(ref)) ? "right" : "false";
  if (means.length > 0 && known) return "missed";
  return means.length > 0 ? "held" : "right";
}
