import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { importIgdbGames, importStoreGames } from "../../src/catalog/repository";
import { linkResellerProducts } from "../../src/catalog/resellerlinks";
import { linkStoreProducts } from "../../src/catalog/storelinks";
import identities from "../fixtures/catalog/identities.jsonl?raw";
import { migrate } from "../helpers";

interface Game {
  id: string;
  name: string;
  released: number | null;
  platforms: string[];
  steam?: string;
}

interface Listing {
  kind: string;
  title?: string;
  edition?: string;
  slug?: string;
  parentSlug?: string;
  steamAppId?: string;
  igdbId?: string;
  exactTitle?: boolean;
}

interface Case {
  id: string;
  store: string;
  listing: Listing[];
  /** The release on sale. Empty when the catalog lacks it. */
  means: string[];
  /** Whether the listing says enough to find it. */
  known: boolean;
}

const rows = identities
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
const games: Game[] = rows.filter((row) => row.set === "game");
/** Steam apps, with the name Steam has for them. */
const stores: { id: string; name: string }[] = rows.filter((row) => row.set === "store");
/** From the #387 report. */
const cases: Case[] = rows.filter((row) => row.set === "case");
const controls: Case[] = rows.filter((row) => row.set === "control");

const products = (wanted: string) =>
  [...cases, ...controls]
    .filter((one) => one.store === wanted)
    .flatMap((one) =>
      one.listing.map(({ kind, ...listing }) =>
        kind === "game" || kind === "edition"
          ? { productId: one.id, ...listing }
          : { productId: one.id },
      ),
    );

const linked = new Map<string, string[]>();

beforeAll(async () => {
  await migrate();
  const storeName = new Map(stores.map((row) => [row.id, row.name]));
  const own = games.flatMap((game) =>
    game.steam ? [{ external_id: game.steam, name: storeName.get(game.steam) ?? game.name }] : [],
  );
  const known = new Set(own.map((row) => row.external_id));
  await importStoreGames(env.DB, "steam", [
    ...own,
    ...stores.flatMap((row) =>
      known.has(row.id) ? [] : [{ external_id: row.id, name: row.name }],
    ),
  ]);
  await importIgdbGames(
    env.DB,
    games.map((game) => ({
      external_id: game.id,
      name: game.name,
      metadata: {
        first_release_date: game.released === null ? null : Date.UTC(game.released, 5) / 1000,
        genres: [],
        platforms: game.platforms,
      },
      external_ids: game.steam ? [{ provider: "steam" as const, external_id: game.steam }] : [],
    })),
  );
  await linkResellerProducts(env.DB, "gmg", products("pc"), 1);
  await linkStoreProducts(env.DB, "macgamestore", products("mac"), 1);
  await linkStoreProducts(env.DB, "fanatical", products("fanatical"), 1);
  const { results } = await env.DB.prepare(
    `SELECT link.external_id AS id, ref.provider || ':' || ref.external_id AS ref
     FROM game_external_ids AS link
     JOIN games ON games.id = link.game_id
     JOIN game_external_ids AS ref ON ref.game_id = coalesce(games.merged_into, games.id)
     WHERE link.provider IN ('gmg', 'macgamestore', 'fanatical') AND ref.provider IN ('igdb', 'steam')`,
  ).all<{ id: string; ref: string }>();
  for (const { id, ref } of results) linked.set(id, [...(linked.get(id) ?? []), ref]);
});

/** Cases with the wrong game, or with none although the listing says enough. */
const wrong = (group: Case[]) =>
  Object.fromEntries(
    group.flatMap(({ id, means, known }) => {
      const game = linked.get(id);
      if (game === undefined) return means.length > 0 && known ? [[id, "missed"]] : [];
      return means.some((ref) => game.includes(ref)) ? [] : [[id, game.join(" ")]];
    }),
  );

it("links a listing to the release it sells, or to nothing when it does not say which", () => {
  // The title of this new game is all a store gives, and it is also the title of a 1994 PC game.
  expect(wrong(cases)).toEqual({ "lantern-keep-new": "igdb:1007" });
});

it("keeps close names apart", () => {
  expect(wrong(controls)).toEqual({});
});

