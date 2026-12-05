import { describe, expect, it } from "vitest";
import { z } from "zod";
import evidence from "../docs/evidence/system-requirements/coverage-a.json";

const tracked = [
  ["730", "Counter-Strike 2"],
  ["588650", "Dead Cells"],
  ["570", "Dota 2"],
  ["1245620", "Elden Ring"],
  ["1145360", "Hades"],
  ["367520", "Hollow Knight"],
  ["400", "Portal"],
] as const;

const httpsUrl = z.url({ protocol: /^https$/ });
const appId = z.string().regex(/^[1-9]\d*$/);
const checkedPage = { url: httpsUrl, checked_at: z.iso.datetime({ precision: 0 }) };
const capacity = z.strictObject({ amount: z.int().positive(), unit: z.literal("GB") });
const platform = z.enum(["Windows", "macOS"]);

const identitySchema = z.strictObject({
  ...checkedPage,
  id: appId,
  name: z.string().min(1),
  type: z.literal("game"),
  platforms: z.strictObject({ windows: z.boolean(), mac: z.boolean(), linux: z.boolean() }),
  publisher_link: z.strictObject({
    ...checkedPage,
    steam_app_url: z.string().regex(/^https:\/\/store\.steampowered\.com\/app\/[1-9]\d*\/[\w]+\/$/),
  }),
});

const profileSchema = z.strictObject({
  source: z.strictObject({ ...checkedPage, publisher: z.string().min(1) }),
  scope: z.strictObject({
    platform,
    edition: z.literal("STANDARD EDITION").optional(),
    product: z.strictObject({ store: z.literal("steam"), namespace: z.literal("app"), id: appId }),
  }),
  facts: z.strictObject({
    tier: z.string().min(1),
    os: z.array(z.strictObject({
      family: platform,
      version: z.string().regex(/^(?:7 SP1|10|11|10\.13\.6)$/),
      bits: z.literal(64).optional(),
      or_later: z.literal(true).optional(),
    })).nonempty(),
    cpu: z.array(z.union([
      z.strictObject({ model: z.string().regex(/^(?:Intel Core i[57]-\d{4}K?|AMD Ryzen [35] \d{4}X)$/) }),
      z.strictObject({ clock_ghz: z.number().positive(), cores: z.int().positive() }),
    ])).nonempty(),
    gpu: z.array(z.union([
      z.strictObject({ model: z.string().regex(/^(?:NVIDIA GeForce GTX \d{4}|AMD Radeon RX (?:\d{3}|Vega \d{2}))$/), vram: capacity }),
      z.strictObject({ model: z.literal("Intel HD Graphics 5000") }),
      z.strictObject({ vram: capacity }),
    ])).nonempty(),
    ram: capacity,
    storage: capacity,
    graphics_api: z.union([
      z.strictObject({ name: z.literal("DirectX"), version: z.enum(["10", "12"]), or_later: z.literal(true).optional() }),
      z.strictObject({ name: z.literal("Metal") }),
    ]),
  }),
});

const eldenSource = ["Bandai Namco Entertainment Europe", "https://store.bandainamcoent.eu/elden-ring-digital-full-game-pc-standard-edition/"];
const hadesSource = ["Supergiant Games", "https://www.supergiantgames.com/faqs/hades/"];
const reviewedScopes = [
  ["1245620", "Windows", "STANDARD EDITION", "MINIMUM", ...eldenSource, "10"],
  ["1245620", "Windows", "STANDARD EDITION", "RECOMMENDED", ...eldenSource, "10/11"],
  ["1145360", "Windows", undefined, "Windows Minimum Specifications", ...hadesSource, "7 SP1"],
  ["1145360", "macOS", undefined, "Mac Minimum Specifications", ...hadesSource, "10.13.6"],
];

function matchesIdentity(id: string, title: string, input: unknown) {
  const parsed = identitySchema.safeParse(input);
  if (!parsed.success) return false;
  const { id: returnedId, name, url, publisher_link } = parsed.data;
  return returnedId === id
    && name.toLowerCase() === title.toLowerCase()
    && url === `https://store.steampowered.com/api/appdetails?appids=${id}&cc=us&l=en&filters=basic,platforms`
    && new URL(publisher_link.steam_app_url).pathname.split("/")[2] === id;
}

function profileCoordinates({ scope, facts, source }: z.infer<typeof profileSchema>) {
  const osVersions = facts.os.map(({ version }) => version).join("/");
  return [scope.product.id, scope.platform, scope.edition, facts.tier, source.publisher, source.url, osVersions];
}

