import { describe, expect, it } from "vitest";
import { z } from "zod";
import evidence from "../docs/evidence/system-requirements/coverage-b.json";
import rejections from "./fixtures/system-requirements/coverage-b-rejections.json";

const pilotTitles = [
  ["620", "Portal 2", "Valve", ["www.thinkwithportals.com"]],
  ["252490", "Rust", "Facepunch Studios", ["rust.facepunch.com", "wiki.facepunch.com"]],
  ["413150", "Stardew Valley", "ConcernedApe", ["www.stardewvalley.net"]],
  ["440", "Team Fortress 2", "Valve", ["www.teamfortress.com"]],
  ["105600", "Terraria", "Re-Logic", ["www.terraria.org", "forums.terraria.org"]],
  ["892970", "Valheim", "Iron Gate", ["www.valheimgame.com"]],
] as const;

const checkedAt = z.iso.datetime({ precision: 0 });
const sourceSchema = z.strictObject({
  publisher: z.string().min(1),
  url: z.url({ protocol: /^https$/ }),
  checked_at: checkedAt,
});

const fixtureSource = "https://publisher.example/fixture-game/requirements";
const fixtureProfileSchema = z.strictObject({
  steam_app_id: z.literal("9000001"),
  scope: z.strictObject({
    game: z.literal("Fixture Game"),
    edition: z.literal("Standard Edition"),
  }),
  source: sourceSchema.extend({ url: z.literal(fixtureSource) }),
  facts: z.strictObject({
    tier: z.literal("Minimum"),
    os: z.tuple([z.strictObject({ family: z.literal("Windows"), version: z.literal("11") })]),
    cpu: z.tuple([z.strictObject({ model: z.literal("Intel Core i5-12400") })]),
    gpu: z.tuple([z.strictObject({ model: z.literal("NVIDIA GeForce RTX 3060") })]),
    ram: z.strictObject({ amount: z.literal(16), unit: z.literal("GB") }),
    storage: z.strictObject({
      amount: z.literal(45),
      unit: z.literal("GB"),
      medium: z.literal("SSD"),
    }),
  }),
});

const fixtureProfile = {
  steam_app_id: "9000001",
  scope: { game: "Fixture Game", edition: "Standard Edition" },
  source: {
    publisher: "Fixture Publisher",
    url: fixtureSource,
    checked_at: "2026-12-05T05:00:00Z",
  },
  facts: {
    tier: "Minimum",
    os: [{ family: "Windows", version: "11" }],
    cpu: [{ model: "Intel Core i5-12400" }],
    gpu: [{ model: "NVIDIA GeForce RTX 3060" }],
    ram: { amount: 16, unit: "GB" },
    storage: { amount: 45, unit: "GB", medium: "SSD" },
  },
};

describe("Starter+ requirements coverage B evidence", () => {
  it("accounts for the last six empty profiles in pilot title order", () => {
    expect(Object.keys(evidence).sort()).toEqual(["profiles", "unresolved"]);
    expect(evidence.profiles).toStrictEqual([]);
    expect(
      evidence.unresolved.map(({ steam_app_id, scope }) => [steam_app_id, scope.game]),
    ).toStrictEqual(pilotTitles.map(([id, title]) => [id, title]));
  });

  it.each(pilotTitles)(
    "binds Steam app %s to the exact client title and official checks",
    (id, game, publisher, hosts) => {
      const title = evidence.unresolved.find(({ steam_app_id }) => steam_app_id === id);
      if (!title) throw new Error(`Missing tracked app ${id}`);

      expect(Object.keys(title).sort()).toEqual([
        "scope",
        "source_checks",
        "steam_app_id",
        "steam_identity",
      ]);
      expect(title.scope).toStrictEqual({ game });
      expect(title.steam_identity).toStrictEqual({
        checked_at: expect.any(String),
        url: `https://store.steampowered.com/api/appdetails?appids=${id}&cc=us&l=en&filters=basic,platforms`,
        app: { id, name: game, type: "game" },
      });
      checkedAt.parse(title.steam_identity.checked_at);

      expect(title.source_checks.length).toBeGreaterThan(0);
      for (const { source, ...check } of title.source_checks) {
        sourceSchema.parse(source);
        expect(source.publisher).toBe(publisher);
        expect(hosts).toContain(new URL(source.url).hostname);
        expect(Object.keys(check).every((key) => ["facts", "finding", "scope"].includes(key))).toBe(
          true,
        );
      }
    },
  );

  it("preserves scoped observations without promoting them to client profiles", () => {
    const partialChecks = evidence.unresolved.flatMap(({ steam_app_id, source_checks }) =>
      source_checks.flatMap((check) =>
        "facts" in check && check.facts
          ? [[steam_app_id, check.finding, check.scope, check.facts]]
          : [],
      ),
    );

    expect(partialChecks).toStrictEqual([
      [
        "252490",
        "partial_client_requirements",
        { version: "Printed and Polished" },
        {
          os: [{ family: "macOS" }],
          cpu: [{ family: "Apple Silicon", architecture: "ARM64" }],
        },
      ],
      [
        "252490",
        "historical_client_threshold",
        { version: "Excavator Update", applies_to: "large-map server join warning" },
        {
          tier: "minimum",
          ram: { amount: 10, unit: "GB" },
        },
      ],
      [
        "413150",
        "compatibility_branch_only",
        { branch: "Compatibility" },
        {
          os_compatibility_branch_required: [
            { family: "macOS", version: "10.12", or_earlier: true },
            { family: "Windows", version: "Vista", or_earlier: true },
            { bits: 32 },
          ],
        },
      ],
    ]);
  });

  it("accepts a complete fixture matching an exact published tier and edition", () => {
    expect(fixtureProfileSchema.safeParse(fixtureProfile).success).toBe(true);
  });

  it.each(rejections)(
    "rejects $case at $field",
    ({ field, steam_app_id, scope, source, facts }) => {
      const candidate = {
        steam_app_id: steam_app_id ?? fixtureProfile.steam_app_id,
        scope: { ...fixtureProfile.scope, ...scope },
        source: { ...fixtureProfile.source, ...source },
        facts: { ...fixtureProfile.facts, ...facts },
      };
      const result = fixtureProfileSchema.safeParse(candidate);

      expect(result.error?.issues.map(({ path }) => path.join("."))).toStrictEqual([field]);
    },
  );
});