it("leaves a listing open for review when several games fit, or only one on retired consoles", async () => {
  const { results } = await env.DB.prepare(
    "SELECT external_id AS id, json_array_length(candidates) AS games FROM catalog_map_review",
  ).all<{ id: string; games: number }>();
  expect(Object.fromEntries(results.map((row) => [row.id, row.games]))).toEqual({
    "ashfall-2016": 1,
    "harbor-deluxe": 2,
    "harbor-eu": 2,
    "harbor-new": 2,
    "marrow-undated": 2,
    "mirefall-remake": 2,
    nettle: 1,
    nightrail: 2,
    "quarry-deluxe": 1,
    "quarry-mac": 1,
    "quarry-new": 1,
    "quarry-store": 1,
  });
});

type Row = Omit<Listing, "kind">;
const CINDER_VALE = { steamAppId: "500020" };
const BRIAR_SAGA = { steamAppId: "500036" };
let lastId = 0;

function gameOf(store: string, productId: string) {
  return env.DB.prepare(
    `SELECT games.display_name AS name FROM game_external_ids AS link
     JOIN games ON games.id = link.game_id WHERE link.provider = ? AND link.external_id = ?`,
  )
    .bind(store, productId)
    .first<string>("name");
}

/** The game of a product after its rows arrive on these pages, next to rows of other products. */
async function linkOf(pages: { own: Row[]; before?: Row[]; after?: Row[] }[]) {
  const store = pages.some((page) => page.own.some((row) => row.parentSlug))
    ? "fanatical"
    : "gamesplanet";
  const newId = () => `${store === "fanatical" ? "pack" : "9"}-${++lastId}`;
  const productId = newId();
  const others = (rows: Row[] = []) => rows.map((row) => ({ productId: newId(), ...row }));
  for (const [at, { own, before, after }] of pages.entries()) {
    const page = [
      ...others(before),
      ...own.map((row) => ({ productId, ...row })),
      ...others(after),
    ];
    if (store === "fanatical") await linkStoreProducts(env.DB, store, page, at + 2);
    else await linkResellerProducts(env.DB, store, page, at + 2);
  }
  return gameOf(store, productId);
}

/** Every game a product gets, with its rows in both orders and a game of the packs below around it. */
async function linksOf(...rows: Row[]) {
  const near = [{ title: "Briar Saga" }];
  const links = new Set<string | null>();
  for (const own of [rows, rows.toReversed()])
    for (const pages of [
      [{ own }],
      [{ own, after: near }],
      [{ own, before: near }],
      [{ own: [], before: near }, { own }],
      [{ own }, { own: [], before: near }],
    ])
      links.add(await linkOf(pages));
  return [...links];
}

it.each([
  "Cinder Vale + Briar Saga Pack",
  "Cinder Vale+ Briar Saga Pack",
  "Cinder Vale +Briar Saga Pack",
  "Cinder Vale+Briar Saga",
  "Cinder Vale™ ＋ Briar Saga® Pack (EU)",
  "Cinder Vale Deluxe Edition + Briar Saga Deluxe Edition",
  "Briar Saga+ Cinder Vale Bundle",
  "Cinder Vale + Briar Saga (Double Pack)",
  "Cinder Vale + Briar Saga Value Bundle",
])("does not link %s to one of its games", async (title) => {
  expect(await linksOf({ title, ...CINDER_VALE })).toEqual([null]);
  expect(await linksOf({ title, ...BRIAR_SAGA })).toEqual([null]);
  expect(await linksOf({ title, ...CINDER_VALE }, { title, ...BRIAR_SAGA })).toEqual([null]);
  expect(await linksOf({ title, parentSlug: "cinder-vale" })).toEqual([null]);
  expect(await linksOf({ title, parentSlug: "briar-saga" })).toEqual([null]);
  for (const [first, second] of [
    [CINDER_VALE, BRIAR_SAGA],
    [BRIAR_SAGA, CINDER_VALE],
  ])
    expect(
      await linkOf([{ own: [{ title, ...first }] }, { own: [{ title, ...second }] }]),
    ).toBeNull();
});

