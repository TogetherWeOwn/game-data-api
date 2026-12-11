import { searchName } from "../catalog/model";

export type VariantMethod = "cleaned" | "edition_base";

export interface TitleVariant {
  name: string;
  method: VariantMethod;
}

const MARKS = /[™®©℠]/g;
const SPACES = /\s+/g;
const PROMO_PREFIX = /^save \d{1,3}% on\s+/i;
const STORE_TAG =
  /\s*[([]\s*(?:steam|gog(?:\.com)?|epic(?: games)?(?: store)?|microsoft store|windows(?: 10| 11)?|pc|mac(?:os)?|ubisoft connect|uplay|origin|ea app|battle\.net|rockstar(?: games)? launcher)(?: (?:key|version|download))?\s*[)\]]\s*$/i;
const PLATFORM_TAG =
  /(?:\s*[-–—:|]\s*(?:pc(?: download| version)?|steam|early access)|(?:\s*[-–—:|]\s*|\s+)(?:steam key|ps4 (?:&|and) ps5|ps5 (?:&|and) ps4))\s*$/i;
const TRAILING_SEPARATOR = /\s*[-–—:|,]\s*$/;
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

const STORE_EDITION = /^(?!standard )[\p{L}\p{N}'’]+ edition$/iu;

function tidy(title: string): string {
  return title.replace(MARKS, "").normalize("NFKC").replace(SPACES, " ").trim();
}

function withoutTags(title: string): string {
  let out = tidy(title).replace(PROMO_PREFIX, "");
  for (let previous = ""; previous !== out;) {
    previous = out;
    out = out
      .replace(STORE_TAG, "")
      .replace(PLATFORM_TAG, "")
      .replace(TRAILING_SEPARATOR, "")
      .trim();
  }
  return out;
}

function withoutEdition(title: string, edition: string | undefined): string {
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
  return title.replace(EDITION_SUFFIX, "").replace(TRAILING_SEPARATOR, "").trim();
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
