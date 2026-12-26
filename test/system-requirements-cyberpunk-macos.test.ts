import { beforeAll, describe, expect, it } from "vitest";
import evidence from "../docs/evidence/system-requirements/cyberpunk-2077-macos.json";
import identityCases from "./fixtures/system-requirements/cyberpunk-2077-macos-identity-cases.json";
import { publishProfiles, type PublisherSource } from "../src/requirements/model";
import { pilot, publisherSources } from "../src/requirements/pilot";
import { REQUIREMENTS_PATH } from "../src/requirements/route";
import { call, createAccount, migrate } from "./helpers";

type Published = ReturnType<typeof publishProfiles>;
interface Scope {
  edition?: string;
  platform?: string;
  product: { store: string; namespace: string; id: string };
}

const appId = evidence.steam_identity.base_app.id;
const path = REQUIREMENTS_PATH.replace("{appId}", appId);
let starter: string;

const profileMatches = (profile: Published[number], scope: Scope) =>
  profile.edition?.value === scope.edition &&
  profile.os?.[0].value.family === scope.platform &&
  profile.product?.value.store === scope.product.store &&
  profile.product.value.namespace === scope.product.namespace &&
  profile.product.value.id === scope.product.id;

const macProfiles = async (key = starter) => {
  const { data } = await (await call(path, { key })).json<{ data: { profiles: Published } }>();
  return data.profiles.filter((profile) => profile.os?.[0].value.family === "macOS");
};

beforeAll(async () => {
  await migrate();
  starter = (await createAccount({ plan: "starter" })).key;
});

describe("Cyberpunk 2077 Ultimate Edition macOS profiles", () => {
  it("denies Free keys and serves Starter keys", async () => {
    const { key } = await createAccount({ plan: "free" });
    const denied = await call(path, { key });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: "entitlement_required" } });
    expect((await call(path, { key: starter })).status).toBe(200);
  });

  it("publishes four attributed profiles that carry the edition and the bundle scope", async () => {
    const profiles = await macProfiles();
    expect(profiles).toHaveLength(4);
    const source = {
      publisher: evidence.source.publisher,
      url: evidence.source.url,
      checked_at: evidence.source.checked_at,
    };
    const fact = (value: unknown) => ({ value, source });
    expect(profiles.map(({ tier, storage }) => [tier.value, storage?.value.amount])).toEqual([
      ["minimum", 159],
      ["minimum", 92],
      ["recommended", 159],
      ["recommended", 92],
    ]);

    for (const [index, profile] of profiles.entries()) {
      const published = evidence.profiles[index >> 1];
      const storefronts =
        index % 2 === 0 ? ["Apple App Store"] : ["Epic Games Store", "GOG", "Steam"];
      expect(profile).toEqual({
        tier: fact(published.tier),
        edition: fact(evidence.scope.edition),
        product: fact(evidence.scope.product),
        os: [fact(evidence.shared.os)],
        cpu: published.cpu.map(fact),
        ram: fact(published.ram),
        storage: fact({
          ...(index % 2 === 0
            ? evidence.shared.storage["apple-app-store"]
            : evidence.shared.storage.steam),
          storefronts,
          extra_install_space: true,
        }),
        target: fact(published.target),
      });
      expect(profile).not.toHaveProperty("gpu");
    }
    expect(evidence.shared.storage.epic).toEqual(evidence.shared.storage.steam);
    expect(evidence.shared.storage.gog).toEqual(evidence.shared.storage.steam);
  });

  it("describes the new fields in the OpenAPI schema and example", async () => {
    const spec = await (
      await call("/v1/openapi.json")
    ).json<{
      paths: Record<
        string,
        {
          get: {
            responses: Record<
              string,
              {
                content: Record<
                  string,
                  { schema: unknown; examples: { default: { value: unknown } } }
                >;
              }
            >;
          };
        }
      >;
    }>();
    const response = spec.paths[REQUIREMENTS_PATH].get.responses["200"].content["application/json"];
    const schema = JSON.stringify(response.schema);
    for (const term of ['"Ultimate Edition"', '"bundle"', '"resolutions"', '"storefronts"'])
      expect(schema).toContain(term);
    const example = JSON.stringify(response.examples.default.value);
    for (const term of ['"product"', '"Ultimate Edition"', '"storefronts"', '"resolutions"'])
      expect(example).toContain(term);
  });

  it("keeps the Windows profiles for the same app free of edition and product scope", async () => {
    const { data } = await (
      await call(path, { key: starter })
    ).json<{ data: { profiles: Published } }>();
    const windows = data.profiles.filter((profile) => profile.os?.[0].value.family === "Windows");
    expect(windows.length).toBeGreaterThan(0);
    for (const profile of windows) {
      expect(profile).not.toHaveProperty("edition");
      expect(profile).not.toHaveProperty("product");
    }
    expect(data.profiles.slice(0, windows.length)).toEqual(windows);
  });

  it.each(identityCases)(
    "selects the profile for $case only when every coordinate agrees",
    async (candidate) => {
      const published = await macProfiles();
      expect(published.some((profile) => profileMatches(profile, candidate))).toBe(
        candidate.matches,
      );
    },
  );

  it("publishes macOS only because the Steam app reports macOS support", () => {
    expect(evidence.steam_identity.base_app.macos).toBe(true);
    expect(evidence.steam_identity.bundle.included_app_ids).toContain(appId);
  });

  it("requires every scoped or Ultimate Edition profile in the catalog to carry both", async () => {
    const [post, winter, cohort3, cohort4] = await Promise.all([
      import("../src/requirements/post-pilot"),
      import("../src/requirements/winter-sale"),
      import("../src/requirements/winter-sale-cohort-3"),
      import("../src/requirements/winter-sale-cohort-4"),
    ]);
    const catalogs = [
      pilot,
      post.postPilot,
      winter.winterSaleProfiles,
      cohort3.winterSaleCohort3Profiles,
      cohort4.winterSaleCohort4Profiles,
    ] as Record<string, readonly { product?: unknown; edition?: string }[]>[];
    for (const catalog of catalogs) {
      for (const [app, profiles] of Object.entries(catalog)) {
        for (const profile of profiles) {
          expect([app, Boolean(profile.product)]).toEqual([
            app,
            profile.edition === "Ultimate Edition",
          ]);
        }
      }
    }
  });

  it("withdraws only the macOS document when its source is disabled", async () => {
    const readProfiles = async () => {
      const { data } = await (
        await call(path, { key: starter })
      ).json<{ data: { profiles: Published } }>();
      return data.profiles;
    };
    const before = await readProfiles();
    const windows = before.filter((profile) => profile.os?.[0].value.family === "Windows");
    expect(windows.length).toBeGreaterThan(0);
    expect(before.filter((profile) => profile.os?.[0].value.family === "macOS")).toHaveLength(4);

    const source: PublisherSource = publisherSources.cyberpunkMac;
    source.enabled = false;
    try {
      const remaining = await readProfiles();
      expect(remaining).toHaveLength(windows.length);
      expect(remaining).toEqual(expect.arrayContaining(windows));
    } finally {
      source.enabled = true;
    }
    const restored = await readProfiles();
    expect(restored).toHaveLength(before.length);
    expect(restored).toEqual(expect.arrayContaining(before));
  });
});
