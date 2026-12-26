import { describe, expect, it } from "vitest";
import { searchName } from "../../src/catalog/model";
import {
  contents,
  isPackWith,
  isVersionOf,
  shareOf,
  titleVariants,
} from "../../src/stores/title-variants";

const names = (title: string, edition?: string) =>
  titleVariants(title, edition).map((variant) => `${variant.method}:${variant.name}`);

describe("store title variants", () => {
  it("drops marks and store or platform tags before anything else", () => {
    expect(names("Command & Conquer™ Red Alert™ 3")).toEqual([
      "cleaned:command & conquer red alert 3",
    ]);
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
    expect(names("Ash Of Gods: Redemption Deluxe")).toEqual([
      "cleaned:ash of gods - redemption deluxe",
      "edition_base:ash of gods: redemption",
      "edition_base:ash of gods - redemption",
    ]);
    expect(names("Ash Of Gods: Redemption")).toEqual(["cleaned:ash of gods - redemption"]);
  });

  it("strips the store's own edition name, whatever its words", () => {
    expect(names("Wintermoor Tactics Club: Wintermost Edition", "Wintermost Edition")).toEqual([
      "cleaned:wintermoor tactics club - wintermost edition",
      "edition_base:wintermoor tactics club",
    ]);
    expect(names("Wintermoor Tactics Club: Wintermost Edition")).toEqual([
      "cleaned:wintermoor tactics club - wintermost edition",
    ]);
    expect(names("Orbital Bullet", "Standard Edition")).toEqual([]);
  });

  it("never strips add-on words or the editions IGDB lists as games of their own", () => {
    const bases = (title: string) =>
      names(title).filter((name) => name.startsWith("edition_base:"));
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
    expect(
      names("Halo: The Master Chief Collection - Anniversary Edition").filter((name) =>
        name.startsWith("edition_base:"),
      ),
    ).toEqual([]);
  });

  it("never strips a store edition string that may carry a subtitle", () => {
    const bases = (title: string, edition: string) =>
      names(title, edition).filter((name) => name.startsWith("edition_base:"));
    expect(bases("World of Warcraft: Midnight Heroic Edition", "Midnight Heroic Edition")).toEqual(
      [],
    );
    expect(
      bases("World of Warcraft: Dragonflight Epic Edition", "Dragonflight Epic Edition"),
    ).toEqual([]);
    expect(
      bases(
        "Final Fantasy VII Remake Intergrade Deluxe Edition",
        "Remake Intergrade Deluxe Edition",
      ),
    ).toEqual(["edition_base:final fantasy vii remake intergrade"]);
  });

  it("strips a bare platform word only after a separator", () => {
    expect(names("Head of Steam")).toEqual([]);
    expect(names("Absolum - Steam")).toEqual(["cleaned:absolum"]);
    expect(names("Absolum Steam Key")).toEqual(["cleaned:absolum"]);
    expect(names("Alien Breed NPC")).toEqual([]);
  });

  it("tries both apostrophe forms", () => {
    expect(names("Assassin’s Creed® Unity")).toEqual([
      "cleaned:assassin’s creed unity",
      "cleaned:assassin's creed unity",
    ]);
  });
});

