import { describe, expect, it } from "vitest";
import { z } from "zod";
import snapshot from "../docs/evidence/system-requirements/post-pilot-cohort.json";

const capacity = { amount: z.int().positive(), unit: z.literal("GB") };
const model = z.string().trim().min(1);
const appId = z.string().regex(/^[1-9]\d*$/);
const utc = z.iso.datetime({ precision: 0 });
const profileSchema = z.strictObject({
  tier: z.enum(["Minimum", "Recommended"]),
  os: z
    .array(
      z.strictObject({
        family: z.literal("Windows"),
        version: z.enum(["8.1", "10", "11"]),
        bits: z.literal(64).optional(),
        or_later: z.literal(true).optional(),
        minimum_release: z.literal("1909").optional(),
      }),
    )
    .nonempty(),
  cpu: z
    .array(
      z.strictObject({
        model,
        clock_ghz: z.number().positive().optional(),
        cores: z.int().positive().optional(),
      }),
    )
    .nonempty(),
  gpu: z.array(z.strictObject({ model, vram: z.strictObject(capacity).optional() })).nonempty(),
  gpu_vram: z.strictObject(capacity).optional(),
  ram: z.strictObject({ ...capacity, channels: z.literal(2).optional() }),
  storage: z.strictObject({
    ...capacity,
    medium: z.enum(["HDD", "SSD"]).optional(),
    direct_storage_compatible: z.literal(true).optional(),
  }),
});

const identity = {
  global_rank: z.int().positive(),
  steam_app_id: appId,
  scope: z.strictObject({
    game: model,
    edition: z.enum(["Base game", "Legacy", "Enhanced", "Remastered"]),
    platforms: z.array(z.enum(["Windows", "macOS"])).nonempty(),
  }),
  source: z.strictObject({
    publisher: model,
    url: z.url({ protocol: /^https$/ }),
    checked_at: utc,
    platform_holder: z.enum(["Epic Games Store", "GOG"]).optional(),
    product_id: z
      .string()
      .regex(/^\d+$|^[a-f0-9]{32}$/)
      .optional(),
  }),
};

const titleSchema = z.discriminatedUnion("verdict", [
  z.strictObject({
    ...identity,
    verdict: z.literal("qualified"),
    profiles: z.tuple([profileSchema, profileSchema]),
  }),
  z.strictObject({
    ...identity,
    verdict: z.literal("unresolved"),
    reason: model,
    profiles: z.tuple([]),
  }),
]);

const rockstarPage =
  "support.rockstargames.com/articles/lMQXeP2Z1mN3g9oZiBZFR/grand-theft-auto-v-pc-system-requirements";
const cohort = [
  [1, "271590", "Legacy", "Rockstar Games", rockstarPage, undefined],
  [
    6,
    "2507950",
    "Base game",
    "TiMi Studio Group",
    "store.epicgames.com/p/delta-force-acea48",
    "161464ebc5034c5683f4d51f1d22dfd6",
  ],
  [
    9,
    "292030",
    "Remastered",
    "CD Projekt Red",
    "www.gog.com/en/game/the_witcher_3_wild_hunt_game_of_the_year_edition",
    "1207664643",
  ],
  [
    10,
    "4262460",
    "Base game",
    "Kefir",
    "kefirgames.helpshift.com/hc/en/14-rob-run/faq/1376-the-game-won-t-load-or-keeps-freezing-what-should-i-do/",
    undefined,
  ],
  [
    14,
    "2767030",
    "Base game",
    "NetEase Games",
    "store.epicgames.com/p/marvel-rivals-182004",
    "1566305f474d4b7bba1cb5a165959179",
  ],
  [16, "3240220", "Enhanced", "Rockstar Games", rockstarPage, undefined],
  [
    17,
    "1903340",
    "Base game",
    "Kepler Interactive",
    "www.gog.com/en/game/clair_obscur_expedition_33",
    "2125022825",
  ],
  [
    18,
    "2073620",
    "Base game",
    "Morefun studio",
    "store.epicgames.com/p/arena-breakout-infinite-cc318b",
    "17dafc81733d4fd6a5fb2c3442954192",
  ],
  [19, "3419430", "Base game", "Irox Games", "irox-games.com/wp-json/wp/v2/search", undefined],
  [
    20,
    "1426210",
    "Base game",
    "Electronic Arts",
    "store.epicgames.com/p/it-takes-two",
    "9923fc7ef1604036802a61d4dc0b5cf7",
  ],
] as const;

const platformByHost: Record<string, string> = {
  "store.epicgames.com": "Epic Games Store",
  "www.gog.com": "GOG",
};

const hardwareByTier: Record<string, readonly string[]> = {
  271590: [
    "Intel Core 2 Quad Q6600",
    "NVIDIA GeForce 9800 GT",
    "Intel Core i5-3470",
    "NVIDIA GeForce GTX 660",
  ],
  2507950: [
    "Intel Core i3-4150",
    "NVIDIA GeForce GTX 960",
    "Intel Core i5-6500",
    "NVIDIA GeForce GTX 1060",
  ],
  292030: [
    "Intel Core i5-8400",
    "NVIDIA GeForce GTX 1660",
    "Intel Core i7-8700K",
    "NVIDIA GeForce RTX 2060 Super",
  ],
  2767030: [
    "Intel Core i5-6600K",
    "NVIDIA GeForce GTX 1060",
    "Intel Core i5-10400",
    "NVIDIA GeForce RTX 2060 (Super)",
  ],
  3240220: [
    "Intel Core i7-4770",
    "NVIDIA GeForce GTX 1630",
    "Intel Core i5-9600K",
    "NVIDIA GeForce RTX 3060",
  ],
  1903340: [
    "Intel Core i7-8700K",
    "NVIDIA GeForce GTX 1060",
    "Intel Core i7-12700K",
    "NVIDIA GeForce RTX 3060 Ti",
  ],
  2073620: [
    "Intel Core i5-7500",
    "NVIDIA GeForce GTX 960",
    "Intel Core i7-10700KF",
    "NVIDIA GeForce RTX 2080",
  ],
  1426210: [
    "Intel Core i3-2100T",
    "NVIDIA GeForce GTX 660",
    "Intel Core i5-3570K",
    "NVIDIA GeForce GTX 980",
  ],
};

