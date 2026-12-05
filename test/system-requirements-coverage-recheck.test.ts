import { describe, expect, it } from "vitest";
import { z } from "zod";
import coverageA from "../docs/evidence/system-requirements/coverage-a.json";
import coverageB from "../docs/evidence/system-requirements/coverage-b.json";
import recheck from "../docs/evidence/system-requirements/coverage-recheck.json";

const source = {
  publisher: z.string().min(1),
  url: z.url({ protocol: /^https$/ }),
  checked_at: z.iso.datetime({ precision: 0 }),
};
const platform = z.enum(["Windows", "Linux", "macOS"]);
const capacity = z.strictObject({ amount: z.number().positive(), unit: z.enum(["MB", "GB"]) });
const name = z.string().min(1);
const clock = z.number().positive();
const profileSchema = z.strictObject({
  platform,
  tier: z.enum(["minimum", "recommended"]),
  os: z.array(z.strictObject({
    family: platform,
    version: name,
    distribution: z.literal("Ubuntu").optional(),
    bits: z.literal(64).optional(),
    build: name.optional(),
    or_later: z.literal(true).optional(),
  })).nonempty(),
  cpu: z.array(z.union([
    z.strictObject({ model: name }),
    z.strictObject({ family: name, clock_ghz: clock.optional() }),
    z.strictObject({ clock_ghz: clock, cores: z.int().positive().optional() }),
  ])).nonempty().optional(),
  gpu: z.array(z.union([
    z.strictObject({ model: name, vram: capacity.optional() }),
    z.strictObject({ family: name }),
    z.strictObject({ vram: capacity, shader_model: name.optional() }),
  ])).nonempty().optional(),
  ram: capacity,
  storage: capacity.optional(),
  graphics_api: z.array(z.strictObject({
    name: z.enum(["DirectX", "OpenGL"]),
    version: name,
    or_later: z.literal(true).optional(),
    extensions: z.literal("ARB").optional(),
  })).nonempty().optional(),
});
const rowSchema = z.strictObject({
  steam_app_id: z.string().regex(/^[1-9]\d*$/),
  game: name,
  source_checks: z.array(z.strictObject({ ...source, finding: name })).nonempty(),
});
const resolvedSchema = rowSchema.extend({
  product: z.strictObject({ store: z.enum(["gog", "microsoft"]), id: name, edition: z.literal("base_game") }),
  source: z.strictObject(source),
  profiles: z.array(profileSchema).nonempty(),
});
const unresolvedSchema = rowSchema.extend({ profiles: z.tuple([]) });

const reviewed = [
  ["588650", "gog", "1237807960", "Motion Twin", "https://www.gog.com/en/game/dead_cells", 6],
  ["367520", "gog", "1308320804", "Team Cherry", "https://www.gog.com/en/game/hollow_knight", 6],
  ["413150", "gog", "1453375253", "ConcernedApe", "https://www.gog.com/en/game/stardew_valley", 3],
  ["105600", "gog", "1207665503", "Re-Logic", "https://www.gog.com/en/game/terraria", 6],
  ["892970", "microsoft", "9NCBL78CG9N7", "Coffee Stain Publishing", "https://www.xbox.com/en-US/games/store/valheim/9NCBL78CG9N7", 2],
];

describe("Starter+ system requirements follow-up evidence", () => {
  it("revisits exactly the unresolved titles from the two previous packs", () => {
    const cohort = [
      ...coverageA.filter(({ unresolved }) => unresolved).map(({ steam_app_id, game }) => [steam_app_id, game]),
      ...coverageB.unresolved.map(({ steam_app_id, scope }) => [steam_app_id, scope.game]),
    ];
    expect(recheck.map(({ steam_app_id, game }) => [steam_app_id, game])).toEqual(cohort);
    recheck.filter(({ profiles }) => profiles.length === 0).forEach((row) => unresolvedSchema.parse(row));
  });

  it("binds every tier to a dated source and the reviewed storefront base game", () => {
    const rows = recheck.filter(({ profiles }) => profiles.length > 0).map((row) => resolvedSchema.parse(row));
    expect(rows.map(({ steam_app_id, product, source, profiles }) =>
      [steam_app_id, product.store, product.id, source.publisher, source.url, profiles.length])).toEqual(reviewed);
    for (const { profiles } of rows) {
      expect(new Set(profiles.map(({ platform, tier }) => `${platform}/${tier}`)).size).toBe(profiles.length);
      for (const { platform, os } of profiles) {
        expect(os.every(({ family }) => family === platform)).toBe(true);
      }
    }
  });

  it("keeps unstated thresholds absent from the source's labeled tiers", () => {
    const states = recheck.filter(({ profiles }) => profiles.length > 0).flatMap((row) => {
      const { steam_app_id, profiles } = resolvedSchema.parse(row);
      return profiles.map(({ platform, tier, cpu, gpu, storage }) => ({
        steam_app_id, platform, tier, cpu: Boolean(cpu), gpu: Boolean(gpu), storage: Boolean(storage),
      }));
    });
    expect(states.filter(({ cpu }) => !cpu).map(({ steam_app_id, platform, tier }) =>
      [steam_app_id, platform, tier])).toEqual([
      ["588650", "Linux", "minimum"], ["588650", "macOS", "minimum"],
      ["588650", "Linux", "recommended"], ["588650", "macOS", "recommended"],
    ]);
    expect(states.filter(({ gpu }) => !gpu).map(({ steam_app_id, platform }) =>
      [steam_app_id, platform])).toEqual([["588650", "macOS"], ["588650", "macOS"]]);
    expect(states.filter(({ storage }) => !storage).map(({ steam_app_id, platform, tier }) =>
      [steam_app_id, platform, tier])).toEqual([
      ["892970", "Windows", "minimum"], ["892970", "Windows", "recommended"],
    ]);
  });
});
