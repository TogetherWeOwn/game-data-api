import { object } from "../catalog/stores";

export const REQUIREMENTS_PATH = "/v1/games/{id}/requirements";
export const REQUIREMENTS_SOURCE = "Steam store page";
export const PLATFORMS = { pc: "windows", mac: "mac", linux: "linux" } as const;
export const TIERS = ["minimum", "recommended"] as const;
type Platform = typeof PLATFORMS[keyof typeof PLATFORMS];

interface OsVersion {
  name: string;
  version: string;
  build?: number;
  bits?: number;
  or_later?: true;
}

type Hardware = { model: string; vram_gb?: number } | { ghz: number; cores?: number } | { vram_gb: number };
type FactValue =
  | { field: "os"; value: OsVersion[] }
  | { field: "cpu" | "gpu"; value: Hardware[] }
  | { field: "ram_gb" | "storage_gb"; value: number };

export type RequirementFact = FactValue & { platform: Platform; tier: typeof TIERS[number] };

const CPU_MODEL = /^(?:(?:Intel )?(?:Core )?i[3579][ -]?\d{3,5}[A-Z]{0,3}|(?:AMD )?(?:Ryzen|R) ?[3579][ -]\d{4}[A-Z0-9]{0,5}|(?:AMD )?FX[ -]?\d{4}|(?:Intel )?(?:Core 2 Duo|Core Duo) [EPQT]\d{4}|(?:Apple )?M[1-9](?: Pro| Max| Ultra)?|(?:Qualcomm )?Snapdragon X (?:Plus|Elite))$/i;
const GPU_MODEL = /^(?:(?:Nvidia )?(?:GeForce )?(?:GTX|RTX|GTS|GT|MX)[ -]?\d{3,4}(?: ?Ti| ?Super)?|(?:AMD |ATI )?(?:Radeon )?(?:HD|RX|R[579])[ -]?(?:Vega )?\d{3,4}[A-Z]{0,3}(?: XT| XTX)?|(?:Intel )?Arc [AB]\d{3}|Intel (?:Iris Xe|(?:U?HD)(?: Graphics)? \d{3,4})|(?:Qualcomm )?Adreno X1(?:-\d{2}-\d{2})?)$/i;

function sizeGb(amount: string, unit: string): number | undefined {
  const size = Number(amount) / (unit.toLowerCase() === "mb" ? 1000 : 1);
  return size > 0 && size <= 10_000 ? size : undefined;
}

function allAlternatives<T>(parts: string[], parse: (part: string) => T | undefined): T[] | undefined {
  const values = parts.map(parse);
  return values.length <= 8 && values.every((value) => value !== undefined) ? values : undefined;
}

function osVersions(text: string): OsVersion[] | undefined {
  const windows = /^Windows\b/i.test(text.replace(/^(?:32|64)[ -]?bit\s+/i, ""));
  return allAlternatives(text.split(/\s*(?:\/|,|\bor\b(?=\s+(?:Windows|\d)))\s*/i), (part) => {
    const win = /^(?:(32|64)[ -]?bit )?(?:Windows )?(XP|Vista|7|8(?:\.1)?|10|11)(?: (?:version )?(\d{2}H[12]))?(?: \(?build (\d{4,6})\)?)?(?:[ -]+(32|64)[ -]?bit)?( (?:or (?:later|newer|higher|above)|and (?:later|above)))?$/i.exec(part);
    if (windows && win && !(win[1] && win[5])) {
      const [, prefixBits, version, release, build, suffixBits, later] = win;
      const bits = prefixBits ?? suffixBits;
      return { name: "Windows", version: release ? version + " " + release.toUpperCase() : version.toUpperCase(),
        ...(build && { build: Number(build) }), ...(bits && { bits: Number(bits) }), ...(later && { or_later: true }) };
    }
    const unix = /^(macOS(?: X)?|(?:Mac )?OS X|Ubuntu|SteamOS|Debian|Fedora|Linux)(?: version)? (\d{1,2}(?:\.\d{1,2}){0,2})(?: LTS)?( (?:or (?:later|newer|higher|above)|and (?:later|above)))?$/i.exec(part);
    if (!unix) return;
    const [, name, version, later] = unix;
    const family = /^(?:mac|os x)/i.test(name) ? "macOS" : name;
    return { name: family, version, ...(later && { or_later: true }) };
  });
}

