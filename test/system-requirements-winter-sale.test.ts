import { beforeAll, expect, it } from "vitest";
import { publishProfiles } from "../src/requirements/model";
import { pilot } from "../src/requirements/pilot";
import { postPilot } from "../src/requirements/post-pilot";
import { REQUIREMENTS_PATH } from "../src/requirements/route";
import { winterSaleProfiles, winterSaleSources } from "../src/requirements/winter-sale";
import { call, createAccount, migrate } from "./helpers";

const appIds = [
  "1237970", "1446780", "1593500", "1888930", "1895880",
  "2215430", "2322010", "2420110", "2531310", "2651280",
];
const pathFor = (app: string) => REQUIREMENTS_PATH.replace("{appId}", app);

beforeAll(migrate);

it("serves both attributed tiers for the ten Winter Sale games and excludes Free", async () => {
  const starter = (await createAccount({ plan: "starter" })).key;
  const free = (await createAccount({ plan: "free" })).key;

  expect(Object.keys(winterSaleProfiles)).toEqual(appIds);
  for (const appId of appIds) {
    expect(Object.hasOwn(pilot, appId)).toBe(false);
    expect(Object.hasOwn(postPilot, appId)).toBe(false);
    const response = await call(pathFor(appId), { key: starter });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const { data } = await response.json<{ data: { steam_app_id: string; profiles: ReturnType<typeof publishProfiles> } }>();
    expect(data.steam_app_id).toBe(appId);
    expect(data.profiles.map(({ tier }) => tier.value)).toEqual(["minimum", "recommended"]);
    expect(data.profiles).toEqual(publishProfiles(winterSaleProfiles[appId], winterSaleSources));
    for (const [index, profile] of data.profiles.entries()) {
      const expected = winterSaleProfiles[appId][index];
      const { publisher, url, checked_at } = winterSaleSources[expected.source];
      expect(new URL(url).origin).toMatch(/^https:\/\/(www\.ea\.com|www\.monsterhunter\.com|www\.playstation\.com|support\.nixxes\.com|feedback\.naughtydog\.com)$/);
      expect(new Date(checked_at).toISOString()).toBe(checked_at.replace(/Z$/, ".000Z"));
      expect(Object.keys(profile).sort()).toEqual(["cpu", "gpu", "os", "ram", "storage", "tier"]);
      for (const facts of Object.values(profile)) {
        for (const fact of Array.isArray(facts) ? facts : [facts]) {
          expect(fact.source).toEqual({ publisher, url, checked_at });
        }
      }
    }

    const excluded = await call(pathFor(appId), { key: free });
    expect(excluded.status).toBe(403);
    expect(await excluded.json()).toMatchObject({ error: { code: "entitlement_required" } });
  }
});

it("withdraws one publisher document while preserving the other cohort profiles", () => {
  const sources = {
    ...winterSaleSources,
    horizonForbiddenWest: { ...winterSaleSources.horizonForbiddenWest, enabled: false },
  };
  expect(publishProfiles(winterSaleProfiles["2420110"], sources)).toEqual([]);
  expect(publishProfiles(winterSaleProfiles["2531310"], sources)).toHaveLength(2);
});
