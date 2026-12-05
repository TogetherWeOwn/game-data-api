import { beforeAll, expect, it } from "vitest";
import { publishProfiles } from "../src/requirements/model";
import { pilot, publisherSources } from "../src/requirements/pilot";
import { postPilot, postPilotSources } from "../src/requirements/post-pilot";
import { REQUIREMENTS_PATH } from "../src/requirements/route";
import { winterSaleProfiles, winterSaleSources } from "../src/requirements/winter-sale";
import { winterSaleCohort3Profiles, winterSaleCohort3Sources } from "../src/requirements/winter-sale-cohort-3";
import { call, createAccount, migrate } from "./helpers";

const appIds = [
  "289070", "377160", "394360", "489830", "990080",
  "1151340", "1222140", "1716740", "2344520", "4080220",
];
const publisherHosts = [
  "help.bethesda.net", "help.ea.com", "portkeygamessupport.wbgames.com",
  "support.civilization.com", "us.support.blizzard.com",
  "www.paradoxinteractive.com", "www.quanticdream.com",
];
const pathFor = (app: string) => REQUIREMENTS_PATH.replace("{appId}", app);

beforeAll(migrate);

it("adds ten tracked games with two complete, publisher-attributed Windows tiers each", async () => {
  const priorAppIds = { ...pilot, ...postPilot, ...winterSaleProfiles };
  const priorSources = { ...publisherSources, ...postPilotSources, ...winterSaleSources };
  expect(Object.keys(winterSaleCohort3Profiles)).toEqual(appIds);
  expect(appIds.filter((app) => Object.hasOwn(priorAppIds, app))).toEqual([]);
  expect(Object.keys(winterSaleCohort3Sources).filter((source) => Object.hasOwn(priorSources, source))).toEqual([]);

  const { key: starter } = await createAccount({ plan: "starter" });
  const { key: free } = await createAccount({ plan: "free" });
  for (const appId of appIds) {
    const response = await call(pathFor(appId), { key: starter });
    expect(response.status, appId).toBe(200);
    expect(response.headers.get("Cache-Control"), appId).toBe("no-store");
    const { data } = await response.json<{ data: { steam_app_id: string; profiles: ReturnType<typeof publishProfiles> } }>();
    expect(data.steam_app_id).toBe(appId);
    expect(data.profiles.map(({ tier }) => tier.value)).toEqual(["minimum", "recommended"]);
    expect(data.profiles).toEqual(publishProfiles(winterSaleCohort3Profiles[appId], winterSaleCohort3Sources));

    for (const [index, profile] of data.profiles.entries()) {
      const expected = winterSaleCohort3Profiles[appId][index];
      const { publisher, url, checked_at } = winterSaleCohort3Sources[expected.source];
      expect(new URL(url).protocol).toBe("https:");
      expect(publisherHosts).toContain(new URL(url).hostname);
      expect(new Date(checked_at).toISOString()).toBe(checked_at.replace(/Z$/, ".000Z"));
      expect(Object.keys(profile).filter((field) => ![
        "tier", "edition", "game_version", "os", "cpu", "gpu", "gpu_vram", "ram", "storage",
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
  expect((await call(pathFor("72850"), { key: starter })).status).toBe(404);
  expect((await call(pathFor("1203620"), { key: starter })).status).toBe(404);
  expect((await call(pathFor("4080220"))).status).toBe(401);
});

it("withdraws Skyrim Special Edition by document without withdrawing Fallout 4 from the same publisher", () => {
  const withdrawn = {
    ...winterSaleCohort3Sources,
    skyrimSpecialEdition: { ...winterSaleCohort3Sources.skyrimSpecialEdition, enabled: false },
  };
  expect(publishProfiles(winterSaleCohort3Profiles["489830"], withdrawn)).toEqual([]);
  expect(publishProfiles(winterSaleCohort3Profiles["377160"], withdrawn))
    .toEqual(publishProfiles(winterSaleCohort3Profiles["377160"], winterSaleCohort3Sources));
});
