import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { importStoreGames, resolveExternalGameId } from "../src/catalog/repository";
import { router } from "../src/index";
import { parseSteamRequirements } from "../src/requirements/steam";
import { BASE, createAccount, migrate } from "./helpers";

const li = (label: string, value: string) => "<li><strong>" + label + ":</strong> " + value + "<br></li>";
const app = (id: string, minimum: string, other = {}) => ({ [id]: { success: true, data: {
  steam_appid: Number(id), type: "game", platforms: { windows: true, mac: false, linux: false },
  pc_requirements: { minimum }, ...other,
} } });

// Synthetic field fragments reproduce the 20 rights-sample shapes without publisher prose.
it.each([
  ["730", "Memory", "8 GB RAM", "ram_gb", 8],
  ["570", "OS *", "Windows® 10", "os", [{ name: "Windows", version: "10" }]],
  ["440", "Processor", "1.7 GHz Processor or better", "cpu", [{ ghz: 1.7 }]],
  ["400", "", "<p><strong>Minimum:</strong> 512 MB RAM</p><p><strong>Recommended:</strong> 1 GB RAM</p>", null, null],
  ["620", "Hard Drive", "8 GB available space", "storage_gb", 8],
  ["578080", "Graphics", "NVIDIA GeForce GTX 960 2GB / AMD Radeon R7 370 2GB", "gpu",
    [{ model: "NVIDIA GeForce GTX 960", vram_gb: 2 }, { model: "AMD Radeon R7 370", vram_gb: 2 }]],
  ["1172470", "Processor", "AMD FX 4350 or Equivalent, Intel Core i3 6300 or Equivalent", "cpu",
    [{ model: "AMD FX 4350" }, { model: "Intel Core i3 6300" }]],
  ["1091500", "Graphics", "GeForce RTX 2060 SUPER or Radeon RX 5700 XT or Arc A770", "gpu",
    [{ model: "GeForce RTX 2060 SUPER" }, { model: "Radeon RX 5700 XT" }, { model: "Arc A770" }]],
  ["1174180", "OS", "Windows 10 - 64-bit", "os", [{ name: "Windows", version: "10", bits: 64 }]],
  ["413150", "Storage", "500 MB available space", "storage_gb", 0.5],
  ["105600", "Memory", "2.5GB", "ram_gb", 2.5],
  ["892970", "OS", "Windows 10 or later", "os", [{ name: "Windows", version: "10", or_later: true }]],
  ["1086940", "Graphics", "Nvidia GTX 970 / RX 480 / mystery adapter", null, null],
  ["1245620", "OS", "Windows 10/11", "os", [{ name: "Windows", version: "10" }, { name: "Windows", version: "11" }]],
  ["553850", "Storage", "135 GB available space", "storage_gb", 135],
  ["1145360", "Processor", "Dual Core 2.4 GHz", "cpu", [{ ghz: 2.4, cores: 2 }]],
  ["367520", "OS", "Windows 10 version 21H1 (build 19043) or newer", "os",
    [{ name: "Windows", version: "10 21H1", build: 19043, or_later: true }]],
  ["588650", "Processor", "Intel i5+", null, null],
  ["8930", "Hard Drive", "8 GB Free", "storage_gb", 8],
  ["252490", "OS", "Windows 11 64bit", "os", [{ name: "Windows", version: "11", bits: 64 }]],
] as const)("projects the sampled shape for Steam app %s", (id, label, input, field, value) => {
  expect(parseSteamRequirements(app(id, label ? li(label, input) : input), id))
    .toEqual(field ? [{ platform: "windows", tier: "minimum", field, value }] : []);
});

it("keeps facts scoped to an enabled platform and explicit tier", () => {
  const linux_requirements = { recommended: li("OS", "Ubuntu 22.04 LTS") + li("Graphics", "1GB VRAM") };
  const mac_requirements = { minimum: li("OS", "macOS 14.0") + li("Processor", "Apple M1 Pro") };
  const input = app("730", li("Memory", "8 GB RAM") + "<strong>Recommended:</strong>" + li("Memory", "16 GB"), {
    platforms: { windows: true, mac: false, linux: true }, mac_requirements, linux_requirements,
  });
  const expected = [
    { platform: "linux", tier: "recommended", field: "os", value: [{ name: "Ubuntu", version: "22.04" }] },
    { platform: "linux", tier: "recommended", field: "gpu", value: [{ vram_gb: 1 }] },
  ];
  expect(parseSteamRequirements(input, "730")).toEqual(expected);
  input["730"].data.platforms = { ...input["730"].data.platforms, mac: true };
  expect(parseSteamRequirements(input, "730")).toEqual([
    { platform: "mac", tier: "minimum", field: "os", value: [{ name: "macOS", version: "14.0" }] },
    { platform: "mac", tier: "minimum", field: "cpu", value: [{ model: "Apple M1 Pro" }] }, ...expected,
  ]);
  expect(parseSteamRequirements(input, "570")).toBeNull();
  expect(parseSteamRequirements({ "730": { success: false } }, "730")).toEqual([]);
});

