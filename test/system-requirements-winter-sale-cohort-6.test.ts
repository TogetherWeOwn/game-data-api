import { beforeAll, expect, it } from "vitest";
import { publishProfiles } from "../src/requirements/model";
import { pilot, publisherSources } from "../src/requirements/pilot";
import { postPilot, postPilotSources } from "../src/requirements/post-pilot";
import { REQUIREMENTS_PATH } from "../src/requirements/route";
import { winterSaleProfiles, winterSaleSources } from "../src/requirements/winter-sale";
import {
  winterSaleCohort3Profiles,
  winterSaleCohort3Sources,
} from "../src/requirements/winter-sale-cohort-3";
import {
  winterSaleCohort4Profiles,
  winterSaleCohort4Sources,
} from "../src/requirements/winter-sale-cohort-4";
import {
  winterSaleCohort6Profiles,
  winterSaleCohort6Sources,
} from "../src/requirements/winter-sale-cohort-6";
import { call, createAccount, migrate } from "./helpers";

const appIds = [
  "637090",
  "718850",
  "729040",
  "882100",
  "1286680",
  "1577120",
  "1867240",
  "2272360",
  "2300320",
  "2385530",
];
const parallelCohortAppIds = [
  "8870",
  "200510",
  "255710",
  "360430",
  "368260",
  "457140",
  "1030830",
  "1030840",
  "1091500",
  "1203620",
  "2456740",
];
const publisherHosts = [
  "playersupport.plaion.com",
  "support.borderlands.com",
  "support.2k.com",
  "support.team17.com",
  "www.farming-simulator.com",
  "www.paradoxinteractive.com",
];
const minimumOnly = ["729040", "2300320"];
const pathFor = (app: string) => REQUIREMENTS_PATH.replace("{appId}", app);

beforeAll(migrate);

it("serves ten distinct tracked Windows games with complete, attributed tiers on Starter", async () => {
  const priorAppIds = {
    ...pilot,
    ...postPilot,
    ...winterSaleProfiles,
    ...winterSaleCohort3Profiles,
    ...winterSaleCohort4Profiles,
  };
  const priorSources = {
    ...publisherSources,
    ...postPilotSources,
    ...winterSaleSources,
    ...winterSaleCohort3Sources,
    ...winterSaleCohort4Sources,
  };
  expect(Object.keys(winterSaleCohort6Profiles)).toEqual(appIds);
  expect(
    appIds.filter((app) => Object.hasOwn(priorAppIds, app) || parallelCohortAppIds.includes(app)),
  ).toEqual([]);
  expect(
    Object.keys(winterSaleCohort6Sources).filter((source) => Object.hasOwn(priorSources, source)),
  ).toEqual([]);

  const { key: starter } = await createAccount({ plan: "starter" });
  const { key: free } = await createAccount({ plan: "free" });
  for (const appId of appIds) {
    const response = await call(pathFor(appId), { key: starter });
    expect(response.status, appId).toBe(200);
    expect(response.headers.get("Cache-Control"), appId).toBe("no-store");
    const { data } = await response.json<{
      data: { steam_app_id: string; profiles: ReturnType<typeof publishProfiles> };
    }>();
    expect(data.steam_app_id).toBe(appId);
    expect(data.profiles.map(({ tier }) => tier.value)).toEqual(
      minimumOnly.includes(appId) ? ["minimum"] : ["minimum", "recommended"],
    );
    expect(data.profiles).toEqual(
      publishProfiles(winterSaleCohort6Profiles[appId], winterSaleCohort6Sources),
    );

    for (const [index, profile] of data.profiles.entries()) {
      const expected = winterSaleCohort6Profiles[appId][index];
      const { publisher, url, checked_at } = winterSaleCohort6Sources[expected.source];
      const sourceUrl = new URL(url);
      expect(sourceUrl.protocol).toBe("https:");
      expect(publisherHosts).toContain(sourceUrl.hostname);
      expect(new Date(checked_at).toISOString()).toBe(checked_at.replace(/Z$/, ".000Z"));
      expect(
        Object.keys(profile).filter(
          (field) =>
            !["tier", "edition", "os", "cpu", "gpu", "gpu_vram", "ram", "storage"].includes(field),
        ),
      ).toEqual([]);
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
  expect((await call(pathFor("2807960"), { key: starter })).status).toBe(404);
  expect((await call(pathFor("2272360"))).status).toBe(401);
});

it("withdraws each 2K Borderlands document independently", () => {
  const withdrawn = {
    ...winterSaleCohort6Sources,
    tinyTinasWonderlands: { ...winterSaleCohort6Sources.tinyTinasWonderlands, enabled: false },
  };
  expect(publishProfiles(winterSaleCohort6Profiles["1286680"], withdrawn)).toEqual([]);
  expect(publishProfiles(winterSaleCohort6Profiles["729040"], withdrawn)).toEqual(
    publishProfiles(winterSaleCohort6Profiles["729040"], winterSaleCohort6Sources),
  );
});

it("keeps publisher-stated edition scope and records no unstated video memory", () => {
  expect(winterSaleCohort6Profiles["729040"][0].edition).toBe("Enhanced");
  for (const app of appIds.filter((id) => id !== "729040")) {
    expect(
      winterSaleCohort6Profiles[app].every(({ edition }) => edition === "Base game"),
      app,
    ).toBe(true);
  }
  for (const app of ["2272360", "637090"]) {
    expect(winterSaleCohort6Profiles[app].map(({ gpu_vram }) => gpu_vram)).toEqual([
      undefined,
      undefined,
    ]);
  }
});

it("pins publisher-stated values for representative profiles", () => {
  expect(winterSaleCohort6Profiles["2272360"][1]).toMatchObject({
    os: [{ family: "Windows", version: "11", bits: 64 }],
    ram: { amount: 32, unit: "GB" },
    storage: { amount: 125, unit: "GB", medium: "NVMe" },
  });
  expect(winterSaleCohort6Profiles["2300320"][0]).toMatchObject({
    os: [
      { family: "Windows", version: "10", bits: 64 },
      { family: "Windows", version: "11", bits: 64 },
    ],
    gpu_vram: { amount: 3, unit: "GB" },
    ram: { amount: 8, unit: "GB" },
    storage: { amount: 45, unit: "GB" },
  });
  expect(winterSaleCohort6Profiles["882100"][0].cpu).toEqual([{ clock_ghz: 2.4, cores: 4 }]);
  expect(winterSaleCohort6Profiles["729040"][0].os).toEqual([
    { family: "Windows", version: "7", bits: 64, or_later: true },
  ]);
  expect(winterSaleCohort6Profiles["1577120"][1]).toMatchObject({
    gpu_vram: { amount: 6, unit: "GB" },
    ram: { amount: 16, unit: "GB" },
    storage: { amount: 50, unit: "GB" },
  });
  expect(winterSaleCohort6Profiles["637090"][1].storage).toEqual({
    amount: 30,
    unit: "GB",
    medium: "SSD",
  });
});
