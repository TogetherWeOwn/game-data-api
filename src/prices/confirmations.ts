/** `confirmed` as stored: when the page last confirmed each product. The table requires a JSON object. */
type Confirmed = Readonly<Record<string, unknown>>;

interface Page {
  readAt: number;
  confirmed: Confirmed;
  length: number;
}

/** The price_check pages of one store and region that this isolate has parsed. */
interface KeptPages {
  pages: ReadonlyMap<string, Page>;
  /** `{check_key: last_success_at}` as JSON, which tells D1 what is already here. */
  versions: string;
  length: number;
}

export interface CheckRow {
  region: string;
  check_key: string;
  last_success_at: number | null;
  /** Null when this isolate already holds the page as of `last_success_at`. */
  confirmed: string | null;
}

export interface ConfirmedPage {
  region: string;
  checkKey: string;
  confirmed: Confirmed;
}

/** Characters of confirmation JSON one isolate keeps parsed, about 12 MiB of heap. */
const MAX_KEPT_LENGTH = 4 * 1024 * 1024;
const NOTHING: KeptPages = { pages: new Map(), versions: "{}", length: 0 };

const kept = new Map<string, KeptPages>();
let keptLength = 0;

function keep(key: string, pages: ReadonlyMap<string, Page>): void {
  let length = 0;
  const versions: Record<string, number> = {};
  for (const [checkKey, page] of pages) {
    length += page.length;
    versions[checkKey] = page.readAt;
  }
  keptLength += length - (kept.get(key)?.length ?? 0);
  kept.delete(key);
  kept.set(key, { pages, versions: JSON.stringify(versions), length });
  while (keptLength > MAX_KEPT_LENGTH) {
    const [oldest, dropped] = kept.entries().next().value!;
    keptLength -= dropped.length;
    kept.delete(oldest);
  }
}

/**
 * Reads price_check pages without sending or parsing one this isolate already holds. Every write that
 * changes `confirmed` also raises `last_success_at`, so that time is the page's version. D1 compares it
 * inside the read itself, so the answer is the same as when every page is sent.
 */
export function confirmationsRead(store: string, regions: readonly string[]) {
  const known = new Map(
    regions.map((region) => [region, kept.get(`${store} ${region}`) ?? NOTHING]),
  );
  return {
    versions: `{${Array.from(known, ([region, { versions }]) => `${JSON.stringify(region)}:${versions}`).join()}}`,
    columns: (versions: string) => `region, check_key, last_success_at,
      CASE WHEN last_success_at = (${versions} ->> ('$.' || json_quote(region) || '.' || json_quote(check_key)))
        THEN NULL ELSE confirmed END AS confirmed`,
    parse(rows: readonly CheckRow[]): ConfirmedPage[] {
      const changed = new Map<string, Map<string, Page>>();
      const read = rows.map(
        ({ region, check_key: checkKey, last_success_at: readAt, confirmed }) => {
          const before = known.get(region)!.pages;
          if (confirmed === null)
            return { region, checkKey, confirmed: before.get(checkKey)!.confirmed };
          const page = JSON.parse(confirmed) as Confirmed;
          if (readAt !== null) {
            const pages = changed.get(region) ?? new Map(before);
            pages.set(checkKey, { readAt, confirmed: page, length: confirmed.length });
            changed.set(region, pages);
          }
          return { region, checkKey, confirmed: page };
        },
      );
      for (const [region, pages] of changed) keep(`${store} ${region}`, pages);
      return read;
    },
  };
}