it.each<[string, Row]>([
  ["Briar Saga I+II", BRIAR_SAGA],
  ["Briar Saga 1 + 2 Pack", { parentSlug: "briar-saga" }],
  ["Briar Saga 1 + 2 Pack", { steamAppId: "500037" }],
  ["Briar Saga I + II Remastered", BRIAR_SAGA],
  ["Briar Saga I + II Deluxe Edition", BRIAR_SAGA],
  ["Briar Saga II + Briar Saga", BRIAR_SAGA],
  ["Cinder Vale + Briar Saga + Quillon", BRIAR_SAGA],
  ["Veilbound + Veilbound: Ultimate Edition", { steamAppId: "500031" }],
  ["Cinder Vale Remastered + Cinder Vale Pack", CINDER_VALE],
  ["Cinder Vale+Lumen+", CINDER_VALE],
  ["Cinder Vale + Otters + Robots", { parentSlug: "cinder-vale" }],
  ["Cinder Vale + Briar Saga Harvest Edition", { ...CINDER_VALE, edition: "Harvest Edition" }],
  ["Cinder Vale + Briar Saga Pack", { steamAppId: "500021" }],
  ["Cinder Vale + Briar Saga Pack", { parentSlug: "cinder-vale-remastered" }],
  ["Briar Saga + Veilbound", { steamAppId: "500032" }],
  ["Briar Saga + Veilbound", { igdbId: "2014" }],
  ["Briar Saga I + II Double Pack", BRIAR_SAGA],
  ["Cinder Vale + Briar Saga Twin Pack", { steamAppId: "500021" }],
  ["Cinder Vale + Briar Saga Twin Pack", { parentSlug: "cinder-vale-remastered" }],
])("does not link %s with %o", async (title, evidence) => {
  expect(await linksOf({ title, ...evidence })).toEqual([null]);
});

it("does not choose between ids when the title names only one of their games", async () => {
  const title = "Cinder Vale + Briar Saga Pack";
  expect(await linksOf({ title, ...CINDER_VALE }, { title, steamAppId: "500031" })).toEqual([null]);
});

it("does not choose between the ids of a game and its remaster on an add-on listing", async () => {
  const title = "Cinder Vale + Season Pass Bundle";
  expect(await linksOf({ title, ...CINDER_VALE }, { title, steamAppId: "500021" })).toEqual([null]);
});

it("knows a pack by a second game that only IGDB has", async () => {
  const title = "Cinder Vale+ Quillon";
  expect(await linksOf({ title, ...CINDER_VALE })).toEqual([null]);
  expect(await linksOf({ title, parentSlug: "cinder-vale" })).toEqual([null]);
});

it.each([
  ["Cinder Vale", "500020", "cinder-vale"],
  ["Cinder Vale Remastered", "500021", "cinder-vale-remastered"],
])("knows a pack when another row has the name %s", async (title, steamAppId, parentSlug) => {
  const pack = { title: "Cinder Vale + Briar Saga Pack" };
  expect(await linksOf(pack, { title, steamAppId })).toEqual([null]);
  expect(await linksOf(pack, { title })).toEqual([null]);
  expect(await linksOf(pack, { title, parentSlug })).toEqual([null]);
});

it.each(["Double Pack", "Twin Pack", "(Double Pack)", "Mega Pack", "Value Bundle"])(
  "knows a pack with the label %s next to a row for the remaster",
  async (label) => {
    const pack = { title: `Cinder Vale + Briar Saga ${label}` };
    const remaster = { title: "Cinder Vale (Remastered)" };
    expect(await linksOf(pack, remaster)).toEqual([null]);
    expect(await linksOf(pack, { ...remaster, steamAppId: "500021" })).toEqual([null]);
    expect(await linksOf(pack, { ...remaster, parentSlug: "cinder-vale-remastered" })).toEqual([
      null,
    ]);
  },
);

it.each(["Cinder Vale + Moss Grove Bundle", "Cinder Vale & Briar Saga Double Pack"])(
  "keeps the remaster that an id or a parent gives next to a row for %s",
  async (title) => {
    const remaster = { title: "Cinder Vale (Remastered)" };
    for (const evidence of [{ steamAppId: "500021" }, { parentSlug: "cinder-vale-remastered" }])
      expect(await linksOf({ ...remaster, ...evidence }, { title })).toEqual([
        "Cinder Vale Remastered",
      ]);
  },
);

