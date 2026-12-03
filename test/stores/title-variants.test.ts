import { describe, expect, it } from "vitest";
import { titleVariants } from "../../src/stores/title-variants";

const names = (title: string, edition?: string) => titleVariants(title, edition).map((variant) => `${variant.method}:${variant.name}`);

describe("store title variants", () => {
  it("drops marks and store or platform tags before anything else", () => {
    expect(names("Command & Conquer™ Red Alert™ 3")).toEqual(["cleaned:command & conquer red alert 3"]);
    expect(names("Steelrising (GOG)")).toEqual(["cleaned:steelrising"]);
    expect(names("Chivalry 2 [Steam]")).toEqual(["cleaned:chivalry 2"]);
    expect(names("Bladesong - Early Access")).toEqual(["cleaned:bladesong"]);
    expect(names("Save 84% on Ghost Master®")).toEqual(["cleaned:ghost master"]);
  });

  it("tries the edition's base game only after the cleaned title", () => {
    expect(names("Age of Empires III: Definitive Edition (Microsoft Store)", "Definitive Edition")).toEqual([
      "cleaned:age of empires iii: definitive edition",
      "edition_base:age of empires iii",
    ]);
    expect(names("STAR WARS: Galactic Racer™ Deluxe Edition")).toEqual([
      "cleaned:star wars: galactic racer deluxe edition",
      "edition_base:star wars: galactic racer",
    ]);
    expect(names("FOR HONOR Year 8 Gold Edition")).toEqual(["edition_base:for honor"]);
    expect(names("Borderlands 3 Super Deluxe Edition")).toEqual(["edition_base:borderlands 3"]);
    expect(names("Ash Of Gods: Redemption Deluxe")).toEqual(["edition_base:ash of gods: redemption"]);
  });

  it("strips the store's own edition name, whatever its words", () => {
    expect(names("Wintermoor Tactics Club: Wintermost Edition", "Wintermost Edition")).toEqual(["edition_base:wintermoor tactics club"]);
    expect(names("Wintermoor Tactics Club: Wintermost Edition")).toEqual([]);
    // "Standard" names no edition worth stripping on its own: the title is the game.
    expect(names("Orbital Bullet", "Standard Edition")).toEqual([]);
  });

  it("never strips add-on words or the editions IGDB lists as games of their own", () => {
    expect(names("Anno 1800 - Season 3 Pass")).toEqual([]);
    expect(names("Flatout Complete Pack")).toEqual([]);
    expect(names("Divinity: Original Sin Enhanced Edition")).toEqual([]);
    expect(names("The Last Edition")).toEqual([]);
  });

  it("tries both apostrophe forms", () => {
    expect(names("Assassin’s Creed® Unity")).toEqual(["cleaned:assassin’s creed unity", "cleaned:assassin's creed unity"]);
  });
});
