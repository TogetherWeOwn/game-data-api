import { describe, expect, it } from "vitest";
import { z } from "zod";
import evidence from "../docs/evidence/system-requirements/cyberpunk-2077-macos.json";
import identityCases from "./fixtures/system-requirements/cyberpunk-2077-macos-identity-cases.json";

describe("Cyberpunk 2077 macOS requirements evidence", () => {
  it("binds the Mac profiles to the Ultimate Edition bundle and proves the base app cross-reference", () => {
    const { market, checked_at, base_app, dlc_app, bundle } = evidence.steam_identity;
    expect(evidence.game).toBe("Cyberpunk 2077");
    expect(evidence.scope).toStrictEqual({
      edition: "Ultimate Edition",
      platform: "macOS",
      product: { store: "steam", namespace: "bundle", id: bundle.id },
    });
    expect(market).toBe("US");
    expect(z.iso.datetime({ precision: 0 }).safeParse(checked_at).success).toBe(true);
    expect(base_app).toStrictEqual({
      id: "1091500",
      package_id: "367653",
      macos: true,
      url: "https://store.steampowered.com/api/appdetails?appids=1091500&cc=us&l=en&filters=basic,platforms,packages",
    });
    expect(dlc_app).toStrictEqual({
      id: "2138330",
      parent_app_id: base_app.id,
      url: "https://store.steampowered.com/api/appdetails?appids=2138330&cc=us&l=en&filters=basic,packages",
    });
    expect(bundle).toStrictEqual({
      id: "32470",
      included_app_ids: [base_app.id, dlc_app.id],
      url: expect.stringMatching(/^https:\/\/api\.steampowered\.com\/IStoreBrowseService\/GetItems\/v1\/\?input_json=/),
    });
    const request = new URL(bundle.url).searchParams.get("input_json");
    expect(JSON.parse(request ?? "null")).toStrictEqual({
      ids: [{ bundleid: Number(bundle.id) }],
      context: { language: "english", country_code: market },
    });
  });

  it.each(identityCases)("matches publisher scope for $case only when every coordinate agrees", (candidate) => {
    const { edition, platform, product } = evidence.scope;
    const matches = candidate.edition === edition
      && candidate.platform === platform
      && candidate.product.store === product.store
      && candidate.product.namespace === product.namespace
      && candidate.product.id === product.id;

    expect(matches).toBe(candidate.matches);
  });

  it("keeps the publisher attribution and only the normalized, reviewed profile fields", () => {
    const { source, shared, profiles, ...identity } = evidence;
    expect(Object.keys(identity).sort()).toEqual(["game", "scope", "steam_identity"]);
    expect(Object.keys(evidence.steam_identity).sort()).toEqual(["base_app", "bundle", "checked_at", "dlc_app", "market"]);
    expect(source).toStrictEqual({
      publisher: "CD Projekt Red",
      url: "https://support.cdprojektred.com/en/cyberpunk/mac/sp-technical/issue/2891/cyberpunk-2077-mac-system-requirements",
      checked_at: expect.any(String),
    });
    expect(z.iso.datetime({ precision: 0 }).safeParse(source.checked_at).success).toBe(true);
    expect(shared).toStrictEqual({
      os: { family: "macOS", version: "15.5", or_later: true },
      storage: {
        "apple-app-store": { amount: 159, unit: "GB", medium: "SSD", includes_all_voiceovers: true },
        epic: { amount: 92, unit: "GB", medium: "SSD" },
        gog: { amount: 92, unit: "GB", medium: "SSD" },
        steam: { amount: 92, unit: "GB", medium: "SSD" },
      },
      installation_space: {
        allow_additional_space: true,
        varies_by: ["files", "storefront", "install_or_update"],
      },
    });
    expect(profiles).toStrictEqual([
      {
        tier: "minimum",
        cpu: [{ model: "Apple M1" }],
        ram: { amount: 16, unit: "GB" },
        target: { fps: 30, resolutions: [{ width: 1440, height: 900 }, { width: 1600, height: 900 }] },
      },
      {
        tier: "recommended",
        cpu: [{ model: "Apple M3 Pro" }],
        ram: { amount: 18, unit: "GB" },
        target: { fps: 60, resolutions: [{ width: 1800, height: 1125 }, { width: 1920, height: 1080 }] },
      },
    ]);
  });
});