describe("the names of two games", () => {
  it.each([
    ["Cinder Vale", "Cinder Vale"],
    ["Briar Saga I", "Briar Saga"],
    ["Cinder Vale Remastered", "Cinder Vale"],
    ["Cinder Vale Remastered: Gold Edition", "Cinder Vale"],
    ["Cinder Vale Remastered: Gold Edition", "Cinder Vale Remastered"],
    ["Veilbound: Ultimate Edition", "Veilbound: Ultimate Edition"],
  ])("reads %s as a version of %s", (name, original) => {
    expect(isVersionOf(name, original)).toBe(true);
  });

  it.each([
    ["Cinder Vale", "Cinder Vale Remastered"],
    ["Briar Saga II", "Briar Saga"],
    ["Reed+", "Reed"],
    ["霧の王国", "星の海"],
    ["!!!", "???"],
  ])("does not read %s as a version of %s", (name, other) => {
    expect(isVersionOf(name, other)).toBe(false);
  });

  it.each([
    ["Quillon + Cinder Vale", "Cinder Vale"],
    ["Quillon + Cinder Vale", "Cinder Vale Remastered"],
    ["Quillon + Cinder Vale Remastered", "Cinder Vale"],
    ["Quillon + Cinder Vale Double Pack", "Cinder Vale"],
    ["Double Pack: Quillon + Cinder Vale", "Quillon"],
    ["Briar Saga I + II", "Briar Saga II"],
    ["Quillon + Reed+", "Reed+"],
    ["Reed+ + Quillon", "Reed+"],
    ["Reed+ + Quillon", "Quillon"],
    ["Otters + Robots + Quillon", "Otters + Robots"],
    ["Quillon + Otters + Robots", "Otters + Robots"],
  ])("finds in the pack %s the game %s", (name, game) => {
    expect(isPackWith(name, game)).toBe(true);
  });

  it.each([
    ["Quillon + Cinder Vale", "Briar Saga"],
    ["Quillon Adventures + Cinder Vale", "Quillon"],
    ["Quillon + Cinder Vale", "Quillon + Cinder Vale"],
    ["Reed+ + Quillon", "Reed"],
    ["Quillon", "Quillon"],
    ["Reed+", "Reed+"],
  ])("does not find in %s the game %s", (name, game) => {
    expect(isPackWith(name, game)).toBe(false);
  });
});