const evidenceSchema = z
  .strictObject({
    selection: z.strictObject({
      method: z.literal("global_rank"),
      snapshot_at: utc,
      pilot_steam_app_ids: z
        .array(appId)
        .length(20)
        .refine((ids) => new Set(ids).size === ids.length),
    }),
    titles: z.array(titleSchema).length(cohort.length),
  })
  .refine(
    ({ selection, titles }) =>
      cohort.every(([rank, app, edition, publisher, page, product], index) => {
        const title = titles[index];
        if (!title) return false;
        const url = URL.parse(title.source.url);
        return (
          url !== null &&
          title.global_rank === rank &&
          title.steam_app_id === app &&
          title.scope.edition === edition &&
          url.host + url.pathname === page &&
          title.source.publisher === publisher &&
          title.source.platform_holder === platformByHost[url.host] &&
          title.source.product_id === product &&
          title.source.checked_at >= selection.snapshot_at &&
          !selection.pilot_steam_app_ids.includes(app)
        );
      }),
    { message: "Keep ranks, editions and official products bound to the selected catalog titles" },
  )
  .refine(
    ({ titles }) =>
      titles.every(({ steam_app_id: app, profiles, verdict }) => {
        const hardware = hardwareByTier[app];
        if (verdict === "unresolved") return hardware === undefined;
        const [minimum, recommended] = profiles;
        return (
          minimum?.tier === "Minimum" &&
          recommended?.tier === "Recommended" &&
          profiles
            .flatMap(({ cpu, gpu }) => [cpu[0]?.model, gpu[0]?.model])
            .every((model, i) => model === hardware?.[i])
        );
      }),
    { message: "Keep each labeled tier with its own edition and hardware" },
  );

const [legacy, delta, witcher, rob, , enhanced] = snapshot.titles;
const [minimum, recommended] = legacy.profiles;

function replaceTitle(changed: unknown, index = 0) {
  return {
    ...snapshot,
    titles: snapshot.titles.map((title, i) => (i === index ? changed : title)),
  };
}

describe("post-pilot system requirements evidence", () => {
  it("validates all ten packs and their Windows tiers in Global rank order", () => {
    const { titles } = evidenceSchema.parse(snapshot);
    expect(
      titles.filter(({ verdict }) => verdict === "unresolved").map(({ scope }) => scope.game),
    ).toEqual(["ROB RUN", "Bongo Cat"]);
    expect(titles.flatMap(({ profiles }) => profiles)).toHaveLength(16);
  });

  it.each(["os", "cpu", "gpu", "ram", "storage"] as const)("rejects a missing %s fact", (fact) => {
    const profile = { ...minimum, [fact]: undefined };
    expect(
      evidenceSchema.safeParse(replaceTitle({ ...legacy, profiles: [profile, recommended] }))
        .success,
    ).toBe(false);
  });

  it.each([
    ["an Enhanced edition on the Legacy app", 0, { ...legacy, scope: enhanced.scope }],
    ["Enhanced profiles on the Legacy app", 0, { ...legacy, profiles: enhanced.profiles }],
    [
      "swapped Minimum and Recommended hardware",
      0,
      {
        ...legacy,
        profiles: [
          { ...recommended, tier: "Minimum" },
          { ...minimum, tier: "Recommended" },
        ],
      },
    ],
    [
      "a Recommended GPU in the Minimum tier",
      0,
      { ...legacy, profiles: [{ ...minimum, gpu: recommended.gpu }, recommended] },
    ],
    ["empty CPU alternatives", 0, { ...legacy, profiles: [{ ...minimum, cpu: [] }, recommended] }],
    ["a duplicate tier", 0, { ...legacy, profiles: [minimum, minimum] }],
    [
      "the Witcher 3 Complete Edition product",
      2,
      { ...witcher, source: { ...witcher.source, product_id: "1207664663" } },
    ],
    [
      "the wrong Epic product page",
      1,
      { ...delta, source: { ...delta.source, url: snapshot.titles[4].source.url } },
    ],
    [
      "the wrong publisher",
      1,
      { ...delta, source: { ...delta.source, publisher: legacy.source.publisher } },
    ],
    ["an unresolved title borrowing another game's facts", 3, { ...rob, profiles: delta.profiles }],
    ["an unresolved title without a reason", 3, { ...rob, reason: "" }],
    [
      "a missing UTC check time",
      0,
      { ...legacy, source: { ...legacy.source, checked_at: undefined } },
    ],
    ["an invalid URL", 0, { ...legacy, source: { ...legacy.source, url: "Rockstar support" } }],
    [
      "a Steam requirement page",
      0,
      {
        ...legacy,
        source: { ...legacy.source, url: "https://store.steampowered.com/app/271590/" },
      },
    ],
    [
      "copied publisher notes",
      0,
      { ...legacy, profiles: [{ ...minimum, notes: "Placeholder prose" }, recommended] },
    ],
  ])("rejects %s", (_label, index, changed) => {
    expect(evidenceSchema.safeParse(replaceTitle(changed, index)).success).toBe(false);
  });
});
