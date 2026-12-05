import { beforeAll, expect, it } from "vitest";
import { publishProfiles } from "../src/requirements/model";
import { pilot, publisherSources } from "../src/requirements/pilot";
import { REQUIREMENTS_PATH } from "../src/requirements/route";
import { call, createAccount, migrate } from "./helpers";

const appId = "1091500";
const pathFor = (app: string) => REQUIREMENTS_PATH.replace("{appId}", app);
const path = pathFor(appId);
const cohort = [
  "400", "440", "570", "620", "730", "8930", "105600", "252490", "367520", "413150",
  "553850", "578080", "588650", "892970", "1086940", "1091500", "1145360", "1172470", "1174180", "1245620",
];
let starter: string;

beforeAll(async () => {
  await migrate();
  starter = (await createAccount({ plan: "starter" })).key;
});

it("requires a Starter, Pro or Business key before revealing pilot coverage", async () => {
  expect((await call(path)).status).toBe(401);
  for (const plan of ["free", "internal"]) {
    const { key } = await createAccount({ plan });
    for (const route of [path, pathFor("1")]) {
      const response = await call(route, { key });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "entitlement_required" } });
    }
  }
  for (const plan of ["pro", "business"]) {
    const { key } = await createAccount({ plan });
    expect((await call(path, { key })).status).toBe(200);
  }
});

it("returns only attributed facts for the exact bounded research cohort", async () => {
  expect(Object.keys(pilot)).toEqual(cohort);
  for (const app of cohort) {
    const response = await call(pathFor(app), { key: starter });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.has("RateLimit-Limit")).toBe(true);
    const { data } = await response.json<{ data: { steam_app_id: string; profiles: ReturnType<typeof publishProfiles> } }>();
    expect(data.steam_app_id).toBe(app);
    expect(data.profiles).toHaveLength(pilot[app].filter(({ source }) => publisherSources[source].enabled).length);
    for (const profile of data.profiles) {
      expect(Object.keys(profile).every((key) => /^(tier|os|cpu|gpu|gpu_vram|ram|storage)$/.test(key))).toBe(true);
      for (const entry of Object.values(profile).flat()) {
        expect(Object.keys(entry).sort()).toEqual(["source", "value"]);
        expect(Object.keys(entry.source).sort()).toEqual(["checked_at", "publisher", "url"]);
        const url = new URL(entry.source.url);
        expect(url.protocol).toBe("https:");
        expect(url.hostname).not.toMatch(/steampowered\.com|steamcommunity\.com|igdb\.com/);
        expect(Number.isFinite(Date.parse(entry.source.checked_at))).toBe(true);
        expect(entry.source.publisher).toBeTruthy();
      }
    }
  }
  const { data } = await (await call(path, { key: starter })).json<{ data: { profiles: ReturnType<typeof publishProfiles> } }>();
  const minimum = data.profiles.find(({ tier }) => tier.value === "minimum");
  expect(minimum?.storage).toMatchObject({
    value: { amount: 70, unit: "GB", medium: "SSD" },
    source: { publisher: "CD Projekt Red" },
  });
  expect(minimum?.gpu).toHaveLength(3);
  expect(minimum?.gpu?.find(({ value }) => value.model === "AMD Radeon RX 580")?.value.vram)
    .toEqual({ amount: 8, unit: "GB" });
});

it("distinguishes malformed, out-of-pilot and unavailable results", async () => {
  const bad = await call(pathFor("01"), { key: starter });
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ error: { code: "invalid_external_id" } });
  const unknown = await call(pathFor("1"), { key: starter });
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toMatchObject({ error: { code: "requirements_outside_pilot" } });
  const unavailable = await call(pathFor("400"), { key: starter });
  expect(await unavailable.json()).toEqual({ data: { steam_app_id: "400", profiles: [] } });
});

it("withdraws all facts from one publisher document while preserving the other profiles", () => {
  const published = publishProfiles(pilot["8930"], {
    ...publisherSources,
    civilizationLinux: { ...publisherSources.civilizationLinux, enabled: false },
  });
  expect(published).toHaveLength(1);
  expect(published[0].os?.[0].value.family).toBe("macOS");
  expect(published[0].tier.source.url).toBe(publisherSources.civilizationMac.url);
});

it("documents access and displays a fictional public response example", async () => {
  const plans = await (await call("/v1/plans")).json<{ data: { id: string; systemRequirements: boolean }[] }>();
  expect(plans.data.map(({ id, systemRequirements }) => [id, systemRequirements])).toEqual([
    ["free", false], ["starter", true], ["pro", true], ["business", true],
  ]);
  const docs = await (await call("/docs")).text();
  expect(docs).toContain('id="get-v1-games-external-steam-appid-system-requirements"');
  expect(docs).toContain("Example Publisher");
  expect(docs).not.toContain(publisherSources.cyberpunk.url);
  const pricing = await (await call("/pricing")).text();
  expect(pricing).toMatch(/System requirements pilot<\/a><\/th><td>Unavailable<\/td><td>Included<\/td><td>Included<\/td><td>Included<\/td>/);
});
