import { inspectBody } from "./content";
import {
  boundedText,
  combineRights,
  headerRights,
  parseApi,
  parseRss,
  type Feed,
  type Fetch,
  type Rights,
} from "./steam";

export interface Validators {
  etag: string | null;
  last_modified: string | null;
}

export interface FeedRead extends Validators {
  status: number | null;
  feed: Feed | null;
  unchanged: boolean;
  rights: Rights;
  retryAfter: number;
}

export const steamNewsFetch: Fetch = (url, init) => fetch(url, init);
const RSS_TYPES = ["text/xml", "application/xml", "application/rss+xml"];

function retryTime(value: string | null, now: number): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) {
    const delay = Number(value) * 1000;
    return Number.isSafeInteger(now + delay) ? now + delay : now + 86_400_000;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) ? Math.max(now, time) : 0;
}

export function readFeed(
  fetcher: Fetch,
  url: string,
  app: number,
  format: "rss" | "api",
  now: number,
  previous?: Validators,
): Promise<FeedRead> {
  return readOfficialFeed(
    fetcher,
    url,
    format === "rss" ? RSS_TYPES : ["application/json"],
    (text) => (format === "rss" ? parseRss(text, app) : parseApi(JSON.parse(text), app)),
    now,
    previous,
  );
}

export async function readOfficialFeed<T extends Feed>(
  fetcher: Fetch,
  url: string,
  contentTypes: readonly string[],
  parse: (text: string) => T | null,
  now: number,
  previous?: Validators,
): Promise<Omit<FeedRead, "feed"> & { feed: T | null }> {
  const result: Omit<FeedRead, "feed"> & { feed: T | null } = {
    status: null,
    feed: null,
    unchanged: false,
    rights: "clear",
    retryAfter: 0,
    etag: null,
    last_modified: null,
  };
  const headers = new Headers({
    Accept: contentTypes.join(", "),
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent": "GameDataAPI/1.0",
  });
  if (previous?.etag) headers.set("If-None-Match", previous.etag);
  if (previous?.last_modified) headers.set("If-Modified-Since", previous.last_modified);
  try {
    const response = await fetcher(url, {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(8_000),
    });
    result.status = response.status;
    result.rights = headerRights(response.headers);
    result.retryAfter = retryTime(response.headers.get("Retry-After"), now);
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      result.unchanged =
        response.status === 304 &&
        (headers.has("If-None-Match") || headers.has("If-Modified-Since"));
      return result;
    }
    const type = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
    if (!type || !contentTypes.includes(type)) {
      await response.body?.cancel().catch(() => undefined);
      return result;
    }
    const text = await boundedText(response);
    result.feed = parse(text);
    if (result.feed) {
      result.rights = combineRights(result.rights, result.feed.rights);
      if (result.feed.notice)
        result.rights = (await inspectBody(result.feed.notice, result.rights)).rights;
    }
    const etag = response.headers.get("ETag");
    const modified = response.headers.get("Last-Modified");
    result.etag = etag && /^(?:W\/)?"[\x21\x23-\x7e]{0,192}"$/.test(etag) ? etag : null;
    result.last_modified =
      modified && /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT$/.test(modified)
        ? modified
        : null;
  } catch {
    result.feed = null;
  }
  return result;
}
