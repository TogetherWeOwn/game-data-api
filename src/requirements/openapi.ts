import { PLATFORMS, REQUIREMENTS_PATH, REQUIREMENTS_SOURCE, TIERS } from "./steam";

const uuid = { type: "string", format: "uuid" };
const text = { type: "string" };
const number = { type: "number", exclusiveMinimum: 0 };
const list = (items: unknown) => ({ type: "array", minItems: 1, items });
const record = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false });
const hardwareModel = record({ model: text, vram_gb: number }, ["model"]);
const fields = {
  os: list(record({ name: text, version: text, build: { type: "integer" }, bits: { enum: [32, 64] }, or_later: { const: true } }, ["name", "version"])),
  cpu: list({ oneOf: [record({ model: text }), record({ ghz: number, cores: { enum: [2, 4] } }, ["ghz"])] }),
  gpu: list({ oneOf: [hardwareModel, record({ vram_gb: number })] }),
  ram_gb: number,
  storage_gb: number,
};
const requirement = {
  oneOf: Object.entries(fields).map(([field, value]) => record({
    platform: { enum: Object.values(PLATFORMS) }, tier: { enum: TIERS }, field: { const: field }, value,
    source: { const: REQUIREMENTS_SOURCE }, url: { type: "string", format: "uri" },
    checked_at: { type: "string", format: "date-time" },
  })),
};
type KeyOperation = (summary: string, schema: unknown, extra: Record<string, unknown>,
  status: string, more: Record<string, unknown>) => unknown;

export function requirementsOpenApiPath(keyOp: KeyOperation) {
  return {
    [REQUIREMENTS_PATH]: { get: keyOp("Read system requirements for one game", record({
      data: record({ id: uuid, requirements: { type: "array", items: requirement } }),
    }), {
      description: "Requires Starter or higher. Returns individually sourced facts for a game with one Steam mapping. Hardware arrays list alternatives. GB uses decimal units. Facts can be partial or empty and do not determine compatibility. Checks run on demand with sparse refresh.",
      parameters: [{ name: "id", in: "path", required: true, schema: uuid }],
    }, "200", { "404": { description: "No game matches the catalog ID.", content: {
      "application/json": { schema: { $ref: "#/components/schemas/Error" } },
    } } }) },
  };
}
