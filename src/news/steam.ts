import { SaxesParser } from "saxes";

export const STOREFRONT = "https://store.steampowered.com";
export const OFFICIAL_FEED = "steam_community_announcements";
export const SOURCE_NAME = "Steam";
const MAX_ITEMS = 50;
const MAX_ITEM_CHARS = 100_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type Rights = "clear" | "reserved" | "unresolved";

export interface FeedItem {
  id: string;
  url: string;
  title: string;
  publishedAt: number;
  rights: Rights;
  tags: readonly string[];
  official: boolean;
  body: () => string;
}

export interface Feed {
  items: FeedItem[];
  rights: Rights;
  rejected: number;
  notice?: string;
}

export const rssUrl = (app: number) => `${STOREFRONT}/feeds/news/app/${app}/?l=english`;
export const apiUrl = (app: number) =>
  `https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=${app}&count=30&feeds=${OFFICIAL_FEED}&l=english`;

export function validApp(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff
  );
}

const english = (value: string) => /^(?:english|en(?:[-_][a-z]{2})?)$/i.test(value.trim());
const validTitle = (value: string) =>
  value.trim().length > 0 &&
  value.length <= 1_000 &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);

function firstPartyUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.port ? url : null;
  } catch {
    return null;
  }
}

export function permalink(value: string, app: number): { id: string; url: string } | null {
  const url = firstPartyUrl(value);
  if (!url || url.origin !== STOREFRONT) return null;
  const match = new RegExp(`^/news/app/${app}/view/([1-9]\\d{0,24})/?$`).exec(url.pathname);
  return match ? { id: match[1], url: `${STOREFRONT}/news/app/${app}/view/${match[1]}` } : null;
}

function apiLink(value: string, app: number, gid: string): boolean {
  if (permalink(value, app)) return true;
  const url = firstPartyUrl(value);
  return (
    url !== null &&
    [STOREFRONT, "https://steamstore-a.akamaihd.net"].includes(url.origin) &&
    url.pathname === `/news/externalpost/${OFFICIAL_FEED}/${gid}`
  );
}

export function combineRights(...rights: Rights[]): Rights {
  if (rights.includes("reserved")) return "reserved";
  return rights.includes("unresolved") ? "unresolved" : "clear";
}

