import type { IgdbClient } from "./igdb";
import { CatalogSourceError, object } from "./stores";

export const DUMP_ENDPOINTS = ["genres", "platforms", "games"] as const;
export type DumpEndpoint = (typeof DUMP_ENDPOINTS)[number];
export interface DumpFile {
  endpoint: DumpEndpoint;
  name: string;
  updatedAt: number;
}

const PREFIX = "catalog/igdb-dumps/";

function dumpFile(endpoint: DumpEndpoint, raw: unknown): DumpFile {
  const { endpoint: actual, file_name, updated_at } = object(raw);
  if (actual !== endpoint || typeof file_name !== "string" ||
      !/^[\w-]{1,128}\.csv$/.test(file_name) || typeof updated_at !== "number" ||
      !Number.isSafeInteger(updated_at) || updated_at <= 0 || updated_at >= 100_000_000_000) {
    throw new CatalogSourceError("invalid_igdb_dump_manifest");
  }
  return { endpoint, name: file_name, updatedAt: updated_at * 1000 };
}

export function dumpKey(file: DumpFile): string {
  return `${PREFIX}${file.endpoint}/${file.updatedAt}-${file.name}`;
}

export async function listDumpFiles(client: IgdbClient): Promise<DumpFile[] | null> {
  const rows = await client.dumps();
  if (rows === null || (Array.isArray(rows) && rows.length === 0)) return null;
  if (!Array.isArray(rows)) throw new CatalogSourceError("invalid_igdb_dump_manifest");
  const byEndpoint = new Map(rows.map((row) => [object(row).endpoint, row]));
  if (!DUMP_ENDPOINTS.every((endpoint) => byEndpoint.has(endpoint))) return null;
  return DUMP_ENDPOINTS.map((endpoint) => dumpFile(endpoint, byEndpoint.get(endpoint)));
}

export async function stageDumpFile(
  bucket: R2Bucket, client: IgdbClient, file: DumpFile, fetcher: typeof fetch,
): Promise<void> {
  const key = dumpKey(file);
  if (await bucket.head(key)) return;
  const detail = await client.dumps(file.endpoint);
  const actual = dumpFile(file.endpoint, detail);
  if (dumpKey(actual) !== key) throw new CatalogSourceError("igdb_dump_version_changed");

  const { s3_url, size_bytes } = object(detail);
  const url = typeof s3_url === "string" ? URL.parse(s3_url) : null;
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password ||
      !/^(?:[\w.-]+\.)?s3(?:[.-][\w.-]+)?\.amazonaws\.com$/.test(url.hostname) ||
      typeof size_bytes !== "number" || !Number.isSafeInteger(size_bytes) ||
      size_bytes <= 0 || size_bytes > 5_000_000_000) {
    throw new CatalogSourceError("invalid_igdb_dump_download");
  }

  // The URL expires after five minutes. Stream it immediately without IGDB headers.
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(90_000), redirect: "manual" });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new CatalogSourceError("igdb_dump_download_failed");
    }
    await bucket.put(key, response.body.pipeThrough(new FixedLengthStream(size_bytes)), {
      httpMetadata: { contentType: "text/csv" },
    });
  } catch {
    // Transport errors can include the presigned URL.
    throw new CatalogSourceError("igdb_dump_download_failed");
  }
}

export async function pruneDumpFiles(bucket: R2Bucket, keep: DumpFile[]): Promise<void> {
  let cursor: string | undefined;
  do {
    const found = await bucket.list({ prefix: PREFIX, cursor });
    const obsolete = found.objects.flatMap(({ key }) => {
      const [endpoint, version] = key.slice(PREFIX.length).split("/");
      const current = keep.find((file) => file.endpoint === endpoint);
      return current && Number(version?.split("-")[0]) < current.updatedAt ? [key] : [];
    });
    if (obsolete.length > 0) await bucket.delete(obsolete);
    cursor = found.truncated ? found.cursor : undefined;
  } while (cursor !== undefined);
}
