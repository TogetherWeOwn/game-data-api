import {
  REQUIREMENTS_EDITIONS, REQUIREMENTS_PRODUCT_NAMESPACES, REQUIREMENTS_STOREFRONTS, REQUIREMENTS_TIERS,
} from "./model";
import { REQUIREMENTS_PATH } from "./route";

const text = { type: "string", minLength: 1 };
const positive = { type: "number", exclusiveMinimum: 0 };
const positiveInteger = { type: "integer", minimum: 1 };
const object = <T>(properties: T, required: readonly string[] = []) => ({
  type: "object",
  additionalProperties: false,
  properties,
  ...(required.length && { required }),
});

const source = object({
  publisher: text,
  url: { type: "string", format: "uri", pattern: "^https://" },
  checked_at: { type: "string", format: "date-time" },
}, ["publisher", "url", "checked_at"]);

const fact = (value: object) => object({ value, source }, ["value", "source"]);
const alternatives = (value: object) => ({
  type: "array",
  minItems: 1,
  items: fact(value),
  description: "Publisher-stated alternatives. Display each value with its own source.",
});
const capacity = {
  amount: positive,
  unit: { type: "string", enum: ["MB", "GB"] },
};

const profile = object({
  tier: fact({ type: "string", enum: REQUIREMENTS_TIERS }),
  edition: {
    ...fact({ type: "string", enum: REQUIREMENTS_EDITIONS }),
    description: "Edition covered by this publisher profile, when specified.",
  },
  product: {
    ...fact(object({
      store: { type: "string", const: "steam" },
      namespace: { type: "string", enum: REQUIREMENTS_PRODUCT_NAMESPACES },
      id: { type: "string", pattern: "^[1-9][0-9]{0,20}$" },
    }, ["store", "namespace", "id"])),
    description: "Store product this publisher profile applies to, when it applies to one purchase coordinate. " +
      "Match the product and the edition together. A lookup by a Steam app ID does not select a bundle. " +
      "When a profile states storage per storefront, also match `storage.storefronts` to the store the player uses.",
  },
  game_version: {
    ...fact(text),
    description: "Game version covered by this publisher profile, when specified.",
  },
  also_applies_to: {
    type: "array",
    minItems: 1,
    items: fact(text),
    description: "Additional releases that the publisher includes in the same profile.",
  },
  os: alternatives(object({
    family: { type: "string", enum: ["Windows", "macOS", "Linux"] },
    distribution: text,
    version: text,
    minimum_release: text,
    bits: { type: "integer", enum: [32, 64] },
    or_later: { type: "boolean", const: true },
  }, ["family"])),
  cpu: alternatives({
    ...object({ model: text, clock_ghz: positive, cores: positiveInteger }),
    minProperties: 1,
  }),
  gpu: alternatives({
    ...object({ model: text, vram: object(capacity, ["amount", "unit"]), shader_model: text }),
    minProperties: 1,
  }),
  gpu_vram: {
    ...fact(object(capacity, ["amount", "unit"])),
    description: "A video-memory threshold stated for the whole tier.",
  },
  ram: fact(object({
    ...capacity,
    channels: { type: "integer", const: 2 },
    technology: { type: "string", const: "DDR4" },
  }, ["amount", "unit"])),
  storage: fact(object({
    ...capacity,
    medium: { type: "string", enum: ["HDD", "SSD", "NVMe"] },
    direct_storage_compatible: { type: "boolean", const: true },
    storefronts: {
      type: "array", minItems: 1, uniqueItems: true,
      items: { type: "string", enum: REQUIREMENTS_STOREFRONTS },
      description: "Storefronts this threshold applies to, when the publisher states one per storefront.",
    },
    includes_all_voiceovers: { type: "boolean", const: true },
    extra_install_space: {
      type: "boolean", const: true,
      description: "Download and installation need space beyond this amount. The amount varies with the files, the storefront and whether it is a first install or an update.",
    },
  }, ["amount", "unit"])),
  target: {
    ...fact({
      oneOf: [
        object({
          preset: text,
          resolution: text,
          fps: positiveInteger,
          fps_kind: { type: "string", enum: ["average", "expected"] },
          frame_generation: { type: "string", const: "DLSS" },
        }, ["preset", "resolution", "fps", "fps_kind"]),
        object({
          fps: positiveInteger,
          resolutions: {
            type: "array", minItems: 1,
            items: object({ width: positiveInteger, height: positiveInteger }, ["width", "height"]),
          },
        }, ["fps", "resolutions"]),
      ],
    }),
    description: "Publisher-stated frame rate for this tier with either a preset and resolution, including frame generation when stated, or the pixel dimensions it lists.",
  },
}, ["tier"]);

export const systemRequirementsSchema = object({
  data: object({
    steam_app_id: { type: "string", pattern: "^[1-9][0-9]{0,20}$" },
    profiles: { type: "array", items: profile },
  }, ["steam_app_id", "profiles"]),
}, ["data"]);

type KeyOperation = (
  summary: string, schema: unknown, extra: Record<string, unknown>, okStatus?: string, more?: Record<string, unknown>,
) => object;

export function requirementsOpenApiPaths(keyOp: KeyOperation) {
  return {
    [REQUIREMENTS_PATH]: {
      get: keyOp("Get publisher system requirements", systemRequirementsSchema, {
        description: "Requires Starter, Pro or Business. Looks up one game by its Steam app ID. " +
          "Each fact includes the publisher, source URL and UTC time checked. " +
          "Edition, product and version facts, when present, apply to the whole profile. Missing fields have no published fact. " +
          "An empty profiles array means the catalog covers this game but has no verified requirements available. " +
          "The publisher defines each tier and its targets. Refer to the source for the conditions that apply.",
        parameters: [{
          name: "appId", in: "path", required: true,
          description: "Steam app ID identifying a game in the system requirements catalog.",
          schema: { type: "string", pattern: "^[1-9][0-9]{0,20}$" },
        }],
      }, "200", {
        "404": {
          description: "The Steam app ID is outside the system requirements catalog.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
        },
      }),
    },
  };
}
