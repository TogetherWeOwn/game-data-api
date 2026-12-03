import { parse } from "csv-parse/browser/esm/sync";
import { readIgdbGame } from "./igdb";
import { CatalogSourceError, displayName } from "./stores";

const WINDOW_BYTES = 2 * 1024 * 1024;
const WINDOW_ROWS = 800;
const GAME_COLUMNS = ["id", "name", "first_release_date", "genres", "platforms"];
const DIMENSION_COLUMNS = ["id", "name"];

interface CsvRecord {
  record: Record<string, string>;
  info: { bytes: number };
}

function invalidCsv(): never {
  throw new CatalogSourceError("invalid_igdb_dump_csv");
}

function wholeRecords(bytes: Uint8Array): number {
  let quoted = false;
  let end = 0;
  // Doubled quotes toggle twice. CRLF ends at LF, including across range boundaries.
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 34) quoted = !quoted;
    if (!quoted && bytes[i] === 10) end = i + 1;
  }
  return end;
}

function parseRecords(bytes: Uint8Array, required: string[], columns?: string[], limit?: number) {
  let header = columns;
  let rows: CsvRecord[];
  try {
    // Validate UTF-8 before parsing so source strings can never be silently replaced.
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    rows = parse<CsvRecord>(text, {
      bom: columns === undefined,
      skip_empty_lines: true,
      info: true,
      to: limit,
      columns: columns ?? ((fields: string[]) => {
        if (new Set(fields).size !== fields.length || !required.every((field) => fields.includes(field))) invalidCsv();
        return (header = fields);
      }),
    });
  } catch {
    invalidCsv();
  }
  if (!header) invalidCsv();
  return { rows, header };
}

export async function readGameWindow(bucket: R2Bucket, key: string, offset: number, header?: string[]) {
  const file = await bucket.get(key, { range: { offset, length: WINDOW_BYTES } });
  if (!file) throw new CatalogSourceError("igdb_dump_file_missing");
  const bytes = await file.bytes();
  const atEnd = offset + bytes.length === file.size;
  const end = atEnd ? bytes.length : wholeRecords(bytes);
  if (!end) invalidCsv();
  const parsed = parseRecords(bytes.subarray(0, end), GAME_COLUMNS, header, WINDOW_ROWS);
  // csv-parse offsets include the record delimiter and the UTF-8 BOM.
  const next = offset + (parsed.rows.length === WINDOW_ROWS ? parsed.rows.at(-1)!.info.bytes : end);
  return { ...parsed, next, done: next === file.size };
}

function numericId(value: string): number {
  const id = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(id)) invalidCsv();
  return id;
}

function nullField(value: string): boolean {
  return value === "" || value === "\\N" || value.toLowerCase() === "null";
}

function releaseDate(value: string): number | null {
  if (nullField(value)) return null;
  if (/^-?\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  // TIMESTAMP fields can be serialized as ISO 8601 or a UTC SQL timestamp.
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?$/.test(value)) invalidCsv();
  const iso = value.replace(" ", "T");
  const zoned = /[+-]\d{2}$/.test(iso) ? `${iso}:00` : /(?:Z|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`;
  const ms = Date.parse(zoned);
  if (!Number.isFinite(ms)) invalidCsv();
  return Math.floor(ms / 1000);
}

export async function readDimension(bucket: R2Bucket, key: string): Promise<Map<number, string>> {
  const file = await bucket.get(key, { range: { offset: 0, length: WINDOW_BYTES } });
  if (!file) throw new CatalogSourceError("igdb_dump_file_missing");
  const bytes = await file.bytes();
  if (bytes.length !== file.size) invalidCsv();
  const dimension = new Map<number, string>();
  for (const { record } of parseRecords(bytes, DIMENSION_COLUMNS).rows) {
    const id = numericId(record.id);
    const name = displayName(record.name);
    if (!name || dimension.has(id)) invalidCsv();
    dimension.set(id, name);
  }
  if (dimension.size === 0) invalidCsv();
  return dimension;
}

function lookupNames(value: string, dimension: Map<number, string>) {
  if (nullField(value)) return [];
  const trimmed = value.trim();
  const ids = (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ? trimmed.slice(1, -1) : trimmed;
  if (ids.trim() === "") return [];
  return ids.split(",").map((id) => ({ name: dimension.get(numericId(id.trim())) }));
}

export function dumpGame(record: CsvRecord["record"], genres: Map<number, string>, platforms: Map<number, string>) {
  const game = readIgdbGame({
    id: numericId(record.id),
    name: record.name,
    first_release_date: releaseDate(record.first_release_date),
    genres: lookupNames(record.genres, genres),
    platforms: lookupNames(record.platforms, platforms),
    url: record.url,
  });
  // The endpoint may gain API-only fields, such as image IDs. Only write the CSV projection.
  const { first_release_date, genres: genreNames, platforms: platformNames, igdb_game_url } = game.metadata;
  return {
    ...game,
    metadata: {
      first_release_date, genres: genreNames, platforms: platformNames,
      ...(igdb_game_url ? { igdb_game_url } : {}),
    },
  };
}
