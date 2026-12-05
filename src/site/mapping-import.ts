export const MAPPING_IMPORT_SCRIPT = String.raw`import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

const [manifestPath, sourcePath, indexPath] = process.argv.slice(2);
if (process.argv.length !== 5) {
  throw new Error("Usage: node import-mappings.mjs mappings-link.json mappings.ndjson mappings.sqlite");
}

function parseJson(text, message) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(message);
  }
}

const manifest = parseJson(await readFile(manifestPath, "utf8"), "Invalid mapping export metadata");
if (manifest?.status !== "ready" || manifest.dataset !== "mappings" ||
    manifest.format !== "ndjson" || manifest.schema_version !== 1 ||
    !Number.isSafeInteger(manifest.rows) || manifest.rows < 0 ||
    !Number.isSafeInteger(manifest.bytes) || manifest.bytes < 0 ||
    typeof manifest.as_of !== "string" || !Number.isFinite(Date.parse(manifest.as_of))) {
  throw new Error("Expected the ready version 1 mapping export metadata");
}

const gameId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const decoder = new TextDecoder("utf-8", { fatal: true });
let pending = "";
let rows = 0;
let bytes = 0;
const db = new DatabaseSync(indexPath);
try {
  db.exec("BEGIN IMMEDIATE");
  db.exec("CREATE TABLE IF NOT EXISTS mappings (" +
    "store TEXT NOT NULL, store_product_id TEXT NOT NULL, game_id TEXT NOT NULL, " +
    "PRIMARY KEY (store, store_product_id)) STRICT, WITHOUT ROWID");
  db.exec("DELETE FROM mappings");
  const insert = db.prepare("INSERT INTO mappings VALUES (?, ?, ?)");

  for await (const chunk of createReadStream(sourcePath)) {
    bytes += chunk.length;
    if (bytes > manifest.bytes) throw new Error("Mapping export exceeds the expected byte count");
    const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
    pending = lines.pop();
    for (const line of lines) {
      const error = "Invalid mapping row " + (++rows);
      const row = parseJson(line, error);
      if (typeof row?.store !== "string" || !/^[a-z0-9]+$/.test(row.store) || row.store === "igdb" ||
          typeof row.store_product_id !== "string" || !row.store_product_id ||
          typeof row.game_id !== "string" || !gameId.test(row.game_id) || Object.keys(row).length !== 3) {
        throw new Error(error);
      }
      insert.run(row.store, row.store_product_id, row.game_id);
    }
  }
  if (pending + decoder.decode() !== "" || rows !== manifest.rows || bytes !== manifest.bytes) {
    throw new Error("Mapping export is incomplete or does not match the metadata");
  }
  db.exec("COMMIT");
} finally {
  // Closing a connection with an open transaction rolls it back.
  db.close();
}

console.log(JSON.stringify({ rows, bytes, as_of: manifest.as_of,
  age_hours: Math.max(0, (Date.now() - Date.parse(manifest.as_of)) / 3600000) }));
`;
