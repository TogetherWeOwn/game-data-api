import { beforeAll, expect, it } from "vitest";
import snapshot from "../docs/evidence/system-requirements/post-pilot-cohort.json";
import { publishProfiles } from "../src/requirements/model";
import { pilot, publisherSources } from "../src/requirements/pilot";
import { postPilot, postPilotSources } from "../src/requirements/post-pilot";
import { REQUIREMENTS_PATH } from "../src/requirements/route";
import { call, createAccount, migrate } from "./helpers";

const qualified = snapshot.titles.filter(({ verdict }) => verdict === "qualified");
const pathFor = (app: string) => REQUIREMENTS_PATH.replace("{appId}", app);
let starter: string;

beforeAll(async () => {
  await migrate();
  starter = (await createAccount({ plan: "starter" })).key;
});

it("publishes the eight exact editions with the normalized facts and credit from the qualified packs", async () => {
  const ids = qualified.map(({ steam_app_id: app }) => app).sort();
  expect(ids).toHaveLength(8);
  expect(Object.keys(postPilot).sort()).toEqual(ids);
  expect(ids.every((app) => !Object.hasOwn(pilot, app))).toBe(true);
  expect(Object.keys(postPilotSources).every((source) => !Object.hasOwn(publisherSources, source))).toBe(true);

  for (const { steam_app_id: app, scope, source: { publisher, url, checked_at }, profiles } of qualified) {
    const source = { publisher, url, checked_at };
    const expected = profiles.map(({ tier, ...hardware }) =>
      Object.fromEntries(
        Object.entries({ tier: tier.toLowerCase(), edition: scope.edition, ...hardware }).map(([field, value]) => [
          field,
          Array.isArray(value) ? value.map((alternative) => ({ value: alternative, source })) : { value, source },
        ]),
      ),
    );
    const response = await call(pathFor(app), { key: starter });
    expect(response.status, app).toBe(200);
    expect(response.headers.get("Cache-Control"), app).toBe("no-store");
    expect(await response.json(), app).toEqual({ data: { steam_app_id: app, profiles: expected } });
  }
});

it("applies paid entitlements before revealing coverage and excludes unresolved and missing coordinates", async () => {
  const included = pathFor("1426210");
  expect((await call(included)).status).toBe(401);
  for (const plan of ["pro", "business"]) {
    const { key } = await createAccount({ plan });
    expect((await call(included, { key })).status).toBe(200);
  }

  const { key: free } = await createAccount({ plan: "free" });
  const excluded = ["4262460", "3419430", "1"].map(pathFor);
  for (const path of [included, ...excluded]) {
    const response = await call(path, { key: free });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "entitlement_required" } });
  }
  for (const path of excluded) {
    const response = await call(path, { key: starter });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "requirements_outside_pilot" } });
  }
});

it("withdraws both GTA V editions from their shared source while keeping other documents available", () => {
  const withdrawn = {
    ...postPilotSources,
    gtaV: { ...postPilotSources.gtaV, enabled: false },
  };
  expect(publishProfiles(postPilot["271590"], withdrawn)).toEqual([]);
  expect(publishProfiles(postPilot["3240220"], withdrawn)).toEqual([]);
  expect(publishProfiles(postPilot["292030"], withdrawn))
    .toEqual(publishProfiles(postPilot["292030"], postPilotSources));
});
