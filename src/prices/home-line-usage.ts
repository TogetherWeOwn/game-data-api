import { DAY_MS, utcDay } from "./engine";

const PREFIX = "store-health/home-line/";
const MAX_READS_PER_RUN = 80_032;

/** Store only three UTC days of reports. Each slot is reused for the corresponding day. */
async function saveDay(data: R2Bucket, store: string, runId: string, day: string, count: number): Promise<void> {
  const slot = (Date.parse(day) / DAY_MS) % 3;
  const key = `${PREFIX}${store}/${slot}`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const stored = await data.get(key);
    const storedDay = stored?.customMetadata?.day;
    if (storedDay !== undefined && storedDay > day) return;
    const runs = stored !== null && storedDay === day ? await stored.json<Record<string, number>>() : {};
    if (Object.hasOwn(runs, runId)) return;
    runs[runId] = count;
    const reads = Object.values(runs).reduce((total, value) => total + value, 0);
    const written = await data.put(key, JSON.stringify(runs), {
      onlyIf: stored === null ? { etagDoesNotMatch: "*" } : { etagMatches: stored.etag },
      customMetadata: { day, reads: String(reads), store },
    });
    if (written !== null) return;
  }
  throw new Error("home_line_usage_busy");
}

/** Signed by the store's existing collector. A retry of the same run adds no reads. */
export async function recordHomeLineUsage(data: R2Bucket, store: string, body: Record<string, unknown>, now: number): Promise<boolean> {
  const { runId, days } = body;
  if (typeof runId !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(runId)) return false;
  if (typeof days !== "object" || days === null || Array.isArray(days)) return false;
  const entries = Object.entries(days) as [string, unknown][];
  const today = utcDay(now);
  const yesterday = utcDay(now - DAY_MS);
  if (entries.length === 0 || entries.some(([day, count]) =>
    (day !== today && day !== yesterday) || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > MAX_READS_PER_RUN,
  )) return false;
  for (const [day, count] of entries) await saveDay(data, store, runId, day, count as number);
  return true;
}

export async function homeLineReadsToday(data: R2Bucket, day: string): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  let cursor: string | undefined;
  do {
    const listing = await data.list({ prefix: PREFIX, include: ["customMetadata"], cursor });
    for (const { customMetadata: meta } of listing.objects) {
      if (meta?.day === day && meta.store !== undefined) result.set(meta.store, Number(meta.reads));
    }
    cursor = listing.truncated ? listing.cursor : undefined;
  } while (cursor !== undefined);
  return result;
}
