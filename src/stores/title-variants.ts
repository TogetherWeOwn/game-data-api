import { searchName, titleSlug } from "../catalog/model";

export type VariantMethod = "cleaned" | "respelled" | "edition_base";

export interface TitleVariant {
  name: string;
  method: VariantMethod;
}

/** Names to look up together. With a year, only a game released in that year is meant. */
export interface TitleTier {
  /** An inferred subtitle needs platform evidence even for a single game. */
  method: VariantMethod | "platform";
  names: string[];
  /** Cosmetic tags don't change the question about a missing separator. */
  reviewTitle?: string;
  year?: number;
}

const MARKS = /[™®©℠]/g;
const SPACES = /\s+/g;
const PROMO_PREFIX = /^save \d{1,3}% on\s+/i;
const STORE_TAG =
  /\s*[([]\s*(?:steam|gog(?:\.com)?|epic(?: games)?(?: store)?|microsoft store|windows(?: 10| 11)?|pc|mac(?:os)?|ubisoft connect|uplay|origin|ea app|battle\.net|rockstar(?: games)? launcher)(?: (?:key|version|download))?\s*[)\]]\s*$/i;
const PLATFORM_TAG =
  /(?:\s*[-–—:|]\s*(?:pc(?: download| version)?|steam|early access)|(?:\s*[-–—:|]\s*|\s+)(?:steam key|ps4 (?:&|and) ps5|ps5 (?:&|and) ps4))\s*$/i;
const REGION_TAG =
  /\s*[([]\s*(?:eu|europe|uk|usa?|na|emea|row|latam|apac|asia|global|ww|worldwide)\s*[)\]]\s*$/i;