let free: string;
let paid: string;
let path: string;
const day = 86_400_000;
beforeAll(async () => {
  await migrate();
  free = (await createAccount({ plan: "free" })).key;
  paid = (await createAccount({ plan: "starter" })).key;
  await importStoreGames(env.DB, "steam", [{ external_id: "730", name: "Fixture title" }]);
  path = "/v1/games/" + await resolveExternalGameId(env.DB, "steam", 730) + "/requirements";
});

function get(key: string, target = path, flag?: "off") {
  return router.handle(new Request(BASE + target, { headers: { Authorization: "Bearer " + key } }),
    { ...env, STEAM_SYSTEM_REQUIREMENTS: flag }, createExecutionContext());
}

afterEach(() => vi.unstubAllGlobals());

it("gates paid access, fetches keylessly once, persists facts, and hides cached data when paused", async () => {
  const storefront = vi.fn(async () => Response.json(app("730", li("Memory", "8 GB RAM") +
    li("Additional Notes", "private fixture prose<br><strong>Storage:</strong> 1 GB") + li("Processor", "indeterminate"))));
  vi.stubGlobal("fetch", storefront);
  const denied = await get(free);
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ error: { code: "entitlement_required", message: expect.stringContaining("Upgrade to Starter") } });
  expect((await get(paid, "/v1/games/invalid/requirements")).status).toBe(400);
  expect((await get(paid, "/v1/games/00000000-0000-4000-8000-000000000001/requirements")).status).toBe(404);
  expect((await get(paid, path, "off")).status).toBe(503);
  expect(storefront).not.toHaveBeenCalled();
  const response = await get(paid);
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const body = await response.json();
  expect(body).toEqual({ data: { id: path.split("/")[3], requirements: [{
    platform: "windows", tier: "minimum", field: "ram_gb", value: 8,
    source: "Steam store page", url: "https://store.steampowered.com/app/730/",
    checked_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
  }] } });
  expect(storefront).toHaveBeenCalledWith(
    new URL("https://store.steampowered.com/api/appdetails?appids=730&cc=us&l=english"),
    expect.objectContaining({ headers: { Accept: "application/json", "Cache-Control": "no-cache" }, redirect: "manual" }),
  );
  expect(await (await get(paid)).json()).toEqual(body);
  expect(await env.DB.prepare("SELECT facts FROM steam_system_requirements").first("facts"))
    .toBe('[{"field":"ram_gb","value":8,"platform":"windows","tier":"minimum"}]');
  expect((await get(paid, path, "off")).status).toBe(503);
  expect((await get(paid, "/v1/games/requirements")).status).toBe(400);
  expect(storefront).toHaveBeenCalledTimes(1);

  await env.DB.prepare("UPDATE steam_system_requirements SET checked_at = checked_at - ?, attempted_at = attempted_at - ?")
    .bind(31 * day, 31 * day).run();
  storefront.mockRejectedValue(new Error("source offline"));
  for (const result of await Promise.all([get(paid), get(paid)])) expect(result.status).toBe(200);
  expect(storefront).toHaveBeenCalledTimes(2);

  await importStoreGames(env.DB, "steam", [{ external_id: "570", name: "Second fixture" }]);
  const secondId = await resolveExternalGameId(env.DB, "steam", 570);
  const second = "/v1/games/" + secondId + "/requirements";
  await env.DB.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<99) " +
    "INSERT INTO steam_system_requirements (app_id, attempted_at) SELECT CAST(i AS TEXT), ? FROM n").bind(Date.now()).run();
  expect((await get(paid, second)).status).toBe(503);
  expect(storefront).toHaveBeenCalledTimes(2);
  await env.DB.prepare("UPDATE game_external_ids SET game_id = ? WHERE provider = 'steam' AND external_id = '730'")
    .bind(secondId).run();
  expect(await (await get(paid, second)).json()).toEqual({ data: { id: secondId, requirements: [] } });
});
