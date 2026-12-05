import { describe, expect, it } from "vitest";
import { z } from "zod";
import snapshot from "../docs/evidence/windows-system-requirements.json";

const capacity = { amount: z.int().positive(), unit: z.literal("GB") };
const checkedAt = z.iso.datetime({ precision: 0 });
const hardware = {
  os: z.tuple([z.strictObject({
    family: z.literal("Windows"),
    version: z.literal("10"),
    bits: z.literal(64),
  })]),
  cpu: z.array(z.strictObject({
    model: z.string().regex(/^(?:AMD Ryzen [3579] \d{4}[A-Z0-9]*|Intel Core i[3579]-\d{4,5}[A-Z]*)$/),
  })).nonempty(),
  gpu: z.array(z.strictObject({
    model: z.string().regex(/^(?:AMD Radeon RX \d{4}(?: XTX?)?|Intel Arc A\d{3}|NVIDIA GeForce RTX \d{4}(?: Ti)?)$/),
  })).nonempty(),
  storage: z.strictObject({ ...capacity, medium: z.enum(["SSD", "NVMe"]) }),
};

const target = {
  fps: z.int().positive(),
  resolution: z.enum(["1080p", "1440p", "2160p", "4K"]),
};

const profileSchema = z.discriminatedUnion("steam_app_id", [
  z.strictObject({
    steam_app_id: z.literal("553850"),
    scope: z.strictObject({ game: z.literal("HELLDIVERS 2") }),
    source: z.strictObject({
      publisher: z.literal("Sony Interactive Entertainment"),
      url: z.literal("https://blog.playstation.com/2024/01/09/helldivers-2-pc-specifications-and-crossplay-support-details-revealed/"),
      checked_at: checkedAt,
    }),
    facts: z.strictObject({
      ...hardware,
      tier: z.enum(["PERFORMANCE", "ULTRA"]),
      ram: z.strictObject({ ...capacity, technology: z.literal("DDR4") }),
      target: z.strictObject({
        ...target,
        preset: z.enum(["High", "Very High"]),
        fps_kind: z.literal("average"),
      }),
    }),
  }),
  z.strictObject({
    steam_app_id: z.literal("1091500"),
    scope: z.strictObject({
      game: z.literal("Cyberpunk 2077"),
      version: z.literal("Update 2.0"),
      also_applies_to: z.tuple([z.literal("Phantom Liberty")]),
    }),
    source: z.strictObject({
      publisher: z.literal("CD Projekt Red"),
      url: z.literal("https://support.cdprojektred.com/en/cyberpunk/pc/sp-technical/issue/1556/cyberpunk-2077-system-requirements"),
      checked_at: checkedAt,
    }),
    facts: z.strictObject({
      ...hardware,
      tier: z.enum(["Ray tracing minimum", "Ray tracing Overdrive", "Ray tracing recommended", "Ultra"]),
      gpu_vram: z.strictObject(capacity),
      ram: z.strictObject(capacity),
      target: z.strictObject({
        ...target,
        preset: z.enum(["Ray Tracing Low", "Ray Tracing Overdrive", "Ray Tracing Ultra", "Ultra"]),
        fps_kind: z.literal("expected"),
        frame_generation: z.literal("DLSS").optional(),
      }),
    }).refine(({ tier, target }) =>
      (tier === "Ray tracing Overdrive") === (target.frame_generation === "DLSS"),
      { path: ["target", "frame_generation"], message: "DLSS Frame Generation applies to the Overdrive measurement" },
    ),
  }),
]);

const [sony, , cyberpunk, overdrive] = snapshot;

describe("Windows performance tier evidence", () => {
  it("contains one attributed profile per advanced tier with its matching target", () => {
    const profiles = z.array(profileSchema).parse(snapshot);

    expect(profiles.map(({ steam_app_id, facts: { tier, target } }) => [
      steam_app_id, tier, target.preset, target.resolution, target.fps,
    ])).toEqual([
      ["553850", "PERFORMANCE", "High", "1440p", 60],
      ["553850", "ULTRA", "Very High", "4K", 60],
      ["1091500", "Ray tracing minimum", "Ray Tracing Low", "1080p", 30],
      ["1091500", "Ray tracing Overdrive", "Ray Tracing Overdrive", "2160p", 60],
      ["1091500", "Ray tracing recommended", "Ray Tracing Ultra", "1080p", 60],
      ["1091500", "Ultra", "Ultra", "2160p", 60],
    ]);
  });

  it.each([
    ["unlabeled tier", { ...sony, facts: { ...sony.facts, tier: undefined } }],
    ["baseline tier", { ...sony, facts: { ...sony.facts, tier: "RECOMMENDED" } }],
    ["ambiguous GPU", { ...sony, facts: { ...sony.facts, gpu: [{ model: "NVIDIA GeForce RTX" }] } }],
    ["ambiguous CPU", { ...cyberpunk, facts: { ...cyberpunk.facts, cpu: [{ model: "Intel Core i7" }] } }],
    ["missing resolution", { ...sony, facts: { ...sony.facts, target: { ...sony.facts.target, resolution: undefined } } }],
    ["missing Overdrive condition", {
      ...overdrive,
      facts: { ...overdrive.facts, target: { ...overdrive.facts.target, frame_generation: undefined } },
    }],
    ["wrong release scope", { ...cyberpunk, scope: { ...cyberpunk.scope, version: "Patch 1.63" } }],
    ["misattributed facts", { ...sony, source: cyberpunk.source }],
    ["missing UTC check time", { ...sony, source: { ...sony.source, checked_at: undefined } }],
    ["publisher prose", { ...sony, facts: { ...sony.facts, notes: "Placeholder prose" } }],
  ])("rejects a fixture with %s", (_label, profile) => {
    expect(profileSchema.safeParse(profile).success).toBe(false);
  });
});