// Without brackets, only a code in a title that is not all capitals: "SKID ROW" and "Among US" stay.
const BARE_REGION = /(?<=\p{Ll}.*)\s+(?:EU|EMEA|ROW|LATAM|APAC)\s*$/u;
const YEAR_TAG = /\s*[([]((?:19|20)\d\d)[)\]]/;
const TRAILING_SEPARATOR = /\s*[-–—:|,]\s*$/;
const STORE_TAGS = [STORE_TAG, PLATFORM_TAG];
const TAGS = [...STORE_TAGS, REGION_TAG, BARE_REGION];
// Remaster names ("Definitive", "Special", "Anniversary", "Legendary", "Enhanced", "Remastered",
// "Director's Cut") are left alone: IGDB lists those as games of their own, and their base is a
// different, older game.
const EDITION_WORD = String.raw`(?:standard|deluxe|digital|super|ultra|gold|silver|platinum|ultimate|complete|premium|collector['’]?s|launch|limited|champions?|elite|year(?: \d{1,2}| one| two)?|game|of|the|supporter['’]?s?|\d{1,2}(?:th|st|nd|rd))`;
const REMASTER =
  /\b(?:definitive|special|anniversary|legendary|enhanced|remaster(?:ed)?|director['’]?s|remake|redux|reforged|hd)\b/i;
const EDITION_SUFFIX = new RegExp(
  String.raw`(?:\s*[-–—:|,]\s*|\s+)(?:(?:${EDITION_WORD}\s+){1,4}edition|goty(?: edition)?|game of the year(?: edition)?|(?:digital\s+)?deluxe)\s*$`,
  "i",
);

// Not 完全版 ("complete version"), which can be a new release.
const JAPANESE_EDITION =
  /\s*[【「(]?(?:(?:豪華|通常|限定)版|(?:デジタル)?デラックス[・ ]?(?:エディション|版))[】」)]?\s*$/u;
const EDITIONS = [EDITION_SUFFIX, JAPANESE_EDITION];
const RELEASE_END = String.raw`(?:edition|cut|remaster(?:ed)?|remake|redux|reforged|hd|goty|deluxe)`;
const BRACKETED_RELEASE = new RegExp(String.raw`\s*[([]([^()[\]]*\b${RELEASE_END})\s*[)\]]$`, "i");
const REMASTER_SUFFIX = new RegExp(
  String.raw`(?:\s*[-–—:|,]\s*|\s+)(?:(?:definitive|special|anniversary|legendary|enhanced|hd|director['’]?s|\d{1,2}(?:th|st|nd|rd))\s+){0,3}${RELEASE_END}$`,
  "i",
);
// With an edition of any name, such as "Veilbound: Warden Edition".
const RELEASE_SUFFIX = new RegExp(
  String.raw`${REMASTER_SUFFIX.source}|(?:\s*[-–—:|,]\s*|\s+)\S+\s+edition$`,
  "i",
);
const SEPARATOR = /\s*[:|]\s+|\s+[-–—]\s+/g;
// "I" and "X" are words too: Mega Man X is not Mega Man 10.
const ROMAN = ["ii", "iii", "iv", "v", "vi", "vii", "viii", "ix"];
const ROMAN_NUMBER = /(?<=\S\s)(?:ii|iii|iv|v|vi|vii|viii|ix)(?![^\s:,])/g;
const DIGIT_NUMBER = /(?<=\S\s)[2-9](?![^\s:,])/g;
const BUNDLE = /\bbundle\b/i;
const PACK_END = /\b(?:pack|bundle|collection|trilogy)\W*$/i;
const PACK_MARKER =
  /\b(?:(?:multi|\d+)?packs?|bundles?|collections?|trilogy|anthology|compilation)\b/i;
const COUNT = String.raw`(?:two|three|four|five|\d{1,2})`;
// "Double Pack" and "2-Pack" hold games. "Season 2 Pack" and "Deluxe Pack" can be add-ons.
const PACK_SIZE = String.raw`(?:(?:double|twin|dual|duo|triple|trio|quad|combo|franchise|${COUNT}[\s-](?:games?|in[\s-](?:one|1)))[\s-]+|${COUNT}-)`;
const PACK_LABEL = String.raw`(?:${PACK_SIZE}?(?:pack|bundle|collection)|(?:${EDITION_WORD}\s+){1,3}(?:bundle|collection)|trilogy)`;
const LABEL_SUFFIX = new RegExp(
  String.raw`\s+(?:${PACK_LABEL}|[([]\s*(?:${COUNT}\s+)?${PACK_LABEL}\s*[)\]])$`,
  "i",
);
const LABEL_PREFIX = new RegExp(String.raw`^${PACK_LABEL}(?:\s*:|\s+[-–—|])\s+`, "i");
const SEQUEL_NUMBER = /^(?:[ivx]+|\d{1,2})$/i;
const LAST_NUMBER = /\s+(?:[ivx]+|\d{1,2})$/i;

const STORE_EDITION = /^(?!standard )[\p{L}\p{N}'’]+ edition$/iu;

export function tidy(title: string): string {
  return title.replace(MARKS, "").normalize("NFKC").replace(SPACES, " ").trim();
}

/** What the slugs of one spelling have in common. "Briar's Saga" is "briars-saga" in a store and "briar-s-saga" here. */
export function slugKey(slug: string): string {
  return titleSlug(slug, Infinity).replaceAll("-", "");
}

/** This lower-case name with its numbers as digits and as numerals. */
export function renumbered(name: string): string[] {
  return [
    name,
    name.replace(ROMAN_NUMBER, (roman) => String(ROMAN.indexOf(roman) + 2)),
    name.replace(DIGIT_NUMBER, (digit) => ROMAN[Number(digit) - 2]),
  ];
}

/** This name as a slug can spell it, with and without "and" for "&". */
function slugForms(name: string): string[] {
  const plain = searchName(tidy(name));
  return [plain, plain.replaceAll("&", " and ")];
}

/** The keys of the slugs that spell this name with its own number. "Tom & Wren IV" is "tom-wren-iv" or "tom-and-wren-iv". */
export function ownSlugKeys(name: string): Set<string> {
  return new Set(slugForms(name).map(slugKey));
}

/** The keys of all slugs that a store can give this name, "tom-and-wren-4" too. */
export function slugKeys(name: string): Set<string> {
  return new Set(slugForms(name).flatMap(renumbered).map(slugKey));
}

function withoutTags(title: string, tags = TAGS): string {
  let out = tidy(title).replace(PROMO_PREFIX, "");
  for (let previous = ""; previous !== out;) {
    previous = out;
    for (const tag of [...tags, TRAILING_SEPARATOR]) out = out.replace(tag, "");
    out = out.trim();
  }
  return out;
}

function withoutEdition(title: string, edition: string | undefined, ends = EDITIONS): string {
  const lower = title.toLowerCase();
  const own = edition ? tidy(edition).toLowerCase() : "";
  if (
    STORE_EDITION.test(own) &&
    !REMASTER.test(own) &&
    lower.endsWith(own) &&
    lower.length > own.length
  ) {
    const rest = title.slice(0, title.length - own.length);
    if (/[\s\-–—:|,]$/.test(rest)) return rest.replace(TRAILING_SEPARATOR, "").trim();
  }
  let out = title;
  for (const end of [...ends, TRAILING_SEPARATOR]) out = out.replace(end, "");
  return out.trim();
}

/** A slug as it is, then without the tags and then without the edition that a title can end in: "veilbound-deluxe-edition-eu", "veilbound-deluxe-edition", "veilbound". */
export function slugReadings(slug = ""): string[] {
  // A slug has no brackets, and without them "eu" is no tag of a title.
  const bracketed = withoutTags(slug.replaceAll("-", " ").replace(/ (\S+)$/, " ($1)"));
  const name = withoutTags(bracketed.replace(/ \((\S+)\)$/, " $1"));
  const readings = [slug, name, withoutEdition(name, undefined)];
  return [...new Set(readings.map((own) => titleSlug(own, Infinity)))].filter((own) => own !== "");
}

/** The name of the game that a remaster or edition is a release of. Other names stay the same. */
function withoutRelease(name: string): string {
  return withoutEdition(name, undefined).replace(RELEASE_SUFFIX, "");
}

function spellings(name: string): string[] {
  const subtitles = [name, name.replace(/\s+[-–—]\s+/g, ": "), name.replace(/:\s+/g, " - ")];
  return [
    ...new Set(
      subtitles.flatMap((form) => [form, form.replace(/’/g, "'"), form.replace(/'/g, "’")]),
    ),
  ];
}

export function titleVariants(title: string, edition?: string): TitleVariant[] {
  const out: TitleVariant[] = [];
  const add = (value: string, method: VariantMethod) => {
    if (value.length < 2) return;
    for (const name of spellings(searchName(value))) {
      if (!out.some((variant) => variant.name === name)) out.push({ name, method });
    }
  };
  const cleaned = withoutTags(title);
  add(cleaned, "cleaned");
  const base = withoutEdition(cleaned, edition);
  if (base !== cleaned) add(withoutTags(base), "edition_base");
  const own = searchName(title);
  return out.filter((variant) => variant.name !== own);
}

/** The names of a title without its store tags and its English edition. A title only resembles any other name in its `titleTiers`. */
export function plainNames(title: string, edition?: string): Set<string> {
  const cleaned = withoutTags(title, STORE_TAGS);
  const base = withoutTags(withoutEdition(cleaned, edition, [EDITION_SUFFIX]), STORE_TAGS);
  return new Set([cleaned, base].flatMap((name) => spellings(searchName(name))));
}

/** The words of a name, for a comparison that ignores case, accents, punctuation and numerals. */
function words(name: string): string {
  const plain = name
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase();
  return (plain.match(/[\p{L}\p{N}]+/gu) ?? [])
    .map((word) => {
      const number = ["i", ...ROMAN].indexOf(word) + 1;
      return number > 0 ? String(number) : word;
    })
    .join(" ");
}

/** Whether two games have the same name. "Moss" and "Moss+" are not the same. */
function sameName(one: string, other: string): boolean {
  const [a, b] = [one, other].map((name) => {
    const plain = words(name).replace(/(?<=\S) 1$/, "");
    return plain === "" ? searchName(name) : `${plain}${/\+\W*$/.test(name) ? "+" : ""}`;
  });
  return a === b;
}

/** Whether a store's title is the name of this game itself, not of an edition or a former name. */
export function isSameTitle(title: string, name: string): boolean {
  // "Quillon™2" is "Quillon 2".
  return sameName(title.replace(MARKS, " "), name.replace(MARKS, " "));
}

/** Whether this is the name of the other game, or of a remaster or an edition of it. */
export function isVersionOf(name: string, original: string): boolean {
  return [name, withoutEdition(name, undefined), withoutRelease(name)].some((base) =>
    sameName(base, original),
  );
}

/** Whether this is the name of a pack that holds the other game in any version. The plus of "Moss+" or "Otters + Robots" can belong to one name. */
export function isPackWith(name: string, game: string): boolean {
  const { parts, several } = contents(name);
  const joined = withoutTags(name)
    .replace(LABEL_PREFIX, "")
    .split(/\+(?=\s*[^\s+])/);
  const held = joined.flatMap((_, start) =>
    joined.slice(start).map((_, n) => joined.slice(start, start + n + 1)),
  );
  return [
    ...held.filter((names) => names.length < joined.length).map((names) => names.join("+")),
    ...(several ? parts : []),
  ].some((part) =>
    [part, withoutLabel(part, undefined)].some(
      (own) => isVersionOf(game, own) || isVersionOf(own, game),
    ),
  );
}

/** What a listing sells, by its title. */
export interface Contents {
  title: string;
  /** What a plus joins. "Dunes I + II" sells "Dunes I" and "Dunes II". */
  parts: string[];
  /** Whether the plus joins numbers of one series, so the title alone names several games. */
  several: boolean;
  bundle: boolean;
  edition?: string;
}

function withoutLabel(part: string, edition: string | undefined): string {
  return withoutEdition(part, edition).replace(LABEL_SUFFIX, "");
}

export function contents(title: string, edition?: string): Contents {
  const [first = "", ...later] = withoutTags(title)
    .replace(LABEL_PREFIX, "")
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  const series = withoutLabel(first, edition).replace(LAST_NUMBER, "");
  const sequels = later.map((part) => {
    const release = withoutEdition(withoutLabel(part, edition), edition);
    return SEQUEL_NUMBER.exec(release.replace(REMASTER_SUFFIX, ""))?.[0];
  });
  return {
    title,
    parts: [first, ...later.map((part, n) => (sequels[n] ? `${series} ${sequels[n]}` : part))],
    several: sequels.some(Boolean),
    bundle: BUNDLE.test(title),
    edition,
  };
}

/** The names of these parts. A plus can belong to a name, as in "Moss+" and "Otters + Robots". */
function namesOf(parts: string[], edition: string | undefined): string[] {
  return parts
    .flatMap((part, n) => {
      const next = parts.slice(n + 1, n + 2);
      return [part, `${part}+`, ...next.flatMap((end) => [`${part} + ${end}`, `${part}+${end}`])];
    })
    .flatMap((name) => [name, withoutLabel(name, edition)])
    .flatMap((name) => [
      searchName(name),
      ...titleTiers(name, edition).flatMap((tier) => tier.names),
    ]);
}

/** The names of what a part starts with, longest first, when it ends in any label of a pack: "Briar Saga Mega Pack". One word is not enough, because "Season Pass Bundle" is an add-on. */
function namesBeforeLabel(part: string, edition: string | undefined): string[][] {
  const labelled = withoutEdition(withoutTags(part), edition);
  if (!PACK_END.test(labelled)) return [];
  const all = labelled.split(" ");
  return all.slice(2).map((_, n) => namesOf([all.slice(0, -1 - n).join(" ")], edition));
}

/** The names that `shareOf` needs to tell a second game in a title from an add-on. */
export function partNames({ parts, edition }: Contents): string[] {
  if (parts.length < 2) return [];
  return [
    ...namesOf(parts, edition),
    ...parts.flatMap((part) => namesBeforeLabel(part, edition).flat()),
  ];
}

/** How much of a listing this game is: one part of a pack, or the whole with anything that is not known to be a game. Undefined when the title does not name it. A pack that names one release of a game has every release of it as a part. */
export function shareOf(
  listing: Contents,
  game: { id: string; name: string },
  named: ReadonlyMap<string, ReadonlySet<string>>,
): "part" | "whole" | undefined {
  const { parts, several, bundle, edition } = listing;
  const own = contents(game.name);
  const [sold, wanted] = [parts.map(words), own.parts.map(words)];
  const starts = [...parts.keys()].filter((start) =>
    wanted.every((name, n) => `${sold[start + n] ?? ""} `.startsWith(`${name} `)),
  );
  const original = withoutRelease(game.name);
  if (starts.length === 0 && original !== game.name) {
    const id = [...(named.get(searchName(original)) ?? [])][0] ?? game.id;
    // "Bundle" can be the store's word for an edition.
    const release = { ...listing, bundle: false };
    return shareOf(release, { id, name: original }, named) === "part" ? "part" : undefined;
  }
  if (starts.length === 0) return undefined;
  if (several && !own.several) return "part";
  // "Cinder Vale Bundle" does not say what else it holds. "Cinder Vale + Soundtrack Bundle" does, and
  // "Quillon + Cinder Vale Bundle" is the pack of these two games.
  const start = parts.slice(0, wanted.length).join(" ");
  const pack = own.parts.length > 1 && own.parts.every((part) => named.has(searchName(part)));
  if (bundle && !own.bundle && !pack && starts.includes(0) && BUNDLE.test(start)) return "part";
  const name = searchName(game.name);
  const namesakes = named.get(name) ?? new Set();
  const calls = parts.filter((part) => namesOf([part], edition).includes(name));
  if (namesakes.size > 1 && calls.length > 1) return "part";
  // The id of this game may have been merged into the one that its name leads to.
  const same = new Set([game.id, ...namesakes]);
  const others = starts.flatMap((start) => [
    parts.slice(0, start),
    parts.slice(start + wanted.length),
  ]);
  const names = others.flatMap((side) => [
    ...namesOf(side, edition),
    ...side.flatMap(
      (part) => namesBeforeLabel(part, edition).find((all) => all.some((n) => named.has(n))) ?? [],
    ),
  ]);
  return names.some((other) => {
    const ids = [...(named.get(other) ?? [])];
    return ids.length > 0 && !ids.some((id) => same.has(id));
  })
    ? "part"
    : "whole";
}

/** The same words with other punctuation before the edition, and numbers as digits or numerals. */
function respellings(title: string, edition: string | undefined): string[] {
  let base = withoutEdition(title, edition);
  if (base === title) base = title.replace(REMASTER_SUFFIX, "");
  const release = title.slice(base.length).replace(/^[\s\-–—:|,]+/, "");
  const forms = [title.replace(SEPARATOR, " ")];
  if (release !== "") forms.push(...[": ", " - ", " "].map((mark) => base + mark + release));
  const names = forms.flatMap((form) => spellings(searchName(form))).flatMap(renumbered);
  return [...new Set(names)].filter((name) => name.length > 1);
}

/** Try every break together, preserving numbers and internal apostrophes.
 * At most three breaks, four separators and two apostrophe styles. */
export function subtitleNames(title: string, edition?: string): string[] {
  const name = searchName(title);
  if (
    name.length > 300 ||
    !/\p{L}/u.test(name) ||
    PACK_MARKER.test(name) ||
    PACK_MARKER.test(edition ?? "") ||
    (name.includes("'") && name.includes("’"))
  )
    return [];
  const parts = name.split(" ");
  if (
    parts.length < 2 ||
    parts.length > 4 ||
    !parts.every((part) =>
      /^[\p{L}\d][\p{L}\p{M}\d]*(?:['’][\p{L}\d][\p{L}\p{M}\d]*)*$/u.test(part),
    )
  )
    return [];
  return spellings(name).flatMap((form) =>
    [...form.matchAll(/ /g)].flatMap(({ index }) =>
      [":", " -", " –", " —"].map((mark) => form.slice(0, index) + mark + form.slice(index)),
    ),
  );
}

function undatedTiers(
  title: string,
  edition: string | undefined,
  inferSubtitle = false,
): TitleTier[] {
  const variants = titleVariants(title, edition);
  const named = (method: VariantMethod) =>
    variants.filter((variant) => variant.method === method).map((variant) => variant.name);
  const cleaned = withoutTags(title);
  const open = cleaned.replace(BRACKETED_RELEASE, " $1");
  const base = withoutEdition(open, edition);
  return [
    { method: "cleaned", names: named("cleaned") },
    { method: "respelled", names: respellings(open, edition) },
    ...(inferSubtitle && cleaned === open
      ? [
          {
            method: "platform" as const,
            names: subtitleNames(cleaned, edition),
            reviewTitle: cleaned,
          },
        ]
      : []),
    { method: "edition_base", names: named("edition_base") },
    {
      method: "edition_base",
      names: base === open ? [] : respellings(withoutTags(base), undefined),
    },
  ];
}

/** Where to look for a title the catalog does not have as written, closest first. The first tier that finds a game decides. */
export function titleTiers(title: string, edition?: string, inferSubtitle = false): TitleTier[] {
  const tiers = undatedTiers(title, edition, inferSubtitle);
  const cleaned = withoutTags(title);
  const year = Number(YEAR_TAG.exec(cleaned)?.[1]);
  if (Number.isNaN(year)) return tiers;
  const undated = cleaned.replace(YEAR_TAG, "");
  return [
    ...tiers,
    { method: "cleaned", names: spellings(searchName(undated)), year },
    ...undatedTiers(undated, edition).map((tier) => ({ ...tier, year })),
  ];
}
