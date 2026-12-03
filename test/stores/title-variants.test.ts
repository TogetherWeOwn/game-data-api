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
    expect(names("STAR WARS: Galactic Racer™ Deluxe Edition")).toEqual([
      "cleaned:star wars: galactic racer deluxe edition",
      "cleaned:star wars - galactic racer deluxe edition",
      "edition_base:star wars: galactic racer",
      "edition_base:star wars - galactic racer",
    ]);
    expect(names("FOR HONOR Year 8 Gold Edition")).toEqual(["edition_base:for honor"]);
    expect(names("Borderlands 3 Super Deluxe Edition")).toEqual(["edition_base:borderlands 3"]);
    expect(names("Ash Of Gods: Redemption Deluxe")).toContain("edition_base:ash of gods: redemption");
  });

  it("strips the store's own edition name, whatever its words", () => {
    expect(names("Wintermoor Tactics Club: Wintermost Edition", "Wintermost Edition")).toEqual([
      "cleaned:wintermoor tactics club - wintermost edition",
      "edition_base:wintermoor tactics club",
    ]);
    expect(names("Wintermoor Tactics Club: Wintermost Edition")).toEqual(["cleaned:wintermoor tactics club - wintermost edition"]);
    // "Standard" names no edition worth stripping on its own: the title is the game.
    expect(names("Orbital Bullet", "Standard Edition")).toEqual([]);
  });

  it("never strips add-on words or the editions IGDB lists as games of their own", () => {
    const bases = (title: string) => names(title).filter((name) => name.startsWith("edition_base:"));
    expect(bases("Anno 1800 - Season 3 Pass")).toEqual([]);
    expect(bases("Flatout Complete Pack")).toEqual([]);
    expect(bases("Divinity: Original Sin Enhanced Edition")).toEqual([]);
    expect(bases("The Last Edition")).toEqual([]);
  });

  it("never strips a remaster's name: its base is a different, older game", () => {
    expect(names("Age of Empires III - Definitive Edition", "Definitive Edition")).toEqual([
      "cleaned:age of empires iii: definitive edition",
    ]);
    expect(names("The Elder Scrolls V: Skyrim - Special Edition", "Special Edition")).toEqual([
      "cleaned:the elder scrolls v: skyrim: special edition",
      "cleaned:the elder scrolls v - skyrim - special edition",
    ]);
    expect(names("Halo: The Master Chief Collection - Anniversary Edition").filter((name) => name.startsWith("edition_base:"))).toEqual([]);
  });

  it("never strips a store edition string that may carry a subtitle", () => {
    const bases = (title: string, edition: string) => names(title, edition).filter((name) => name.startsWith("edition_base:"));
    expect(bases("World of Warcraft: Midnight Heroic Edition", "Midnight Heroic Edition")).toEqual([]);
    expect(bases("World of Warcraft: Dragonflight Epic Edition", "Dragonflight Epic Edition")).toEqual([]);
    // Only the edition words go: the base is the remake itself, never the original.
    expect(bases("Final Fantasy VII Remake Intergrade Deluxe Edition", "Remake Intergrade Deluxe Edition"))
      .toEqual(["edition_base:final fantasy vii remake intergrade"]);
  });

  it("strips a bare platform word only after a separator", () => {
    expect(names("Head of Steam")).toEqual([]);
    expect(names("Absolum - Steam")).toEqual(["cleaned:absolum"]);
    expect(names("Absolum Steam Key")).toEqual(["cleaned:absolum"]);
    expect(names("Alien Breed NPC")).toEqual([]);
  });

  it("tries both apostrophe forms", () => {
    expect(names("Assassin’s Creed® Unity")).toEqual(["cleaned:assassin’s creed unity", "cleaned:assassin's creed unity"]);
  });
});
