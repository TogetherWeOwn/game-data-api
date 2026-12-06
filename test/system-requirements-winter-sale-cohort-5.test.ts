import { beforeAll, expect, it } from "vitest";
import { publishProfiles } from "../src/requirements/model";
import { pilot, publisherSources } from "../src/requirements/pilot";
import { postPilot, postPilotSources } from "../src/requirements/post-pilot";
import { REQUIREMENTS_PATH } from "../src/requirements/route";
import { winterSaleProfiles, winterSaleSources } from "../src/requirements/winter-sale";
import { winterSaleCohort3Profiles, winterSaleCohort3Sources } from "../src/requirements/winter-sale-cohort-3";
import { winterSaleCohort4Profiles, winterSaleCohort4Sources } from "../src/requirements/winter-sale-cohort-4";
import { winterSaleCohort5Profiles, winterSaleCohort5Sources } from "../src/requirements/winter-sale-cohort-5";
import { winterSaleCohort6Profiles, winterSaleCohort6Sources } from "../src/requirements/winter-sale-cohort-6";
import { call, createAccount, migrate } from "./helpers";

const appIds = [
  "200510", "255710", "360430", "368260", "457140",
  "1030830", "1030840", "1203620", "2456740", "8870",
].sort((a, b) => Number(a) - Number(b));
const publisherHosts = [
  "enshrouded.zendesk.com", "support.2k.com", "support.klei.com",
  "support.playinzoi.com", "www.paradoxinteractive.com",
];
const minimumOnly = ["457140"];
const pathFor = (app: string) => REQUIREMENTS_PATH.replace("{appId}", app);

beforeAll(migrate);

it("serves ten distinct tracked Windows games with complete, attributed tiers on Starter", async () => {
  const priorAppIds = {
    ...pilot, ...postPilot, ...winterSaleProfiles, ...winterSaleCohort3Profiles, ...winterSaleCohort4Profiles,
    ...winterSaleCohort6Profiles,
  };
  const priorSources = {
    ...publisherSources, ...postPilotSources, ...winterSaleSources, ...winterSaleCohort3Sources, ...winterSaleCohort4Sources,
    ...winterSaleCohort6Sources,
  };
  expect(Object.keys(winterSaleCohort5Profiles)).toEqual(appIds);
  expect(appIds.filter((app) => Object.hasOwn(priorAppIds, app))).toEqual([]);
  expect(Object.keys(winterSaleCohort5Sources).filter((source) => Object.hasOwn(priorSources, source))).toEqual([]);

  const { key: starter } = await createAccount({ plan: "starter" });
  const { key: free } = await createAccount({ plan: "free" });
  for (const appId of appIds) {
    const response = await call(pathFor(appId), { key: starter });
    expect(response.status, appId).toBe(200);
    expect(response.headers.get("Cache-Control"), appId).toBe("no-store");
    const { data } = await response.json<{ data: { steam_app_id: string; profiles: ReturnType<typeof publishProfiles> } }>();
    expect(data.steam_app_id).toBe(appId);
    expect(data.profiles.map(({ tier }) => tier.value)).toEqual(minimumOnly.includes(appId) ? ["minimum"] : ["minimum", "recommended"]);
    expect(data.profiles).toEqual(publishProfiles(winterSaleCohort5Profiles[appId], winterSaleCohort5Sources));

    for (const [index, profile] of data.profiles.entries()) {
      const expected = winterSaleCohort5Profiles[appId][index];
      const { publisher, url, checked_at } = winterSaleCohort5Sources[expected.source];
      const sourceUrl = new URL(url);
      expect(sourceUrl.protocol).toBe("https:");
      expect(publisherHosts).toContain(sourceUrl.hostname);
      expect(new Date(checked_at).toISOString()).toBe(checked_at.replace(/Z$/, ".000Z"));
      expect(Object.keys(profile).filter((field) => ![
        "tier", "edition", "os", "cpu", "gpu", "gpu_vram", "ram", "storage",
      ].includes(field))).toEqual([]);
      for (const alternatives of [profile.os, profile.cpu, profile.gpu]) {
        expect(alternatives?.length).toBeGreaterThan(0);
      }
      expect(profile.os?.every(({ value }) => value.family === "Windows")).toBe(true);
      expect(profile.ram?.value.amount).toBeGreaterThan(0);
      expect(profile.storage?.value.amount).toBeGreaterThan(0);
      for (const field of Object.values(profile)) {
        for (const fact of Array.isArray(field) ? field : [field]) {
          expect(fact.source).toEqual({ publisher, url, checked_at });
        }
      }
    }

    const excluded = await call(pathFor(appId), { key: free });
    expect(excluded.status).toBe(403);
    expect(await excluded.json()).toMatchObject({ error: { code: "entitlement_required" } });
  }
  expect((await call(pathFor("312060"), { key: starter })).status).toBe(404);
  expect((await call(pathFor("1203620"))).status).toBe(401);
});

it("withdraws each 2K Mafia document independently", () => {
  const withdrawn = {
    ...winterSaleCohort5Sources,
    mafia3: { ...winterSaleCohort5Sources.mafia3, enabled: false },
  };
  expect(publishProfiles(winterSaleCohort5Profiles["360430"], withdrawn)).toEqual([]);
  expect(publishProfiles(winterSaleCohort5Profiles["1030840"], withdrawn))
    .toEqual(publishProfiles(winterSaleCohort5Profiles["1030840"], winterSaleCohort5Sources));
});

it("keeps publisher-stated edition scope and tier-wide video memory", () => {
  expect(winterSaleCohort5Profiles["1030840"].every(({ edition }) => edition === undefined)).toBe(true);
  expect(winterSaleCohort5Profiles["360430"].map(({ gpu_vram }) => gpu_vram)).toEqual([
    { amount: 2, unit: "GB" },
    { amount: 4, unit: "GB" },
  ]);
  expect(winterSaleCohort5Profiles["457140"][0].os).toEqual([
    { family: "Windows", version: "10", minimum_release: "21H1" },
  ]);
});

it("pins publisher-stated values for representative profiles", () => {
  expect(winterSaleCohort5Profiles["1203620"][0]).toMatchObject({
    os: [{ family: "Windows", version: "10", bits: 64 }],
    cpu: [{ model: "Intel Core i5-6400", clock_ghz: 2.7, cores: 4 }, { model: "AMD Ryzen 5 1500X", clock_ghz: 3.5, cores: 4 }],
    ram: { amount: 16, unit: "GB" },
    storage: { amount: 60, unit: "GB" },
  });
  expect(winterSaleCohort5Profiles["255710"][1]).toMatchObject({
    ram: { amount: 6, unit: "GB" },
    storage: { amount: 4, unit: "GB" },
    gpu: [
      { model: "NVIDIA GeForce GTX 660", vram: { amount: 2, unit: "GB" } },
      { model: "AMD Radeon HD 7870", vram: { amount: 2, unit: "GB" } },
    ],
  });
  expect(winterSaleCohort5Profiles["368260"][0].gpu_vram).toBeUndefined();
  expect(winterSaleCohort5Profiles["200510"][1].cpu?.[0]).toEqual({ clock_ghz: 2, cores: 2 });
});
