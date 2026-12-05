import Ajv from "ajv";
import addFormats from "ajv-formats";
import { expect, it } from "vitest";
import { MCP_SERVER_INFO } from "../src/mcp/route";
import { gameTools } from "../src/mcp/tools";
import { PUBLIC_API_ORIGIN } from "../src/public-api";
import { LISTING_SIGNUP_SOURCES } from "../src/signup-source";
import listings from "../docs/mcp-registry-listings.md?raw";
import serverJson from "../docs/mcp-registry/server.json?raw";
import toolsJson from "../docs/mcp-registry/tools.json?raw";
import schema from "./fixtures/mcp/server.schema.2025-12-11.json";
import { call } from "./helpers";

interface Manifest {
  $schema: string; name: string; description: string; version: string; websiteUrl: string;
  remotes: { type: string; url: string; headers: { name: string; isRequired: boolean; isSecret: boolean }[] }[];
}
const manifest = JSON.parse(serverJson) as Manifest;
const channels = new Set<string>(LISTING_SIGNUP_SOURCES);

it("keeps the registry manifest valid for the official 2025-12-11 server schema and in step with the Worker", () => {
  const ajv = new Ajv({ strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  expect(validate(manifest), JSON.stringify(validate.errors)).toBe(true);
  expect(manifest.$schema).toBe(schema.$id);
  expect(manifest.description.length).toBeLessThanOrEqual(100);
  expect(manifest.name).toMatch(/\/game-data-api$/);
  expect(manifest.version).toBe(MCP_SERVER_INFO.version);
  expect(manifest.remotes).toEqual([{
    type: "streamable-http", url: `${PUBLIC_API_ORIGIN}/mcp`,
    headers: [expect.objectContaining({ name: "Authorization", isRequired: true, isSecret: true })],
  }]);
  const site = new URL(manifest.websiteUrl);
  expect(site.origin + site.pathname).toBe(`${PUBLIC_API_ORIGIN}/docs/mcp`);
  expect(channels.has(site.searchParams.get("source") ?? "")).toBe(true);
});

it("fails when the published tool list drifts from src/mcp/tools.ts", () => {
  const live = JSON.parse(JSON.stringify(gameTools.map(({ definition }) => definition))) as unknown;
  expect(JSON.parse(toolsJson)).toEqual({ tools: live });
});

it("lists no IGDB content and no store partner in the registry manifest", () => {
  expect(serverJson).not.toMatch(/igdb|partner|keyshop/i);
  expect(manifest.description).not.toMatch(/steam|xbox|playstation|nintendo|epic|gog/i);
});

it("tags every registry listing link with a recorded signup channel and attributes the docs page", async () => {
  const tagged = [...listings.matchAll(/https:\/\/game-data-api-production\.5150\.workers\.dev\/[^\s`)|]*\?source=([a-z0-9-]+)/g)];
  expect(tagged.length).toBeGreaterThanOrEqual(5);
  for (const [, source] of tagged) expect(channels.has(source), source).toBe(true);

  const tag = async (query: string) => (await (await call(`/docs/mcp${query}`)).text());
  expect(await tag("?source=mcp-registry")).toContain(`href="${PUBLIC_API_ORIGIN}/signup?source=mcp-registry"`);
  expect(await tag("?source=not-a-channel")).toContain(`href="${PUBLIC_API_ORIGIN}/signup"`);
  expect(await tag("")).toContain(`href="${PUBLIC_API_ORIGIN}/signup"`);
});