export function directive(name: string, value: string): Rights {
  const key = name.toLowerCase().replace(/^x-/, "").replace(/[-_]/g, "");
  if (/^(?:tdm|ai|aitraining)reservation$/.test(key)) {
    if (/^(?:1|true|yes|reserved)$/i.test(value.trim())) return "reserved";
    return /^(?:0|false|no)$/i.test(value.trim()) ? "clear" : "unresolved";
  }
  if (/reservation$|^(?:tdm|ai)policy$/.test(key) && value.trim()) return "unresolved";
  if (key === "link" && /rel\s*=\s*["']?(?:tdm|ai)-policy\b/i.test(value)) return "unresolved";
  if (
    /^(?:robots(?:tag)?|tdm|ai|aitraining)$/.test(key) &&
    /\b(?:noai|no-ai|no-?image-?ai|no-?tdm|no-?train(?:ing)?|no-?aitraining)\b/i.test(value)
  )
    return "reserved";
  return "clear";
}

export function headerRights(headers: Headers): Rights {
  return combineRights(...Array.from(headers, ([name, value]) => directive(name, value)));
}

function validTime(seconds: number): boolean {
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds < 4_102_444_800;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function objectRights(value: Record<string, unknown>): Rights {
  return combineRights(
    ...Object.keys(value)
      .filter((key) => /tdm|ai[-_]?training|reservation|robots|^ai$/i.test(key))
      .flatMap((key) => {
        const field = value[key];
        return typeof field === "string" || typeof field === "boolean" || typeof field === "number"
          ? [directive(key, String(field))]
          : [];
      }),
  );
}

export function parseApi(input: unknown, app: number): Feed | null {
  const data = object(object(input)?.appnews);
  if (
    !data ||
    data.appid !== app ||
    !Array.isArray(data.newsitems) ||
    data.newsitems.length > MAX_ITEMS
  )
    return null;
  const items: FeedItem[] = [];
  for (const raw of data.newsitems) {
    const row = object(raw);
    // Steam also sets is_external_url for its own announcements.
    if (!row || row.feedname !== OFFICIAL_FEED || row.appid !== app) continue;
    const { gid, title, url, date, language, tags } = row;
    if (
      typeof gid !== "string" ||
      !/^[1-9]\d{0,24}$/.test(gid) ||
      typeof title !== "string" ||
      !validTitle(title) ||
      typeof url !== "string" ||
      !apiLink(url, app, gid) ||
      typeof date !== "number" ||
      !validTime(date) ||
      (language !== undefined && (typeof language !== "string" || !english(language)))
    )
      continue;
    items.push({
      id: gid,
      url,
      title,
      publishedAt: date * 1000,
      rights: objectRights(row),
      official: true,
      tags: Array.isArray(tags)
        ? tags.filter((tag): tag is string => typeof tag === "string").slice(0, 30)
        : [],
      body: () => (typeof row.contents === "string" ? row.contents : ""),
    });
  }
  return { items, rights: objectRights(data), rejected: data.newsitems.length - items.length };
}

interface XmlFields {
  fields: Map<string, string>;
  rights: Rights;
  malformed: boolean;
}

const elementFields = new Set([
  "title",
  "description",
  "link",
  "guid",
  "pubDate",
  "language",
  "generator",
  "source",
  "feedname",
  "appid",
]);
const emptyFields = (): XmlFields => ({ fields: new Map(), rights: "clear", malformed: false });

function readRssItem(record: XmlFields, app: number): FeedItem | null {
  const fields = record.fields;
  const title = fields.get("title") ?? "";
  const link = permalink(fields.get("link") ?? "", app);
  const guid = fields.get("guid");
  const language = fields.get("language");
  const source = fields.get("source");
  const feedName = fields.get("feedname");
  const explicitApp = fields.get("appid");
  const date = fields.get("pubDate")?.trim() ?? "";
  const publishedAt =
    /^(?:[A-Za-z]{3}, )?\d{1,2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} (?:[+-]\d{4}|GMT|UTC)$/.test(
      date,
    )
      ? Date.parse(date)
      : NaN;
  if (
    record.malformed ||
    !link ||
    !validTitle(title) ||
    !validTime(publishedAt / 1000) ||
    (guid !== undefined && permalink(guid, app)?.id !== link.id) ||
    (language !== undefined && !english(language)) ||
    (source !== undefined && source.trim() !== "Steam") ||
    (feedName !== undefined && feedName !== OFFICIAL_FEED) ||
    (explicitApp !== undefined && explicitApp !== String(app))
  )
    return null;
  return {
    ...link,
    title,
    publishedAt,
    rights: record.rights,
    tags: [],
    official: feedName === OFFICIAL_FEED && explicitApp === String(app),
    body: () => fields.get("description") ?? "",
  };
}

export function parseRss(xml: string, app: number): Feed | null {
  const channel = emptyFields();
  let item: XmlFields | null = null;
  let active: { name: string; text: string; record: XmlFields; depth: number } | null = null;
  let channels = 0;
  let depth = 0;
  let itemCount = 0;
  let failed = false;
  const accepted: FeedItem[] = [];
  const parser = new SaxesParser({ xmlns: true });
  parser.on("doctype", () => {
    throw new Error("doctype");
  });
  parser.on("error", () => {
    throw new Error("xml");
  });
  parser.on("opentag", (tag) => {
    depth++;
    if (depth > 32) throw new Error("depth");
    const plain = tag.uri === "" && tag.prefix === "";
    if (depth === 1 && (!plain || tag.local !== "rss")) failed = true;
    if (depth === 2) {
      if (plain && tag.local === "channel") channels++;
      else failed = true;
    }
    if (depth === 3 && plain && tag.local === "item") {
      if (++itemCount > MAX_ITEMS) throw new Error("item_limit");
      item = emptyFields();
      const language = tag.attributes["xml:lang"]?.value;
      if (language && !english(language)) item.malformed = true;
    }
    const record = depth === 3 ? channel : depth === 4 ? item : null;
    // Steam encodes its HTML inside the description.
    if (active) {
      active.record.malformed = true;
    } else if (
      record &&
      ((elementFields.has(tag.local) && plain) || /reservation|^robots$/i.test(tag.local))
    ) {
      const name =
        tag.local === "reservation" && /^(?:tdm|ai)$/i.test(tag.prefix)
          ? `${tag.prefix}-reservation`
          : tag.local;
      active = { name, record, text: "", depth };
    }
  });
  const append = (value: string) => {
    if (active && depth === active.depth) {
      active.text += value;
      if (active.text.length > MAX_ITEM_CHARS) throw new Error("field_limit");
    }
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    if (active?.depth === depth) {
      const { record, name, text } = active;
      if (record.fields.has(name)) record.malformed = true;
      record.fields.set(name, text);
      record.rights = combineRights(record.rights, directive(name, text));
      active = null;
    }
    if (depth === 3 && item) {
      const parsed = readRssItem(item, app);
      if (parsed) accepted.push(parsed);
      item = null;
    }
    depth--;
  });
  try {
    parser.write(xml).close();
  } catch {
    return null;
  }
  const link = firstPartyUrl(channel.fields.get("link") ?? "");
  if (
    failed ||
    channels !== 1 ||
    channel.malformed ||
    link?.origin !== STOREFRONT ||
    ![`/news/app/${app}`, `/news/app/${app}/`].includes(link.pathname) ||
    channel.fields.get("generator")?.trim() !== "Steam News RSS" ||
    !english(channel.fields.get("language") ?? "")
  )
    return null;
  const counts = new Map<string, number>();
  for (const row of accepted) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  const items = accepted.filter((row) => counts.get(row.id) === 1);
  return {
    items,
    rights: channel.rights,
    rejected: itemCount - items.length,
    notice: channel.fields.get("description"),
  };
}

export async function boundedText(response: Response): Promise<string> {
  const stream = response.body;
  if (!stream) return "";
  if (Number(response.headers.get("Content-Length")) > MAX_BODY_BYTES) {
    await stream.cancel().catch(() => undefined);
    throw new Error("size");
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) throw new Error("size");
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}