function matchesProfile(id: string, platforms: z.infer<typeof identitySchema>["platforms"], input: unknown) {
  const parsed = profileSchema.safeParse(input);
  if (!parsed.success) return false;
  const { scope, facts } = parsed.data;
  return scope.product.id === id
    && platforms[scope.platform === "Windows" ? "windows" : "mac"]
    && facts.os.every(({ family }) => family === scope.platform)
    && reviewedScopes.some((expected) => profileCoordinates(parsed.data).every((value, index) => value === expected[index]));
}

const elden = evidence[3];
const minimum = elden.profiles[0];
const hades = evidence[4];
const windows = hades.profiles[0];

describe("Starter+ system requirements coverage A", () => {
  it("matches the seven tracked app IDs against both live identity snapshots", () => {
    expect(evidence.map(({ steam_app_id, game }) => [steam_app_id, game])).toEqual(tracked);
    for (const { steam_app_id, game, steam_identity } of evidence) {
      expect(matchesIdentity(steam_app_id, game, steam_identity)).toBe(true);
    }
  });

  it("keeps every profile attributed and within its verified platform, product, edition and tier", () => {
    const coordinates = evidence.flatMap(({ steam_app_id, steam_identity, profiles }) => profiles.map((profile) => {
      expect(matchesProfile(steam_app_id, steam_identity.platforms, profile)).toBe(true);
      return profileCoordinates(profileSchema.parse(profile));
    }));
    expect(coordinates).toEqual(reviewedScopes);
  });

  it("records the five unresolved titles with dated source checks", () => {
    const unresolvedSchema = z.strictObject({
      reason: z.enum(["no_publisher_tier_found", "steam_store_mirror_only"]),
      checked_sources: z.array(z.strictObject(checkedPage)).nonempty(),
    });
    expect(evidence.filter(({ profiles }) => profiles.length === 0).map(({ game }) => game))
      .toEqual(["Counter-Strike 2", "Dead Cells", "Dota 2", "Hollow Knight", "Portal"]);
    for (const row of evidence) {
      if (row.profiles.length === 0) expect(unresolvedSchema.safeParse(row.unresolved).success).toBe(true);
      else expect(row.unresolved).toBeUndefined();
    }
    expect(evidence[6].unresolved?.reason).toBe("steam_store_mirror_only");
  });

  it.each([
    ["unlabeled tier", { ...minimum, facts: { ...minimum.facts, tier: undefined } }],
    ["unlabeled edition", { ...minimum, scope: { ...minimum.scope, edition: undefined } }],
    ["ambiguous GPU", { ...minimum, facts: { ...minimum.facts, gpu: [{ model: "NVIDIA GeForce GTX" }] } }],
    ["ambiguous CPU", { ...minimum, facts: { ...minimum.facts, cpu: [{ model: "Intel Core i5" }] } }],
    ["DLC edition", { ...minimum, scope: { ...minimum.scope, edition: "SHADOW OF THE ERDTREE EDITION" } }],
    ["bundle in place of base app", { ...minimum, scope: { ...minimum.scope, product: { ...minimum.scope.product, namespace: "bundle" } } }],
    ["DLC in place of base app", { ...minimum, scope: { ...minimum.scope, product: { ...minimum.scope.product, id: "2778580" } } }],
    ["wrong attribution", { ...minimum, source: windows.source }],
    ["missing UTC check time", { ...minimum, source: { ...minimum.source, checked_at: undefined } }],
    ["raw copy", { ...minimum, facts: { ...minimum.facts, notes: "Placeholder prose" } }],
  ])("rejects a profile fixture with %s", (_label, profile) => {
    expect(matchesProfile(elden.steam_app_id, elden.steam_identity.platforms, profile)).toBe(false);
  });

  it("rejects the Microsoft Store Windows threshold on the Steam Hades profile", () => {
    const candidate = { ...windows, facts: { ...windows.facts, os: [{ family: "Windows", version: "10" }] } };
    expect(matchesProfile(hades.steam_app_id, hades.steam_identity.platforms, candidate)).toBe(false);
  });

  it("rejects title-only identity and publisher links to a different app or namespace", () => {
    const { publisher_link, ...identity } = elden.steam_identity;
    for (const steam_app_url of [
      "https://store.steampowered.com/app/2778580/ELDEN_RING/",
      "https://store.steampowered.com/bundle/1245620/ELDEN_RING/",
    ]) {
      expect(matchesIdentity(elden.steam_app_id, elden.game, { ...identity, publisher_link: { ...publisher_link, steam_app_url } })).toBe(false);
    }
    expect(matchesIdentity(elden.steam_app_id, elden.game, { ...identity, id: undefined, publisher_link })).toBe(false);
  });
});
