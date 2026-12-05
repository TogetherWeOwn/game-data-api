import { describe, expect, it } from "vitest";
import { parseSteamDateEvidence, steamDateManifest, type SteamDateMarket } from "../scripts/steam-date-evidence";
import reviewed from "./fixtures/catalog/steam-date-evidence.json";

const app = "1245620";
const checkedAt = new Date("2026-12-05T00:00:00.000Z");
const windows = { windows: true, mac: false, linux: false };

function details(id: string, date: string, overrides: Record<string, unknown> = {}) {
  return {
    [id]: {
      success: true,
      data: {
        steam_appid: Number(id), type: "game", platforms: windows,
        release_date: { coming_soon: false, date }, ...overrides,
      },
    },
  };
}

describe("Steam release date evidence", () => {
  it.each(["Feb 24, 2022", "24 Feb, 2022", "24 Feb 2022"])("normalizes %s to a calendar date", (label) => {
    expect(parseSteamDateEvidence(details(app, label), app, "us", checkedAt)).toEqual({
      store: "steam", namespace: "app", product_id: app, market: "us", platform: "windows",
      release_date: "2022-02-24", source_url: "https://store.steampowered.com/api/appdetails?appids=1245620&cc=us&l=en",
      checked_at: checkedAt.toISOString(),
    });
  });

  it.each(["", "TBA", "Feb 2022", "02/03/2022", "Feb 29, 2022", "Apr 31, 2022", "Feb 24, 2022 00:00"])(
    "excludes missing, ambiguous or invalid date %j", (label) => {
      expect(parseSteamDateEvidence(details(app, label), app, "jp", checkedAt)).toBeUndefined();
    },
  );

  it.each([
    { release_date: undefined },
    { release_date: { coming_soon: true, date: "Feb 24, 2027" } },
    { release_date: { date: "Feb 24, 2022" } },
    { platforms: { ...windows, mac: true } },
    { platforms: { ...windows, linux: true } },
    { platforms: { ...windows, windows: false } },
    { platforms: { windows: true } },
    { steam_appid: 2778580 },
    { type: "dlc" },
  ])("excludes unverified eligibility %j", (overrides) => {
    expect(parseSteamDateEvidence(details(app, "Feb 24, 2022", overrides), app, "us", checkedAt)).toBeUndefined();
  });

  it("rejects inaccessible results and responses missing the requested app key", () => {
    expect(parseSteamDateEvidence({ [app]: { success: false } }, app, "jp", checkedAt)).toBeUndefined();
    expect(parseSteamDateEvidence(details("2778580", "Jun 20, 2024"), app, "jp", checkedAt)).toBeUndefined();
  });

  it("keeps distinct market observations and deduplicates replay in either order", () => {
    const us = parseSteamDateEvidence(details(app, "Feb 24, 2022"), app, "us", checkedAt)!;
    const jp = parseSteamDateEvidence(details(app, "25 Feb, 2022"), app, "jp", checkedAt)!;
    expect(steamDateManifest([us, jp, { ...us }])).toEqual([jp, us]);
    expect(steamDateManifest([jp, us, { ...jp }])).toEqual([jp, us]);
    expect(jp.release_date).toBe("2022-02-25");
    expect(jp.source_url).toContain("&cc=jp&");
    expect(() => steamDateManifest([us, { ...us, release_date: jp.release_date }])).toThrow("Conflicting Steam date evidence");
  });

  it("reproduces the reviewed manifest using synthetic appdetails responses", () => {
    const labels = { "1245620": "Feb 24, 2022", "1888160": "Aug 24, 2023", "782330": "Mar 19, 2020" };
    const markets: SteamDateMarket[] = ["jp", "us"];
    const rows = Object.entries(labels).flatMap(([id, label]) => markets.map((market) => {
      const observed = reviewed.find((row) => row.product_id === id && row.market === market);
      expect(observed).toBeDefined();
      return parseSteamDateEvidence(details(id, label), id, market, new Date(observed!.checked_at))!;
    }));
    expect(steamDateManifest(rows.reverse())).toEqual(reviewed);
  });
});