it("judges the rows of a product together however long the page is", async () => {
  const others = Array.from({ length: 400 }, (_, n) => ({ productId: `other-${n}` }));
  const pack = { productId: "long-page", title: "Cinder Vale + Briar Saga Pack" };
  const game = { productId: "long-page", title: "Cinder Vale", parentSlug: "cinder-vale" };
  await linkStoreProducts(env.DB, "fanatical", [pack, ...others, game], 2);
  expect(await gameOf("fanatical", "long-page")).toBeNull();
});

it.each<[string, Row, string]>([
  ["Otters + Robots", { steamAppId: "510018" }, "Otters + Robots"],
  ["Otters+Robots Gold Edition", { steamAppId: "510018" }, "Otters + Robots"],
  ["Otters +Robots", { parentSlug: "otters-robots" }, "Otters + Robots"],
  ["Moss+ Deluxe Edition", { steamAppId: "510016" }, "Moss+"],
  ["Cinder Vale+ Ashen Shore", CINDER_VALE, "Cinder Vale"],
  ["Cinder Vale +Ashen Shore", { parentSlug: "cinder-vale" }, "Cinder Vale"],
  ["Cinder Vale + Cinder Vale Deluxe Edition", CINDER_VALE, "Cinder Vale"],
  ["Cinder Vale + Cinder Vale Season Pass", { parentSlug: "cinder-vale" }, "Cinder Vale"],
  ["Far Meadow 6+Season Pass", { steamAppId: "500030" }, "Far Meadow 6"],
  ["Briar Saga: Complete Edition", BRIAR_SAGA, "Briar Saga"],
  ["Briar Saga: Both Games Bundle", { igdbId: "1035" }, "Briar Saga Collection"],
  ["Dunes I + II", { steamAppId: "510019" }, "Dunes I + II"],
  ["Cinder Vale", { ...CINDER_VALE, igdbId: "1020" }, "Cinder Vale"],
  ["Cinder Vale + Ashen Shore", { steamAppId: "500021" }, "Cinder Vale Remastered"],
  ["Cinder Vale + Cinder Vale Deluxe Edition", { steamAppId: "500021" }, "Cinder Vale Remastered"],
  ["Briar Saga I + II", { igdbId: "1035" }, "Briar Saga Collection"],
  ["Veilbound Bundle", { steamAppId: "500032" }, "Veilbound: Ultimate Edition"],
  ["Cinder Vale + Season Pass Bundle", { steamAppId: "500021" }, "Cinder Vale Remastered"],
  [
    "Cinder Vale + Soundtrack Bundle",
    { parentSlug: "cinder-vale-remastered" },
    "Cinder Vale Remastered",
  ],
  ["Cinder Vale + DLC Bundle", CINDER_VALE, "Cinder Vale"],
  ["Cinder Vale + Cinder Vale Weapon Skin Pack", CINDER_VALE, "Cinder Vale"],
  ["Cinder Vale + DLC Bundle", { parentSlug: "cinder-vale" }, "Cinder Vale"],
  ["Veilbound + Soundtrack Bundle", { steamAppId: "500032" }, "Veilbound: Ultimate Edition"],
])("links %s with %o to %s", async (title, evidence, name) => {
  expect(await linksOf({ title, ...evidence })).toEqual([name]);
  expect(await linksOf({ title, ...evidence }, { title })).toEqual([name]);
});

const addGame = (id: string, name: string, platforms: string[]) =>
  importIgdbGames(env.DB, [
    {
      external_id: id,
      name,
      metadata: { first_release_date: null, genres: [], platforms },
      external_ids: [],
    },
  ]);

it("keeps every word when inferring a missing subtitle separator", async () => {
  const pc = ["PC (Microsoft Windows)"];
  await addGame("9101", "Blue River: Dawn", pc);
  await addGame("9102", "Blue River: Dawn Remastered", pc);
  await addGame("9103", "Blue: Dawn Gold Edition", pc);
  await addGame("9104", "星の海： 序章", pc);
  await addGame("9105", "Blue Dawn", pc);
  for (const [title, name] of [
    ["Blue River Dawn", "Blue River: Dawn"],
    ["Blue River Dawn Remastered", "Blue River: Dawn Remastered"],
    ["Blue Dawn Gold Edition", "Blue: Dawn Gold Edition"],
    ["星の海 序章", "星の海： 序章"],
  ])
    expect(await linkOf([{ own: [{ title, exactTitle: true }] }])).toBe(name);
  for (const title of [
    "Blue River",
    "Dust Origins (2014)",
    "Blue River Dawn HD",
    "Blue River Dawn + Quillon",
    "Blue River Dawn Bundle",
    "Blue River Dawn+",
    "星の海 終章",
    "星の海序章",
    "Мираж Blue River Dawn",
  ])
    expect(await linkOf([{ own: [{ title }] }]), title).toBeNull();
});