describe("the games that a title sells", () => {
  const catalog = new Map(
    [
      "Cinder Vale",
      "Cinder Vale Remastered",
      "Briar Saga",
      "Briar Saga II",
      "Otters + Robots",
      "Blaster Twin",
      "Quillon",
      "Season",
    ].map((name) => [searchName(name), new Set([name])]),
  );
  const share = (title: string, name: string) =>
    shareOf(contents(title), { id: name, name }, catalog);

  it.each([
    ...[
      "Pack",
      "Bundle",
      "Double Pack",
      "Twin Pack",
      "Dual Pack",
      "Duo Pack",
      "Triple Pack",
      "Combo Pack",
      "Franchise Pack",
      "2-Pack",
      "2 Game Pack",
      "Two-Game Pack",
      "2-in-1 Pack",
      "Double-Pack",
      "(Pack)",
      "(Double Pack)",
      "[Twin Pack]",
      "(2 Pack)",
      "- Double Pack",
      ": Double Pack",
      "Double Bundle",
      "Ultimate Bundle",
      "Double Collection",
      "Trilogy",
      "Deluxe Edition Double Pack",
      "Double Pack Deluxe Edition",
      "Double Pack (EU)",
    ].flatMap((label) => [`Cinder Vale + Briar Saga ${label}`, `Cinder Vale + Quillon ${label}`]),
    ...[
      "Mega Pack",
      "Value Bundle",
      "(Holiday Bundle)",
      "Super Value Collection",
      "Fan Trilogy",
      "Mega Pack Deluxe Edition",
    ].map((label) => `Cinder Vale + Briar Saga ${label}`),
    "Briar Saga Twin Pack + Cinder Vale",
    "Double Pack: Cinder Vale + Briar Saga",
    "Twin Pack - Cinder Vale + Briar Saga",
    "Cinder Vale + Briar Saga I + II Triple Pack",
    "Cinder Vale + Otters + Robots Double Pack",
    "Cinder Vale + Blaster Twin Pack",
    "Briar Saga Mega Pack + Cinder Vale",
    "Briar Saga Value Bundle (EU) + Cinder Vale",
  ])("%s has Cinder Vale and its remaster as a part", (title) => {
    expect(share(title, "Cinder Vale")).toBe("part");
    expect(share(title, "Cinder Vale Remastered")).toBe("part");
  });

  it.each([
    ...["Season Pass", "Soundtrack", "DLC", "Ashen Shore", "Season 2"].flatMap((addOn) =>
      ["", " Pack", " Bundle", " (Bundle)", " Double Pack"].map(
        (label) => `Cinder Vale + ${addOn}${label}`,
      ),
    ),
    "Cinder Vale + DLC Bundle + Soundtrack",
    "Cinder Vale + Season Pass + Soundtrack Bundle",
    "Season Pass + Cinder Vale Bundle",
    "Season Pass Bundle + Cinder Vale",
    "Bundle: Cinder Vale + Season Pass",
    "Cinder Vale + Cinder Vale Season Pass Bundle",
    "Cinder Vale + Cinder Vale Deluxe Bundle",
    "Cinder Vale Deluxe Edition + Season Pass Bundle",
    "Cinder Vale + Cinder Vale Weapon Skin Pack",
  ])("%s is Cinder Vale with add-ons, or its remaster", (title) => {
    expect(share(title, "Cinder Vale")).toBe("whole");
    expect(share(title, "Cinder Vale Remastered")).not.toBe("part");
  });

  it.each([
    ["Cinder Vale Bundle", "Cinder Vale"],
    ["Cinder Vale Bundle + Soundtrack", "Cinder Vale"],
    ["Otters + Robots Bundle", "Otters + Robots"],
    ["Quillon + Robots Bundle", "Quillon + Robots"],
  ])("%s does not say what else it holds", (title, name) => {
    expect(share(title, name)).toBe("part");
  });

  it.each(["Briar Saga + Quillon Bundle", "Briar Saga + Quillon (Bundle)"])(
    "%s is the pack with that name",
    (title) => {
      expect(share(title, "Briar Saga + Quillon")).toBe("whole");
      expect(share(title, "Briar Saga")).toBe("part");
      expect(share(title, "Quillon")).toBe("part");
    },
  );

  it.each([
    ["Tarn + Tarn Season Pass", "whole"],
    ["Tarn + Tarn Season Pass Bundle", "whole"],
    ["Tarn (2024) + Tarn Season Pass", "whole"],
    ["Tarn + Tarn Pack", "part"],
    ["Tarn + Tarn Deluxe Edition", "part"],
    ["Tarn (1994) + Tarn (2024)", "part"],
  ])("has one of two games with the name Tarn in %s as the %s", (title, expected) => {
    const share = (name: string) => {
      const names = new Map([[searchName(name), new Set(["new", "old"])]]);
      return shareOf(contents(title.replaceAll("Tarn", name)), { id: "new", name }, names);
    };
    expect(share("Tarn")).toBe(expected);
    expect(share("Far Tarn")).toBe(expected);
  });

  it("knows the add-ons of a remaster from a pack with its original", () => {
    const title = "Cinder Vale Remastered + Cinder Vale Remastered Weapon Skin Pack";
    expect(share(title, "Cinder Vale Remastered")).toBe("whole");
  });

  it("does not take another name of the same entry for a second game", () => {
    const names = new Map([["cindervale", new Set(["merged"])]]);
    const game = { id: "merged", name: "Cinder Vale" };
    expect(shareOf(contents("Cinder Vale + Cindervale Deluxe Edition"), game, names)).toBe("whole");
  });

  it("knows a pack of a game and its remaster by another name of the remaster", () => {
    const names = new Map([
      ["cinder vale", new Set(["original"])],
      ["cinder vale hd", new Set(["remaster"])],
    ]);
    const game = { id: "remaster", name: "Cinder Vale Remastered" };
    expect(shareOf(contents("Cinder Vale + Cinder Vale HD"), game, names)).toBe("part");
  });

  it("knows sequels before a pack size", () => {
    expect(share("Briar Saga I + II Double Pack", "Briar Saga")).toBe("part");
    expect(share("Briar Saga 1 + 2 (Twin Pack)", "Briar Saga")).toBe("part");
    expect(share("Briar Saga I + II Gold Edition Double Pack", "Briar Saga")).toBe("part");
    expect(share("Briar Saga I Deluxe Edition + II", "Briar Saga II")).toBe("part");
  });
});
