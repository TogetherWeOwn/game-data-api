import { beforeAll, expect, it } from "vitest";
import coverageA from "../docs/evidence/system-requirements/coverage-a.json";
import recheck from "../docs/evidence/system-requirements/coverage-recheck.json";
import windowsTiers from "../docs/evidence/windows-system-requirements.json";
import { publishProfiles, type PublisherSource } from "../src/requirements/model";
import { pilot, publisherSources } from "../src/requirements/pilot";
import { REQUIREMENTS_PATH } from "../src/requirements/route";
import { call, createAccount, migrate } from "./helpers";

const appId = "1091500";
const pathFor = (app: string) => REQUIREMENTS_PATH.replace("{appId}", app);
const path = pathFor(appId);
const newPilotApps = ["105600", "367520", "413150", "588650", "892970", "1145360", "1245620"];
const unresolvedApps = ["400", "440", "570", "620", "730", "252490"];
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
  const newPath = pathFor("1245620");
  expect((await call(newPath)).status).toBe(401);
  for (const plan of ["free", "internal"]) {
    const { key } = await createAccount({ plan });
    for (const route of [newPath, pathFor("1"), pathFor("553850"), path]) {
      const response = await call(route, { key });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "entitlement_required" } });
    }
  }
  for (const plan of ["pro", "business"]) {
    const { key } = await createAccount({ plan });
    expect((await call(newPath, { key })).status).toBe(200);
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
      expect(Object.keys(profile).every((key) =>
        /^(tier|edition|product|os|cpu|gpu|gpu_vram|ram|storage|game_version|also_applies_to|target)$/.test(key))).toBe(true);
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

it.each(["553850", "1091500"])("appends exactly the reviewed Windows tiers for %s", async (app) => {
  const response = await call(pathFor(app), { key: starter });
  expect(response.status).toBe(200);
  const { data } = await response.json<{ data: { profiles: ReturnType<typeof publishProfiles> } }>();
  const [minimum, recommended, ...rest] = data.profiles;
  const advanced = rest.filter((profile) => profile.os?.[0].value.family !== "macOS");
  expect([minimum.tier.value, recommended.tier.value]).toEqual(["minimum", "recommended"]);

  const expected = windowsTiers.filter(({ steam_app_id }) => steam_app_id === app).map(({ source, scope, facts }) => {
    const fact = (value: unknown) => ({ value, source });
    return {
      ...Object.fromEntries(Object.entries(facts).map(([field, value]) => [
        field, Array.isArray(value) ? value.map(fact) : fact(value),
      ])),
      ...(scope.version && { game_version: fact(scope.version) }),
      ...(scope.also_applies_to && { also_applies_to: scope.also_applies_to.map(fact) }),
    };
  });
  expect(advanced).toEqual(expected);
});

it.each([
  ["helldivers", "553850", "1091500"],
  ["cyberpunk", "1091500", "553850"],
] as const)("withdraws baseline and advanced tiers together for %s", async (document, app, otherApp) => {
  const macProfiles = (await (await call(pathFor(app), { key: starter })).json<{ data: { profiles: { os?: { value: { family: string } }[] }[] } }>())
    .data.profiles.filter(({ os }) => os?.[0].value.family === "macOS");
  const otherPath = pathFor(otherApp);
  const before = await (await call(otherPath, { key: starter })).json();
  const source: PublisherSource = publisherSources[document];
  source.enabled = false;
  try {
    const withdrawn = await call(pathFor(app), { key: starter });
    expect(withdrawn.status).toBe(200);
    expect(await withdrawn.json()).toEqual({ data: { steam_app_id: app, profiles: macProfiles } });
    expect(await (await call(otherPath, { key: starter })).json()).toEqual(before);
  } finally {
    source.enabled = true;
  }
});

it("publishes the seven reviewed base-game profiles with their exact source and supported facts", async () => {
  const reviewed = [
    ...coverageA.flatMap(({ steam_app_id, profiles }) =>
      profiles.map(({ source, facts }) => ({ steam_app_id, source, facts }))),
    ...recheck.flatMap(({ steam_app_id, source, profiles }) => source
      ? profiles.map((facts) => ({ steam_app_id, source, facts }))
      : []),
  ];
  expect([...new Set(reviewed.map(({ steam_app_id }) => steam_app_id))].sort()).toEqual([...newPilotApps].sort());

  for (const app of newPilotApps) {
    const profiles = reviewed.filter(({ steam_app_id }) => steam_app_id === app);
    const response = await call(pathFor(app), { key: starter });
    expect(response.status).toBe(200);
    const { data } = await response.json<{ data: { profiles: ReturnType<typeof publishProfiles> } }>();
    expect(data.profiles).toHaveLength(profiles.length);
    for (const { source, facts } of profiles) {
      const tier = facts.tier.toLowerCase() === "recommended" ? "recommended" : "minimum";
      const expectedOs = facts.os.map((os) => {
        if (!("build" in os)) return os;
        const { build, ...rest } = os;
        return { ...rest, version: `${rest.version} (build ${build})` };
      });
      const cpu = facts.cpu?.map((value) => {
        if (!("family" in value)) return value;
        const { family, ...rest } = value;
        return { model: family, ...rest };
      });
      const gpu = facts.gpu?.map((value) => "family" in value ? { model: value.family } : value);
      const gpuVram = gpu?.length === 1 && "vram" in gpu[0] && Object.keys(gpu[0]).length === 1
        ? gpu[0].vram
        : undefined;
      const profile = data.profiles.find((entry) =>
        entry.tier.value === tier && entry.os?.[0].value.family === expectedOs[0].family);
      const fact = (value: unknown) => ({ value, source });
      expect(profile).toEqual({
        tier: fact(tier),
        os: expectedOs.map(fact),
        ...(cpu && { cpu: expect.arrayContaining(cpu.map(fact)) }),
        ...(gpuVram ? { gpu_vram: fact(gpuVram) } : gpu && { gpu: expect.arrayContaining(gpu.map(fact)) }),
        ram: fact(facts.ram),
        ...("storage" in facts && facts.storage && { storage: fact(facts.storage) }),
      });
      expect(profile?.cpu?.length).toBe(cpu?.length);
      expect(profile?.gpu?.length).toBe(gpuVram ? undefined : gpu?.length);
    }
  }
});

it("distinguishes malformed, out-of-pilot and unavailable results", async () => {
  const bad = await call(pathFor("01"), { key: starter });
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ error: { code: "invalid_external_id" } });
  const unknown = await call(pathFor("1"), { key: starter });
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toMatchObject({ error: { code: "requirements_outside_pilot" } });
  for (const app of unresolvedApps) {
    const unavailable = await call(pathFor(app), { key: starter });
    expect(unavailable.status).toBe(200);
    expect(await unavailable.json()).toEqual({ data: { steam_app_id: app, profiles: [] } });
  }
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

it("withdraws one newly published document at the keyed route without affecting another", async () => {
  const terrariaPath = pathFor("105600");
  const otherPath = pathFor("367520");
  const before = await (await call(otherPath, { key: starter })).json();
  const source: PublisherSource = publisherSources.terraria;
  source.enabled = false;
  try {
    const withdrawn = await call(terrariaPath, { key: starter });
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.headers.get("Cache-Control")).toBe("no-store");
    expect(await withdrawn.json()).toEqual({ data: { steam_app_id: "105600", profiles: [] } });
    expect(await (await call(otherPath, { key: starter })).json()).toEqual(before);
  } finally {
    source.enabled = true;
  }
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