it("requires a single compatible release across all subtitle splits and spellings", async () => {
  const pc = ["PC (Microsoft Windows)"];
  const title = "Red Moon Rising";
  const match = () => linkOf([{ own: [{ title }] }]);
  await addGame("9111", "Red: Moon Rising", ["PlayStation 5"]);
  expect(await match()).toBeNull();
  await addGame("9112", "Red Moon: Rising", pc);
  expect(await match()).toBe("Red Moon: Rising");
  await addGame("9113", "Red - Moon Rising", []);
  expect(await match()).toBeNull();
  await addGame("9113", "Red - Moon Rising", pc);
  expect(await match()).toBeNull();
  await addGame("9114", title, pc);
  expect(await match()).toBe(title);
});

it("does not pick a release when a punctuated name is reused", async () => {
  await addGame("9121", "Dust: Origins", ["PC (Microsoft Windows)"]);
  expect(await linkOf([{ own: [{ title: "Dust Origins" }] }])).toBeNull();
});

it("does not take the only game of a pack that is on the platform of the store", async () => {
  await addGame("9001", "Cinder Vale + Briar Saga", ["PlayStation 4"]);
  expect(await linksOf({ title: "Cinder Vale + Briar Saga" }, { title: "Cinder Vale" })).toEqual([
    null,
  ]);
});

it("knows the first game of a pack by a number in another style", async () => {
  await addGame("9002", "Tarn I", []);
  expect(await linksOf({ title: "Tarn 1+2", igdbId: "9002" })).toEqual([null]);
});

it.each([
  ["9003", "Briar Saga II Remastered"],
  ["9004", "Briar Saga II: Game of the Year Edition"],
])("knows the second game of a pack by its release %s, %s", async (igdbId, name) => {
  await addGame(igdbId, name, []);
  expect(await linksOf({ title: "Briar Saga I + II", igdbId })).toEqual([null]);
});

const PACK = "Quillon + Cinder Vale";
const addPack = () => importStoreGames(env.DB, "steam", [{ external_id: "510099", name: PACK }]);

it.each([
  "Quillon & Cinder Vale",
  "Quillon | Cinder Vale",
  "Quillon - Cinder Vale",
  "Quillon Cinder Vale",
  "Quillon+Cinder Vale",
])("knows the entry of a pack that a store writes as %s", async (title) => {
  await addPack();
  expect(await linksOf({ title })).toEqual([PACK]);
  for (const plain of ["Cinder Vale Remastered Steam Key", "Cinder Vale Deluxe Edition"])
    expect(await linksOf({ title }, { title: plain })).toEqual([PACK]);
});

it.each([
  "Quillon + Cinder Vale Bundle",
  "Quillon + Cinder Vale (Bundle)",
  "Quillon+Cinder Vale Double Bundle",
])("keeps the entry of a pack for %s", async (title) => {
  await addPack();
  expect(await linksOf({ title, steamAppId: "510099" })).toEqual([PACK]);
  expect(await linksOf({ title, parentSlug: "quillon-cinder-vale" })).toEqual([PACK]);
  expect(await linksOf({ title }, { title: PACK })).toEqual([PACK]);
});

it("keeps a Japanese edition whose slug is that of the game next to an add-on row", async () => {
  const edition = { title: "Cinder Vale Remastered 豪華版" };
  for (const title of ["Cinder Vale + Season Pass", "Cinder Vale Remastered + Soundtrack Bundle"])
    expect(await linksOf(edition, { title })).toEqual(["Cinder Vale Remastered"]);
});

it("keeps the store's own edition name next to an add-on row", async () => {
  const edition = { title: "Cinder Vale Harvest Edition", edition: "Harvest Edition" };
  expect(await linksOf(edition, { title: "Cinder Vale + Season Pass" })).toEqual(["Cinder Vale"]);
});