function hardware(text: string, field: "cpu" | "gpu"): Hardware[] | undefined {
  return allAlternatives(text.split(/\s*(?:[,/|]|\bor\b(?!\s+(?:equivalent|higher|better|more|greater|similar)\b))\s*/i), (part) => {
    const value = part.replace(/(?:\s+or (?:equivalent|higher|better|more|greater|similar)|\+)$/i, "").trim();
    if (field === "cpu") {
      if (CPU_MODEL.test(value)) return { model: value };
      const clock = /^(?:(dual|quad)[ -]core )?(\d(?:\.\d{1,2})?)\s*GHz(?: (?:processor|CPU))?$/i.exec(value);
      if (clock && Number(clock[2]) > 0) {
        return { ghz: Number(clock[2]), ...(clock[1] && { cores: clock[1].toLowerCase() === "dual" ? 2 : 4 }) };
      }
      return;
    }
    const gpu = /^(.*?)(?: \(?(\d{1,5}(?:\.\d{1,2})?)\s*(GB|MB)\)?)?$/i.exec(value);
    if (gpu && GPU_MODEL.test(gpu[1])) {
      const vram_gb = gpu[2] ? sizeGb(gpu[2], gpu[3]) : undefined;
      if (!gpu[2] || vram_gb !== undefined) return { model: gpu[1], ...(vram_gb !== undefined && { vram_gb }) };
    }
    const vram = /^(\d{1,5}(?:\.\d{1,2})?)\s*(GB|MB) (?:VRAM|video memory)$/i.exec(value);
    const vram_gb = vram && sizeGb(vram[1], vram[2]);
    if (vram_gb) return { vram_gb };
  });
}

function parseField(label: string, text: string): FactValue | undefined {
  if (/^(?:os|operating system)$/i.test(label)) {
    const value = osVersions(text);
    if (value) return { field: "os", value };
  } else if (/^(?:cpu|processor|graphics(?: card)?|video card|gpu)$/i.test(label)) {
    const field = /^(?:cpu|processor)$/i.test(label) ? "cpu" : "gpu";
    const value = hardware(text, field);
    if (value) return { field, value };
  } else if (/^(?:memory|ram|storage|hard (?:drive|disk)(?: space)?|hdd)$/i.test(label)) {
    const field = /^(?:memory|ram)$/i.test(label) ? "ram_gb" : "storage_gb";
    const pattern = field === "ram_gb" ? /^(\d{1,5}(?:\.\d{1,2})?)\s*(GB|MB)(?: RAM)?$/i
      : /^(\d{1,5}(?:\.\d{1,2})?)\s*(GB|MB)(?: (?:available(?: space)?|free(?: space)?))?$/i;
    const size = pattern.exec(text);
    const value = size && sizeGb(size[1], size[2]);
    if (value) return { field, value };
  }
}

function parseTier(html: unknown, platform: Platform, tier: RequirementFact["tier"]): RequirementFact[] {
  if (typeof html !== "string" || html.length > 16_384) return [];
  // Only list items in this tier are eligible. Reject mixed headers and ignore notes and markup.
  const headings = [...html.matchAll(/<strong>\s*(minimum|recommended)\s*:<\/strong>/gi)];
  if (headings.some(([, name]) => name.toLowerCase() !== tier)) return [];
  const facts = new Map<string, RequirementFact | null>();
  for (const [, item] of html.matchAll(/<li>([^]*?)<\/li>/gi)) {
    const row = /^<strong>\s*([a-z ]{1,25})\s*\*?\s*:\s*<\/strong>([^]*)$/i.exec(item.trim());
    if (!row) continue;
    const value = row[2].replace(/(?:®|™|&reg;|&trade;|&copy;)/gi, "")
      .replace(/&nbsp;/gi, " ").replace(/(?:\s*<br\s*\/?>\s*)+$/i, "").replace(/\s+/g, " ").trim();
    const fact = parseField(row[1].trim(), value);
    if (fact) facts.set(fact.field, facts.has(fact.field) ? null : { ...fact, platform, tier });
  }
  return [...facts.values()].filter((fact) => fact !== null);
}

/** A malformed response is distinct from a valid response with zero publishable facts. */
export function parseSteamRequirements(body: unknown, appId: string): RequirementFact[] | null {
  const entry = object(object(body)[appId]);
  if (entry.success === false) return [];
  const data = object(entry.data);
  if (entry.success !== true || String(data.steam_appid) !== appId || typeof data.type !== "string") return null;
  if (data.type !== "game") return [];
  const supported = object(data.platforms);
  return Object.entries(PLATFORMS).flatMap(([key, platform]) => {
    if (supported[platform] !== true) return [];
    const requirements = object(data[key + "_requirements"]);
    return TIERS.flatMap((tier) => parseTier(requirements[tier], platform, tier));
  });
}
