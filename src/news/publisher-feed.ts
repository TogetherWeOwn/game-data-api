import { SaxesParser } from "saxes";
import { titleKey } from "./content";
import { readOfficialFeed, type Validators } from "./fetch";
import {
  isPublisherUpdate,
  PUBLISHER_SOURCES,
  publisherPostUrl,
  publisherSourceForFeed,
  type PublisherSourceId,
} from "./publisher-sources";
import {
  combineRights,
  directive,
  type Feed,
  type FeedItem,
  type Fetch,
  type Rights,
} from "./steam";

const ATOM = "http://www.w3.org/2005/Atom";
const CONTENT = "http://purl.org/rss/1.0/modules/content/";
const DC = "http://purl.org/dc/elements/1.1/";
const RSS_TYPES = ["application/rss+xml", "application/xml", "text/xml"];
const fields = new Set([
  "title",
  "link",
  "language",
  "pubDate",
  "category",
  "source",
  "description",
]);

export interface PublisherItem extends FeedItem {
  source: PublisherSourceId;
  description: () => string;
}

interface PublisherFeed extends Feed {
  items: PublisherItem[];
}

interface Fields {
  values: Map<string, string>;
  categories: string[];
  rights: Rights;
  malformed: boolean;
}

const record = (): Fields => ({
  values: new Map(),
  categories: [],
  rights: "clear",
  malformed: false,
});

function itemFrom(source: PublisherSourceId, row: Fields): PublisherItem | null {
  const { values, categories } = row;
  const url = publisherPostUrl(source, values.get("link") ?? "");
  const title = values.get("title") ?? "";
  const author = values.get("creator")?.trim() ?? "";
  const rawDate = values.get("pubDate")?.trim() ?? "";
  const date =
    /^(?:[A-Za-z]{3}, )?\d{1,2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} (?:[+-]\d{4}|GMT|UTC)$/.test(
      rawDate,
    )
      ? Date.parse(rawDate)
      : NaN;
  const locale = values.get("language")?.trim().toLowerCase();
  if (
    !url ||
    row.malformed ||
    values.has("source") ||
    !title.trim() ||
    title.length > 1_000 ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(title) ||
    !(date > 0 && date < 4_102_444_800_000) ||
    (locale && locale !== PUBLISHER_SOURCES[source].locale.toLowerCase()) ||
    !isPublisherUpdate(source, title, author, categories)
  )
    return null;
  return {
    id: url,
    url,
    title,
    publishedAt: date,
    source,
    rights: row.rights,
    tags: [],
    official: true,
    body: () => values.get("body") ?? "",
    description: () => values.get("description") ?? "",
  };
}

export function parsePublisherFeed(source: PublisherSourceId, xml: string): PublisherFeed | null {
  const pin = PUBLISHER_SOURCES[source];
  const channel = record();
  const items: PublisherItem[] = [];
  const links = new Map<string, number>();
  let current: Fields | null = null;
  let active: { name: string; text: string; row: Fields; depth: number } | null = null;
  let depth = 0;
  let count = 0;
  let channels = 0;
  const parser = new SaxesParser({ xmlns: true });
  parser.on("doctype", () => {
    throw new Error("doctype");
  });
  parser.on("error", () => {
    throw new Error("xml");
  });
  parser.on("opentag", (tag) => {
    if (++depth > 32) throw new Error("depth");
    const { local, uri, prefix } = tag;
    if (depth === 1 && (uri || local !== "rss" || tag.attributes.version?.value !== "2.0"))
      throw new Error("rss");
    if (depth === 2 && (uri || local !== "channel" || ++channels !== 1)) throw new Error("channel");
    if (depth === 3 && !uri && local === "item") {
      if (++count > 50) throw new Error("items");
      current = record();
      const lang = tag.attributes["xml:lang"]?.value;
      if (lang && lang.toLowerCase() !== pin.locale.toLowerCase()) current.malformed = true;
    }
    if (depth === 3 && uri === ATOM && local === "link" && tag.attributes.rel?.value === "self") {
      if (channel.values.has("self")) throw new Error("self");
      channel.values.set("self", tag.attributes.href?.value ?? "");
    }
    if (active) {
      active.row.malformed = true;
      return;
    }
    const row = depth === 3 ? channel : depth === 4 ? current : null;
    if (!row) return;
    const name =
      !uri && fields.has(local)
        ? local
        : uri === CONTENT && local === "encoded"
          ? "body"
          : uri === DC && /^(?:creator|source|language)$/.test(local)
            ? local
            : /reservation|^(?:robots|tdm|ai|ai-policy|tdm-policy)$/i.test(local)
              ? local === "reservation" && /^(?:tdm|ai)$/i.test(prefix)
                ? `${prefix}-reservation`
                : local
              : null;
    if (name) active = { name, text: "", row, depth };
  });
  const append = (value: string) => {
    if (!active || active.depth !== depth) return;
    active.text += value;
    if (active.text.length > 100_000) throw new Error("field");
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    if (active?.depth === depth) {
      const { name, text, row } = active;
      if (name === "category") row.categories.push(titleKey(text).replaceAll("’", "'"));
      else {
        if (row.values.has(name)) row.malformed = true;
        row.values.set(name, text);
        row.rights = combineRights(row.rights, directive(name, text));
      }
      active = null;
    }
    if (depth === 3 && current) {
      const link = publisherPostUrl(source, current.values.get("link") ?? "");
      if (link) links.set(link, (links.get(link) ?? 0) + 1);
      const item = itemFrom(source, current);
      if (item) items.push(item);
      current = null;
    }
    depth--;
  });
  try {
    parser.write(xml).close();
  } catch {
    return null;
  }
  const link = channel.values.get("link")?.trim();
  if (
    channels !== 1 ||
    channel.malformed ||
    channel.values.get("self") !== pin.feed ||
    !link ||
    (link !== pin.channel && `${link}/` !== pin.channel && link !== `${pin.channel}/`) ||
    channel.values.get("language")?.trim().toLowerCase() !== pin.locale.toLowerCase()
  )
    return null;
  const unique = items.filter((item) => links.get(item.url) === 1);
  return {
    items: unique,
    rejected: count - unique.length,
    rights: channel.rights,
    notice: channel.values.get("description"),
  };
}

export function readPublisherFeed(fetcher: Fetch, url: string, now: number, previous?: Validators) {
  const source = publisherSourceForFeed(url);
  if (!source) return null;
  return readOfficialFeed(
    fetcher,
    url,
    RSS_TYPES,
    (xml) => parsePublisherFeed(source, xml),
    now,
    previous,
  );
}
